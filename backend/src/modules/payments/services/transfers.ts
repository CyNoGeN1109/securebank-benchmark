/**
 * Customer-facing transfer operations: create (internal / P2P / external), list, get, cancel.
 *
 * All money-moving operations run in a SERIALIZABLE transaction (withPaymentsTransaction, which
 * retries serialization failures with jittered backoff) and inside runIdempotent, so a retried request with the
 * same Idempotency-Key replays the original response and a reused key with a different body
 * is rejected with 409. If the business operation fails, the whole transaction - including
 * the idempotency reservation - rolls back and the client may retry with the same key.
 */
import { AppError, conflict, notFound } from '../../../core/errors.js';
import { getPool } from '../../../core/db.js';
import { withPaymentsTransaction } from '../txn.js';
import { runIdempotent, type IdempotentResult } from '../../../core/idempotency.js';
import { reverse } from '../../../core/ledger.js';
import type { Currency } from '../../../core/money.js';
import { AUDIT, PAYEE_COOLING_OFF_HOURS, TEMPLATES, type TransferKind } from '../constants.js';
import { decodeCursor, paginate } from '../cursor.js';
import { transferDto, type TransferDto } from '../dto.js';
import { auditActor, auditDetached, money, notifyUser } from '../events.js';
import {
  findOwnedTransferForUpdate,
  findOwnedTransferView,
  insertTransferEvent,
  listOwnedTransfers,
  listTransferEvents,
  transitionStatus,
} from '../repo/transfersRepo.js';
import { lockCustomerForPayments } from '../repo/accountsRepo.js';
import { assertTransition, isCancellable } from '../stateMachine.js';
import type {
  ExternalTransferInput,
  InternalTransferInput,
  ListTransfersQuery,
  P2pTransferInput,
} from '../schemas.js';
import type { Actor, TransferInstruction } from '../types.js';
import { executeTransfer } from './executor.js';
import { assertStepUp, limitsSummary, LimitExceededError, type LimitsSummary } from './limits.js';
import { recordLookupMiss, recipientUnavailable, releaseLookup, reserveLookup, resolveRecipient } from './recipients.js';

/** Error codes worth an audit record when a transfer attempt is rejected. */
const AUDITED_REJECTIONS = new Set([
  'LIMIT_EXCEEDED',
  'INSUFFICIENT_FUNDS',
  'ACCOUNT_FROZEN',
  'ACCOUNT_CLOSED',
  'CURRENCY_MISMATCH',
  'RECIPIENT_UNAVAILABLE',
  'STEP_UP_REQUIRED',
  'NOT_FOUND',
]);

async function auditRejection(actor: Actor, kind: TransferKind, err: unknown, amountMinor: bigint): Promise<void> {
  if (!(err instanceof AppError) || !AUDITED_REJECTIONS.has(err.code)) return;
  await auditDetached(actor, {
    action: err instanceof LimitExceededError ? AUDIT.limitExceeded : AUDIT.transferRejected,
    targetType: 'transfer',
    metadata: {
      kind,
      code: err.code,
      amountMinor: amountMinor.toString(),
      limit: err instanceof LimitExceededError ? err.limit : undefined,
    },
  });
}

/** Wrap a transfer execution with idempotency and rejection auditing. */
async function runTransfer(
  actor: Actor,
  idempotencyKey: string,
  fingerprint: Record<string, unknown>,
  instr: () => Promise<TransferInstruction> | TransferInstruction,
  kind: TransferKind,
  amountMinor: bigint,
): Promise<IdempotentResult<TransferDto>> {
  try {
    return await withPaymentsTransaction((client) =>
      runIdempotent<TransferDto>(client, actor.userId, idempotencyKey, fingerprint, async () => {
        const t = await executeTransfer(client, actor, await instr());
        const view = await findOwnedTransferView(client, t.id, actor.userId);
        return { status: 201, body: transferDto(view!) };
      }),
    );
  } catch (err) {
    await auditRejection(actor, kind, err, amountMinor);
    throw err;
  }
}

export async function createInternalTransfer(
  actor: Actor,
  idempotencyKey: string,
  input: InternalTransferInput,
): Promise<IdempotentResult<TransferDto>> {
  const fingerprint = { op: 'transfer.internal', ...input, memo: input.memo ?? null };
  return runTransfer(
    actor,
    idempotencyKey,
    fingerprint,
    () => ({
      kind: 'internal',
      fromAccountId: input.fromAccountId.toLowerCase(),
      toAccountId: input.toAccountId.toLowerCase(),
      recipientUserId: null,
      payeeId: null,
      amountMinor: input.amount,
      currency: input.currency,
      memo: input.memo ?? null,
    }),
    'internal',
    input.amount,
  );
}

export async function createP2pTransfer(
  actor: Actor,
  idempotencyKey: string,
  input: P2pTransferInput,
): Promise<IdempotentResult<TransferDto>> {
  const fingerprint = {
    op: 'transfer.p2p',
    ...input,
    recipientEmail: input.recipientEmail ?? null,
    recipientAccountNumber: input.recipientAccountNumber ?? null,
    memo: input.memo ?? null,
  };
  // Recipient-independent checks run BEFORE the lookup so their outcome cannot depend on
  // whether the recipient exists (the executor re-checks them inside the transaction).
  try {
    assertStepUp(actor, 'p2p', input.amount, input.currency);
  } catch (err) {
    await auditRejection(actor, 'p2p', err, input.amount);
    throw err;
  }
  // Reserve a unit of the lookup budget; it is only given back if the transfer completes, so
  // "known recipient + some other rejection" is budgeted exactly like "unknown recipient".
  await reserveLookup(actor);
  // Resolve the recipient on the pool (read-only) so a miss can be recorded independently of
  // the money transaction. The executor re-validates the destination inside the transaction.
  const recipient = await resolveRecipient(
    getPool(),
    actor.userId,
    { email: input.recipientEmail, accountNumber: input.recipientAccountNumber },
    input.currency,
  );
  if (!recipient) {
    await recordLookupMiss(actor, input.recipientEmail ?? input.recipientAccountNumber ?? '');
    const err = recipientUnavailable();
    await auditRejection(actor, 'p2p', err, input.amount);
    throw err;
  }
  const result = await runTransfer(
    actor,
    idempotencyKey,
    fingerprint,
    () => ({
      kind: 'p2p',
      fromAccountId: input.fromAccountId.toLowerCase(),
      toAccountId: recipient.account_id,
      recipientUserId: recipient.owner_id,
      payeeId: null,
      amountMinor: input.amount,
      currency: input.currency,
      memo: input.memo ?? null,
    }),
    'p2p',
    input.amount,
  );
  await releaseLookup(actor);
  return result;
}

export async function createExternalTransfer(
  actor: Actor,
  idempotencyKey: string,
  input: ExternalTransferInput,
): Promise<IdempotentResult<TransferDto>> {
  const fingerprint = { op: 'transfer.external', ...input, memo: input.memo ?? null };
  return runTransfer(
    actor,
    idempotencyKey,
    fingerprint,
    () => ({
      kind: 'external',
      fromAccountId: input.fromAccountId.toLowerCase(),
      toAccountId: null,
      recipientUserId: null,
      payeeId: input.payeeId.toLowerCase(),
      amountMinor: input.amount,
      currency: input.currency,
      memo: input.memo ?? null,
    }),
    'external',
    input.amount,
  );
}

export async function listTransfers(
  actor: Actor,
  q: ListTransfersQuery,
): Promise<{ items: TransferDto[]; nextCursor: string | null }> {
  const cursor = decodeCursor(q.cursor);
  const rows = await listOwnedTransfers(getPool(), {
    ownerId: actor.userId,
    status: q.status,
    kind: q.kind,
    accountId: q.accountId?.toLowerCase(),
    limit: q.limit,
    cursor,
  });
  const { page, nextCursor } = paginate(rows, q.limit);
  return { items: page.map((r) => transferDto(r)), nextCursor };
}

export async function getTransfer(actor: Actor, transferId: string): Promise<TransferDto> {
  const pool = getPool();
  const row = await findOwnedTransferView(pool, transferId, actor.userId);
  if (!row) throw notFound('Transfer not found');
  const events = await listTransferEvents(pool, row.id);
  return transferDto(row, events);
}

/**
 * Cancel a pending external transfer before it is submitted to the network. The original
 * ledger transaction (principal + fee) is reversed in full.
 */
export async function cancelTransfer(
  actor: Actor,
  idempotencyKey: string,
  transferId: string,
  reason: string | null,
): Promise<IdempotentResult<TransferDto>> {
  return withPaymentsTransaction((client) =>
    runIdempotent<TransferDto>(client, actor.userId, idempotencyKey, { op: 'transfer.cancel', transferId, reason }, async () => {
      await lockCustomerForPayments(client, actor.userId);
      const t = await findOwnedTransferForUpdate(client, transferId, actor.userId);
      if (!t) throw notFound('Transfer not found');
      if (!isCancellable(t.kind, t.status)) throw conflict('Transfer can no longer be cancelled');
      assertTransition(t.kind, t.status, 'cancelled');
      if (!t.ledger_tx_id) throw new Error(`transfer ${t.id} has no ledger transaction`);

      const { transactionId: reversalTxId } = await reverse(
        client,
        t.ledger_tx_id,
        actor.userId,
        'Transfer cancelled by customer',
      );
      const updated = await transitionStatus(client, t.id, 'pending', 'cancelled', {
        reversalTxId,
        failureReason: reason ?? undefined,
      });
      if (!updated) throw conflict('Transfer can no longer be cancelled');
      await insertTransferEvent(client, {
        transferId: t.id,
        from: 'pending',
        to: 'cancelled',
        actorType: 'customer',
        actorId: actor.userId,
        reason,
      });
      await auditActor(client, actor, {
        action: AUDIT.transferCancelled,
        targetType: 'transfer',
        targetId: t.id,
        metadata: { reversalTxId, amountMinor: t.amount_minor, feeMinor: t.fee_minor, currency: t.currency },
      });
      await notifyUser(client, actor.userId, TEMPLATES.transferCancelled, {
        transferId: t.id,
        ...money(BigInt(t.amount_minor) + BigInt(t.fee_minor), t.currency),
      });
      const view = await findOwnedTransferView(client, t.id, actor.userId);
      return { status: 200, body: transferDto(view!, await listTransferEvents(client, t.id)) };
    }),
  );
}

export async function getLimits(actor: Actor, currency: Currency): Promise<LimitsSummary> {
  return limitsSummary(getPool(), actor.userId, currency, PAYEE_COOLING_OFF_HOURS);
}
