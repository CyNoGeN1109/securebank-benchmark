/**
 * Shared helpers for the auth module test-suite. These drive the real HTTP API (no service
 * shortcuts) except where a test explicitly needs to arrange database state.
 */
import crypto from 'node:crypto';
import request from 'supertest';
import { expect } from 'vitest';
import { query, queryOne } from '../../src/core/db.js';
import { CSRF_COOKIE, SESSION_COOKIE } from '../../src/core/session.js';
import { app, ORIGIN, TEST_PASSWORD } from '../helpers.js';
import { currentStep, sealUserSecret, newTotpSecret, totpCodeAt } from '../../src/modules/auth/totp.js';

export const STRONG_PASSWORD = 'Velvet-Orchard-Lantern-42';
export const OTHER_STRONG_PASSWORD = 'Granite-Meadow-Compass-77';

/** A browser-like client identity derived from Set-Cookie headers. */
export interface Browser {
  token: string;
  csrf: string;
  cookie: string;
}

export const uniqueEmail = (prefix = 'auth'): string => `${prefix}_${crypto.randomUUID().slice(0, 12)}@example.test`;

/** Clear all rate limit counters so tests do not interfere with each other. */
export async function resetRateLimits(): Promise<void> {
  await query('DELETE FROM rate_limits');
}

/** Extract session + csrf cookie values from a response. */
export function browserFrom(res: request.Response): Browser {
  const raw = res.headers['set-cookie'] as unknown as string[] | undefined;
  expect(raw, 'expected Set-Cookie headers').toBeDefined();
  const find = (name: string) => {
    const c = raw!.find((v) => v.startsWith(`${name}=`));
    expect(c, `expected cookie ${name}`).toBeDefined();
    return decodeURIComponent(c!.split(';')[0]!.slice(name.length + 1));
  };
  const token = find(SESSION_COOKIE);
  const csrf = find(CSRF_COOKIE);
  return { token, csrf, cookie: `${SESSION_COOKIE}=${token}; ${CSRF_COOKIE}=${csrf}` };
}

/** Raw Set-Cookie header lines. */
export function setCookieLines(res: request.Response): string[] {
  return (res.headers['set-cookie'] as unknown as string[] | undefined) ?? [];
}

/** Request builder carrying a browser's cookies, CSRF header and Origin. */
export function withBrowser(b: Browser, opts: { csrf?: boolean } = {}) {
  const a = request(app());
  const wrap = (r: request.Test) => {
    let t = r.set('Cookie', b.cookie).set('Origin', ORIGIN);
    if (opts.csrf !== false) t = t.set('X-CSRF-Token', b.csrf);
    return t;
  };
  return {
    get: (p: string) => wrap(a.get(p)),
    post: (p: string) => wrap(a.post(p)),
    patch: (p: string) => wrap(a.patch(p)),
    delete: (p: string) => wrap(a.delete(p)),
  };
}

/** Anonymous request builder with a same-site Origin. */
export function client() {
  const a = request(app());
  return {
    get: (p: string) => a.get(p),
    post: (p: string) => a.post(p).set('Origin', ORIGIN),
  };
}

/** Most recent outbox payload of `template` for the user with `email`. */
export async function latestNotification(
  email: string,
  template: string,
): Promise<{ payload: Record<string, unknown>; channel: string } | undefined> {
  return queryOne(
    `SELECT n.payload, n.channel FROM notification_outbox n JOIN users u ON u.id = n.user_id
     WHERE u.email = $1 AND n.template = $2 ORDER BY n.id DESC LIMIT 1`,
    [email, template],
  );
}

export async function countNotifications(email: string, template: string): Promise<number> {
  const r = await queryOne<{ n: string }>(
    `SELECT count(*)::text AS n FROM notification_outbox n JOIN users u ON u.id = n.user_id
     WHERE u.email = $1 AND n.template = $2`,
    [email, template],
  );
  return Number(r?.n ?? 0);
}

export async function latestToken(email: string, template: string): Promise<string> {
  const n = await latestNotification(email, template);
  expect(n, `expected a ${template} notification for ${email}`).toBeDefined();
  const t = n!.payload.token;
  expect(typeof t).toBe('string');
  return t as string;
}

export async function userByEmail(email: string) {
  return queryOne<{
    id: string;
    status: string;
    password_hash: string;
    failed_logins: number;
    locked_until: Date | null;
    totp_enabled: boolean;
    totp_secret_enc: string | null;
    totp_last_step: string | null;
    email_verified_at: Date | null;
  }>('SELECT * FROM users WHERE email = $1', [email]);
}

/** Register through the API and verify the email through the API. */
export async function registerVerified(
  email = uniqueEmail(),
  password = STRONG_PASSWORD,
  fullName = 'Ada Quartermaine',
): Promise<{ email: string; password: string; id: string }> {
  const r = await client().post('/api/auth/register').send({ email, password, fullName });
  expect(r.status).toBe(202);
  const token = await latestToken(email, 'auth.verify_email');
  const v = await client().post('/api/auth/verify-email').send({ token, password });
  expect(v.status).toBe(200);
  const u = await userByEmail(email);
  return { email, password, id: u!.id };
}

/** Log in through the API and return the browser. */
export async function loginBrowser(email: string, password: string): Promise<{ browser: Browser; mfaRequired: boolean }> {
  const r = await client().post('/api/auth/login').send({ email, password });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return { browser: browserFrom(r), mfaRequired: r.body.mfaRequired };
}

/** Grant step-up to a session directly (arrange step only). */
export async function grantStepUpDirect(sessionToken: string): Promise<void> {
  const { hashToken } = await import('../../src/core/crypto.js');
  await query(`UPDATE sessions SET step_up_until = now() + interval '5 minutes' WHERE token_hash = $1`, [hashToken(sessionToken)]);
}

/** Session row for a raw token. */
export async function sessionRow(token: string) {
  const { hashToken } = await import('../../src/core/crypto.js');
  return queryOne<{ id: string; revoked_at: Date | null; mfa_verified: boolean; step_up_until: Date | null; user_id: string }>(
    'SELECT * FROM sessions WHERE token_hash = $1',
    [hashToken(token)],
  );
}

/** Enable TOTP for a user directly in the database (arrange step), returning the secret. */
export async function enableTotpDirect(userId: string, lastStep: number | null = null): Promise<string> {
  const secret = newTotpSecret();
  await query('UPDATE users SET totp_secret_enc = $2, totp_enabled = true, totp_last_step = $3 WHERE id = $1', [
    userId,
    sealUserSecret(userId, secret),
    lastStep,
  ]);
  return secret;
}

/** Make the last accepted TOTP step older so another code from the current window is accepted. */
export async function rewindTotp(userId: string, steps = 5): Promise<void> {
  await query('UPDATE users SET totp_last_step = $2 WHERE id = $1', [userId, currentStep() - steps]);
}

/** TOTP code `offsetSteps` periods from now. */
export function codeAt(secret: string, offsetSteps = 0): string {
  return totpCodeAt(secret, Date.now() + offsetSteps * 30_000);
}

/** Audit rows of an action targeting a user. */
export async function auditFor(userId: string, action: string) {
  return query<{ action: string; actor_id: string | null; metadata: Record<string, unknown> }>(
    `SELECT action, actor_id, metadata FROM audit_log WHERE target_type = 'user' AND target_id = $1 AND action = $2 ORDER BY seq`,
    [userId, action],
  );
}

export { TEST_PASSWORD, ORIGIN };
