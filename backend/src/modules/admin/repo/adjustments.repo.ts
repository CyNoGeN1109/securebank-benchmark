import type { Role } from '../../../core/auth.js';
import { getPool, query, queryOne, type Queryable } from '../../../core/db.js';

/**
 * Persistence for maker-checker adjustment requests and their approvals.
 *
 * Status semantics: a row whose status is `pending` but whose `expires_at` has passed is
 * *effectively expired*. Reads expose that via the computed `effective_status` column and all
 * write paths re-check expiry under a row lock, so correctness never depends on the background
 * expiry job having run.
 */

export type AdjustmentStatus = 'pending' | 'executed' | 'rejected' | 'cancelled' | 'expired';
export type AdjustmentDirection = 'credit' | 'debit';

export interface AdjustmentRow {
  id: string;
  account_id: string;
  currency: 'USD' | 'EUR' | 'GBP';
  amount_minor: string;
  direction: AdjustmentDirection;
  reason: string;
  status: AdjustmentStatus;
  effective_status: AdjustmentStatus;
  required_approvals: number;
  maker_id: string;
  maker_role: Role;
  created_at: Date;
  expires_at: Date;
  decided_at: Date | null;
  decided_by: string | null;
  decision_note: string | null;
  ledger_transaction_id: string | null;
  approval_count: number;
  approver_ids: string[];
  cursor_ts: string;
}

const SELECT_ADJUSTMENT = `
  SELECT r.id, r.account_id, r.currency, r.amount_minor, r.direction, r.reason, r.status,
         CASE WHEN r.status = 'pending' AND r.expires_at <= now() THEN 'expired'::admin_adjustment_status
              ELSE r.status END AS effective_status,
         r.required_approvals, r.maker_id, r.maker_role, r.created_at, r.expires_at, r.decided_at,
         r.decided_by, r.decision_note, r.ledger_transaction_id,
         COALESCE(ap.n, 0)::int AS approval_count,
         COALESCE(ap.ids, ARRAY[]::uuid[])::text[] AS approver_ids,
         to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
    FROM admin_adjustment_requests r
    LEFT JOIN LATERAL (
      SELECT count(*) AS n, array_agg(approver_id ORDER BY approved_at, approver_id) AS ids
        FROM admin_adjustment_approvals WHERE request_id = r.id
    ) ap ON true`;

export interface NewAdjustment {
  accountId: string;
  currency: string;
  amountMinor: bigint;
  direction: AdjustmentDirection;
  reason: string;
  requiredApprovals: 1 | 2;
  makerId: string;
  makerRole: Role;
  ttlHours: number;
}

export async function insertAdjustment(client: Queryable, a: NewAdjustment): Promise<string> {
  const row = await queryOne<{ id: string }>(
    `INSERT INTO admin_adjustment_requests
       (account_id, currency, amount_minor, direction, reason, required_approvals, maker_id, maker_role, expires_at)
     VALUES ($1, $2, $3, $4::admin_adjustment_direction, $5, $6, $7, $8::user_role,
             now() + make_interval(hours => $9))
     RETURNING id`,
    [a.accountId, a.currency, a.amountMinor.toString(), a.direction, a.reason, a.requiredApprovals, a.makerId,
      a.makerRole, a.ttlHours],
    client,
  );
  return row!.id;
}

export async function findAdjustment(id: string, client: Queryable = getPool()): Promise<AdjustmentRow | undefined> {
  return queryOne<AdjustmentRow>(`${SELECT_ADJUSTMENT} WHERE r.id = $1`, [id], client);
}

/**
 * Lock the request row for the rest of the transaction. All approval/rejection/cancellation
 * paths start with this, which serialises concurrent checkers on the same request.
 */
export async function lockAdjustment(client: Queryable, id: string): Promise<AdjustmentRow | undefined> {
  const locked = await queryOne<{ id: string }>(
    'SELECT id FROM admin_adjustment_requests WHERE id = $1 FOR UPDATE',
    [id],
    client,
  );
  if (!locked) return undefined;
  return findAdjustment(id, client);
}

export interface AdjustmentListFilter {
  status: AdjustmentStatus;
  accountId?: string | undefined;
  after?: { ts: string; id: string } | undefined;
  fetch: number;
}

/**
 * List requests by *effective* status (so `pending` excludes requests past their expiry and
 * `expired` includes them), newest first, keyset-paginated on (created_at, id).
 */
export async function listAdjustments(f: AdjustmentListFilter): Promise<AdjustmentRow[]> {
  return query<AdjustmentRow>(
    `SELECT * FROM (${SELECT_ADJUSTMENT}) x
      WHERE x.effective_status = $1::admin_adjustment_status
        AND ($2::uuid IS NULL OR x.account_id = $2::uuid)
        AND ($3::timestamptz IS NULL OR (x.created_at, x.id) < ($3::timestamptz, $4::uuid))
      ORDER BY x.created_at DESC, x.id DESC
      LIMIT $5`,
    [f.status, f.accountId ?? null, f.after?.ts ?? null, f.after?.id ?? null, f.fetch],
  );
}

export async function insertApproval(client: Queryable, requestId: string, approverId: string, role: Role): Promise<void> {
  await query(
    `INSERT INTO admin_adjustment_approvals (request_id, approver_id, approver_role) VALUES ($1, $2, $3::user_role)`,
    [requestId, approverId, role],
    client,
  );
}

export async function countApprovals(client: Queryable, requestId: string): Promise<number> {
  const row = await queryOne<{ n: string }>(
    'SELECT count(*)::bigint AS n FROM admin_adjustment_approvals WHERE request_id = $1',
    [requestId],
    client,
  );
  return Number(row?.n ?? 0);
}

/** Final transition out of `pending`. Compare-and-set on status; returns false if it lost a race. */
export async function finalizeAdjustment(
  client: Queryable,
  id: string,
  to: Exclude<AdjustmentStatus, 'pending'>,
  decidedBy: string | null,
  note: string | null,
  ledgerTransactionId: string | null,
): Promise<boolean> {
  const rows = await query<{ id: string }>(
    `UPDATE admin_adjustment_requests
        SET status = $2::admin_adjustment_status, decided_at = now(), decided_by = $3, decision_note = $4,
            ledger_transaction_id = $5
      WHERE id = $1 AND status = 'pending'
      RETURNING id`,
    [id, to, decidedBy, note, ledgerTransactionId],
    client,
  );
  return rows.length === 1;
}

/** Mark every overdue pending request as expired. Returns the affected ids (bounded). */
export async function expireOverdue(client: Queryable, max = 500): Promise<string[]> {
  const rows = await query<{ id: string }>(
    `UPDATE admin_adjustment_requests
        SET status = 'expired', decided_at = now()
      WHERE id IN (
        SELECT id FROM admin_adjustment_requests
         WHERE status = 'pending' AND expires_at <= now()
         ORDER BY expires_at
         LIMIT $1
         FOR UPDATE SKIP LOCKED)
      RETURNING id`,
    [max],
    client,
  );
  return rows.map((r) => r.id);
}

// ---------------------------------------------------------------------------------------------
// Anti-splitting aggregate
// ---------------------------------------------------------------------------------------------

/**
 * Serialise every adjustment decision that feeds the same aggregate (one owner, one currency)
 * for the rest of the transaction, so two concurrent small requests cannot both see an
 * aggregate below the threshold.
 */
export async function lockAggregate(client: Queryable, ownerId: string, currency: string): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('admin_adjustments:' || $1::text || ':' || $2::text, 0))`, [
    ownerId,
    currency,
  ]);
}

/**
 * Sum (minor units, both directions) of the owner's adjustments in `currency` that are still
 * live (pending and not expired) or were executed in the trailing 24 hours, across all of the
 * owner's accounts, excluding `excludeId`.
 */
export async function recentAggregateMinor(
  client: Queryable,
  ownerId: string,
  currency: string,
  excludeId: string | null,
): Promise<bigint> {
  const row = await queryOne<{ total: string }>(
    `SELECT COALESCE(sum(r.amount_minor), 0)::text AS total
       FROM admin_adjustment_requests r
       JOIN accounts a ON a.id = r.account_id
      WHERE a.owner_id = $1
        AND r.currency = $2
        AND ($3::uuid IS NULL OR r.id <> $3::uuid)
        AND ((r.status = 'pending' AND r.expires_at > now())
             OR (r.status = 'executed' AND r.decided_at > now() - interval '24 hours'))`,
    [ownerId, currency, excludeId],
    client,
  );
  return BigInt(row?.total ?? '0');
}

/** Raise a pending request to dual approval (the database refuses any other change of terms). */
export async function escalateToDualApproval(client: Queryable, id: string): Promise<boolean> {
  const rows = await query<{ id: string }>(
    `UPDATE admin_adjustment_requests SET required_approvals = 2
      WHERE id = $1 AND status = 'pending' AND required_approvals < 2
      RETURNING id`,
    [id],
    client,
  );
  return rows.length === 1;
}
