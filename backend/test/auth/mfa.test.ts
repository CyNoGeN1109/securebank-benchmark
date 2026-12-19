import { beforeEach, describe, expect, it } from 'vitest';
import { query, queryOne } from '../../src/core/db.js';
import {
  auditFor,
  browserFrom,
  client,
  codeAt,
  countNotifications,
  enableTotpDirect,
  loginBrowser,
  registerVerified,
  resetRateLimits,
  rewindTotp,
  sessionRow,
  userByEmail,
  withBrowser,
  type Browser,
} from './authHelpers.js';
import { currentStep, openUserSecret } from '../../src/modules/auth/totp.js';

beforeEach(resetRateLimits);

/** Register, log in, step up with password, and enrol TOTP through the API. */
async function enrolledUser() {
  const u = await registerVerified();
  const { browser } = await loginBrowser(u.email, u.password);
  expect((await withBrowser(browser).post('/api/auth/step-up').send({ password: u.password })).status).toBe(200);
  const setup = await withBrowser(browser).post('/api/me/mfa/setup');
  expect(setup.status).toBe(200);
  const secret = setup.body.secret as string;
  const en = await withBrowser(browser).post('/api/me/mfa/enable').send({ code: codeAt(secret) });
  expect(en.status, JSON.stringify(en.body)).toBe(200);
  return { ...u, browser, secret, recoveryCodes: en.body.recoveryCodes as string[] };
}

/** Password step of an MFA login: returns the pending browser. */
async function pendingLogin(email: string, password: string): Promise<Browser> {
  const r = await client().post('/api/auth/login').send({ email, password });
  expect(r.status).toBe(200);
  expect(r.body.mfaRequired).toBe(true);
  return browserFrom(r);
}

describe('MFA enrolment', () => {
  it('requires step-up to start setup', async () => {
    const u = await registerVerified();
    const { browser } = await loginBrowser(u.email, u.password);
    // Fresh login without MFA has no step-up window.
    await query('UPDATE sessions SET step_up_until = NULL');
    const r = await withBrowser(browser).post('/api/me/mfa/setup');
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('STEP_UP_REQUIRED');
  });

  it('returns the secret and otpauth URI once, stores the secret encrypted with a row-bound AAD', async () => {
    const e = await enrolledUser();
    expect(e.recoveryCodes).toHaveLength(10);
    const row = await userByEmail(e.email);
    expect(row!.totp_enabled).toBe(true);
    expect(row!.totp_secret_enc).not.toContain(e.secret);
    expect(row!.totp_secret_enc!.startsWith('v1.')).toBe(true);
    expect(openUserSecret(row!.id, row!.totp_secret_enc!)).toBe(e.secret);
    // Enrolment row removed; recovery codes stored hashed.
    expect(await queryOne('SELECT 1 FROM auth_mfa_enrollments WHERE user_id = $1', [row!.id])).toBeUndefined();
    const rc = await query<{ code_hash: string }>('SELECT code_hash FROM auth_recovery_codes WHERE user_id = $1', [row!.id]);
    expect(rc).toHaveLength(10);
    for (const c of e.recoveryCodes) expect(rc.map((x) => x.code_hash)).not.toContain(c);
    expect(await countNotifications(e.email, 'auth.mfa_enabled')).toBe(1);
    const status = await withBrowser(e.browser).get('/api/me/mfa');
    expect(status.body).toEqual({ enabled: true, recoveryCodesRemaining: 10 });
  });

  it('copying an encrypted secret to another user does not decrypt (AAD binding)', async () => {
    const a = await enrolledUser();
    const b = await registerVerified();
    const aRow = await userByEmail(a.email);
    await query('UPDATE users SET totp_secret_enc = $2, totp_enabled = true WHERE id = $1', [b.id, aRow!.totp_secret_enc]);
    const pending = await pendingLogin(b.email, b.password);
    const r = await withBrowser(pending).post('/api/auth/mfa/verify').send({ code: codeAt(a.secret) });
    expect(r.status).toBe(401);
  });

  it('rejects a wrong enable code and limits enrolment attempts', async () => {
    const u = await registerVerified();
    const { browser } = await loginBrowser(u.email, u.password);
    await withBrowser(browser).post('/api/auth/step-up').send({ password: u.password });
    const setup = await withBrowser(browser).post('/api/me/mfa/setup');
    const good = codeAt(setup.body.secret);
    const wrong = good === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) {
      expect((await withBrowser(browser).post('/api/me/mfa/enable').send({ code: wrong })).status).toBe(401);
    }
    // Enrolment discarded after too many attempts; even the right code is now refused.
    const r = await withBrowser(browser).post('/api/me/mfa/enable').send({ code: good });
    expect(r.status).toBe(422);
    expect((await userByEmail(u.email))!.totp_enabled).toBe(false);
  });

  it('rejects enable without a pending enrolment and setup when already enabled', async () => {
    const u = await registerVerified();
    const { browser } = await loginBrowser(u.email, u.password);
    expect((await withBrowser(browser).post('/api/me/mfa/enable').send({ code: '123456' })).status).toBe(422);
    const e = await enrolledUser();
    await query(`UPDATE sessions SET step_up_until = now() + interval '5 minutes' WHERE revoked_at IS NULL AND user_id = $1`, [e.id]);
    expect((await withBrowser(e.browser).post('/api/me/mfa/setup')).status).toBe(409);
  });

  it('expired enrolments cannot be confirmed', async () => {
    const u = await registerVerified();
    const { browser } = await loginBrowser(u.email, u.password);
    await withBrowser(browser).post('/api/auth/step-up').send({ password: u.password });
    const setup = await withBrowser(browser).post('/api/me/mfa/setup');
    await query(`UPDATE auth_mfa_enrollments SET created_at = now() - interval '1 hour', expires_at = now() - interval '1 second' WHERE user_id = $1`, [u.id]);
    expect((await withBrowser(browser).post('/api/me/mfa/enable').send({ code: codeAt(setup.body.secret) })).status).toBe(422);
  });

  it('enabling MFA revokes other sessions', async () => {
    const u = await registerVerified();
    const other = (await loginBrowser(u.email, u.password)).browser;
    const { browser } = await loginBrowser(u.email, u.password);
    await withBrowser(browser).post('/api/auth/step-up').send({ password: u.password });
    const setup = await withBrowser(browser).post('/api/me/mfa/setup');
    await withBrowser(browser).post('/api/me/mfa/enable').send({ code: codeAt(setup.body.secret) });
    expect((await withBrowser(other).get('/api/me')).status).toBe(401);
    expect((await withBrowser(browser).get('/api/me')).status).toBe(200);
  });
});

describe('MFA login', () => {
  it('a password-only session cannot access protected routes', async () => {
    const e = await enrolledUser();
    const pending = await pendingLogin(e.email, e.password);
    expect((await sessionRow(pending.token))!.mfa_verified).toBe(false);
    for (const p of ['/api/me', '/api/me/sessions', '/api/me/security-events']) {
      const r = await withBrowser(pending).get(p);
      expect(r.status, p).toBe(401);
    }
    expect((await withBrowser(pending).post('/api/auth/step-up').send({ code: codeAt(e.secret, 1) })).status).toBe(401);
    expect((await withBrowser(pending).get('/api/auth/session')).body).toEqual({ authenticated: false, mfaPending: true, stepUpActive: false });
  });

  it('completes login with a TOTP code and rotates the session', async () => {
    const e = await enrolledUser();
    const pending = await pendingLogin(e.email, e.password);
    const r = await withBrowser(pending).post('/api/auth/mfa/verify').send({ code: codeAt(e.secret, 1) });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const full = browserFrom(r);
    expect(full.token).not.toBe(pending.token);
    expect(full.csrf).not.toBe(pending.csrf);
    expect((await sessionRow(pending.token))!.revoked_at).not.toBeNull();
    const fresh = await sessionRow(full.token);
    expect(fresh!.mfa_verified).toBe(true);
    expect(fresh!.step_up_until).not.toBeNull();
    expect((await withBrowser(full).get('/api/me')).status).toBe(200);
    expect((await withBrowser(pending).get('/api/me')).status).toBe(401);
    expect((await auditFor(e.id, 'auth.mfa.challenge_succeeded')).length).toBe(1);
  });

  it('rejects replay of a TOTP code that was already used', async () => {
    const e = await enrolledUser();
    const code = codeAt(e.secret, 1);
    const p1 = await pendingLogin(e.email, e.password);
    expect((await withBrowser(p1).post('/api/auth/mfa/verify').send({ code })).status).toBe(200);
    const p2 = await pendingLogin(e.email, e.password);
    const replay = await withBrowser(p2).post('/api/auth/mfa/verify').send({ code });
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe('INVALID_CODE');
  });

  it('rejects a code from an older step once a newer step was accepted', async () => {
    const e = await enrolledUser();
    // Enable consumed the current step; an earlier-step code must now be refused.
    const p = await pendingLogin(e.email, e.password);
    const r = await withBrowser(p).post('/api/auth/mfa/verify').send({ code: codeAt(e.secret, -1) });
    expect(r.status).toBe(401);
  });

  it('concurrent use of the same code succeeds at most once', async () => {
    const e = await enrolledUser();
    const code = codeAt(e.secret, 1);
    const browsers = await Promise.all([1, 2, 3].map(() => pendingLogin(e.email, e.password)));
    const results = await Promise.all(browsers.map((b) => withBrowser(b).post('/api/auth/mfa/verify').send({ code })));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
  });

  it('rejects codes outside the +/-1 step window', async () => {
    const e = await enrolledUser();
    await rewindTotp(e.id, 10);
    const p = await pendingLogin(e.email, e.password);
    const far = codeAt(e.secret, 3);
    const near = [-1, 0, 1].map((o) => codeAt(e.secret, o));
    if (!near.includes(far)) {
      expect((await withBrowser(p).post('/api/auth/mfa/verify').send({ code: far })).status).toBe(401);
    }
  });

  it('accepts a recovery code exactly once', async () => {
    const e = await enrolledUser();
    const rc = e.recoveryCodes[0]!;
    const p1 = await pendingLogin(e.email, e.password);
    const ok = await withBrowser(p1).post('/api/auth/mfa/verify').send({ code: rc.toLowerCase().replace('-', ' ') });
    expect(ok.status).toBe(200);
    expect(await countNotifications(e.email, 'auth.recovery_code_used')).toBe(1);
    const p2 = await pendingLogin(e.email, e.password);
    expect((await withBrowser(p2).post('/api/auth/mfa/verify').send({ code: rc })).status).toBe(401);
    const full = browserFrom(ok);
    expect((await withBrowser(full).get('/api/me/mfa')).body.recoveryCodesRemaining).toBe(9);
  });

  it("one user's recovery code is useless for another user", async () => {
    const a = await enrolledUser();
    const b = await enrolledUser();
    const p = await pendingLogin(b.email, b.password);
    expect((await withBrowser(p).post('/api/auth/mfa/verify').send({ code: a.recoveryCodes[0]! })).status).toBe(401);
  });

  it('requires CSRF on mfa/verify', async () => {
    const e = await enrolledUser();
    const p = await pendingLogin(e.email, e.password);
    expect((await withBrowser(p, { csrf: false }).post('/api/auth/mfa/verify').send({ code: codeAt(e.secret, 1) })).status).toBe(403);
  });

  it('mfa/verify requires a pending session', async () => {
    expect((await client().post('/api/auth/mfa/verify').send({ code: '123456' })).status).toBe(401);
    const u = await registerVerified();
    const { browser } = await loginBrowser(u.email, u.password);
    const r = await withBrowser(browser).post('/api/auth/mfa/verify').send({ code: '123456' });
    expect(r.status).toBe(409);
  });

  it('wrong codes count towards lockout and revoke the pending session when the lock starts', async () => {
    const e = await enrolledUser();
    const p = await pendingLogin(e.email, e.password);
    const good = [-1, 0, 1, 2].map((o) => codeAt(e.secret, o));
    let wrong = '000000';
    while (good.includes(wrong)) wrong = String(Number(wrong) + 111111).padStart(6, '0');
    for (let i = 0; i < 4; i++) {
      expect((await withBrowser(p).post('/api/auth/mfa/verify').send({ code: wrong })).status).toBe(401);
    }
    await resetRateLimits();
    expect((await withBrowser(p).post('/api/auth/mfa/verify').send({ code: wrong })).status).toBe(401);
    const row = await userByEmail(e.email);
    expect(row!.failed_logins).toBe(5);
    expect(row!.locked_until).not.toBeNull();
    expect((await sessionRow(p.token))!.revoked_at).not.toBeNull();
    // Even the right code can no longer be used on that session, and new logins are refused.
    expect((await withBrowser(p).post('/api/auth/mfa/verify').send({ code: codeAt(e.secret, 1) })).status).toBe(401);
    expect((await client().post('/api/auth/login').send({ email: e.email, password: e.password })).status).toBe(401);
  });

  it('rate limits verification attempts per session', async () => {
    const e = await enrolledUser();
    const p = await pendingLogin(e.email, e.password);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      statuses.push((await withBrowser(p).post('/api/auth/mfa/verify').send({ code: '12345x' })).status);
      await query('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1', [e.id]);
    }
    expect(statuses[5]).toBe(429);
  });

  it('pending MFA sessions expire after the verification window', async () => {
    const e = await enrolledUser();
    const p = await pendingLogin(e.email, e.password);
    await query(`UPDATE sessions SET created_at = now() - interval '11 minutes' WHERE id = $1`, [(await sessionRow(p.token))!.id]);
    const r = await withBrowser(p).post('/api/auth/mfa/verify').send({ code: codeAt(e.secret, 1) });
    expect(r.status).toBe(401);
    expect((await sessionRow(p.token))!.revoked_at).not.toBeNull();
  });

  it('accepts users whose TOTP was provisioned directly (arranged state)', async () => {
    const u = await registerVerified();
    const secret = await enableTotpDirect(u.id, currentStep() - 3);
    const p = await pendingLogin(u.email, u.password);
    expect((await withBrowser(p).post('/api/auth/mfa/verify').send({ code: codeAt(secret) })).status).toBe(200);
  });
});

describe('step-up', () => {
  it('password step-up for users without MFA', async () => {
    const u = await registerVerified();
    const { browser } = await loginBrowser(u.email, u.password);
    await query('UPDATE sessions SET step_up_until = NULL WHERE user_id = $1', [u.id]);
    const bad = await withBrowser(browser).post('/api/auth/step-up').send({ password: 'Wrong-Password-xyz' });
    expect(bad.status).toBe(401);
    expect((await sessionRow(browser.token))!.step_up_until).toBeNull();
    const r = await withBrowser(browser).post('/api/auth/step-up').send({ password: u.password });
    expect(r.status).toBe(200);
    expect(new Date(r.body.stepUpUntil).getTime()).toBeGreaterThan(Date.now());
    expect((await sessionRow(browser.token))!.step_up_until).not.toBeNull();
    expect((await withBrowser(browser).post('/api/auth/step-up').send({ code: '123456' })).status).toBe(400);
  });

  it('MFA users must step up with a TOTP code; password alone is refused; recovery codes are refused', async () => {
    const e = await enrolledUser();
    const p = await pendingLogin(e.email, e.password);
    const full = browserFrom(await withBrowser(p).post('/api/auth/mfa/verify').send({ code: codeAt(e.secret, 1) }));
    await query('UPDATE sessions SET step_up_until = NULL WHERE user_id = $1', [e.id]);
    const pw = await withBrowser(full).post('/api/auth/step-up').send({ password: e.password });
    expect(pw.status).toBe(400);
    expect(pw.body.error.code).toBe('CODE_REQUIRED');
    expect((await withBrowser(full).post('/api/auth/step-up').send({ code: e.recoveryCodes[1]! })).status).toBe(400);
    await rewindTotp(e.id);
    expect((await withBrowser(full).post('/api/auth/step-up').send({ code: codeAt(e.secret) })).status).toBe(200);
    // Same code again is a replay.
    await query('UPDATE sessions SET step_up_until = NULL WHERE user_id = $1', [e.id]);
    expect((await withBrowser(full).post('/api/auth/step-up').send({ code: codeAt(e.secret) })).status).toBe(401);
  });

  it('requires a fully authenticated session and CSRF', async () => {
    expect((await client().post('/api/auth/step-up').send({ password: 'x' })).status).toBe(401);
    const u = await registerVerified();
    const { browser } = await loginBrowser(u.email, u.password);
    expect((await withBrowser(browser, { csrf: false }).post('/api/auth/step-up').send({ password: u.password })).status).toBe(403);
  });

  it('is rate limited per session', async () => {
    const u = await registerVerified();
    const { browser } = await loginBrowser(u.email, u.password);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      statuses.push((await withBrowser(browser).post('/api/auth/step-up').send({ password: 'Wrong-Password-xyz' })).status);
      await query('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1', [u.id]);
    }
    expect(statuses[5]).toBe(429);
  });

  it('the step-up window expires', async () => {
    const u = await registerVerified();
    const { browser } = await loginBrowser(u.email, u.password);
    await withBrowser(browser).post('/api/auth/step-up').send({ password: u.password });
    await query(`UPDATE sessions SET step_up_until = now() - interval '1 second' WHERE user_id = $1`, [u.id]);
    expect((await withBrowser(browser).post('/api/me/mfa/setup')).status).toBe(403);
  });
});

describe('MFA disable and recovery code regeneration', () => {
  it('disable requires step-up and a valid second factor, then removes everything', async () => {
    const e = await enrolledUser();
    const other = browserFrom(
      await withBrowser(await pendingLogin(e.email, e.password)).post('/api/auth/mfa/verify').send({ code: codeAt(e.secret, 1) }),
    );
    await query('UPDATE sessions SET step_up_until = NULL WHERE user_id = $1', [e.id]);
    const p = await pendingLogin(e.email, e.password);
    await rewindTotp(e.id);
    const full = browserFrom(await withBrowser(p).post('/api/auth/mfa/verify').send({ code: codeAt(e.secret) }));
    await query('UPDATE sessions SET step_up_until = NULL WHERE user_id = $1', [e.id]);
    expect((await withBrowser(full).post('/api/me/mfa/disable').send({ code: e.recoveryCodes[0]! })).status).toBe(403);

    await query(`UPDATE sessions SET step_up_until = now() + interval '5 minutes' WHERE id = $1`, [(await sessionRow(full.token))!.id]);
    expect((await withBrowser(full).post('/api/me/mfa/disable').send({ code: 'ZZZZZ-ZZZZZ' })).status).toBe(401);
    expect((await userByEmail(e.email))!.totp_enabled).toBe(true);

    const r = await withBrowser(full).post('/api/me/mfa/disable').send({ code: e.recoveryCodes[0]! });
    expect(r.status).toBe(200);
    const row = await userByEmail(e.email);
    expect(row!.totp_enabled).toBe(false);
    expect(row!.totp_secret_enc).toBeNull();
    expect(await queryOne('SELECT 1 FROM auth_recovery_codes WHERE user_id = $1', [e.id])).toBeUndefined();
    expect((await withBrowser(other).get('/api/me')).status).toBe(401);
    expect(await countNotifications(e.email, 'auth.mfa_disabled')).toBe(1);
    expect((await client().post('/api/auth/login').send({ email: e.email, password: e.password })).body.mfaRequired).toBe(false);
  });

  it('regenerating recovery codes invalidates the old ones (step-up required)', async () => {
    const e = await enrolledUser();
    await query('UPDATE sessions SET step_up_until = NULL WHERE user_id = $1', [e.id]);
    expect((await withBrowser(e.browser).post('/api/me/mfa/recovery-codes')).status).toBe(403);
    await query(`UPDATE sessions SET step_up_until = now() + interval '5 minutes' WHERE user_id = $1 AND revoked_at IS NULL`, [e.id]);
    const r = await withBrowser(e.browser).post('/api/me/mfa/recovery-codes');
    expect(r.status).toBe(200);
    const fresh = r.body.recoveryCodes as string[];
    expect(fresh).toHaveLength(10);
    expect(fresh.some((c) => e.recoveryCodes.includes(c))).toBe(false);
    const p = await pendingLogin(e.email, e.password);
    expect((await withBrowser(p).post('/api/auth/mfa/verify').send({ code: e.recoveryCodes[0]! })).status).toBe(401);
    expect((await withBrowser(p).post('/api/auth/mfa/verify').send({ code: fresh[0]! })).status).toBe(200);
  });

  it('disable/regenerate on an account without MFA is a conflict', async () => {
    const u = await registerVerified();
    const { browser } = await loginBrowser(u.email, u.password);
    await withBrowser(browser).post('/api/auth/step-up').send({ password: u.password });
    expect((await withBrowser(browser).post('/api/me/mfa/disable').send({ code: '123456' })).status).toBe(409);
    expect((await withBrowser(browser).post('/api/me/mfa/recovery-codes')).status).toBe(409);
  });
});
