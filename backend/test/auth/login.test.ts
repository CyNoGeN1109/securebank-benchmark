import { beforeEach, describe, expect, it } from 'vitest';
import argon2 from 'argon2';
import { query, queryOne } from '../../src/core/db.js';
import {
  browserFrom,
  client,
  countNotifications,
  loginBrowser,
  registerVerified,
  resetRateLimits,
  sessionRow,
  setCookieLines,
  STRONG_PASSWORD,
  uniqueEmail,
  userByEmail,
  withBrowser,
  auditFor,
} from './authHelpers.js';
import { createUser, TEST_PASSWORD } from '../helpers.js';

beforeEach(resetRateLimits);

const login = (email: string, password: string) => client().post('/api/auth/login').send({ email, password });

describe('POST /api/auth/login', () => {
  it('logs in a verified user without MFA and issues hardened cookies', async () => {
    const u = await registerVerified();
    const r = await login(u.email, u.password);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ mfaRequired: false });
    const lines = setCookieLines(r);
    const session = lines.find((l) => l.startsWith('sb_session='))!;
    const csrf = lines.find((l) => l.startsWith('sb_csrf='))!;
    expect(session).toMatch(/HttpOnly/i);
    expect(session).toMatch(/SameSite=Strict/i);
    expect(session).toMatch(/Path=\//);
    expect(csrf).not.toMatch(/HttpOnly/i);
    expect(r.headers['cache-control']).toBe('no-store');
    const b = browserFrom(r);
    const me = await withBrowser(b).get('/api/me');
    expect(me.status).toBe(200);
    expect(me.body.email).toBe(u.email);
    expect(me.body).not.toHaveProperty('passwordHash');
    expect(me.body).not.toHaveProperty('password_hash');
    expect((await auditFor(u.id, 'auth.login.succeeded')).length).toBe(1);
  });

  it('accepts users created outside the module (core test helper) and upgrades their hash', async () => {
    const u = await createUser();
    const before = await userByEmail(u.email);
    const r = await login(u.email, TEST_PASSWORD);
    expect(r.status).toBe(200);
    const after = await userByEmail(u.email);
    // Helper hashes use the library defaults; the module re-hashes with its own parameters.
    expect(after!.password_hash).not.toBe(before!.password_hash);
    expect(await argon2.verify(after!.password_hash, TEST_PASSWORD)).toBe(true);
    expect((await login(u.email, TEST_PASSWORD)).status).toBe(200);
  });

  it('is case-insensitive on the email', async () => {
    const u = await registerVerified();
    expect((await login(u.email.toUpperCase(), u.password)).status).toBe(200);
  });

  it('returns byte-identical failures for unknown email, wrong password, locked and closed accounts', async () => {
    const wrong = await registerVerified();
    const locked = await registerVerified();
    const closed = await registerVerified();
    await query(`UPDATE users SET status = 'locked' WHERE id = $1`, [locked.id]);
    await query(`UPDATE users SET status = 'closed' WHERE id = $1`, [closed.id]);

    const responses = [
      await login(uniqueEmail('nobody'), STRONG_PASSWORD),
      await login(wrong.email, 'Definitely-Not-It-123'),
      await login(locked.email, locked.password),
      await login(closed.email, closed.password),
    ];
    for (const r of responses) {
      expect(r.status).toBe(401);
      expect(r.body).toEqual(responses[0]!.body);
      expect(r.headers['set-cookie']).toBeUndefined();
    }
    expect(responses[0]!.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('only reveals "verify your email" after the correct password for pending accounts', async () => {
    const email = uniqueEmail();
    await client().post('/api/auth/register').send({ email, password: STRONG_PASSWORD, fullName: 'A B' });
    const wrong = await login(email, 'Definitely-Not-It-123');
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');
    const right = await login(email, STRONG_PASSWORD);
    expect(right.status).toBe(403);
    expect(right.body.error.code).toBe('EMAIL_NOT_VERIFIED');
    expect(right.headers['set-cookie']).toBeUndefined();
  });

  it('performs a full hash verification for unknown accounts (timing uniformity)', async () => {
    const u = await registerVerified();
    const time = async (email: string) => {
      const t0 = performance.now();
      await login(email, 'Definitely-Not-It-123');
      return performance.now() - t0;
    };
    // Warm up (dummy hash creation, JIT).
    await time(uniqueEmail());
    await time(u.email);
    await resetRateLimits();
    const unknown: number[] = [];
    const known: number[] = [];
    for (let i = 0; i < 4; i++) {
      unknown.push(await time(uniqueEmail()));
      known.push(await time(u.email));
      await query('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1', [u.id]);
    }
    const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
    // Without a dummy verification the unknown path would be an order of magnitude faster.
    expect(median(unknown)).toBeGreaterThan(median(known) * 0.4);
  });

  it('locks the account with exponential backoff after repeated failures', async () => {
    const u = await registerVerified();
    for (let i = 0; i < 4; i++) expect((await login(u.email, `Wrong-Password-${i}xx`)).status).toBe(401);
    let row = await userByEmail(u.email);
    expect(row!.failed_logins).toBe(4);
    expect(row!.locked_until).toBeNull();

    expect((await login(u.email, 'Wrong-Password-5xx')).status).toBe(401);
    row = await userByEmail(u.email);
    expect(row!.failed_logins).toBe(5);
    const firstLock = new Date(row!.locked_until!).getTime() - Date.now();
    expect(firstLock).toBeGreaterThan(50_000);
    expect(firstLock).toBeLessThanOrEqual(61_000);
    expect(await countNotifications(u.email, 'auth.account_temporarily_locked')).toBe(1);

    // Correct password during the lock still fails with the generic error, and the lock is not extended.
    const during = await login(u.email, u.password);
    expect(during.status).toBe(401);
    expect(during.body.error.code).toBe('INVALID_CREDENTIALS');
    expect((await userByEmail(u.email))!.failed_logins).toBe(5);

    // Expire the lock: the next failure doubles the lock period.
    await query(`UPDATE users SET locked_until = now() - interval '1 second' WHERE id = $1`, [u.id]);
    expect((await login(u.email, 'Wrong-Password-6xx')).status).toBe(401);
    row = await userByEmail(u.email);
    const secondLock = new Date(row!.locked_until!).getTime() - Date.now();
    expect(secondLock).toBeGreaterThan(110_000);
    expect(secondLock).toBeLessThanOrEqual(121_000);

    // After the lock expires a correct password succeeds and the counter resets.
    await query(`UPDATE users SET locked_until = now() - interval '1 second' WHERE id = $1`, [u.id]);
    expect((await login(u.email, u.password)).status).toBe(200);
    row = await userByEmail(u.email);
    expect(row!.failed_logins).toBe(0);
    expect(row!.locked_until).toBeNull();
  });

  it('caps the lock period at 24 hours without overflow', async () => {
    const u = await registerVerified();
    await query('UPDATE users SET failed_logins = 10000 WHERE id = $1', [u.id]);
    expect((await login(u.email, 'Wrong-Password-xx1')).status).toBe(401);
    const row = await userByEmail(u.email);
    const ms = new Date(row!.locked_until!).getTime() - Date.now();
    expect(ms).toBeLessThanOrEqual(86_400_000 + 1000);
    expect(ms).toBeGreaterThan(86_000_000);
  });

  it('rate limits attempts per email address, identically for unknown addresses', async () => {
    const u = await registerVerified();
    const unknown = uniqueEmail('ghost');
    const run = async (email: string) => {
      const statuses: number[] = [];
      for (let i = 0; i < 11; i++) {
        statuses.push((await login(email, 'Wrong-Password-xyz')).status);
        await query('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE email = $1', [email]);
      }
      return statuses;
    };
    const known = await run(u.email);
    await resetRateLimits();
    const ghost = await run(unknown);
    expect(known[10]).toBe(429);
    expect(ghost[10]).toBe(429);
    expect(known).toEqual(ghost);
  });

  it('rate limits attempts per IP', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 22; i++) statuses.push((await login(uniqueEmail('spray'), 'Wrong-Password-xyz')).status);
    expect(statuses.slice(0, 20).every((s) => s === 401)).toBe(true);
    expect(statuses[20]).toBe(429);
  });

  it('issues a new session on every login and revokes the session presented with the request (fixation)', async () => {
    const u = await registerVerified();
    const first = (await loginBrowser(u.email, u.password)).browser;
    const r = await withBrowser(first).post('/api/auth/login').send({ email: u.email, password: u.password });
    expect(r.status).toBe(200);
    const second = browserFrom(r);
    expect(second.token).not.toBe(first.token);
    expect(second.csrf).not.toBe(first.csrf);
    expect((await sessionRow(first.token))!.revoked_at).not.toBeNull();
    expect((await withBrowser(first).get('/api/me')).status).toBe(401);
    expect((await withBrowser(second).get('/api/me')).status).toBe(200);
  });

  it('an attacker-planted session cookie is not adopted by the victim login', async () => {
    const attacker = await registerVerified();
    const victim = await registerVerified();
    const planted = (await loginBrowser(attacker.email, attacker.password)).browser;
    const r = await withBrowser(planted).post('/api/auth/login').send({ email: victim.email, password: victim.password });
    expect(r.status).toBe(200);
    const victimBrowser = browserFrom(r);
    const me = await withBrowser(victimBrowser).get('/api/me');
    expect(me.body.email).toBe(victim.email);
    expect((await withBrowser(planted).get('/api/me')).status).toBe(401);
  });

  it('login while holding a session requires the CSRF header (login CSRF)', async () => {
    const u = await registerVerified();
    const b = (await loginBrowser(u.email, u.password)).browser;
    const r = await withBrowser(b, { csrf: false }).post('/api/auth/login').send({ email: u.email, password: u.password });
    expect(r.status).toBe(403);
  });

  it('rejects cross-origin login', async () => {
    const u = await registerVerified();
    const r = await client().post('/api/auth/login').set('Origin', 'https://evil.example').send({ email: u.email, password: u.password });
    expect(r.status).toBe(403);
  });

  it('validates the login body strictly', async () => {
    expect((await client().post('/api/auth/login').send({ email: 'a@b.co' })).status).toBe(400);
    expect((await client().post('/api/auth/login').send({ email: 'a@b.co', password: 'x', remember: true })).status).toBe(400);
    expect((await client().post('/api/auth/login').send({ email: ['a@b.co'], password: 'x' })).status).toBe(400);
    expect((await client().post('/api/auth/login').send({ email: 'a@b.co', password: 'x'.repeat(600) })).status).toBe(400);
    expect((await client().post('/api/auth/login').set('Content-Type', 'application/json').send('{bad json')).status).toBe(400);
  });

  it('never logs the password in the audit trail', async () => {
    const u = await registerVerified();
    await login(u.email, 'Super-Secret-Wrong-1');
    const rows = await query<{ metadata: unknown }>(`SELECT metadata FROM audit_log WHERE target_id = $1`, [u.id]);
    expect(JSON.stringify(rows)).not.toContain('Super-Secret-Wrong-1');
    expect(JSON.stringify(rows)).not.toContain(u.password);
  });

  it('does not record raw unknown email addresses in audit metadata', async () => {
    const ghost = uniqueEmail('ghostaudit');
    await login(ghost, 'Wrong-Password-xyz');
    const row = await queryOne(`SELECT count(*)::int AS n FROM audit_log WHERE metadata::text ILIKE $1`, [`%${ghost}%`]);
    expect(row.n).toBe(0);
  });
});

describe('POST /api/auth/logout', () => {
  it('revokes the session server-side and clears cookies', async () => {
    const u = await registerVerified();
    const b = (await loginBrowser(u.email, u.password)).browser;
    const r = await withBrowser(b).post('/api/auth/logout');
    expect(r.status).toBe(204);
    expect(setCookieLines(r).some((l) => l.startsWith('sb_session=;'))).toBe(true);
    expect((await sessionRow(b.token))!.revoked_at).not.toBeNull();
    expect((await withBrowser(b).get('/api/me')).status).toBe(401);
  });

  it('requires CSRF when a session is present', async () => {
    const u = await registerVerified();
    const b = (await loginBrowser(u.email, u.password)).browser;
    expect((await withBrowser(b, { csrf: false }).post('/api/auth/logout')).status).toBe(403);
    const wrong = { ...b, csrf: 'A'.repeat(43) };
    expect((await withBrowser(wrong).post('/api/auth/logout')).status).toBe(403);
    expect((await sessionRow(b.token))!.revoked_at).toBeNull();
  });

  it('is idempotent for anonymous callers', async () => {
    expect((await client().post('/api/auth/logout')).status).toBe(204);
  });
});

describe('GET /api/auth/session', () => {
  it('reports only the caller session state', async () => {
    expect((await client().get('/api/auth/session')).body).toEqual({ authenticated: false, mfaPending: false, stepUpActive: false });
    const u = await registerVerified();
    const b = (await loginBrowser(u.email, u.password)).browser;
    const r = await withBrowser(b).get('/api/auth/session');
    expect(r.body.authenticated).toBe(true);
    expect(r.body.mfaPending).toBe(false);
  });
});
