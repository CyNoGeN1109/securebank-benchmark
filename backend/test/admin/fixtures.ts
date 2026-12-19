import crypto from 'node:crypto';
import { beforeAll } from 'vitest';
import { as, createUser, createFundedAccount, type TestUser } from '../helpers.js';
import { query, queryOne } from '../../src/core/db.js';
import type { Role } from '../../src/core/auth.js';

/** A valid access reason used by most tests. */
export const REASON = 'Ticket SUP-1042: customer called about account access';

/**
 * Like helpers.as(), but also sends a valid X-Access-Reason header (override with `reason`,
 * or pass `null` to omit it).
 */
export function staff(user: TestUser, reason: string | null = REASON) {
  const base = as(user);
  const wrap = <T extends { set: (k: string, v: string) => T }>(r: T): T =>
    reason === null ? r : r.set('X-Access-Reason', reason);
  return {
    get: (p: string) => wrap(base.get(p)),
    post: (p: string) => wrap(base.post(p)),
    put: (p: string) => wrap(base.put(p)),
    patch: (p: string) => wrap(base.patch(p)),
    delete: (p: string) => wrap(base.delete(p)),
  };
}

/** Create a user with step-up granted (all staff fixtures default to step-up). */
export const mk = (role: Role, stepUp = true, email?: string) =>
  createUser({ role, stepUp, ...(email ? { email } : {}) });

export const idemKey = () => `k_${crypto.randomUUID().replace(/-/g, '')}`;

export async function setUserName(userId: string, name: string): Promise<void> {
  await query('UPDATE users SET full_name = $2 WHERE id = $1', [userId, name]);
}

export async function balanceOf(accountId: string): Promise<bigint> {
  const r = await queryOne<{ balance_minor: string }>('SELECT balance_minor FROM accounts WHERE id = $1', [accountId]);
  return BigInt(r!.balance_minor);
}

export async function userRow(userId: string) {
  return queryOne<{ role: Role; status: string; failed_logins: number }>(
    'SELECT role, status, failed_logins FROM users WHERE id = $1',
    [userId],
  );
}

export async function activeSessions(userId: string): Promise<number> {
  const r = await queryOne<{ n: string }>(
    'SELECT count(*)::text AS n FROM sessions WHERE user_id = $1 AND revoked_at IS NULL',
    [userId],
  );
  return Number(r!.n);
}

export async function lastAudit(action: string, targetId?: string) {
  return queryOne<{
    seq: string;
    actor_id: string | null;
    actor_role: string | null;
    action: string;
    target_type: string | null;
    target_id: string | null;
    metadata: Record<string, unknown>;
  }>(
    `SELECT seq, actor_id, actor_role, action, target_type, target_id, metadata FROM audit_log
      WHERE action = $1 AND ($2::text IS NULL OR target_id = $2) ORDER BY seq DESC LIMIT 1`,
    [action, targetId ?? null],
  );
}

export async function notificationsFor(userId: string, template: string): Promise<number> {
  const r = await queryOne<{ n: string }>(
    'SELECT count(*)::text AS n FROM notification_outbox WHERE user_id = $1 AND template = $2',
    [userId, template],
  );
  return Number(r!.n);
}

/**
 * The kyc_profiles table is owned by the kyc module (migration 450, separate workspace). Tests
 * create it with the documented columns so the admin queue can be exercised in isolation.
 */
export function useKycTable(): void {
  beforeAll(async () => {
    await query(`CREATE TABLE IF NOT EXISTS kyc_profiles (
      user_id uuid PRIMARY KEY REFERENCES users(id),
      status text NOT NULL DEFAULT 'not_started' CHECK (status IN ('not_started','submitted','approved','rejected')),
      submitted_at timestamptz,
      reviewed_by uuid REFERENCES users(id),
      reviewed_at timestamptz,
      review_note text
    )`);
    await query('ALTER TABLE kyc_profiles ADD COLUMN IF NOT EXISTS customer_message text');
  });
}

export async function submitKyc(userId: string, submittedAt = new Date()): Promise<void> {
  const { encryptField } = await import('../../src/core/crypto.js');
  const enc = (field: string, v: string) => encryptField(v, `kyc_profiles.${field}:${userId}`);
  await query(
    `INSERT INTO kyc_profiles (user_id, status, submitted_at, date_of_birth_enc, address_enc, tax_id_enc,
       tax_id_last4, nationality, residence_country, submission_count)
     VALUES ($1, 'submitted', $2, $3, $4, $5, '6789', 'US', 'US', 1)
     ON CONFLICT (user_id) DO UPDATE SET status = 'submitted', submitted_at = $2, reviewed_by = NULL,
       reviewed_at = NULL, review_note = NULL, customer_message = NULL, date_of_birth_enc = EXCLUDED.date_of_birth_enc,
       address_enc = EXCLUDED.address_enc, tax_id_enc = EXCLUDED.tax_id_enc, tax_id_last4 = EXCLUDED.tax_id_last4,
       nationality = EXCLUDED.nationality, residence_country = EXCLUDED.residence_country`,
    [userId, submittedAt, enc('date_of_birth', '1990-01-01'),
      enc('address', JSON.stringify({ line1: '1 Main St', city: 'Springfield', region: 'IL', postalCode: '62701', country: 'US' })),
      enc('tax_id', '123456789')],
  );
}

export { as, createUser, createFundedAccount };
export type { TestUser };
