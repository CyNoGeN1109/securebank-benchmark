/**
 * Persistence for scheduled transfers.
 */
import { query, queryOne, type Queryable } from '../../../core/db.js';
import type { Cursor } from '../cursor.js';
import type { TransferKind } from '../constants.js';
import type { ScheduleFrequency, ScheduleStatus, ScheduledTransferRow, ScheduledTransferViewRow } from '../types.js';

const COLUMNS = `s.id, s.owner_id, s.kind, s.from_account_id, s.to_account_id, s.recipient_user_id, s.payee_id,
  s.amount_minor, s.currency, s.memo, s.frequency, s.anchor_day, to_char(s.start_date, 'YYYY-MM-DD') AS start_date,
  to_char(s.end_date, 'YYYY-MM-DD') AS end_date, s.max_occurrences, s.occurrences_run, s.next_run_at, s.status,
  s.consecutive_failures, s.last_run_at, s.last_transfer_id, s.last_error_code, s.created_at, s.updated_at,
  s.cancelled_at`;

const VIEW_SELECT = `SELECT ${COLUMNS},
    p.name AS payee_name, p.account_number_last4 AS payee_last4,
    ta.account_number AS to_account_number,
    ru.full_name AS recipient_full_name
  FROM scheduled_transfers s
  LEFT JOIN payees p ON p.id = s.payee_id AND p.owner_id = s.owner_id
  LEFT JOIN accounts ta ON ta.id = s.to_account_id
  LEFT JOIN users ru ON ru.id = s.recipient_user_id`;

export interface InsertSchedule {
  ownerId: string;
  kind: TransferKind;
  fromAccountId: string;
  toAccountId: string | null;
  recipientUserId: string | null;
  payeeId: string | null;
  amountMinor: bigint;
  currency: string;
  memo: string | null;
  frequency: ScheduleFrequency;
  anchorDay: number;
  startDate: string;
  endDate: string | null;
  maxOccurrences: number | null;
  nextRunAt: Date;
}

export async function insertSchedule(client: Queryable, s: InsertSchedule): Promise<ScheduledTransferRow> {
  const row = await queryOne<ScheduledTransferRow>(
    `INSERT INTO scheduled_transfers AS s (owner_id, kind, from_account_id, to_account_id, recipient_user_id, payee_id,
        amount_minor, currency, memo, frequency, anchor_day, start_date, end_date, max_occurrences, next_run_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::date, $13::date, $14, $15)
     RETURNING ${COLUMNS}`,
    [
      s.ownerId, s.kind, s.fromAccountId, s.toAccountId, s.recipientUserId, s.payeeId, s.amountMinor.toString(),
      s.currency, s.memo, s.frequency, s.anchorDay, s.startDate, s.endDate, s.maxOccurrences, s.nextRunAt,
    ],
    client,
  );
  return row!;
}

export async function countLiveSchedules(client: Queryable, ownerId: string): Promise<number> {
  const r = await queryOne<{ n: string }>(
    `SELECT count(*)::text AS n FROM scheduled_transfers WHERE owner_id = $1 AND status IN ('active', 'paused')`,
    [ownerId],
    client,
  );
  return Number(r?.n ?? '0');
}

export async function findOwnedScheduleView(
  client: Queryable,
  id: string,
  ownerId: string,
): Promise<ScheduledTransferViewRow | undefined> {
  return queryOne<ScheduledTransferViewRow>(`${VIEW_SELECT} WHERE s.id = $1 AND s.owner_id = $2`, [id, ownerId], client);
}

export async function findOwnedScheduleForUpdate(
  client: Queryable,
  id: string,
  ownerId: string,
): Promise<ScheduledTransferRow | undefined> {
  return queryOne<ScheduledTransferRow>(
    `SELECT ${COLUMNS} FROM scheduled_transfers s WHERE s.id = $1 AND s.owner_id = $2 FOR UPDATE`,
    [id, ownerId],
    client,
  );
}

export async function listOwnedSchedules(
  client: Queryable,
  ownerId: string,
  status: ScheduleStatus | undefined,
  limit: number,
  cursor: Cursor | null,
): Promise<ScheduledTransferViewRow[]> {
  return query<ScheduledTransferViewRow>(
    `${VIEW_SELECT}
      WHERE s.owner_id = $1
        AND ($2::text IS NULL OR s.status = $2)
        AND ($3::timestamptz IS NULL OR (s.created_at, s.id) < ($3::timestamptz, $4::uuid))
      ORDER BY s.created_at DESC, s.id DESC
      LIMIT $5`,
    [ownerId, status ?? null, cursor?.createdAt ?? null, cursor?.id ?? null, limit + 1],
    client,
  );
}

/**
 * Claim exactly one due schedule, locking it so concurrent scheduler instances skip it.
 * Re-reads all columns so execution uses the committed, current definition.
 */
export async function claimNextDue(client: Queryable, now: Date): Promise<ScheduledTransferRow | undefined> {
  return queryOne<ScheduledTransferRow>(
    `SELECT ${COLUMNS} FROM scheduled_transfers s
      WHERE s.status = 'active' AND s.next_run_at <= $1
      ORDER BY s.next_run_at ASC, s.id ASC
      LIMIT 1
      FOR UPDATE SKIP LOCKED`,
    [now],
    client,
  );
}

/** Lock a specific schedule by id (system side, after a failed attempt). */
export async function lockScheduleById(client: Queryable, id: string): Promise<ScheduledTransferRow | undefined> {
  return queryOne<ScheduledTransferRow>(
    `SELECT ${COLUMNS} FROM scheduled_transfers s WHERE s.id = $1 FOR UPDATE`,
    [id],
    client,
  );
}

export interface ScheduleProgress {
  id: string;
  status: ScheduleStatus;
  nextRunAt: Date | null;
  occurrencesRun: number;
  consecutiveFailures: number;
  lastTransferId: string | null;
  lastErrorCode: string | null;
}

/** Record the outcome of an occurrence and advance the schedule. */
export async function recordProgress(client: Queryable, p: ScheduleProgress): Promise<void> {
  await query(
    `UPDATE scheduled_transfers SET
        status = $2, next_run_at = $3, occurrences_run = $4, consecutive_failures = $5,
        last_transfer_id = COALESCE($6, last_transfer_id), last_error_code = $7,
        last_run_at = now(), updated_at = now()
      WHERE id = $1`,
    [p.id, p.status, p.nextRunAt, p.occurrencesRun, p.consecutiveFailures, p.lastTransferId, p.lastErrorCode],
    client,
  );
}

export async function setScheduleStatus(
  client: Queryable,
  id: string,
  ownerId: string,
  status: ScheduleStatus,
  nextRunAt: Date | null,
): Promise<void> {
  await query(
    `UPDATE scheduled_transfers SET status = $3, next_run_at = $4, updated_at = now(),
        cancelled_at = CASE WHEN $3 = 'cancelled' THEN now() ELSE cancelled_at END
      WHERE id = $1 AND owner_id = $2`,
    [id, ownerId, status, nextRunAt],
    client,
  );
}

/** Cancel every live schedule that depends on a payee (payee deleted). Returns affected ids. */
export async function cancelSchedulesForPayee(client: Queryable, payeeId: string, ownerId: string): Promise<string[]> {
  const rows = await query<{ id: string }>(
    `UPDATE scheduled_transfers SET status = 'cancelled', next_run_at = NULL, cancelled_at = now(), updated_at = now()
      WHERE payee_id = $1 AND owner_id = $2 AND status IN ('active', 'paused')
      RETURNING id`,
    [payeeId, ownerId],
    client,
  );
  return rows.map((r) => r.id);
}
