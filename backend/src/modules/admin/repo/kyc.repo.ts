import type { Role } from '../../../core/auth.js';
import { query, queryOne, type Queryable } from '../../../core/db.js';

/**
 * Access to `kyc_profiles`, which is owned by the kyc module (migration 45x). The admin module
 * is explicitly allowed to read it for the review queue and to record review decisions. Only
 * the documented columns are referenced: user_id, status, submitted_at, reviewed_by,
 * reviewed_at, review_note (internal), customer_message (customer-facing, migration 455). Sensitive KYC payload columns (tax id, DOB, address) are never read
 * here.
 */

export type KycStatus = 'not_started' | 'submitted' | 'approved' | 'rejected';

export interface KycQueueRow {
  user_id: string;
  status: KycStatus;
  submitted_at: Date | null;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  review_note: string | null;
  customer_message: string | null;
  email: string;
  full_name: string;
  role: Role;
  user_status: string;
  cursor_ts: string;
}

/** Queue sort key: oldest submission first (FIFO review), user id as tiebreaker. */
const SORT_TS = `COALESCE(k.submitted_at, 'epoch'::timestamptz)`;

export async function listKycQueue(f: {
  status: KycStatus;
  after?: { ts: string; id: string } | undefined;
  fetch: number;
}): Promise<KycQueueRow[]> {
  return query<KycQueueRow>(
    `SELECT k.user_id, k.status, k.submitted_at, k.reviewed_by, k.reviewed_at, k.review_note, k.customer_message,
            u.email, u.full_name, u.role, u.status AS user_status,
            to_char(${SORT_TS} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
       FROM kyc_profiles k JOIN users u ON u.id = k.user_id
      WHERE k.status = $1
        AND ($2::timestamptz IS NULL OR (${SORT_TS}, k.user_id) > ($2::timestamptz, $3::uuid))
      ORDER BY ${SORT_TS} ASC, k.user_id ASC
      LIMIT $4`,
    [f.status, f.after?.ts ?? null, f.after?.id ?? null, f.fetch],
  );
}

export interface KycProfileForDecision {
  user_id: string;
  status: KycStatus;
  submitted_at: Date | null;
  role: Role;
  user_status: string;
}

/** Lock a KYC profile row for a decision. */
export async function lockKycProfile(client: Queryable, userId: string): Promise<KycProfileForDecision | undefined> {
  return queryOne<KycProfileForDecision>(
    `SELECT k.user_id, k.status, k.submitted_at, u.role, u.status AS user_status
       FROM kyc_profiles k JOIN users u ON u.id = k.user_id
      WHERE k.user_id = $1
      FOR UPDATE OF k`,
    [userId],
    client,
  );
}

/** Compare-and-set decision: only a `submitted` profile can be decided. */
export async function recordKycDecision(
  client: Queryable,
  userId: string,
  to: 'approved' | 'rejected',
  reviewerId: string,
  note: string,
  customerMessage: string | null,
): Promise<{ reviewed_at: Date } | undefined> {
  return queryOne<{ reviewed_at: Date }>(
    `UPDATE kyc_profiles
        SET status = $2, reviewed_by = $3, reviewed_at = now(), review_note = $4, customer_message = $5
      WHERE user_id = $1 AND status = 'submitted'
      RETURNING reviewed_at`,
    [userId, to, reviewerId, note, customerMessage],
    client,
  );
}
