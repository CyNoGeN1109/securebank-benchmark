/**
 * Persistence for transfers and their status history.
 *
 * Status changes go through `transitionStatus`, which is a compare-and-set on the expected
 * current status. Combined with the DB guard trigger, this guarantees that concurrent actors
 * (customer cancel vs. submitter job vs. webhook) cannot both win.
 */
import { query, queryOne, type Queryable } from '../../../core/db.js';
import type { Cursor } from '../cursor.js';
import type { TransferKind } from '../constants.js';
import type { TransferStatus } from '../stateMachine.js';
import type { TransferRow, TransferViewRow } from '../types.js';

const COLUMNS = `t.id, t.owner_id, t.kind, t.status, t.from_account_id, t.to_account_id, t.recipient_user_id,
  t.payee_id, t.amount_minor, t.fee_minor, t.currency, t.memo, t.ledger_tx_id, t.reversal_tx_id,
  t.network_reference, t.return_code, t.failure_reason, t.scheduled_transfer_id, t.scheduled_occurrence,
  t.created_at, t.updated_at, t.submitted_at, t.settled_at, t.returned_at, t.cancelled_at, t.failed_at, t.version`;

/** Display joins. Only columns of rows the owner is entitled to see are selected. */
const VIEW_SELECT = `SELECT ${COLUMNS},
    p.name AS payee_name, p.account_number_last4 AS payee_last4,
    ta.account_number AS to_account_number,
    ru.full_name AS recipient_full_name
  FROM transfers t
  LEFT JOIN payees p ON p.id = t.payee_id AND p.owner_id = t.owner_id
  LEFT JOIN accounts ta ON ta.id = t.to_account_id
  LEFT JOIN users ru ON ru.id = t.recipient_user_id`;

export interface InsertTransfer {
  ownerId: string;
  kind: TransferKind;
  fromAccountId: string;
  toAccountId: string | null;
  recipientUserId: string | null;
  payeeId: string | null;
  amountMinor: bigint;
  feeMinor: bigint;
  currency: string;
  memo: string | null;
  scheduledTransferId: string | null;
  scheduledOccurrence: Date | null;
}

export async function insertTransfer(client: Queryable, t: InsertTransfer): Promise<TransferRow> {
  const row = await queryOne<TransferRow>(
    `INSERT INTO transfers AS t (owner_id, kind, status, from_account_id, to_account_id, recipient_user_id, payee_id,
                           amount_minor, fee_minor, currency, memo, scheduled_transfer_id, scheduled_occurrence)
     VALUES ($1, $2, 'pending', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     RETURNING ${COLUMNS}`,
    [
      t.ownerId, t.kind, t.fromAccountId, t.toAccountId, t.recipientUserId, t.payeeId,
      t.amountMinor.toString(), t.feeMinor.toString(), t.currency, t.memo,
      t.scheduledTransferId, t.scheduledOccurrence,
    ],
    client,
  );
  return row!;
}

/** Attach the ledger transaction that moved the funds. Only allowed once (DB-enforced). */
export async function setLedgerTx(client: Queryable, transferId: string, ledgerTxId: string): Promise<void> {
  await query(`UPDATE transfers SET ledger_tx_id = $2 WHERE id = $1 AND ledger_tx_id IS NULL`, [transferId, ledgerTxId], client);
}

export interface TransitionFields {
  networkReference?: string;
  reversalTxId?: string;
  returnCode?: string;
  failureReason?: string;
}

/**
 * Compare-and-set status change. Returns the updated row, or undefined when the transfer was
 * not in `expected` (someone else moved it first).
 */
export async function transitionStatus(
  client: Queryable,
  transferId: string,
  expected: TransferStatus,
  next: TransferStatus,
  fields: TransitionFields = {},
): Promise<TransferRow | undefined> {
  return queryOne<TransferRow>(
    `UPDATE transfers AS t SET
        status = $3,
        network_reference = COALESCE($4, t.network_reference),
        reversal_tx_id = COALESCE($5, t.reversal_tx_id),
        return_code = COALESCE($6, t.return_code),
        failure_reason = COALESCE($7, t.failure_reason),
        submitted_at = CASE WHEN $3 = 'submitted' THEN now() ELSE t.submitted_at END,
        settled_at   = CASE WHEN $3 = 'settled'   THEN now() ELSE t.settled_at END,
        returned_at  = CASE WHEN $3 = 'returned'  THEN now() ELSE t.returned_at END,
        cancelled_at = CASE WHEN $3 = 'cancelled' THEN now() ELSE t.cancelled_at END,
        failed_at    = CASE WHEN $3 = 'failed'    THEN now() ELSE t.failed_at END
      WHERE t.id = $1 AND t.status = $2
      RETURNING ${COLUMNS}`,
    [
      transferId, expected, next,
      fields.networkReference ?? null, fields.reversalTxId ?? null, fields.returnCode ?? null,
      fields.failureReason ?? null,
    ],
    client,
  );
}

export async function insertTransferEvent(
  client: Queryable,
  ev: {
    transferId: string;
    from: TransferStatus | null;
    to: TransferStatus;
    actorType: 'customer' | 'system' | 'network';
    actorId: string | null;
    reason?: string | null;
  },
): Promise<void> {
  await query(
    `INSERT INTO transfer_events (transfer_id, from_status, to_status, actor_type, actor_id, reason)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [ev.transferId, ev.from, ev.to, ev.actorType, ev.actorId, ev.reason?.slice(0, 200) ?? null],
    client,
  );
}

export interface TransferEventRow {
  from_status: TransferStatus | null;
  to_status: TransferStatus;
  actor_type: string;
  reason: string | null;
  created_at: Date;
}

export async function listTransferEvents(client: Queryable, transferId: string): Promise<TransferEventRow[]> {
  return query<TransferEventRow>(
    `SELECT from_status, to_status, actor_type, reason, created_at
       FROM transfer_events WHERE transfer_id = $1 ORDER BY id ASC`,
    [transferId],
    client,
  );
}

/** Owner-scoped single transfer with display joins. */
export async function findOwnedTransferView(
  client: Queryable,
  transferId: string,
  ownerId: string,
): Promise<TransferViewRow | undefined> {
  return queryOne<TransferViewRow>(`${VIEW_SELECT} WHERE t.id = $1 AND t.owner_id = $2`, [transferId, ownerId], client);
}

/** Owner-scoped locked fetch for state changes initiated by the customer. */
export async function findOwnedTransferForUpdate(
  client: Queryable,
  transferId: string,
  ownerId: string,
): Promise<TransferRow | undefined> {
  return queryOne<TransferRow>(
    `SELECT ${COLUMNS} FROM transfers t WHERE t.id = $1 AND t.owner_id = $2 FOR UPDATE`,
    [transferId, ownerId],
    client,
  );
}

/** System-side locked fetch (webhooks, jobs). Never used with customer-controlled ids alone. */
export async function findTransferForUpdate(client: Queryable, transferId: string): Promise<TransferRow | undefined> {
  return queryOne<TransferRow>(`SELECT ${COLUMNS} FROM transfers t WHERE t.id = $1 FOR UPDATE`, [transferId], client);
}

export interface ListFilter {
  ownerId: string;
  status?: TransferStatus;
  kind?: TransferKind;
  accountId?: string;
  limit: number;
  cursor: Cursor | null;
}

export async function listOwnedTransfers(client: Queryable, f: ListFilter): Promise<TransferViewRow[]> {
  return query<TransferViewRow>(
    `${VIEW_SELECT}
      WHERE t.owner_id = $1
        AND ($2::text IS NULL OR t.status = $2)
        AND ($3::text IS NULL OR t.kind = $3)
        AND ($4::uuid IS NULL OR t.from_account_id = $4 OR (t.kind = 'internal' AND t.to_account_id = $4))
        AND ($5::timestamptz IS NULL OR (t.created_at, t.id) < ($5::timestamptz, $6::uuid))
      ORDER BY t.created_at DESC, t.id DESC
      LIMIT $7`,
    [f.ownerId, f.status ?? null, f.kind ?? null, f.accountId ?? null, f.cursor?.createdAt ?? null,
      f.cursor?.id ?? null, f.limit + 1],
    client,
  );
}

/**
 * Sum of outbound (p2p + external) amounts counted toward velocity limits since `since`.
 * Cancelled and failed transfers never moved money and are excluded; returned transfers are
 * still counted (conservative: a return does not restore limit headroom).
 */
export async function sumOutboundSince(
  client: Queryable,
  ownerId: string,
  currency: string,
  since: Date,
): Promise<bigint> {
  const r = await queryOne<{ total: string }>(
    `SELECT COALESCE(SUM(amount_minor), 0)::text AS total
       FROM transfers
      WHERE owner_id = $1 AND currency = $2
        AND kind IN ('p2p', 'external')
        AND status NOT IN ('cancelled', 'failed')
        AND created_at >= $3`,
    [ownerId, currency, since],
    client,
  );
  return BigInt(r?.total ?? '0');
}

/** Cumulative amount sent to a payee since a point in time (cooling-off enforcement). */
export async function sumToPayeeSince(client: Queryable, ownerId: string, payeeId: string, since: Date): Promise<bigint> {
  const r = await queryOne<{ total: string }>(
    `SELECT COALESCE(SUM(amount_minor), 0)::text AS total
       FROM transfers
      WHERE owner_id = $1 AND payee_id = $2
        AND status NOT IN ('cancelled', 'failed')
        AND created_at >= $3`,
    [ownerId, payeeId, since],
    client,
  );
  return BigInt(r?.total ?? '0');
}

/**
 * Claim pending external transfers older than the hold period for submission. Rows locked
 * by a concurrent cancel (or another submitter instance) are skipped.
 */
export async function claimSubmittable(client: Queryable, holdSeconds: number, limit: number): Promise<TransferRow[]> {
  return query<TransferRow>(
    `SELECT ${COLUMNS} FROM transfers t
      WHERE t.status = 'pending' AND t.kind = 'external'
        AND t.created_at <= now() - make_interval(secs => $1)
      ORDER BY t.created_at ASC
      LIMIT $2
      FOR UPDATE SKIP LOCKED`,
    [holdSeconds, limit],
    client,
  );
}
