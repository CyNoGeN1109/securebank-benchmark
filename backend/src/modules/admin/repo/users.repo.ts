import type { Role } from '../../../core/auth.js';
import { getPool, query, queryOne, type Queryable } from '../../../core/db.js';

/**
 * Data access for the `users` and `sessions` core tables as needed by the back office.
 * Every statement is parameterized. ILIKE patterns are escaped with {@link escapeLike} and use
 * an explicit ESCAPE clause, so user input can never act as a wildcard.
 */

export type UserStatus = 'pending_verification' | 'active' | 'locked' | 'closed';

export interface UserRow {
  id: string;
  email: string;
  full_name: string;
  phone: string | null;
  role: Role;
  status: UserStatus;
  totp_enabled: boolean;
  email_verified_at: Date | null;
  failed_logins: number;
  locked_until: Date | null;
  created_at: Date;
  updated_at: Date;
  cursor_ts: string;
}

const USER_COLUMNS = `id, email, full_name, phone, role, status, totp_enabled, email_verified_at, failed_logins,
  locked_until, created_at, updated_at,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts`;

/** Escape LIKE/ILIKE metacharacters (backslash first) for use with `ESCAPE '\'`. */
export function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (c) => `\\${c}`);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface UserSearchFilter {
  q?: string | undefined;
  role?: Role | undefined;
  status?: UserStatus | undefined;
  after?: { ts: string; id: string } | undefined;
  /** Rows to fetch; callers pass page size + 1 to detect a following page. */
  fetch: number;
}

/**
 * Search users by email / full name substring (case-insensitive) or exact id, newest first,
 * with keyset pagination on (created_at, id).
 */
export async function searchUsers(f: UserSearchFilter): Promise<UserRow[]> {
  const pattern = f.q !== undefined ? `%${escapeLike(f.q)}%` : null;
  const exactId = f.q !== undefined && UUID_RE.test(f.q) ? f.q.toLowerCase() : null;
  return query<UserRow>(
    `SELECT ${USER_COLUMNS}
       FROM users
      WHERE ($1::text IS NULL
             OR email::text ILIKE $1::text ESCAPE '\\'
             OR full_name ILIKE $1::text ESCAPE '\\'
             OR ($2::uuid IS NOT NULL AND id = $2::uuid))
        AND ($3::user_role IS NULL OR role = $3::user_role)
        AND ($4::user_status IS NULL OR status = $4::user_status)
        AND ($5::timestamptz IS NULL OR (created_at, id) < ($5::timestamptz, $6::uuid))
      ORDER BY created_at DESC, id DESC
      LIMIT $7`,
    [pattern, exactId, f.role ?? null, f.status ?? null, f.after?.ts ?? null, f.after?.id ?? null, f.fetch],
  );
}

export async function findUserById(id: string, client: Queryable = getPool()): Promise<UserRow | undefined> {
  return queryOne<UserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE id = $1`, [id], client);
}

/** Lock the user row for the remainder of the transaction (serialises concurrent staff actions). */
export async function lockUserById(client: Queryable, id: string): Promise<UserRow | undefined> {
  return queryOne<UserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE id = $1 FOR UPDATE`, [id], client);
}

/** Set a user's status. When unlocking, the brute-force counters are reset as well. */
export async function updateUserStatus(
  client: Queryable,
  id: string,
  from: UserStatus,
  to: UserStatus,
  resetLoginThrottle: boolean,
): Promise<boolean> {
  const rows = await query<{ id: string }>(
    `UPDATE users
        SET status = $3::user_status,
            failed_logins = CASE WHEN $4::boolean THEN 0 ELSE failed_logins END,
            locked_until = CASE WHEN $4::boolean THEN NULL ELSE locked_until END,
            updated_at = now()
      WHERE id = $1 AND status = $2::user_status
      RETURNING id`,
    [id, from, to, resetLoginThrottle],
    client,
  );
  return rows.length === 1;
}

/** Compare-and-set role change. Returns false if the role changed concurrently. */
export async function updateUserRole(client: Queryable, id: string, from: Role, to: Role): Promise<boolean> {
  const rows = await query<{ id: string }>(
    `UPDATE users SET role = $3::user_role, updated_at = now()
      WHERE id = $1 AND role = $2::user_role
      RETURNING id`,
    [id, from, to],
    client,
  );
  return rows.length === 1;
}

/** Number of active admins, excluding `excludeId`. Locks the admin rows to prevent races. */
export async function countOtherActiveAdmins(client: Queryable, excludeId: string): Promise<number> {
  const rows = await query<{ id: string }>(
    `SELECT id FROM users WHERE role = 'admin' AND status = 'active' AND id <> $1 FOR UPDATE`,
    [excludeId],
    client,
  );
  return rows.length;
}

/** Count of currently valid (not revoked, not expired) sessions of a user. */
export async function countActiveSessions(userId: string): Promise<number> {
  const row = await queryOne<{ n: string }>(
    `SELECT count(*)::bigint AS n FROM sessions
      WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()`,
    [userId],
  );
  return Number(row?.n ?? 0);
}

/** Revoke all sessions of a user; returns how many were revoked. */
export async function revokeUserSessions(client: Queryable, userId: string): Promise<number> {
  const rows = await query<{ id: string }>(
    `UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL RETURNING id`,
    [userId],
    client,
  );
  return rows.length;
}

/** Creation time of the user's most recent session (approximates last sign-in). */
export async function lastLoginAt(userId: string): Promise<Date | null> {
  const row = await queryOne<{ at: Date | null }>(
    `SELECT max(created_at) AS at FROM sessions WHERE user_id = $1`,
    [userId],
  );
  return row?.at ?? null;
}
