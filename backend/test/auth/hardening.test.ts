/**
 * Regression tests for auth hardening findings from the white-box review:
 *  - a login completed with a recovery code must not open a step-up window;
 *  - a revoked pending-MFA session cannot be completed (TOCTOU) and one pending session can be
 *    completed at most once even with two different valid factors;
 *  - temporary lockout applies to step-up, MFA disable and password change;
 *  - out-of-range security-event cursors are a 400, not a 500.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { query } from '../../src/core/db.js';
import { retirePendingSession } from '../../src/modules/auth/repo.js';
import {
  browserFrom,
  client,
  codeAt,
  enableTotpDirect,
  loginBrowser,
  registerVerified,
  resetRateLimits,
  sessionRow,
  userByEmail,
  withBrowser,
  OTHER_STRONG_PASSWORD,
  STRONG_PASSWORD,
  latestToken,
  setCookieLines,
  uniqueEmail,
} from './authHelpers.js';

beforeEach(resetRateLimits);

async function mfaUserWithRecovery() {
  const u = await registerVerified();
  const { browser } = await loginBrowser(u.email, u.password);
  expect((await withBrowser(browser).post('/api/auth/step-up').send({ password: u.password })).status).toBe(200);
  const setup = await withBrowser(browser).post('/api/me/mfa/setup');
  const secret = setup.body.secret as string;
  const en = await withBrowser(browser).post('/api/me/mfa/enable').send({ code: codeAt(secret) });
  expect(en.status).toBe(200);
  return { ...u, secret, recoveryCodes: en.body.recoveryCodes as string[] };
}

async function pending(email: string, password: string) {
  const r = await client().post('/api/auth/login').send({ email, password });
  expect(r.status).toBe(200);
  expect(r.body.mfaRequired).toBe(true);
  return browserFrom(r);
}

describe('recovery-code login does not grant step-up', () => {
  it('session from a recovery-code login has no step-up window and cannot regenerate codes or disable MFA', async () => {
    const e = await mfaUserWithRecovery();
    const p = await pending(e.email, e.password);
    const r = await withBrowser(p).post('/api/auth/mfa/verify').send({ code: e.recoveryCodes[0]! });
    expect(r.status).toBe(200);
    const full = browserFrom(r);
    expect((await sessionRow(full.token))!.step_up_until).toBeNull();
    expect((await withBrowser(full).get('/api/auth/session')).body.stepUpActive).toBe(false);
    expect((await withBrowser(full).post('/api/me/mfa/recovery-codes')).status).toBe(403);
    expect((await withBrowser(full).post('/api/me/mfa/disable').send({ code: e.recoveryCodes[1]! })).status).toBe(403);
    expect((await userByEmail(e.email))!.totp_enabled).toBe(true);
  });

  it('a TOTP login still opens the step-up window', async () => {
    const e = await mfaUserWithRecovery();
    const p = await pending(e.email, e.password);
    const r = await withBrowser(p).post('/api/auth/mfa/verify').send({ code: codeAt(e.secret, 1) });
    expect(r.status).toBe(200);
    expect((await sessionRow(browserFrom(r).token))!.step_up_until).not.toBeNull();
  });
});

describe('pending MFA session completion is atomic', () => {
  it('retirePendingSession only succeeds once, and never for revoked or full sessions', async () => {
    const u = await registerVerified();
    await enableTotpDirect(u.id);
    const p = await pending(u.email, u.password);
    const row = (await sessionRow(p.token))!;
    expect(await retirePendingSession(row.id, u.id)).toBe(true);
    expect(await retirePendingSession(row.id, u.id)).toBe(false);
    const { browser } = await loginBrowser((await registerVerified()).email, u.password);
    const fullRow = (await sessionRow(browser.token))!;
    expect(await retirePendingSession(fullRow.id, fullRow.user_id)).toBe(false);
  });

  it('one pending session yields at most one full session even with two different valid factors', async () => {
    const e = await mfaUserWithRecovery();
    const p = await pending(e.email, e.password);
    const [a, b] = await Promise.all([
      withBrowser(p).post('/api/auth/mfa/verify').send({ code: codeAt(e.secret, 1) }),
      withBrowser(p).post('/api/auth/mfa/verify').send({ code: e.recoveryCodes[0]! }),
    ]);
    expect([a.status, b.status].filter((s) => s === 200)).toHaveLength(1);
    const pendingRow = (await sessionRow(p.token))!;
    const minted = await query(
      'SELECT 1 FROM sessions WHERE user_id = $1 AND mfa_verified AND created_at >= (SELECT created_at FROM sessions WHERE id = $2)',
      [e.id, pendingRow.id],
    );
    expect(minted).toHaveLength(1);
  });
});

describe('temporary lockout applies to re-authentication', () => {
  async function lock(id: string) {
    await query(`UPDATE users SET failed_logins = 7, locked_until = now() + interval '10 minutes' WHERE id = $1`, [id]);
  }

  it('step-up with the correct password is refused while locked and does not clear the lock', async () => {
    const u = await registerVerified();
    const { browser } = await loginBrowser(u.email, u.password);
    await lock(u.id);
    const r = await withBrowser(browser).post('/api/auth/step-up').send({ password: u.password });
    expect(r.status).toBe(401);
    const row = await userByEmail(u.email);
    expect(row!.locked_until).not.toBeNull();
    expect(row!.failed_logins).toBe(7);
    expect((await sessionRow(browser.token))!.step_up_until).toBeNull();
  });

  it('password change is refused while locked', async () => {
    const u = await registerVerified();
    const { browser } = await loginBrowser(u.email, u.password);
    expect((await withBrowser(browser).post('/api/auth/step-up').send({ password: u.password })).status).toBe(200);
    await lock(u.id);
    const before = (await userByEmail(u.email))!.password_hash;
    const r = await withBrowser(browser)
      .post('/api/me/password')
      .send({ currentPassword: u.password, newPassword: OTHER_STRONG_PASSWORD });
    expect(r.status).toBe(401);
    expect((await userByEmail(u.email))!.password_hash).toBe(before);
  });

  it('MFA disable is refused while locked', async () => {
    const e = await mfaUserWithRecovery();
    const p = await pending(e.email, e.password);
    const full = browserFrom(await withBrowser(p).post('/api/auth/mfa/verify').send({ code: codeAt(e.secret, 1) }));
    await lock(e.id);
    const r = await withBrowser(full).post('/api/me/mfa/disable').send({ code: e.recoveryCodes[0]! });
    expect(r.status).toBe(401);
    expect((await userByEmail(e.email))!.totp_enabled).toBe(true);
  });
});

describe('security event cursor bounds', () => {
  it('rejects a sequence cursor beyond bigint range with 400', async () => {
    const u = await registerVerified();
    const { browser } = await loginBrowser(u.email, u.password);
    const cursor = Buffer.from(JSON.stringify({ s: '9999999999999999999' })).toString('base64url');
    const r = await withBrowser(browser).get(`/api/me/security-events?cursor=${cursor}`);
    expect(r.status).toBe(400);
  });
});

describe('staff accounts require MFA to sign in', () => {
  async function staff(role: 'support' | 'compliance' | 'admin') {
    const u = await registerVerified();
    await query(`UPDATE users SET role = $2 WHERE id = $1`, [u.id, role]);
    return u;
  }

  for (const role of ['support', 'compliance', 'admin'] as const) {
    it(`${role} without TOTP gets MFA_ENROLLMENT_REQUIRED after the correct password and no session`, async () => {
      const u = await staff(role);
      const r = await client().post('/api/auth/login').send({ email: u.email, password: u.password });
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('MFA_ENROLLMENT_REQUIRED');
      expect(setCookieLines(r).some((l) => /sb_session=/.test(l))).toBe(false);
      expect(await query('SELECT 1 FROM sessions WHERE user_id = $1', [u.id])).toHaveLength(0);
    });
  }

  it('wrong password for a staff account without TOTP is the uniform 401 (no enumeration)', async () => {
    const u = await staff('admin');
    const bad = await client().post('/api/auth/login').send({ email: u.email, password: 'Wrong-Password-xyz' });
    const unknown = await client().post('/api/auth/login').send({ email: uniqueEmail(), password: 'Wrong-Password-xyz' });
    expect(bad.status).toBe(401);
    expect(bad.body).toEqual(unknown.body);
  });

  it('staff with TOTP proceeds to the MFA step, and cannot disable MFA', async () => {
    const u = await staff('support');
    const secret = await enableTotpDirect(u.id);
    const p = await pending(u.email, u.password);
    const full = browserFrom(await withBrowser(p).post('/api/auth/mfa/verify').send({ code: codeAt(secret) }));
    expect((await sessionRow(full.token))!.mfa_verified).toBe(true);
    const r = await withBrowser(full).post('/api/me/mfa/disable').send({ code: codeAt(secret, 1) });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('MFA_REQUIRED_FOR_ROLE');
    expect((await userByEmail(u.email))!.totp_enabled).toBe(true);
  });

  it('customers without TOTP still sign in normally', async () => {
    const u = await registerVerified();
    const r = await client().post('/api/auth/login').send({ email: u.email, password: u.password });
    expect(r.status).toBe(200);
    expect(r.body.mfaRequired).toBe(false);
  });
});

describe('email verification requires the account password', () => {
  async function pendingAccount(password = STRONG_PASSWORD) {
    const email = uniqueEmail();
    expect((await client().post('/api/auth/register').send({ email, password, fullName: 'A B' })).status).toBe(202);
    return { email, token: await latestToken(email, 'auth.verify_email') };
  }

  it('rejects a body without password (400 validation)', async () => {
    const { email, token } = await pendingAccount();
    const r = await client().post('/api/auth/verify-email').send({ token });
    expect(r.status).toBe(400);
    expect((await userByEmail(email))!.status).toBe('pending_verification');
  });

  it('a wrong password does not activate, counts as a failure, and leaves the token redeemable', async () => {
    const { email, token } = await pendingAccount();
    const bad = await client().post('/api/auth/verify-email').send({ token, password: OTHER_STRONG_PASSWORD });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_TOKEN');
    const row = await userByEmail(email);
    expect(row!.status).toBe('pending_verification');
    expect(row!.failed_logins).toBe(1);
    const ok = await client().post('/api/auth/verify-email').send({ token, password: STRONG_PASSWORD });
    expect(ok.status).toBe(200);
    expect((await userByEmail(email))!.status).toBe('active');
  });

  it("a re-registrant's link cannot be activated by the mailbox owner with their own password", async () => {
    const { email } = await pendingAccount(STRONG_PASSWORD); // victim
    await client().post('/api/auth/register').send({ email, password: OTHER_STRONG_PASSWORD, fullName: 'Mallory X' }); // attacker
    const newest = await latestToken(email, 'auth.verify_email');
    const r = await client().post('/api/auth/verify-email').send({ token: newest, password: STRONG_PASSWORD });
    expect(r.status).toBe(400);
    expect((await userByEmail(email))!.status).toBe('pending_verification');
    const login = await client().post('/api/auth/login').send({ email, password: OTHER_STRONG_PASSWORD });
    expect(login.status).toBe(403);
    expect(login.body.error.code).toBe('EMAIL_NOT_VERIFIED');
  });

  it('is refused while the account is temporarily locked, even with the correct password', async () => {
    const { email, token } = await pendingAccount();
    for (let i = 0; i < 5; i++) await client().post('/api/auth/verify-email').send({ token, password: OTHER_STRONG_PASSWORD });
    expect((await userByEmail(email))!.locked_until).not.toBeNull();
    const r = await client().post('/api/auth/verify-email').send({ token, password: STRONG_PASSWORD });
    expect(r.status).toBe(400);
    expect((await userByEmail(email))!.status).toBe('pending_verification');
  });
});

describe('recovery code regeneration revokes other sessions', () => {
  it('keeps the current session and revokes the others', async () => {
    const e = await mfaUserWithRecovery();
    const p = await pending(e.email, e.password);
    const other = browserFrom(await withBrowser(p).post('/api/auth/mfa/verify').send({ code: codeAt(e.secret, 1) }));
    const p2 = await pending(e.email, e.password);
    await query('UPDATE users SET totp_last_step = totp_last_step - 5 WHERE id = $1', [e.id]);
    const current = browserFrom(await withBrowser(p2).post('/api/auth/mfa/verify').send({ code: codeAt(e.secret) }));
    expect((await withBrowser(current).post('/api/me/mfa/recovery-codes')).status).toBe(200);
    expect((await withBrowser(current).get('/api/me')).status).toBe(200);
    expect((await withBrowser(other).get('/api/me')).status).toBe(401);
  });
});
