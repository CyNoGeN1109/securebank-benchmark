import { beforeEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { query, queryOne } from '../../src/core/db.js';
import { audit } from '../../src/core/audit.js';
import {
  auditFor,
  client,
  countNotifications,
  loginBrowser,
  OTHER_STRONG_PASSWORD,
  registerVerified,
  resetRateLimits,
  sessionRow,
  setCookieLines,
  withBrowser,
} from './authHelpers.js';
import { as, createUser } from '../helpers.js';

beforeEach(resetRateLimits);

describe('GET/PATCH /api/me', () => {
  it('requires authentication', async () => {
    expect((await client().get('/api/me')).status).toBe(401);
    expect((await client().post('/api/me/password')).status).toBe(401);
  });

  it('returns the profile with an allow-listed shape', async () => {
    const u = await createUser();
    const r = await as(u).get('/api/me');
    expect(r.status).toBe(200);
    expect(Object.keys(r.body).sort()).toEqual(
      ['createdAt', 'email', 'emailVerified', 'fullName', 'id', 'mfaEnabled', 'passwordChangedAt', 'phone', 'role'].sort(),
    );
    expect(r.body.id).toBe(u.id);
    expect(r.body.mfaEnabled).toBe(false);
  });

  it('updates name and phone, audits field names only, and notifies', async () => {
    const u = await createUser();
    const r = await as(u).patch('/api/me').send({ fullName: '  Grace   Hopper ', phone: '+44 20 7946 0958' });
    expect(r.status).toBe(200);
    expect(r.body.fullName).toBe('Grace Hopper');
    expect(r.body.phone).toBe('+442079460958');
    const ev = await auditFor(u.id, 'auth.profile.updated');
    expect(ev[0]!.metadata).toEqual({ fields: ['fullName', 'phone'] });
    expect(JSON.stringify(ev)).not.toContain('+442079460958');
    expect(await countNotifications(u.email, 'auth.profile_changed')).toBe(1);
    const cleared = await as(u).patch('/api/me').send({ phone: null });
    expect(cleared.body.phone).toBeNull();
  });

  it('rejects edits of email, role or unknown fields and empty patches', async () => {
    const u = await createUser();
    for (const b of [{ email: 'x@evil.test' }, { role: 'admin' }, { fullName: 'A', isAdmin: true }, {}, { fullName: '' }, { phone: 'abc' }]) {
      expect((await as(u).patch('/api/me').send(b)).status, JSON.stringify(b)).toBe(400);
    }
    expect((await as(u).get('/api/me')).body.role).toBe('customer');
  });

  it('PATCH requires CSRF', async () => {
    const u = await createUser();
    const res = await withBrowser({ token: '', csrf: u.csrf, cookie: u.cookie }, { csrf: false })
      .patch('/api/me')
      .send({ fullName: 'No Csrf' });
    expect(res.status).toBe(403);
    expect((await as(u).get('/api/me')).body.fullName).toBe('Test User');
  });
});

describe('POST /api/me/password', () => {
  it('requires step-up', async () => {
    const u = await createUser();
    const r = await as(u).post('/api/me/password').send({ currentPassword: 'x', newPassword: OTHER_STRONG_PASSWORD });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('STEP_UP_REQUIRED');
  });

  it('changes the password, keeps the current session and revokes the others', async () => {
    const u = await registerVerified();
    const other = (await loginBrowser(u.email, u.password)).browser;
    const { browser } = await loginBrowser(u.email, u.password);
    await withBrowser(browser).post('/api/auth/step-up').send({ password: u.password });
    const r = await withBrowser(browser).post('/api/me/password').send({ currentPassword: u.password, newPassword: OTHER_STRONG_PASSWORD });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ status: 'changed', revokedSessions: 1 });
    expect((await withBrowser(browser).get('/api/me')).status).toBe(200);
    expect((await withBrowser(other).get('/api/me')).status).toBe(401);
    expect(await countNotifications(u.email, 'auth.password_changed')).toBe(1);
    expect((await client().post('/api/auth/login').send({ email: u.email, password: OTHER_STRONG_PASSWORD })).status).toBe(200);
  });

  it('rejects a wrong current password and counts it as a failure', async () => {
    const u = await registerVerified();
    const { browser } = await loginBrowser(u.email, u.password);
    await withBrowser(browser).post('/api/auth/step-up').send({ password: u.password });
    const r = await withBrowser(browser).post('/api/me/password').send({ currentPassword: 'Wrong-Password-xyz', newPassword: OTHER_STRONG_PASSWORD });
    expect(r.status).toBe(401);
    expect((await auditFor(u.id, 'auth.password.change_failed')).length).toBe(1);
  });

  it('rejects weak and recently used passwords', async () => {
    const u = await registerVerified();
    const { browser } = await loginBrowser(u.email, u.password);
    await withBrowser(browser).post('/api/auth/step-up').send({ password: u.password });
    expect((await withBrowser(browser).post('/api/me/password').send({ currentPassword: u.password, newPassword: 'qwertyuiop123' })).status).toBe(422);
    const same = await withBrowser(browser).post('/api/me/password').send({ currentPassword: u.password, newPassword: u.password });
    expect(same.body.error.code).toBe('PASSWORD_REUSED');
    expect((await withBrowser(browser).post('/api/me/password').send({ currentPassword: u.password, newPassword: OTHER_STRONG_PASSWORD })).status).toBe(200);
    // Changing back to the previous password is refused (history).
    await withBrowser(browser).post('/api/auth/step-up').send({ password: OTHER_STRONG_PASSWORD });
    const back = await withBrowser(browser).post('/api/me/password').send({ currentPassword: OTHER_STRONG_PASSWORD, newPassword: u.password });
    expect(back.status).toBe(422);
    expect(back.body.error.code).toBe('PASSWORD_REUSED');
  });
});

describe('/api/me/sessions', () => {
  it('lists only the caller own active sessions and marks the current one', async () => {
    const u = await registerVerified();
    const a = (await loginBrowser(u.email, u.password)).browser;
    const b = (await loginBrowser(u.email, u.password)).browser;
    const stranger = await createUser();
    const r = await withBrowser(b).get('/api/me/sessions');
    expect(r.status).toBe(200);
    expect(r.body.items).toHaveLength(2);
    const ids = r.body.items.map((s: { id: string }) => s.id);
    expect(ids).toContain((await sessionRow(a.token))!.id);
    expect(ids).not.toContain(stranger.sessionId);
    expect(r.body.items.filter((s: { current: boolean }) => s.current)).toHaveLength(1);
    for (const s of r.body.items) {
      expect(Object.keys(s).sort()).toEqual(['createdAt', 'current', 'expiresAt', 'id', 'ip', 'lastSeenAt', 'mfaVerified', 'userAgent']);
    }
  });

  it('paginates with an opaque keyset cursor', async () => {
    const u = await registerVerified();
    let last;
    for (let i = 0; i < 3; i++) last = (await loginBrowser(u.email, u.password)).browser;
    const p1 = await withBrowser(last!).get('/api/me/sessions?limit=2');
    expect(p1.body.items).toHaveLength(2);
    expect(p1.body.nextCursor).toBeTruthy();
    const p2 = await withBrowser(last!).get(`/api/me/sessions?limit=2&cursor=${p1.body.nextCursor}`);
    expect(p2.body.items).toHaveLength(1);
    expect(p2.body.nextCursor).toBeNull();
    expect((await withBrowser(last!).get('/api/me/sessions?cursor=%27%3B--')).status).toBe(400);
    expect((await withBrowser(last!).get('/api/me/sessions?limit=1000')).status).toBe(400);
    expect((await withBrowser(last!).get('/api/me/sessions?userId=x')).status).toBe(400);
  });

  it("cannot revoke another user's session (IDOR -> 404, target untouched)", async () => {
    const attacker = await createUser();
    const victim = await createUser();
    const r = await as(attacker).delete(`/api/me/sessions/${victim.sessionId}`);
    expect(r.status).toBe(404);
    expect((await as(victim).get('/api/me')).status).toBe(200);
  });

  it('returns 404 for unknown ids and 400 for malformed ids', async () => {
    const u = await createUser();
    expect((await as(u).delete(`/api/me/sessions/${crypto.randomUUID()}`)).status).toBe(404);
    expect((await as(u).delete('/api/me/sessions/not-a-uuid')).status).toBe(400);
    expect((await as(u).delete("/api/me/sessions/1' OR '1'='1")).status).toBe(400);
  });

  it('revokes one of the own sessions; revoking the current one clears cookies', async () => {
    const u = await registerVerified();
    const a = (await loginBrowser(u.email, u.password)).browser;
    const b = (await loginBrowser(u.email, u.password)).browser;
    const aId = (await sessionRow(a.token))!.id;
    expect((await withBrowser(b).delete(`/api/me/sessions/${aId}`)).status).toBe(204);
    expect((await withBrowser(a).get('/api/me')).status).toBe(401);
    // Revoking an already revoked session is a 404.
    expect((await withBrowser(b).delete(`/api/me/sessions/${aId}`)).status).toBe(404);
    const bId = (await sessionRow(b.token))!.id;
    const self = await withBrowser(b).delete(`/api/me/sessions/${bId}`);
    expect(self.status).toBe(204);
    expect(setCookieLines(self).some((l) => l.startsWith('sb_session=;'))).toBe(true);
    expect((await withBrowser(b).get('/api/me')).status).toBe(401);
  });

  it('revoke-others keeps only the current session', async () => {
    const u = await registerVerified();
    const a = (await loginBrowser(u.email, u.password)).browser;
    const b = (await loginBrowser(u.email, u.password)).browser;
    const c = (await loginBrowser(u.email, u.password)).browser;
    const r = await withBrowser(c).post('/api/me/sessions/revoke-others');
    expect(r.status).toBe(200);
    expect(r.body.revokedCount).toBe(2);
    expect((await withBrowser(a).get('/api/me')).status).toBe(401);
    expect((await withBrowser(b).get('/api/me')).status).toBe(401);
    expect((await withBrowser(c).get('/api/me')).status).toBe(200);
  });

  it('session revocation requires CSRF', async () => {
    const u = await registerVerified();
    const a = (await loginBrowser(u.email, u.password)).browser;
    const b = (await loginBrowser(u.email, u.password)).browser;
    const aId = (await sessionRow(a.token))!.id;
    expect((await withBrowser(b, { csrf: false }).delete(`/api/me/sessions/${aId}`)).status).toBe(403);
    expect((await withBrowser(b, { csrf: false }).post('/api/me/sessions/revoke-others')).status).toBe(403);
    expect((await withBrowser(a).get('/api/me')).status).toBe(200);
  });

  it("a different user's CSRF token does not work with my session", async () => {
    const u = await createUser();
    const other = await createUser();
    const r = await withBrowser({ token: '', csrf: other.csrf, cookie: u.cookie }).post('/api/me/sessions/revoke-others');
    expect(r.status).toBe(403);
  });
});

describe('GET /api/me/security-events', () => {
  it("returns the caller's own allow-listed events, newest first", async () => {
    const u = await registerVerified();
    await client().post('/api/auth/login').send({ email: u.email, password: 'Wrong-Password-xyz' });
    const { browser } = await loginBrowser(u.email, u.password);
    const r = await withBrowser(browser).get('/api/me/security-events');
    expect(r.status).toBe(200);
    const types = r.body.items.map((e: { type: string }) => e.type);
    expect(types[0]).toBe('auth.login.succeeded');
    expect(types).toContain('auth.login.failed');
    expect(types).toContain('auth.email_verification.completed');
    // Internal events not in the allow list are hidden.
    expect(types).not.toContain('auth.email_verification.sent');
    for (const e of r.body.items) expect(Object.keys(e).sort()).toEqual(['description', 'details', 'id', 'ip', 'occurredAt', 'type']);
  });

  it("never returns other users' events", async () => {
    const a = await createUser();
    const b = await createUser();
    await as(b).patch('/api/me').send({ fullName: 'Bee Bee' });
    const r = await as(a).get('/api/me/security-events');
    expect(r.body.items).toHaveLength(0);
  });

  it('hides staff identity/IP and non-allow-listed metadata', async () => {
    const u = await createUser();
    const staff = await createUser({ role: 'admin' });
    await audit({
      actorId: staff.id,
      actorRole: 'admin',
      action: 'auth.session.revoked',
      targetType: 'user',
      targetId: u.id,
      ip: '10.9.8.7',
      metadata: { reason: 'support request', internalNote: 'secret staff note', sessionId: 'x' },
    });
    await audit({ actorId: staff.id, actorRole: 'admin', action: 'admin.user.viewed', targetType: 'user', targetId: u.id, metadata: {} });
    const r = await as(u).get('/api/me/security-events');
    expect(r.body.items).toHaveLength(1);
    const e = r.body.items[0];
    expect(e.ip).toBeNull();
    expect(e.details).toEqual({ reason: 'support request' });
    expect(JSON.stringify(r.body)).not.toContain(staff.id);
    expect(JSON.stringify(r.body)).not.toContain('secret staff note');
  });

  it('paginates and validates cursors', async () => {
    const u = await createUser();
    for (let i = 0; i < 3; i++) await as(u).patch('/api/me').send({ fullName: `Name ${i}` });
    const p1 = await as(u).get('/api/me/security-events?limit=2');
    expect(p1.body.items).toHaveLength(2);
    const p2 = await as(u).get(`/api/me/security-events?limit=2&cursor=${p1.body.nextCursor}`);
    expect(p2.body.items).toHaveLength(1);
    expect(p2.body.items[0].id).not.toBe(p1.body.items[1].id);
    expect((await as(u).get('/api/me/security-events?cursor=e30')).status).toBe(400);
  });

  it('orders events by numeric sequence, not lexically (crosses a digit-count boundary)', async () => {
    const u = await createUser();
    await as(u).patch('/api/me').send({ fullName: 'Before Boundary' });
    const cur = await queryOne<{ n: string }>(`SELECT max(seq)::text AS n FROM audit_log`);
    // Jump the sequence to the next power of ten so the next id has one more digit.
    const next = 10n ** BigInt(cur!.n.length);
    await query(`SELECT setval(pg_get_serial_sequence('audit_log', 'seq'), $1::bigint, false)`, [next.toString()]);
    await as(u).patch('/api/me').send({ fullName: 'After Boundary' });
    const r = await as(u).get('/api/me/security-events');
    const ids = r.body.items.map((e: { id: string }) => BigInt(e.id));
    expect(ids[0]).toBe(next);
    for (let i = 0; i < ids.length - 1; i++) expect(ids[i] > ids[i + 1]).toBe(true);
    const p1 = await as(u).get('/api/me/security-events?limit=1');
    const p2 = await as(u).get(`/api/me/security-events?limit=1&cursor=${p1.body.nextCursor}`);
    expect(BigInt(p2.body.items[0].id)).toBeLessThan(next);
  });

  it('audit chain stays linear while auth events are written', async () => {
    const rows = await query<{ seq: string; prev_hash: string; hash: string }>(
      'SELECT a.seq::text AS seq, a.prev_hash, a.hash FROM audit_log a ORDER BY a.seq DESC LIMIT 50',
    );
    for (let i = 0; i < rows.length - 1; i++) expect(rows[i]!.prev_hash).toBe(rows[i + 1]!.hash);
  });
});
