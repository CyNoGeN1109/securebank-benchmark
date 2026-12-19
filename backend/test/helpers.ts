import argon2 from 'argon2';
import crypto from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { queryOne } from '../src/core/db.js';
import { createSession, SESSION_COOKIE, CSRF_COOKIE } from '../src/core/session.js';
import type { Role } from '../src/core/auth.js';

export const app = () => createApp();
export const ORIGIN = 'http://localhost:5173';
export const TEST_PASSWORD = 'Correct-Horse-Battery-9!';

let cachedHash: string | undefined;
async function pwHash() {
  cachedHash ??= await argon2.hash(TEST_PASSWORD, { type: argon2.argon2id });
  return cachedHash;
}

export interface TestUser {
  id: string;
  email: string;
  role: Role;
  sessionId: string;
  cookie: string;
  csrf: string;
}

/** Create an active user with a fully MFA-verified session (bypasses the auth module). */
export async function createUser(opts: { role?: Role; stepUp?: boolean; email?: string } = {}): Promise<TestUser> {
  const role = opts.role ?? 'customer';
  const email = opts.email ?? `u_${crypto.randomUUID()}@example.test`;
  const u = await queryOne<{ id: string }>(
    `INSERT INTO users (email, password_hash, full_name, role, status, email_verified_at)
     VALUES ($1, $2, 'Test User', $3, 'active', now()) RETURNING id`,
    [email, await pwHash(), role],
  );
  const s = await createSession(u!.id, { mfaVerified: true, ip: '127.0.0.1', userAgent: 'vitest' });
  if (opts.stepUp) {
    await queryOne(`UPDATE sessions SET step_up_until = now() + interval '5 minutes' WHERE id = $1`, [s.sessionId]);
  }
  return {
    id: u!.id,
    email,
    role,
    sessionId: s.sessionId,
    cookie: `${SESSION_COOKIE}=${s.token}; ${CSRF_COOKIE}=${s.csrfToken}`,
    csrf: s.csrfToken,
  };
}

/** Supertest wrapper that sends the session cookie, CSRF header and Origin. */
export function as(user: TestUser) {
  const a = request(app());
  const wrap = (r: request.Test) => r.set('Cookie', user.cookie).set('X-CSRF-Token', user.csrf).set('Origin', ORIGIN);
  return {
    get: (p: string) => wrap(a.get(p)),
    post: (p: string) => wrap(a.post(p)),
    put: (p: string) => wrap(a.put(p)),
    patch: (p: string) => wrap(a.patch(p)),
    delete: (p: string) => wrap(a.delete(p)),
  };
}

export const anon = () => request(app());

/** Create a funded customer account directly (bypasses accounts module) by posting from CLEARING. */
export async function createFundedAccount(ownerId: string, amountMinor = 100_000n, currency = 'USD'): Promise<string> {
  const { withTransaction } = await import('../src/core/db.js');
  const { post, systemAccountId } = await import('../src/core/ledger.js');
  return withTransaction(async (c) => {
    const num = String(100000000000 + Math.floor(Math.random() * 899999999999)).slice(0, 12);
    const a = await c.query<{ id: string }>(
      `INSERT INTO accounts (owner_id, type, currency, account_number) VALUES ($1,'checking',$2,$3) RETURNING id`,
      [ownerId, currency, num],
    );
    const id = a.rows[0]!.id;
    if (amountMinor > 0n) {
      await post(c, {
        kind: 'adjustment',
        description: 'test funding',
        legs: [
          { accountId: await systemAccountId(c, `CLEARING_${currency}`), amountMinor: -amountMinor },
          { accountId: id, amountMinor },
        ],
      });
    }
    return id;
  });
}
