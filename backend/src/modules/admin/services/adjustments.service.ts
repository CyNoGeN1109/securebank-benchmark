import type { Request } from 'express';
import type pg from 'pg';
import { audit } from '../../../core/audit.js';
import { withTransaction } from '../../../core/db.js';
import { conflict, forbidden, notFound, unprocessable } from '../../../core/errors.js';
import { idempotencyKeyOf, runIdempotent } from '../../../core/idempotency.js';
import { post, systemAccountId } from '../../../core/ledger.js';
import { formatMinor, type Currency } from '../../../core/money.js';
import { notify } from '../../../core/notify.js';
import { auditAdmin, toJsonbOrder } from '../auditTrail.js';
import { ADJUSTMENT_TTL_HOURS, DUAL_APPROVAL_THRESHOLD_MINOR, clearingCodeFor } from '../constants.js';
import { decodeCursor, page, timeIdCursor } from '../cursor.js';
import { presentAdjustment, type AdjustmentDto } from '../presenters.js';
import { actorOf, assertCanActOn, type Actor } from '../rbac.js';
import * as accountsRepo from '../repo/accounts.repo.js';
import * as adjRepo from '../repo/adjustments.repo.js';
import type { ApprovalsQuery, CreateAdjustmentInput } from '../schemas.js';
import { lockActor } from './actorGuard.js';

/**
 * Maker-checker manual balance adjustments.
 *
 * Lifecycle: a *maker* (support+) files a request -> one or two *checkers* (compliance+) approve
 * -> on the final approval the adjustment is posted to the ledger exactly once. Alternatively a
 * checker rejects it, the maker cancels it, or it expires after {@link ADJUSTMENT_TTL_HOURS}.
 *
 * Controls:
 *  - Segregation of duties: the maker can never approve or reject their own request (also
 *    enforced by a database trigger). Large requests need two *distinct* approvers; "large" is
 *    judged on the owner's 24h aggregate (see {@link needsDualApproval}) at creation AND again at
 *    approval time, so splitting a large adjustment into small ones does not avoid the control.
 *  - Nobody may file or approve an adjustment on an account they own, or on an account owned by
 *    a user of equal or higher privilege.
 *  - Approval and execution happen under a row lock on the request inside a SERIALIZABLE
 *    transaction; the final transition is a compare-and-set on `status = 'pending'` and the
 *    ledger transaction id is UNIQUE, so concurrent approvals cannot double-post.
 *  - Money-moving calls (create, approve) require an Idempotency-Key.
 *  - Debits go through core ledger.post with funds enforcement, so an adjustment cannot push a
 *    customer below their overdraft limit, and debits on frozen accounts are refused.
 */

const isLarge = (currency: Currency, amountMinor: bigint): boolean =>
  amountMinor >= DUAL_APPROVAL_THRESHOLD_MINOR[currency];

/**
 * Anti-splitting control. The dual-approval threshold applies to the AGGREGATE of the owner's
 * adjustments in the same currency over a trailing 24 hours (pending and executed, across all
 * of the owner's accounts, credits and debits summed by absolute amount) plus this request.
 * Both directions count because alternating credits and debits move as much value through the
 * control as one large adjustment, and all accounts of the owner count because splitting across
 * a customer's own accounts is the obvious workaround otherwise. Callers hold
 * {@link adjRepo.lockAggregate} so the check cannot be raced.
 */
async function needsDualApproval(
  client: pg.PoolClient,
  ownerId: string,
  currency: Currency,
  amountMinor: bigint,
  excludeId: string | null,
): Promise<{ dual: boolean; aggregateMinor: bigint }> {
  const others = await adjRepo.recentAggregateMinor(client, ownerId, currency, excludeId);
  return { dual: isLarge(currency, others + amountMinor), aggregateMinor: others + amountMinor };
}

async function loadAdjustment(client: pg.PoolClient, id: string): Promise<AdjustmentDto> {
  const row = await adjRepo.findAdjustment(id, client);
  if (!row) throw notFound();
  return presentAdjustment(row);
}

/** Owner checks shared by create and approve. Returns the account row. */
async function assertAccountActionable(
  client: pg.PoolClient,
  actor: Actor,
  accountId: string,
): Promise<accountsRepo.AccountWithOwnerRow> {
  const account = await accountsRepo.findAccountWithOwner(accountId, client);
  if (!account || account.type === 'internal' || account.owner_id === null || account.owner_role === null) {
    throw notFound('Account not found');
  }
  assertCanActOn(actor, { id: account.owner_id, role: account.owner_role });
  return account;
}

// ---------------------------------------------------------------------------------------------
// Maker
// ---------------------------------------------------------------------------------------------

export async function createAdjustment(
  req: Request,
  input: CreateAdjustmentInput,
): Promise<{ status: number; body: AdjustmentDto; replayed: boolean }> {
  const actor = actorOf(req);
  const key = idempotencyKeyOf(req);
  return withTransaction(async (client) => {
    const current = await lockActor(client, actor, 'adjustments:create');
    const fingerprint = {
      op: 'admin.adjustment.create',
      accountId: input.accountId,
      amount: input.amount.toString(),
      currency: input.currency,
      direction: input.direction,
      reason: input.reason,
    };
    return runIdempotent(client, current.id, key, fingerprint, async () => {
      const account = await assertAccountActionable(client, current, input.accountId);
      if (account.currency !== input.currency) throw unprocessable('Currency mismatch', 'CURRENCY_MISMATCH');
      if (account.status === 'closed') throw unprocessable('Account is closed', 'ACCOUNT_CLOSED');
      if (account.status === 'frozen' && input.direction === 'debit') {
        throw unprocessable('Account is frozen', 'ACCOUNT_FROZEN');
      }
      await adjRepo.lockAggregate(client, account.owner_id!, account.currency);
      const { dual, aggregateMinor } = await needsDualApproval(client, account.owner_id!, account.currency, input.amount, null);
      const requiredApprovals = dual ? 2 : 1;
      const id = await adjRepo.insertAdjustment(client, {
        accountId: account.id,
        currency: account.currency,
        amountMinor: input.amount,
        direction: input.direction,
        reason: input.reason,
        requiredApprovals,
        makerId: current.id,
        makerRole: current.role,
        ttlHours: ADJUSTMENT_TTL_HOURS,
      });
      await auditAdmin(
        req,
        {
          action: 'adjustment.create',
          targetType: 'adjustment',
          targetId: id,
          metadata: {
            accountId: account.id,
            ownerId: account.owner_id,
            amount: formatMinor(input.amount),
            currency: account.currency,
            direction: input.direction,
            requiredApprovals,
            aggregate24h: formatMinor(aggregateMinor),
          },
        },
        client,
      );
      return { status: 201, body: await loadAdjustment(client, id) };
    });
  });
}

/** The maker withdraws their own pending request. */
export async function cancelAdjustment(req: Request, id: string, note: string | undefined): Promise<AdjustmentDto> {
  const actor = actorOf(req);
  return withTransaction(async (client) => {
    const current = await lockActor(client, actor, 'adjustments:create');
    const r = await adjRepo.lockAdjustment(client, id);
    if (!r) throw notFound();
    if (r.maker_id !== current.id) throw forbidden('Only the maker can cancel an adjustment request');
    if (r.status !== 'pending') throw conflict(`Adjustment is ${r.status}`);
    if (r.effective_status === 'expired') throw unprocessable('Adjustment request has expired', 'ADJUSTMENT_EXPIRED');
    if (!(await adjRepo.finalizeAdjustment(client, r.id, 'cancelled', current.id, note ?? null, null))) {
      throw conflict('Adjustment was decided concurrently');
    }
    await auditAdmin(
      req,
      { action: 'adjustment.cancel', targetType: 'adjustment', targetId: r.id, metadata: { accountId: r.account_id } },
      client,
    );
    return loadAdjustment(client, r.id);
  });
}

// ---------------------------------------------------------------------------------------------
// Checker
// ---------------------------------------------------------------------------------------------

/** Checks common to approve and reject, run under the request row lock. */
function assertDecidable(r: adjRepo.AdjustmentRow, checker: Actor): void {
  if (r.maker_id === checker.id) throw forbidden('Makers cannot decide their own adjustment request');
  if (r.status !== 'pending') throw conflict(`Adjustment is ${r.status}`);
  if (r.effective_status === 'expired') throw unprocessable('Adjustment request has expired', 'ADJUSTMENT_EXPIRED');
}

export async function approveAdjustment(
  req: Request,
  id: string,
): Promise<{ status: number; body: AdjustmentDto; replayed: boolean }> {
  const actor = actorOf(req);
  const key = idempotencyKeyOf(req);
  return withTransaction(async (client) => {
    const checker = await lockActor(client, actor, 'adjustments:approve');
    return runIdempotent(client, checker.id, key, { op: 'admin.adjustment.approve', id }, async () => {
      const r = await adjRepo.lockAdjustment(client, id);
      if (!r) throw notFound();
      assertDecidable(r, checker);
      if (r.approver_ids.includes(checker.id)) throw conflict('You have already approved this adjustment');
      const account = await assertAccountActionable(client, checker, r.account_id);
      if (account.currency !== r.currency) throw unprocessable('Currency mismatch', 'CURRENCY_MISMATCH');

      // Re-evaluate the aggregate threshold now, under lock: requests filed or executed since
      // this one was created may have pushed the owner over the dual-approval threshold.
      await adjRepo.lockAggregate(client, account.owner_id!, r.currency);
      let requiredApprovals = r.required_approvals;
      let escalated = false;
      if (requiredApprovals < 2) {
        const { dual } = await needsDualApproval(client, account.owner_id!, r.currency, BigInt(r.amount_minor), r.id);
        if (dual) {
          if (!(await adjRepo.escalateToDualApproval(client, r.id))) throw conflict('Adjustment was decided concurrently');
          requiredApprovals = 2;
          escalated = true;
        }
      }

      await adjRepo.insertApproval(client, r.id, checker.id, checker.role);
      const approvals = await adjRepo.countApprovals(client, r.id);

      if (approvals < requiredApprovals) {
        await auditAdmin(
          req,
          {
            action: 'adjustment.approve',
            targetType: 'adjustment',
            targetId: r.id,
            metadata: { approvals, escalated, executed: false, requiredApprovals },
          },
          client,
        );
        return { status: 200, body: await loadAdjustment(client, r.id) };
      }

      const amountMinor = BigInt(r.amount_minor);
      const clearingId = await systemAccountId(client, clearingCodeFor(r.currency));
      const sign = r.direction === 'credit' ? 1n : -1n;
      const { transactionId } = await post(client, {
        kind: 'adjustment',
        description: r.direction === 'credit' ? 'Account adjustment (credit)' : 'Account adjustment (debit)',
        legs: [
          { accountId: r.account_id, amountMinor: sign * amountMinor },
          { accountId: clearingId, amountMinor: -sign * amountMinor },
        ],
        createdBy: checker.id,
        referenceType: 'admin_adjustment',
        referenceId: r.id,
      });
      if (!(await adjRepo.finalizeAdjustment(client, r.id, 'executed', checker.id, null, transactionId))) {
        throw conflict('Adjustment was decided concurrently');
      }
      await notify(
        account.owner_id!,
        'account_adjusted',
        { accountId: r.account_id, direction: r.direction, amount: formatMinor(amountMinor), currency: r.currency },
        'email',
        client,
      );
      await auditAdmin(
        req,
        {
          action: 'adjustment.execute',
          targetType: 'adjustment',
          targetId: r.id,
          metadata: {
            accountId: r.account_id,
            amount: formatMinor(amountMinor),
            approvals,
            approverIds: [...r.approver_ids, checker.id],
            currency: r.currency,
            direction: r.direction,
            makerId: r.maker_id,
            ledgerTransactionId: transactionId,
          },
        },
        client,
      );
      return { status: 200, body: await loadAdjustment(client, r.id) };
    });
  });
}

export async function rejectAdjustment(req: Request, id: string, note: string): Promise<AdjustmentDto> {
  const actor = actorOf(req);
  return withTransaction(async (client) => {
    const checker = await lockActor(client, actor, 'adjustments:approve');
    const r = await adjRepo.lockAdjustment(client, id);
    if (!r) throw notFound();
    assertDecidable(r, checker);
    await assertAccountActionable(client, checker, r.account_id);
    if (!(await adjRepo.finalizeAdjustment(client, r.id, 'rejected', checker.id, note, null))) {
      throw conflict('Adjustment was decided concurrently');
    }
    await notify(r.maker_id, 'adjustment_rejected', { adjustmentId: r.id }, 'inapp', client);
    await auditAdmin(
      req,
      {
        action: 'adjustment.reject',
        targetType: 'adjustment',
        targetId: r.id,
        metadata: { accountId: r.account_id, makerId: r.maker_id },
      },
      client,
    );
    return loadAdjustment(client, r.id);
  });
}

// ---------------------------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------------------------

export async function listAdjustments(
  req: Request,
  q: ApprovalsQuery,
): Promise<{ items: AdjustmentDto[]; nextCursor: string | null }> {
  const after = decodeCursor(q.cursor, timeIdCursor);
  const rows = await adjRepo.listAdjustments({
    status: q.status,
    accountId: q.accountId,
    after: after ? { ts: after[0], id: after[1] } : undefined,
    fetch: q.limit + 1,
  });
  const result = page(rows, q.limit, presentAdjustment, (r) => [r.cursor_ts, r.id]);
  await auditAdmin(req, {
    action: 'approvals.list',
    metadata: { status: q.status, accountId: q.accountId ?? null, resultCount: result.items.length },
  });
  return result;
}

export async function getAdjustment(req: Request, id: string): Promise<AdjustmentDto> {
  const row = await adjRepo.findAdjustment(id);
  if (!row) throw notFound();
  await auditAdmin(req, { action: 'adjustment.view', targetType: 'adjustment', targetId: row.id });
  return presentAdjustment(row);
}

// ---------------------------------------------------------------------------------------------
// Background expiry
// ---------------------------------------------------------------------------------------------

/**
 * Marks overdue pending requests as `expired`. Purely housekeeping: every decision path already
 * treats overdue requests as expired, so a delayed run never widens the approval window.
 */
export async function expireOverdueAdjustments(): Promise<number> {
  return withTransaction(
    async (client) => {
      const ids = await adjRepo.expireOverdue(client);
      if (ids.length > 0) {
        await audit(
          {
            actorId: null,
            actorRole: null,
            action: 'admin.adjustment.expire',
            targetType: 'adjustment',
            metadata: toJsonbOrder({ count: ids.length, adjustmentIds: ids }) as Record<string, unknown>,
          },
          client,
        );
      }
      return ids.length;
    },
    { isolation: 'READ COMMITTED' },
  );
}
