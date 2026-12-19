/**
 * Scheduled transfers: customer CRUD and the execution job.
 *
 * A schedule is a standing instruction. Because execution happens later without the customer
 * present, everything is re-validated at execution time:
 *   - the owner is still an active customer;
 *   - the source account is still owned by them, active and in the right currency;
 *   - the destination is still valid (own account / eligible customer / active payee);
 *   - per-transfer, cooling-off, daily and monthly limits pass at that moment.
 * Creating or resuming an outbound (P2P/external) schedule requires a step-up, since the
 * step-up check cannot be repeated at execution time.
 *
 * Execution claims one due schedule at a time with `FOR UPDATE SKIP LOCKED` so multiple
 * scheduler instances can run concurrently without executing an occurrence twice. The
 * (scheduled_transfer_id, scheduled_occurrence) unique index is a second guard against
 * double execution. Business failures are isolated with a savepoint so the schedule's
 * progress (and failure count) is still recorded in the same transaction.
 */
import { AppError, conflict, notFound, stepUpRequired, unprocessable } from '../../../core/errors.js';
import { getPool } from '../../../core/db.js';
import { isRetryableDbError, withPaymentsTransaction } from '../txn.js';
import { logger } from '../../../core/logger.js';
import { runIdempotent, type IdempotentResult } from '../../../core/idempotency.js';
import type { Currency } from '../../../core/money.js';
import {
  AUDIT,
  MAX_ACTIVE_SCHEDULES,
  MAX_SCHEDULE_CONSECUTIVE_FAILURES,
  MAX_SCHEDULE_HORIZON_DAYS,
  OUTBOUND_KINDS,
  SCHEDULER_BATCH_SIZE,
  TEMPLATES,
} from '../constants.js';
import { addDays, nextOccurrence, parseIsoDate, runInstant, startOfUtcDay } from '../calendar.js';
import { decodeCursor, paginate } from '../cursor.js';
import { scheduleDto, type ScheduleDto } from '../dto.js';
import { auditActor, money, notifyUser } from '../events.js';
import { systemActorFor } from '../context.js';
import { findOwnedAccount, lockCustomerForPayments } from '../repo/accountsRepo.js';
import type { RecipientAccount } from '../repo/accountsRepo.js';
import { findActivePayee } from '../repo/payeesRepo.js';
import {
  claimNextDue,
  countLiveSchedules,
  findOwnedScheduleForUpdate,
  findOwnedScheduleView,
  insertSchedule,
  listOwnedSchedules,
  recordProgress,
  setScheduleStatus,
} from '../repo/scheduledRepo.js';
import type { CreateScheduleInput } from '../schemas.js';
import type { Actor, ScheduleStatus, ScheduledTransferRow } from '../types.js';
import { assertActiveCustomer, assertUsableSource, executeTransfer } from './executor.js';
import { assertPerTransfer } from './limits.js';
import { recipientUnavailable, recordLookupMiss, reserveLookup, resolveRecipient } from './recipients.js';

// ---------------------------------------------------------------------------
// Customer operations
// ---------------------------------------------------------------------------

/** Error code stored on a schedule when an occurrence fails for a non-business reason. */
export const INTERNAL_ERROR_CODE = 'INTERNAL_ERROR';

/**
 * Create a schedule. Like every other money-moving POST it runs inside runIdempotent: a retried
 * request with the same Idempotency-Key replays the original response instead of creating a
 * second standing instruction (which, for a one-off dated today, would pay twice on the next
 * scheduler tick). The fingerprint is the validated body.
 */
export async function createSchedule(
  actor: Actor,
  idempotencyKey: string,
  input: CreateScheduleInput,
): Promise<IdempotentResult<ScheduleDto>> {
  if (OUTBOUND_KINDS.has(input.kind) && !actor.stepUpValid) throw stepUpRequired();

  const start = parseIsoDate(input.startDate)!;
  const today = startOfUtcDay(new Date());
  if (start.getTime() < today.getTime()) throw unprocessable('Start date cannot be in the past', 'INVALID_START_DATE');
  if (start.getTime() > addDays(today, MAX_SCHEDULE_HORIZON_DAYS).getTime()) {
    throw unprocessable('Start date is too far in the future', 'INVALID_START_DATE');
  }
  assertPerTransfer(input.kind, input.amount, input.currency);

  // P2P recipients are resolved up front (with the same enumeration controls as immediate
  // P2P) and pinned to the schedule; they are re-validated at each execution. Unlike an
  // immediate transfer, creating a schedule moves no money and can be cancelled for free, so
  // the reserved lookup unit is never released here: otherwise create+cancel (or create with
  // a bogus source account) would be an unbudgeted recipient-existence oracle.
  if (input.kind === 'p2p') await reserveLookup(actor);

  const fingerprint = { op: 'schedule.create', ...input };
  let lookupMissed = false;
  try {
    return await withPaymentsTransaction((client) =>
      runIdempotent<ScheduleDto>(client, actor.userId, idempotencyKey, fingerprint, async () => {
        lookupMissed = false;
        let recipient: RecipientAccount | undefined;
        if (input.kind === 'p2p') {
          recipient = await resolveRecipient(
            client,
            actor.userId,
            { email: input.recipientEmail, accountNumber: input.recipientAccountNumber },
            input.currency,
          );
          if (!recipient) {
            lookupMissed = true;
            throw recipientUnavailable();
          }
        }

        await assertActiveCustomer(client, actor.userId);
        await lockCustomerForPayments(client, actor.userId);

        if ((await countLiveSchedules(client, actor.userId)) >= MAX_ACTIVE_SCHEDULES) {
          throw unprocessable(`You can have at most ${MAX_ACTIVE_SCHEDULES} active scheduled transfers`, 'SCHEDULE_LIMIT');
        }

        assertUsableSource(await findOwnedAccount(client, input.fromAccountId, actor.userId), input.currency);

        let toAccountId: string | null = null;
        let payeeId: string | null = null;
        if (input.kind === 'internal') {
          const to = await findOwnedAccount(client, input.toAccountId, actor.userId);
          if (!to) throw notFound('Account not found');
          if (to.status !== 'active') throw unprocessable('Destination account is not active', 'DESTINATION_INACTIVE');
          if (to.currency !== input.currency) throw unprocessable('Currency mismatch', 'CURRENCY_MISMATCH');
          toAccountId = to.id;
        } else if (input.kind === 'external') {
          const payee = await findActivePayee(client, input.payeeId, actor.userId);
          if (!payee) throw notFound('Payee not found');
          if (payee.currency !== input.currency) throw unprocessable('Currency mismatch', 'CURRENCY_MISMATCH');
          payeeId = payee.id;
        } else {
          toAccountId = recipient!.account_id;
        }

        const row = await insertSchedule(client, {
          ownerId: actor.userId,
          kind: input.kind,
          fromAccountId: input.fromAccountId.toLowerCase(),
          toAccountId,
          recipientUserId: recipient?.owner_id ?? null,
          payeeId,
          amountMinor: input.amount,
          currency: input.currency,
          memo: input.memo ?? null,
          frequency: input.frequency,
          anchorDay: start.getUTCDate(),
          startDate: input.startDate,
          endDate: input.endDate ?? null,
          maxOccurrences: input.maxOccurrences ?? null,
          nextRunAt: runInstant(start),
        });

        await auditActor(client, actor, {
          action: AUDIT.scheduleCreated,
          targetType: 'scheduled_transfer',
          targetId: row.id,
          metadata: {
            kind: row.kind,
            frequency: row.frequency,
            amountMinor: row.amount_minor,
            currency: row.currency,
            fromAccountId: row.from_account_id,
            toAccountId: row.kind === 'internal' ? row.to_account_id : undefined,
            recipientUserId: row.recipient_user_id ?? undefined,
            payeeId: row.payee_id ?? undefined,
            startDate: row.start_date,
          },
        });
        await notifyUser(client, actor.userId, TEMPLATES.scheduleCreated, {
          scheduleId: row.id,
          kind: row.kind,
          frequency: row.frequency,
          startDate: row.start_date,
          ...money(row.amount_minor, row.currency),
        });
        const view = await findOwnedScheduleView(client, row.id, actor.userId);
        return { status: 201, body: scheduleDto(view!) };
      }),
    );
  } catch (err) {
    if (lookupMissed && input.kind === 'p2p') {
      await recordLookupMiss(actor, input.recipientEmail ?? input.recipientAccountNumber ?? '');
    }
    throw err;
  }
}

export async function listSchedules(
  actor: Actor,
  q: { limit: number; cursor?: string; status?: ScheduleStatus },
): Promise<{ items: ScheduleDto[]; nextCursor: string | null }> {
  const rows = await listOwnedSchedules(getPool(), actor.userId, q.status, q.limit, decodeCursor(q.cursor));
  const { page, nextCursor } = paginate(rows, q.limit);
  return { items: page.map(scheduleDto), nextCursor };
}

export async function getSchedule(actor: Actor, id: string): Promise<ScheduleDto> {
  const row = await findOwnedScheduleView(getPool(), id, actor.userId);
  if (!row) throw notFound('Scheduled transfer not found');
  return scheduleDto(row);
}

export async function cancelSchedule(actor: Actor, id: string): Promise<ScheduleDto> {
  return withPaymentsTransaction(async (client) => {
    const row = await findOwnedScheduleForUpdate(client, id, actor.userId);
    if (!row) throw notFound('Scheduled transfer not found');
    if (row.status !== 'active' && row.status !== 'paused') throw conflict('Scheduled transfer is not active');
    await setScheduleStatus(client, row.id, actor.userId, 'cancelled', null);
    await auditActor(client, actor, {
      action: AUDIT.scheduleCancelled,
      targetType: 'scheduled_transfer',
      targetId: row.id,
      metadata: { previousStatus: row.status },
    });
    await notifyUser(client, actor.userId, TEMPLATES.scheduleCancelled, { scheduleId: row.id });
    return scheduleDto((await findOwnedScheduleView(client, row.id, actor.userId))!);
  });
}

export async function pauseSchedule(actor: Actor, id: string): Promise<ScheduleDto> {
  return withPaymentsTransaction(async (client) => {
    const row = await findOwnedScheduleForUpdate(client, id, actor.userId);
    if (!row) throw notFound('Scheduled transfer not found');
    if (row.status !== 'active') throw conflict('Only active schedules can be paused');
    await setScheduleStatus(client, row.id, actor.userId, 'paused', row.next_run_at);
    await auditActor(client, actor, { action: AUDIT.schedulePaused, targetType: 'scheduled_transfer', targetId: row.id });
    return scheduleDto((await findOwnedScheduleView(client, row.id, actor.userId))!);
  });
}

/**
 * Roll a schedule's next run forward past any occurrences missed while paused. Missed
 * occurrences are skipped (never executed retroactively) but do count toward a cap.
 */
export function rollForward(row: ScheduledTransferRow, now: Date): { next: Date | null; skipped: number } {
  let next = row.next_run_at ? new Date(row.next_run_at) : null;
  let run = row.occurrences_run;
  let skipped = 0;
  const today = startOfUtcDay(now);
  const endDate = row.end_date ? parseIsoDate(row.end_date) : null;
  while (next && next.getTime() < today.getTime()) {
    run += 1;
    skipped += 1;
    next = nextOccurrence({
      frequency: row.frequency,
      current: next,
      anchorDay: row.anchor_day,
      endDate,
      maxOccurrences: row.max_occurrences,
      occurrencesRun: run,
    });
  }
  return { next, skipped };
}

/**
 * Catch-up policy for the execution job. If the scheduler was down, several occurrences of a
 * schedule may be due at once. Only the most recent due occurrence is executed; the older ones
 * are skipped (counted toward a cap, never executed) so downtime can never produce a burst of
 * payments. Returns the occurrence to execute and how many were skipped before it.
 */
export function latestDueOccurrence(row: ScheduledTransferRow, now: Date): { occurrence: Date; skipped: number } {
  let current = new Date(row.next_run_at!);
  let run = row.occurrences_run;
  let skipped = 0;
  const endDate = row.end_date ? parseIsoDate(row.end_date) : null;
  // Bounded: at most 520 occurrences per schedule, and the horizon is finite.
  for (let guard = 0; guard < 10_000; guard++) {
    const following = nextOccurrence({
      frequency: row.frequency,
      current,
      anchorDay: row.anchor_day,
      endDate,
      maxOccurrences: row.max_occurrences,
      occurrencesRun: run + 1,
    });
    if (!following || following.getTime() > now.getTime()) break;
    current = following;
    run += 1;
    skipped += 1;
  }
  return { occurrence: current, skipped };
}

export async function resumeSchedule(actor: Actor, id: string): Promise<ScheduleDto> {
  return withPaymentsTransaction(async (client) => {
    const row = await findOwnedScheduleForUpdate(client, id, actor.userId);
    if (!row) throw notFound('Scheduled transfer not found');
    if (row.status !== 'paused') throw conflict('Only paused schedules can be resumed');
    if (OUTBOUND_KINDS.has(row.kind) && !actor.stepUpValid) throw stepUpRequired();
    const { next, skipped } = rollForward(row, new Date());
    await client.query(
      `UPDATE scheduled_transfers SET occurrences_run = occurrences_run + $2 WHERE id = $1 AND owner_id = $3`,
      [row.id, skipped, actor.userId],
    );
    await setScheduleStatus(client, row.id, actor.userId, next ? 'active' : 'completed', next);
    await auditActor(client, actor, {
      action: AUDIT.scheduleResumed,
      targetType: 'scheduled_transfer',
      targetId: row.id,
      metadata: { skippedOccurrences: skipped, nextRunAt: next?.toISOString() ?? null },
    });
    return scheduleDto((await findOwnedScheduleView(client, row.id, actor.userId))!);
  });
}

// ---------------------------------------------------------------------------
// Execution job
// ---------------------------------------------------------------------------

export interface SchedulerRunResult {
  executed: number;
  failed: number;
}

type OccurrenceOutcome = { ok: true; transferId: string } | { ok: false; code: string };

/**
 * Execute one claimed occurrence. Runs inside a savepoint so business failures roll back the
 * partial transfer but leave the claimed schedule row locked for progress recording.
 */
async function runOccurrence(
  client: import('pg').PoolClient,
  row: ScheduledTransferRow,
  occurrence: Date,
): Promise<OccurrenceOutcome> {
  const actor = systemActorFor(row.owner_id);
  await client.query('SAVEPOINT scheduled_occurrence');
  try {
    const t = await executeTransfer(client, actor, {
      kind: row.kind,
      fromAccountId: row.from_account_id,
      toAccountId: row.to_account_id,
      recipientUserId: row.recipient_user_id,
      payeeId: row.payee_id,
      amountMinor: BigInt(row.amount_minor),
      currency: row.currency as Currency,
      memo: row.memo,
      scheduledTransferId: row.id,
      scheduledOccurrence: occurrence,
    });
    await client.query('RELEASE SAVEPOINT scheduled_occurrence');
    return { ok: true, transferId: t.id };
  } catch (err) {
    // Serialization failures / deadlocks abort the whole transaction: let the transaction
    // wrapper retry it from scratch.
    if (isRetryableDbError(err)) throw err;
    // Every other failure is isolated to this occurrence so that one broken schedule can never
    // stall the queue for every other customer. If the savepoint itself cannot be rolled back
    // (e.g. the connection is gone) that error propagates and nothing is committed.
    await client.query('ROLLBACK TO SAVEPOINT scheduled_occurrence');
    if (err instanceof AppError) return { ok: false, code: err.code };
    logger.error({ err, scheduleId: row.id }, 'scheduled occurrence failed with an internal error');
    return { ok: false, code: INTERNAL_ERROR_CODE };
  }
}

/** Claim and process a single due schedule. Returns null when nothing is due. */
async function processOne(now: Date): Promise<OccurrenceOutcome | null> {
  return withPaymentsTransaction(async (client) => {
    const row = await claimNextDue(client, now);
    if (!row) return null;

    const { occurrence, skipped } = latestDueOccurrence(row, now);
    const outcome = await runOccurrence(client, row, occurrence);
    const occurrencesRun = row.occurrences_run + skipped + 1;
    const next = nextOccurrence({
      frequency: row.frequency,
      current: occurrence,
      anchorDay: row.anchor_day,
      endDate: row.end_date ? parseIsoDate(row.end_date) : null,
      maxOccurrences: row.max_occurrences,
      occurrencesRun,
    });
    const failures = outcome.ok ? 0 : row.consecutive_failures + 1;
    let status: ScheduleStatus;
    if (!outcome.ok && (failures >= MAX_SCHEDULE_CONSECUTIVE_FAILURES || next === null)) status = 'failed';
    else status = next ? 'active' : 'completed';

    await recordProgress(client, {
      id: row.id,
      status,
      nextRunAt: status === 'active' ? next : null,
      occurrencesRun,
      consecutiveFailures: failures,
      lastTransferId: outcome.ok ? outcome.transferId : null,
      lastErrorCode: outcome.ok ? null : outcome.code,
    });

    const actor = systemActorFor(row.owner_id);
    if (outcome.ok) {
      await auditActor(client, actor, {
        action: AUDIT.scheduleExecuted,
        targetType: 'scheduled_transfer',
        targetId: row.id,
        metadata: { transferId: outcome.transferId, occurrence: occurrencesRun, skippedOccurrences: skipped, nextStatus: status },
      });
      await notifyUser(client, row.owner_id, TEMPLATES.scheduleExecuted, {
        scheduleId: row.id,
        transferId: outcome.transferId,
        ...money(row.amount_minor, row.currency),
      });
    } else {
      await auditActor(client, actor, {
        action: AUDIT.scheduleFailed,
        targetType: 'scheduled_transfer',
        targetId: row.id,
        metadata: { code: outcome.code, consecutiveFailures: failures, skippedOccurrences: skipped, nextStatus: status },
      });
      await notifyUser(
        client,
        row.owner_id,
        status === 'failed' ? TEMPLATES.scheduleFailed : TEMPLATES.scheduleOccurrenceFailed,
        { scheduleId: row.id, reason: outcome.code, ...money(row.amount_minor, row.currency) },
        'email',
      );
    }
    return outcome;
  });
}

/**
 * Job entry point: execute all due occurrences, up to a batch limit per tick.
 */
export async function runDueSchedules(now: Date = new Date(), batch = SCHEDULER_BATCH_SIZE): Promise<SchedulerRunResult> {
  const result: SchedulerRunResult = { executed: 0, failed: 0 };
  for (let i = 0; i < batch; i++) {
    const outcome = await processOne(now);
    if (!outcome) break;
    if (outcome.ok) result.executed += 1;
    else result.failed += 1;
  }
  if (result.executed || result.failed) logger.info({ ...result }, 'scheduled transfers processed');
  return result;
}
