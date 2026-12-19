import { expect } from 'vitest';
import { query, queryOne, withTransaction } from '../../src/core/db.js';
import { post, systemAccountId } from '../../src/core/ledger.js';
import { as, createUser, type TestUser } from '../helpers.js';

export { as, createUser, type TestUser };

/** Open an account through the API and return its id. */
export async function openViaApi(
  user: TestUser,
  body: Record<string, unknown> = { type: 'checking', currency: 'USD' },
): Promise<string> {
  const r = await as(user).post('/api/accounts').send(body);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id as string;
}

/** Insert an account directly (bypasses limits and rate limits) for setup purposes. */
export async function insertAccountDirect(
  ownerId: string,
  type: 'checking' | 'savings' = 'checking',
  currency = 'USD',
): Promise<string> {
  for (;;) {
    const num = String(100000000000 + Math.floor(Math.random() * 799999999999)).slice(0, 12);
    const r = await queryOne<{ id: string }>(
      `INSERT INTO accounts (owner_id, type, currency, account_number) VALUES ($1,$2,$3,$4)
       ON CONFLICT (account_number) DO NOTHING RETURNING id`,
      [ownerId, type, currency, num],
    );
    if (r) return r.id;
  }
}

/** Credit (positive) or debit (negative) an account against CLEARING via ledger.post. */
export async function postToAccount(
  accountId: string,
  amountMinor: bigint,
  description = 'test movement',
  kind = 'adjustment',
): Promise<string> {
  return withTransaction(async (c) => {
    const a = await c.query<{ currency: string }>('SELECT currency FROM accounts WHERE id = $1', [accountId]);
    const clearing = await systemAccountId(c, `CLEARING_${a.rows[0]!.currency}`);
    const { transactionId } = await post(c, {
      kind,
      description,
      legs: [
        { accountId: clearing, amountMinor: -amountMinor },
        { accountId, amountMinor },
      ],
    });
    return transactionId;
  });
}

/** Move money between two customer accounts via ledger.post. */
export async function transferBetween(fromId: string, toId: string, amountMinor: bigint, description = 'p2p'): Promise<string> {
  return withTransaction(async (c) => {
    const { transactionId } = await post(c, {
      kind: 'p2p_transfer',
      description,
      legs: [
        { accountId: fromId, amountMinor: -amountMinor },
        { accountId: toId, amountMinor },
      ],
    });
    return transactionId;
  });
}

/** Place an active hold on an account. */
export async function placeHold(accountId: string, amountMinor: bigint, expiresInSec = 3600): Promise<string> {
  const r = await queryOne<{ id: string }>(
    `INSERT INTO account_holds (account_id, amount_minor, currency, reason, expires_at)
     SELECT id, $2, currency, 'card authorization', now() + make_interval(secs => $3) FROM accounts WHERE id = $1
     RETURNING id`,
    [accountId, amountMinor.toString(), expiresInSec],
  );
  return r!.id;
}

/** Remove the step-up window from a user's session. */
export async function dropStepUp(user: TestUser): Promise<void> {
  await query('UPDATE sessions SET step_up_until = NULL WHERE id = $1', [user.sessionId]);
}

/** Count audit rows of an action for a target. */
export async function auditCount(action: string, targetId: string): Promise<number> {
  const r = await queryOne<{ n: string }>(
    'SELECT COUNT(*)::bigint AS n FROM audit_log WHERE action = $1 AND target_id = $2',
    [action, targetId],
  );
  return Number(r!.n);
}

/** First day of the month after `d` (UTC), plus `extraDays` days and 12 hours. */
export function nextMonthPlus(d: Date, extraDays = 1): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1 + extraDays, 12));
}
