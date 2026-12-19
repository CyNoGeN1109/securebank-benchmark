/**
 * Data access for the auth module.
 *
 * Rules followed throughout this file:
 *  - Parameterised SQL only. No identifier or fragment is ever built from input.
 *  - Every statement touching a user-owned row includes the owner in its WHERE clause.
 *  - State transitions (token consumption, TOTP step claims, recovery code use, lockout counters)
 *    are single conditional UPDATEs or row-locked read-modify-writes so that concurrent requests
 *    cannot double-spend a one-time secret.
 *  - Functions accept an optional `client` so callers can compose them in one transaction.
 *
 * @module auth/repo
 */
import { config } from '../../core/config.js';
import { query, queryOne, type Queryable } from '../../core/db.js';
import type { Role } from '../../core/auth.js';
import { LOCKOUT } from './config.js';

// ---------------------------------------------------------------------------------------------
// Row types
// ---------------------------------------------------------------------------------------------

export type UserStatus = 'pending_verification' | 'active' | 'locked' | 'closed';

/** Columns of `users` needed by authentication flows. Contains secrets: never serialise. */
export interface AuthUserRow {
  id: string;
  email: string;
  password_hash: string;
  full_name: string;
  phone: string | null;
  role: Role;
  status: UserStatus;
  email_verified_at: Date | null;
  totp_secret_enc: string | null;
  totp_enabled: boolean;
  totp_last_step: string | null;
  failed_logins: number;
  locked_until: Date | null;
  password_changed_at: Date;
  created_at: Date;
  updated_at: Date;
}

/** Public profile projection (no secrets). */
export interface ProfileRow {
  id: string;
  email: string;
  full_name: string;
  phone: string | null;
  role: Role;
  totp_enabled: boolean;
  email_verified_at: Date | null;
  password_changed_at: Date;
  created_at: Date;
}

export interface OneTimeTokenRow {
  id: string;
  user_id: string;
  expires_at: Date;
  consumed_at: Date | null;
  invalidated_at: Date | null;
}

export interface VerificationTokenRow extends OneTimeTokenRow {
  password_fingerprint: string;
}

export interface EnrollmentRow {
  user_id: string;
  secret_enc: string;
  created_at: Date;
  expires_at: Date;
  attempts: number;
}

export interface SessionListRow {
  id: string;
  created_at: Date;
  last_seen_at: Date;
  expires_at: Date;
  ip: string | null;
  user_agent: string | null;
  mfa_verified: boolean;
}

export interface SessionMetaRow {
  id: string;
  user_id: string;
  created_at: Date;
  mfa_verified: boolean;
  revoked_at: Date | null;
}

export interface SecurityEventRow {
  seq: string;
  occurred_at: Date;
  action: string;
  actor_id: string | null;
  ip: string | null;
  metadata: Record<string, unknown>;
}

export interface LoginFailureResult {
  failedLogins: number;
  lockedUntil: Date | null;
  /** True if this failure started a new lock period. */
  newlyLocked: boolean;
}

const USER_COLUMNS = `id, email::text AS email, password_hash, full_name, phone, role, status, email_verified_at,
  totp_secret_enc, totp_enabled, totp_last_step, failed_logins, locked_until, password_changed_at,
  created_at, updated_at`;

// ---------------------------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------------------------

/** Find a user by (case-insensitive) email. */
export function findUserByEmail(email: string, client?: Queryable): Promise<AuthUserRow | undefined> {
  return queryOne<AuthUserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE email = $1`, [email], client);
}

/** Find a user by id. */
export function findUserById(id: string, client?: Queryable): Promise<AuthUserRow | undefined> {
  return queryOne<AuthUserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE id = $1`, [id], client);
}

/** Find and row-lock a user for a read-modify-write inside a transaction. */
export function lockUser(id: string, client: Queryable): Promise<AuthUserRow | undefined> {
  return queryOne<AuthUserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE id = $1 FOR UPDATE`, [id], client);
}

/** Public profile of a user. */
export function findProfile(id: string, client?: Queryable): Promise<ProfileRow | undefined> {
  return queryOne<ProfileRow>(
    `SELECT id, email::text AS email, full_name, phone, role, totp_enabled, email_verified_at, password_changed_at, created_at
     FROM users WHERE id = $1`,
    [id],
    client,
  );
}

/**
 * Insert a new customer in `pending_verification`. Role and status are fixed here and are never
 * taken from input. Returns undefined if the email already exists (unique violation is absorbed
 * so the caller can take the uniform "already registered" path without an exception).
 */
export async function insertPendingUser(
  input: { email: string; passwordHash: string; fullName: string; phone: string | null },
  client?: Queryable,
): Promise<{ id: string } | undefined> {
  return queryOne<{ id: string }>(
    `INSERT INTO users (email, password_hash, full_name, phone, role, status)
     VALUES ($1, $2, $3, $4, 'customer', 'pending_verification')
     ON CONFLICT (email) DO NOTHING
     RETURNING id`,
    [input.email, input.passwordHash, input.fullName, input.phone],
    client,
  );
}

/**
 * Replace the credentials of an account that has never been verified (re-registration of the
 * same address). No-op for any other status.
 */
export async function refreshPendingUser(
  id: string,
  input: { passwordHash: string; fullName: string; phone: string | null },
  client?: Queryable,
): Promise<boolean> {
  const r = await query(
    `UPDATE users SET password_hash = $2, full_name = $3, phone = $4, password_changed_at = now(), updated_at = now()
     WHERE id = $1 AND status = 'pending_verification' AND email_verified_at IS NULL
     RETURNING id`,
    [id, input.passwordHash, input.fullName, input.phone],
    client,
  );
  return r.length === 1;
}

/** Transition pending_verification -> active and stamp the verification time. */
export async function activateUser(id: string, client?: Queryable): Promise<boolean> {
  const r = await query(
    `UPDATE users SET status = 'active', email_verified_at = now(), updated_at = now()
     WHERE id = $1 AND status = 'pending_verification'
     RETURNING id`,
    [id],
    client,
  );
  return r.length === 1;
}

/**
 * Atomically record a failed authentication attempt and apply exponential backoff once the
 * threshold is reached: lock = min(maxSeconds, baseSeconds * 2^(failures - threshold)).
 * The exponent is clamped so the computation can never overflow.
 */
export async function recordLoginFailure(id: string, client?: Queryable): Promise<LoginFailureResult> {
  const row = await queryOne<{ failed_logins: number; locked_until: Date | null; newly_locked: boolean }>(
    `UPDATE users
        SET failed_logins = failed_logins + 1,
            locked_until = CASE
              WHEN failed_logins + 1 >= $2
              THEN now() + make_interval(secs => LEAST($4::double precision,
                     $3::double precision * power(2, LEAST($5, failed_logins + 1 - $2))))
              ELSE locked_until
            END,
            updated_at = now()
      WHERE id = $1
      RETURNING failed_logins, locked_until, (failed_logins >= $2) AS newly_locked`,
    [id, LOCKOUT.threshold, LOCKOUT.baseSeconds, LOCKOUT.maxSeconds, LOCKOUT.maxExponent],
    client,
  );
  return {
    failedLogins: row?.failed_logins ?? 0,
    lockedUntil: row?.locked_until ?? null,
    newlyLocked: row?.newly_locked ?? false,
  };
}

/** Clear the failure counter and any temporary lock after a fully successful authentication. */
export async function resetLoginFailures(id: string, client?: Queryable): Promise<void> {
  await query(
    `UPDATE users SET failed_logins = 0, locked_until = NULL, updated_at = now()
     WHERE id = $1 AND (failed_logins <> 0 OR locked_until IS NOT NULL)`,
    [id],
    client,
  );
}

/**
 * Upgrade a stored hash after a successful verification, only if it has not changed in the
 * meantime (compare-and-swap on the old hash).
 */
export async function upgradePasswordHash(id: string, oldHash: string, newHash: string, client?: Queryable): Promise<boolean> {
  const r = await query(
    `UPDATE users SET password_hash = $3, updated_at = now() WHERE id = $1 AND password_hash = $2 RETURNING id`,
    [id, oldHash, newHash],
    client,
  );
  return r.length === 1;
}

/** Set a new password (change or reset) and clear lockout state. */
export async function setPassword(id: string, passwordHash: string, client?: Queryable): Promise<void> {
  await query(
    `UPDATE users SET password_hash = $2, password_changed_at = now(), failed_logins = 0, locked_until = NULL,
            updated_at = now()
     WHERE id = $1`,
    [id, passwordHash],
    client,
  );
}

/**
 * Claim a TOTP time step for a user. Succeeds only if the step is strictly greater than the last
 * accepted one, so two concurrent requests presenting the same code cannot both succeed.
 */
export async function claimTotpStep(id: string, step: number, client?: Queryable): Promise<boolean> {
  const r = await query(
    `UPDATE users SET totp_last_step = $2, updated_at = now()
     WHERE id = $1 AND totp_enabled = true AND (totp_last_step IS NULL OR totp_last_step < $2)
     RETURNING id`,
    [id, step],
    client,
  );
  return r.length === 1;
}

/** Activate TOTP with an already encrypted secret and the step used to confirm enrolment. */
export async function enableTotp(id: string, secretEnc: string, confirmedStep: number, client?: Queryable): Promise<boolean> {
  const r = await query(
    `UPDATE users SET totp_secret_enc = $2, totp_enabled = true, totp_last_step = $3, updated_at = now()
     WHERE id = $1 AND totp_enabled = false
     RETURNING id`,
    [id, secretEnc, confirmedStep],
    client,
  );
  return r.length === 1;
}

/** Remove TOTP entirely. */
export async function disableTotp(id: string, client?: Queryable): Promise<void> {
  await query(
    `UPDATE users SET totp_secret_enc = NULL, totp_enabled = false, totp_last_step = NULL, updated_at = now()
     WHERE id = $1`,
    [id],
    client,
  );
}

/**
 * Update the editable profile fields. Each field has an explicit "provided" flag so that
 * `phone: null` (clear) can be distinguished from "not provided" without building SQL.
 */
export async function updateProfile(
  id: string,
  patch: { fullName?: string | undefined; phone?: string | null | undefined },
  client?: Queryable,
): Promise<ProfileRow | undefined> {
  return queryOne<ProfileRow>(
    `UPDATE users
        SET full_name = CASE WHEN $2::boolean THEN $3 ELSE full_name END,
            phone     = CASE WHEN $4::boolean THEN $5 ELSE phone END,
            updated_at = now()
      WHERE id = $1
      RETURNING id, email::text AS email, full_name, phone, role, totp_enabled, email_verified_at,
                password_changed_at, created_at`,
    [id, patch.fullName !== undefined, patch.fullName ?? null, patch.phone !== undefined, patch.phone ?? null],
    client,
  );
}

// ---------------------------------------------------------------------------------------------
// Email verification tokens
// ---------------------------------------------------------------------------------------------

/** Invalidate every outstanding verification token of a user. */
export async function invalidateVerificationTokens(userId: string, client?: Queryable): Promise<void> {
  await query(
    `UPDATE auth_email_verification_tokens SET invalidated_at = now()
     WHERE user_id = $1 AND consumed_at IS NULL AND invalidated_at IS NULL`,
    [userId],
    client,
  );
}

/**
 * Store a verification token hash. Expiry is computed by the database from the same clock as
 * `created_at`, so the stored lifetime is exact. Returns the authoritative expiry.
 */
export async function insertVerificationToken(
  input: { userId: string; tokenHash: string; passwordFingerprint: string; ttlMinutes: number; ip: string | null },
  client?: Queryable,
): Promise<Date> {
  const row = await queryOne<{ expires_at: Date }>(
    `INSERT INTO auth_email_verification_tokens (user_id, token_hash, password_fingerprint, expires_at, requested_ip)
     VALUES ($1, $2, $3, now() + make_interval(mins => $4), $5)
     RETURNING expires_at`,
    [input.userId, input.tokenHash, input.passwordFingerprint, input.ttlMinutes, input.ip],
    client,
  );
  return new Date(row!.expires_at);
}

/** Lock a redeemable (unused, unexpired, not invalidated) verification token by hash. */
export function lockRedeemableVerificationToken(tokenHash: string, client: Queryable): Promise<VerificationTokenRow | undefined> {
  return queryOne<VerificationTokenRow>(
    `SELECT id, user_id, expires_at, consumed_at, invalidated_at, password_fingerprint
       FROM auth_email_verification_tokens
      WHERE token_hash = $1 AND consumed_at IS NULL AND invalidated_at IS NULL AND expires_at > now()
      FOR UPDATE`,
    [tokenHash],
    client,
  );
}

/** Non-locking lookup of a redeemable verification token by hash (pre-check before Argon2). */
export function findRedeemableVerificationToken(tokenHash: string, client?: Queryable): Promise<VerificationTokenRow | undefined> {
  return queryOne<VerificationTokenRow>(
    `SELECT id, user_id, expires_at, consumed_at, invalidated_at, password_fingerprint
       FROM auth_email_verification_tokens
      WHERE token_hash = $1 AND consumed_at IS NULL AND invalidated_at IS NULL AND expires_at > now()`,
    [tokenHash],
    client,
  );
}

/** Mark a verification token consumed. Returns false if it was already consumed. */
export async function consumeVerificationToken(id: string, client: Queryable): Promise<boolean> {
  const r = await query(
    `UPDATE auth_email_verification_tokens SET consumed_at = now()
     WHERE id = $1 AND consumed_at IS NULL AND invalidated_at IS NULL RETURNING id`,
    [id],
    client,
  );
  return r.length === 1;
}

// ---------------------------------------------------------------------------------------------
// Password reset tokens
// ---------------------------------------------------------------------------------------------

export async function invalidateResetTokens(userId: string, client?: Queryable): Promise<void> {
  await query(
    `UPDATE auth_password_reset_tokens SET invalidated_at = now()
     WHERE user_id = $1 AND consumed_at IS NULL AND invalidated_at IS NULL`,
    [userId],
    client,
  );
}

/** Store a reset token hash with a database-computed expiry. Returns the authoritative expiry. */
export async function insertResetToken(
  input: { userId: string; tokenHash: string; ttlMinutes: number; ip: string | null },
  client?: Queryable,
): Promise<Date> {
  const row = await queryOne<{ expires_at: Date }>(
    `INSERT INTO auth_password_reset_tokens (user_id, token_hash, expires_at, requested_ip)
     VALUES ($1, $2, now() + make_interval(mins => $3), $4)
     RETURNING expires_at`,
    [input.userId, input.tokenHash, input.ttlMinutes, input.ip],
    client,
  );
  return new Date(row!.expires_at);
}

export function lockRedeemableResetToken(tokenHash: string, client: Queryable): Promise<OneTimeTokenRow | undefined> {
  return queryOne<OneTimeTokenRow>(
    `SELECT id, user_id, expires_at, consumed_at, invalidated_at
       FROM auth_password_reset_tokens
      WHERE token_hash = $1 AND consumed_at IS NULL AND invalidated_at IS NULL AND expires_at > now()
      FOR UPDATE`,
    [tokenHash],
    client,
  );
}

export async function consumeResetToken(id: string, client: Queryable): Promise<boolean> {
  const r = await query(
    `UPDATE auth_password_reset_tokens SET consumed_at = now()
     WHERE id = $1 AND consumed_at IS NULL AND invalidated_at IS NULL RETURNING id`,
    [id],
    client,
  );
  return r.length === 1;
}

// ---------------------------------------------------------------------------------------------
// MFA enrolment
// ---------------------------------------------------------------------------------------------

/** Create or replace the pending enrolment of a user. */
export async function upsertEnrollment(userId: string, secretEnc: string, ttlMinutes: number, client?: Queryable): Promise<Date> {
  const row = await queryOne<{ expires_at: Date }>(
    `INSERT INTO auth_mfa_enrollments (user_id, secret_enc, expires_at, attempts)
     VALUES ($1, $2, now() + make_interval(mins => $3), 0)
     ON CONFLICT (user_id) DO UPDATE SET secret_enc = EXCLUDED.secret_enc, created_at = now(),
       expires_at = EXCLUDED.expires_at, attempts = 0
     RETURNING expires_at`,
    [userId, secretEnc, ttlMinutes],
    client,
  );
  return new Date(row!.expires_at);
}

/** Lock the user's unexpired pending enrolment. */
export function lockEnrollment(userId: string, client: Queryable): Promise<EnrollmentRow | undefined> {
  return queryOne<EnrollmentRow>(
    `SELECT user_id, secret_enc, created_at, expires_at, attempts
       FROM auth_mfa_enrollments WHERE user_id = $1 AND expires_at > now() FOR UPDATE`,
    [userId],
    client,
  );
}

export async function incrementEnrollmentAttempts(userId: string, client?: Queryable): Promise<number> {
  const r = await queryOne<{ attempts: number }>(
    `UPDATE auth_mfa_enrollments SET attempts = attempts + 1 WHERE user_id = $1 RETURNING attempts`,
    [userId],
    client,
  );
  return r?.attempts ?? 0;
}

export async function deleteEnrollment(userId: string, client?: Queryable): Promise<void> {
  await query('DELETE FROM auth_mfa_enrollments WHERE user_id = $1', [userId], client);
}

// ---------------------------------------------------------------------------------------------
// Recovery codes
// ---------------------------------------------------------------------------------------------

/** Replace all recovery codes of a user with a new batch of hashes. */
export async function replaceRecoveryCodes(userId: string, batchId: string, hashes: string[], client: Queryable): Promise<void> {
  await query('DELETE FROM auth_recovery_codes WHERE user_id = $1', [userId], client);
  await query(
    `INSERT INTO auth_recovery_codes (user_id, batch_id, code_hash)
     SELECT $1, $2, h FROM unnest($3::text[]) AS h`,
    [userId, batchId, hashes],
    client,
  );
}

/** Atomically consume one unused recovery code belonging to `userId`. */
export async function consumeRecoveryCode(userId: string, codeHash: string, client?: Queryable): Promise<boolean> {
  const r = await query(
    `UPDATE auth_recovery_codes SET used_at = now()
     WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL RETURNING id`,
    [userId, codeHash],
    client,
  );
  return r.length === 1;
}

export async function countUnusedRecoveryCodes(userId: string, client?: Queryable): Promise<number> {
  const r = await queryOne<{ n: string }>(
    'SELECT count(*)::text AS n FROM auth_recovery_codes WHERE user_id = $1 AND used_at IS NULL',
    [userId],
    client,
  );
  return Number(r?.n ?? '0');
}

export async function deleteRecoveryCodes(userId: string, client?: Queryable): Promise<void> {
  await query('DELETE FROM auth_recovery_codes WHERE user_id = $1', [userId], client);
}

// ---------------------------------------------------------------------------------------------
// Password history
// ---------------------------------------------------------------------------------------------

export async function recentPasswordHashes(userId: string, limit: number, client?: Queryable): Promise<string[]> {
  const rows = await query<{ password_hash: string }>(
    `SELECT password_hash FROM auth_password_history WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
    [userId, limit],
    client,
  );
  return rows.map((r) => r.password_hash);
}

/** Append a hash to the history and keep only the most recent `keep` entries. */
export async function pushPasswordHistory(userId: string, passwordHash: string, keep: number, client: Queryable): Promise<void> {
  await query('INSERT INTO auth_password_history (user_id, password_hash) VALUES ($1, $2)', [userId, passwordHash], client);
  await query(
    `DELETE FROM auth_password_history
      WHERE user_id = $1
        AND id NOT IN (SELECT id FROM auth_password_history WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2)`,
    [userId, keep],
    client,
  );
}

// ---------------------------------------------------------------------------------------------
// Sessions (core table; issuance and bulk revocation go through core/session.ts)
// ---------------------------------------------------------------------------------------------

/** Metadata of a session owned by `userId`. */
export function findSessionMeta(sessionId: string, userId: string, client?: Queryable): Promise<SessionMetaRow | undefined> {
  return queryOne<SessionMetaRow>(
    `SELECT id, user_id, created_at, mfa_verified, revoked_at FROM sessions WHERE id = $1 AND user_id = $2`,
    [sessionId, userId],
    client,
  );
}

/**
 * Atomically retire a password-only (MFA pending) session of `userId`. Returns false if the
 * session was already revoked or upgraded, e.g. by a concurrent MFA completion, a password reset
 * or "sign out other sessions"; the caller must then abort the login completion.
 */
export async function retirePendingSession(sessionId: string, userId: string, client?: Queryable): Promise<boolean> {
  const r = await query(
    `UPDATE sessions SET revoked_at = now()
     WHERE id = $1 AND user_id = $2 AND mfa_verified = false AND revoked_at IS NULL
     RETURNING id`,
    [sessionId, userId],
    client,
  );
  return r.length === 1;
}

/** Remove any step-up window from a session (used when a login must not count as re-authentication). */
export async function clearStepUp(sessionId: string, client?: Queryable): Promise<void> {
  await query('UPDATE sessions SET step_up_until = NULL WHERE id = $1', [sessionId], client);
}

/** True while a temporary lockout is in force for the account. */
export function isTemporarilyLocked(user: Pick<AuthUserRow, 'locked_until'>, nowMs: number = Date.now()): boolean {
  return user.locked_until != null && new Date(user.locked_until).getTime() > nowMs;
}

/** Active sessions of a user, newest first, keyset paginated on (created_at, id). */
export function listActiveSessions(
  userId: string,
  limit: number,
  after: { createdAt: string; id: string } | null,
  client?: Queryable,
): Promise<SessionListRow[]> {
  return query<SessionListRow>(
    `SELECT id, created_at, last_seen_at, expires_at, host(ip) AS ip, user_agent, mfa_verified
       FROM sessions
      WHERE user_id = $1
        AND revoked_at IS NULL
        AND expires_at > now()
        AND last_seen_at > now() - make_interval(mins => $2)
        AND ($3::timestamptz IS NULL OR (created_at, id) < ($3::timestamptz, $4::uuid))
      ORDER BY created_at DESC, id DESC
      LIMIT $5`,
    [userId, config().SESSION_IDLE_MINUTES, after?.createdAt ?? null, after?.id ?? null, limit],
    client,
  );
}

/** Revoke one session, only if it belongs to `userId` and is still active. */
export async function revokeOwnedSession(userId: string, sessionId: string, client?: Queryable): Promise<boolean> {
  const r = await query(
    `UPDATE sessions SET revoked_at = now()
     WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL AND expires_at > now()
     RETURNING id`,
    [sessionId, userId],
    client,
  );
  return r.length === 1;
}

/** Number of active sessions of a user other than `exceptSessionId`. */
export async function countOtherActiveSessions(userId: string, exceptSessionId: string, client?: Queryable): Promise<number> {
  const r = await queryOne<{ n: string }>(
    `SELECT count(*)::text AS n FROM sessions
      WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL AND expires_at > now()`,
    [userId, exceptSessionId],
    client,
  );
  return Number(r?.n ?? '0');
}

// ---------------------------------------------------------------------------------------------
// Security events (audit_log, read-only)
// ---------------------------------------------------------------------------------------------

/**
 * Audit events whose target is this user and whose action is in the allow list.
 * Strictly scoped: `target_type = 'user' AND target_id = <self>`.
 */
export function listSecurityEvents(
  userId: string,
  actions: readonly string[],
  limit: number,
  beforeSeq: string | null,
  client?: Queryable,
): Promise<SecurityEventRow[]> {
  return query<SecurityEventRow>(
    // Note: order by the table column (a.seq, bigint), never by the text output alias.
    `SELECT a.seq::text AS seq, a.occurred_at, a.action, a.actor_id, host(a.ip) AS ip, a.metadata
       FROM audit_log a
      WHERE a.target_type = 'user'
        AND a.target_id = $1
        AND a.action = ANY($2::text[])
        AND ($3::bigint IS NULL OR a.seq < $3::bigint)
      ORDER BY a.seq DESC
      LIMIT $4`,
    [userId, actions, beforeSeq, limit],
    client,
  );
}

// ---------------------------------------------------------------------------------------------
// Housekeeping
// ---------------------------------------------------------------------------------------------

/** Delete spent or expired one-time artefacts older than the retention period. */
export async function purgeExpiredArtifacts(retentionDays: number): Promise<void> {
  await query(
    `DELETE FROM auth_email_verification_tokens
      WHERE expires_at < now() - make_interval(days => $1)`,
    [retentionDays],
  );
  await query(
    `DELETE FROM auth_password_reset_tokens
      WHERE expires_at < now() - make_interval(days => $1)`,
    [retentionDays],
  );
  await query('DELETE FROM auth_mfa_enrollments WHERE expires_at < now()');
}
