import { beforeEach, describe, expect, it } from 'vitest';
import { query } from '../../src/core/db.js';
import {
  auditFor,
  client,
  countNotifications,
  latestToken,
  loginBrowser,
  OTHER_STRONG_PASSWORD,
  registerVerified,
  resetRateLimits,
  sessionRow,
  STRONG_PASSWORD,
  uniqueEmail,
  userByEmail,
  withBrowser,
} from './authHelpers.js';

beforeEach(resetRateLimits);

const forgot = (email: string) => client().post('/api/auth/password/forgot').send({ email });
const reset = (token: string, newPassword: string) => client().post('/api/auth/password/reset').send({ token, newPassword });

describe('POST /api/auth/password/forgot', () => {
  it('always responds 202 with the same body, and only emails active accounts', async () => {
    const active = await registerVerified();
    const pending = uniqueEmail();
    await client().post('/api/auth/register').send({ email: pending, password: STRONG_PASSWORD, fullName: 'A B' });
    const closed = await registerVerified();
    await query(`UPDATE users SET status = 'closed' WHERE id = $1`, [closed.id]);

    const rs = [await forgot(active.email), await forgot(pending), await forgot(closed.email), await forgot(uniqueEmail('none'))];
    for (const r of rs) {
      expect(r.status).toBe(202);
      expect(r.body).toEqual(rs[0]!.body);
    }
    expect(await countNotifications(active.email, 'auth.password_reset')).toBe(1);
    expect(await countNotifications(pending, 'auth.password_reset')).toBe(0);
    expect(await countNotifications(closed.email, 'auth.password_reset')).toBe(0);
  });

  it('stores only hashed reset tokens with a 30 minute expiry', async () => {
    const u = await registerVerified();
    await forgot(u.email);
    const token = await latestToken(u.email, 'auth.password_reset');
    const rows = await query<{ token_hash: string; ttl: number }>(
      `SELECT token_hash, extract(epoch FROM expires_at - created_at)::int AS ttl FROM auth_password_reset_tokens WHERE user_id = $1`,
      [u.id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token_hash).not.toBe(token);
    expect(rows[0]!.ttl).toBeLessThanOrEqual(1800);
    expect(rows[0]!.ttl).toBeGreaterThan(1790);
  });

  it('is rate limited per address, identically for unknown addresses', async () => {
    const u = await registerVerified();
    const known: number[] = [];
    const unknown: number[] = [];
    const ghost = uniqueEmail('ghost');
    for (let i = 0; i < 4; i++) known.push((await forgot(u.email)).status);
    for (let i = 0; i < 4; i++) unknown.push((await forgot(ghost)).status);
    expect(known).toEqual([202, 202, 202, 429]);
    expect(unknown).toEqual(known);
  });
});

describe('POST /api/auth/password/reset', () => {
  it('resets the password, revokes all sessions and notifies the user', async () => {
    const u = await registerVerified();
    const s1 = (await loginBrowser(u.email, u.password)).browser;
    const s2 = (await loginBrowser(u.email, u.password)).browser;
    await forgot(u.email);
    const token = await latestToken(u.email, 'auth.password_reset');
    const r = await reset(token, OTHER_STRONG_PASSWORD);
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('reset');
    expect((await sessionRow(s1.token))!.revoked_at).not.toBeNull();
    expect((await sessionRow(s2.token))!.revoked_at).not.toBeNull();
    expect((await withBrowser(s1).get('/api/me')).status).toBe(401);
    expect((await client().post('/api/auth/login').send({ email: u.email, password: u.password })).status).toBe(401);
    await resetRateLimits();
    expect((await client().post('/api/auth/login').send({ email: u.email, password: OTHER_STRONG_PASSWORD })).status).toBe(200);
    expect(await countNotifications(u.email, 'auth.password_reset_completed')).toBe(1);
    expect((await auditFor(u.id, 'auth.password_reset.completed')).length).toBe(1);
  });

  it('a reset token is single use', async () => {
    const u = await registerVerified();
    await forgot(u.email);
    const token = await latestToken(u.email, 'auth.password_reset');
    expect((await reset(token, OTHER_STRONG_PASSWORD)).status).toBe(200);
    const again = await reset(token, 'Another-Fresh-Phrase-55');
    expect(again.status).toBe(400);
    expect(again.body.error.code).toBe('INVALID_TOKEN');
  });

  it('concurrent redemption of the same token succeeds at most once', async () => {
    const u = await registerVerified();
    await forgot(u.email);
    const token = await latestToken(u.email, 'auth.password_reset');
    const rs = await Promise.all(
      ['Concurrent-Phrase-One-11', 'Concurrent-Phrase-Two-22', 'Concurrent-Phrase-Six-33'].map((p) => reset(token, p)),
    );
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
  });

  it('requesting a new token invalidates earlier ones', async () => {
    const u = await registerVerified();
    await forgot(u.email);
    const first = await latestToken(u.email, 'auth.password_reset');
    await forgot(u.email);
    const second = await latestToken(u.email, 'auth.password_reset');
    expect((await reset(first, OTHER_STRONG_PASSWORD)).status).toBe(400);
    expect((await reset(second, OTHER_STRONG_PASSWORD)).status).toBe(200);
  });

  it('expired tokens are rejected', async () => {
    const u = await registerVerified();
    await forgot(u.email);
    const token = await latestToken(u.email, 'auth.password_reset');
    await query(
      `UPDATE auth_password_reset_tokens SET created_at = now() - interval '31 minutes', expires_at = now() - interval '1 minute' WHERE user_id = $1`,
      [u.id],
    );
    expect((await reset(token, OTHER_STRONG_PASSWORD)).status).toBe(400);
  });

  it('a password change invalidates outstanding reset tokens', async () => {
    const u = await registerVerified();
    await forgot(u.email);
    const token = await latestToken(u.email, 'auth.password_reset');
    const { browser } = await loginBrowser(u.email, u.password);
    await withBrowser(browser).post('/api/auth/step-up').send({ password: u.password });
    expect((await withBrowser(browser).post('/api/me/password').send({ currentPassword: u.password, newPassword: OTHER_STRONG_PASSWORD })).status).toBe(200);
    expect((await reset(token, 'Another-Fresh-Phrase-55')).status).toBe(400);
  });

  it('enforces the password policy and history without consuming the token', async () => {
    const u = await registerVerified();
    await forgot(u.email);
    const token = await latestToken(u.email, 'auth.password_reset');
    const weak = await reset(token, 'password1234');
    expect(weak.status).toBe(422);
    const same = await reset(token, u.password);
    expect(same.status).toBe(422);
    expect(same.body.error.code).toBe('PASSWORD_REUSED');
    expect((await reset(token, OTHER_STRONG_PASSWORD)).status).toBe(200);
  });

  it('clears a temporary lockout', async () => {
    const u = await registerVerified();
    await query(`UPDATE users SET failed_logins = 7, locked_until = now() + interval '1 hour' WHERE id = $1`, [u.id]);
    await forgot(u.email);
    const token = await latestToken(u.email, 'auth.password_reset');
    expect((await reset(token, OTHER_STRONG_PASSWORD)).status).toBe(200);
    const row = await userByEmail(u.email);
    expect(row!.failed_logins).toBe(0);
    expect(row!.locked_until).toBeNull();
  });

  it('rejects reset for accounts that became inactive after the request', async () => {
    const u = await registerVerified();
    await forgot(u.email);
    const token = await latestToken(u.email, 'auth.password_reset');
    await query(`UPDATE users SET status = 'locked' WHERE id = $1`, [u.id]);
    expect((await reset(token, OTHER_STRONG_PASSWORD)).status).toBe(400);
  });

  it('rejects malformed tokens and extra fields', async () => {
    expect((await reset('../../etc/passwd', OTHER_STRONG_PASSWORD)).status).toBe(400);
    expect((await client().post('/api/auth/password/reset').send({ token: 'A'.repeat(43), newPassword: OTHER_STRONG_PASSWORD, userId: 'x' })).status).toBe(400);
  });

  it('the reset token never appears in the audit log', async () => {
    const u = await registerVerified();
    await forgot(u.email);
    const token = await latestToken(u.email, 'auth.password_reset');
    await reset(token, OTHER_STRONG_PASSWORD);
    const rows = await query(`SELECT metadata FROM audit_log WHERE target_id = $1`, [u.id]);
    expect(JSON.stringify(rows)).not.toContain(token);
  });
});
