import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { anon } from '../helpers.js';
import {
  activeSessions,
  createFundedAccount,
  lastAudit,
  mk,
  notificationsFor,
  setUserName,
  staff,
  userRow,
} from './fixtures.js';
import { query, queryOne } from '../../src/core/db.js';

const tag = () => crypto.randomBytes(5).toString('hex');

describe('GET /api/admin/users (search)', () => {
  it('finds by email and name substring, case-insensitively, masked', async () => {
    const t = tag();
    const sup = await mk('support');
    const c = await mk('customer', false, `Alice.${t}@Example.test`);
    await setUserName(c.id, `Alice Wonder${t}`);
    const byEmail = await staff(sup).get(`/api/admin/users?q=ALICE.${t}`);
    expect(byEmail.status).toBe(200);
    expect(byEmail.body.items).toHaveLength(1);
    const item = byEmail.body.items[0];
    expect(item.id).toBe(c.id);
    expect(item.emailMasked).toBe('A***@E***.test');
    expect(item.fullNameMasked).toBe('A*** W***');
    expect(JSON.stringify(byEmail.body)).not.toContain(t);
    expect(item).not.toHaveProperty('email');
    expect(item).not.toHaveProperty('password_hash');
    // Search results carry identity only in masked form: nothing beyond this allow-list.
    expect(Object.keys(item).sort()).toEqual(['createdAt', 'emailMasked', 'fullNameMasked', 'id', 'mfaEnabled', 'role', 'status']);
    const byName = await staff(sup).get(`/api/admin/users?q=wonder${t}`);
    expect(byName.body.items.map((i: { id: string }) => i.id)).toEqual([c.id]);
  });

  it('finds by exact id', async () => {
    const sup = await mk('support');
    const c = await mk('customer');
    const r = await staff(sup).get(`/api/admin/users?q=${c.id}`);
    expect(r.body.items.map((i: { id: string }) => i.id)).toContain(c.id);
  });

  it('treats LIKE wildcards literally', async () => {
    const t = tag();
    const sup = await mk('support');
    const c = await mk('customer', false, `pct${t}@example.test`);
    await setUserName(c.id, `Percent ${t}`);
    // "%" or "_" must not match everything
    const pct = await staff(sup).get(`/api/admin/users?q=${encodeURIComponent('%%%')}`);
    expect(pct.status).toBe(200);
    expect(pct.body.items).toHaveLength(0);
    const us = await staff(sup).get(`/api/admin/users?q=${encodeURIComponent(`pct${t.slice(0, 3)}_`)}`);
    expect(us.body.items).toHaveLength(0);
    const bs = await staff(sup).get(`/api/admin/users?q=${encodeURIComponent('\\%%')}`);
    expect(bs.status).toBe(200);
    expect(bs.body.items).toHaveLength(0);
  });

  it('is safe against SQL injection payloads', async () => {
    const sup = await mk('support');
    for (const q of ["' OR 1=1 --", "x'); DROP TABLE users; --", '"\\\\', "admin' UNION SELECT password_hash FROM users --"]) {
      const r = await staff(sup).get(`/api/admin/users?q=${encodeURIComponent(q)}`);
      expect(r.status).toBe(200);
      expect(r.body.items).toHaveLength(0);
    }
    expect((await queryOne('SELECT 1 AS ok FROM users LIMIT 1'))).toBeTruthy();
  });

  it('filters by role and status and paginates with keyset cursors', async () => {
    const t = tag();
    const sup = await mk('support');
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const u = await mk('customer', false, `page${t}_${i}@example.test`);
      ids.push(u.id);
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const url: string = `/api/admin/users?q=page${t}&role=customer&status=active&limit=2${cursor ? `&cursor=${cursor}` : ''}`;
      const r = await staff(sup).get(url);
      expect(r.status).toBe(200);
      expect(r.body.items.length).toBeLessThanOrEqual(2);
      seen.push(...r.body.items.map((i: { id: string }) => i.id));
      cursor = r.body.nextCursor;
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(new Set(seen)).toEqual(new Set(ids));
    expect(seen).toHaveLength(5);
    const none = await staff(sup).get(`/api/admin/users?q=page${t}&role=admin`);
    expect(none.body.items).toHaveLength(0);
  });

  it('validates query parameters strictly', async () => {
    const sup = await mk('support');
    expect((await staff(sup).get('/api/admin/users?q=a')).status).toBe(400);
    expect((await staff(sup).get('/api/admin/users?q=ab')).status).toBe(400);
    expect((await staff(sup).get(`/api/admin/users?q=${encodeURIComponent('  ab  ')}`)).status).toBe(400);
    expect((await staff(sup).get('/api/admin/users?q=abc')).status).toBe(200);
    expect((await staff(sup).get(`/api/admin/users?q=${'a'.repeat(101)}`)).status).toBe(400);
    expect((await staff(sup).get('/api/admin/users?role=root')).status).toBe(400);
    expect((await staff(sup).get('/api/admin/users?limit=101')).status).toBe(400);
    expect((await staff(sup).get('/api/admin/users?orderBy=email')).status).toBe(400);
    expect((await staff(sup).get('/api/admin/users?cursor=garbage!')).status).toBe(400);
    expect((await staff(sup).get('/api/admin/users?q=ab&q=cd')).status).toBe(400);
  });

  it('audits searches with the reason', async () => {
    const sup = await mk('support');
    await staff(sup).get('/api/admin/users?q=nobody-here');
    const ev = await queryOne<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM audit_log WHERE action='admin.users.search' AND actor_id=$1 ORDER BY seq DESC LIMIT 1`,
      [sup.id],
    );
    expect(ev!.metadata.query).toBe('nobody-here');
    expect(ev!.metadata.accessReason).toBeTruthy();
  });
});

describe('GET /api/admin/users/:id', () => {
  it('returns masked detail with accounts', async () => {
    const sup = await mk('support');
    const c = await mk('customer');
    await query(`UPDATE users SET phone = '+15551234589' WHERE id = $1`, [c.id]);
    const acct = await createFundedAccount(c.id, 12_345n);
    const r = await staff(sup).get(`/api/admin/users/${c.id}`);
    expect(r.status).toBe(200);
    expect(r.body.phoneMasked).toBe('*********89');
    expect(r.body.accounts).toHaveLength(1);
    expect(r.body.accounts[0].id).toBe(acct);
    expect(r.body.accounts[0].balance).toBe('123.45');
    expect(r.body.accounts[0].accountNumberMasked).toMatch(/^\*{8}\d{4}$/);
    const raw = JSON.stringify(r.body);
    expect(raw).not.toContain(c.email);
    expect(raw).not.toContain('5551234589');
    expect(raw).not.toMatch(/password|totp_secret|token_hash/);
    expect(r.body.activeSessions).toBe(1);
  });

  it('404 for unknown users, 400 for malformed ids', async () => {
    const sup = await mk('support');
    expect((await staff(sup).get(`/api/admin/users/${crypto.randomUUID()}`)).status).toBe(404);
    expect((await staff(sup).get('/api/admin/users/1 OR 1=1')).status).toBe(400);
    expect((await staff(sup).get('/api/admin/users/../../me')).status).not.toBe(200);
  });
});

describe('lock / unlock', () => {
  it('support locks a customer: status locked, sessions revoked, notified, audited', async () => {
    const sup = await mk('support');
    const c = await mk('customer');
    expect(await activeSessions(c.id)).toBe(1);
    const r = await staff(sup).post(`/api/admin/users/${c.id}/lock`).send({});
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('locked');
    expect((await userRow(c.id))!.status).toBe('locked');
    expect(await activeSessions(c.id)).toBe(0);
    expect(await notificationsFor(c.id, 'account_locked_by_staff')).toBe(1);
    const ev = await lastAudit('admin.user.lock', c.id);
    expect(ev!.actor_id).toBe(sup.id);
    expect(ev!.metadata.sessionsRevoked).toBe(1);
    // the customer's old session no longer works
    const me = await anon().get('/api/admin/me').set('Cookie', c.cookie);
    expect(me.status).toBe(401);
  });

  it('cannot lock twice; unlock restores active and resets throttle', async () => {
    const sup = await mk('support');
    const c = await mk('customer');
    await query('UPDATE users SET failed_logins = 7 WHERE id = $1', [c.id]);
    expect((await staff(sup).post(`/api/admin/users/${c.id}/lock`).send({})).status).toBe(200);
    expect((await staff(sup).post(`/api/admin/users/${c.id}/lock`).send({})).status).toBe(409);
    const u = await staff(sup).post(`/api/admin/users/${c.id}/unlock`).send({});
    expect(u.status).toBe(200);
    expect(u.body.status).toBe('active');
    const row = await userRow(c.id);
    expect(row!.status).toBe('active');
    expect(row!.failed_logins).toBe(0);
    expect((await staff(sup).post(`/api/admin/users/${c.id}/unlock`).send({})).status).toBe(409);
  });

  it('unlocking an unverified user returns them to pending_verification', async () => {
    const sup = await mk('support');
    const c = await mk('customer');
    await query(`UPDATE users SET email_verified_at = NULL, status = 'locked' WHERE id = $1`, [c.id]);
    const r = await staff(sup).post(`/api/admin/users/${c.id}/unlock`).send({});
    expect(r.body.status).toBe('pending_verification');
  });

  it('closed users cannot be locked', async () => {
    const sup = await mk('support');
    const c = await mk('customer');
    await query(`UPDATE users SET status = 'closed' WHERE id = $1`, [c.id]);
    expect((await staff(sup).post(`/api/admin/users/${c.id}/lock`).send({})).status).toBe(422);
  });

  it('privilege escalation: support cannot lock support, compliance or admin', async () => {
    const sup = await mk('support');
    for (const role of ['support', 'compliance', 'admin'] as const) {
      const victim = await mk(role);
      const r = await staff(sup).post(`/api/admin/users/${victim.id}/lock`).send({});
      expect(r.status, role).toBe(403);
      expect((await userRow(victim.id))!.status).toBe('active');
      expect(await activeSessions(victim.id)).toBe(1);
    }
  });

  it('compliance can lock support but not compliance or admin', async () => {
    const comp = await mk('compliance');
    const sup = await mk('support');
    expect((await staff(comp).post(`/api/admin/users/${sup.id}/lock`).send({})).status).toBe(200);
    const peer = await mk('compliance');
    expect((await staff(comp).post(`/api/admin/users/${peer.id}/lock`).send({})).status).toBe(403);
    const adm = await mk('admin');
    expect((await staff(comp).post(`/api/admin/users/${adm.id}/lock`).send({})).status).toBe(403);
  });

  it('nobody can lock themselves', async () => {
    const adm = await mk('admin');
    const r = await staff(adm).post(`/api/admin/users/${adm.id}/lock`).send({});
    expect(r.status).toBe(403);
    expect((await userRow(adm.id))!.status).toBe('active');
  });

  it('404 for unknown target and rejects unexpected bodies', async () => {
    const sup = await mk('support');
    expect((await staff(sup).post(`/api/admin/users/${crypto.randomUUID()}/lock`).send({})).status).toBe(404);
    const c = await mk('customer');
    expect((await staff(sup).post(`/api/admin/users/${c.id}/lock`).send({ status: 'active' })).status).toBe(400);
  });
});

describe('force sign-out', () => {
  it('revokes all sessions of a customer', async () => {
    const sup = await mk('support');
    const c = await mk('customer');
    const r = await staff(sup).post(`/api/admin/users/${c.id}/sessions/revoke`).send({});
    expect(r.status).toBe(200);
    expect(r.body.revoked).toBe(1);
    expect(await activeSessions(c.id)).toBe(0);
  });

  it('cannot target equal or higher staff', async () => {
    const sup = await mk('support');
    const adm = await mk('admin');
    expect((await staff(sup).post(`/api/admin/users/${adm.id}/sessions/revoke`).send({})).status).toBe(403);
    expect(await activeSessions(adm.id)).toBe(1);
  });
});

describe('role changes', () => {
  it('admin promotes a customer to support: sessions revoked, notified, audited', async () => {
    const adm = await mk('admin');
    const c = await mk('customer');
    await query('UPDATE users SET totp_enabled = true WHERE id = $1', [c.id]);
    const r = await staff(adm).post(`/api/admin/users/${c.id}/role`).send({ role: 'support' });
    expect(r.status).toBe(200);
    expect(r.body.role).toBe('support');
    expect((await userRow(c.id))!.role).toBe('support');
    expect(await activeSessions(c.id)).toBe(0);
    expect(await notificationsFor(c.id, 'role_changed')).toBe(1);
    const ev = await lastAudit('admin.user.role_change', c.id);
    expect(ev!.metadata.fromRole).toBe('customer');
    expect(ev!.metadata.toRole).toBe('support');
  });

  it('refuses to grant any staff role to a user without MFA (409 MFA_REQUIRED)', async () => {
    const adm = await mk('admin');
    const c = await mk('customer');
    for (const role of ['support', 'compliance'] as const) {
      const r = await staff(adm).post(`/api/admin/users/${c.id}/role`).send({ role });
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('MFA_REQUIRED');
    }
    expect((await userRow(c.id))!.role).toBe('customer');
    expect(await activeSessions(c.id)).toBe(1);
    // Staff-to-staff changes are checked too: a support agent without MFA cannot become compliance.
    const sup = await mk('support');
    const s = await staff(adm).post(`/api/admin/users/${sup.id}/role`).send({ role: 'compliance' });
    expect(s.body.error.code).toBe('MFA_REQUIRED');
    // Removing staff privileges never needs MFA.
    expect((await staff(adm).post(`/api/admin/users/${sup.id}/role`).send({ role: 'customer' })).status).toBe(200);
    await query('UPDATE users SET totp_enabled = true WHERE id = $1', [c.id]);
    expect((await staff(adm).post(`/api/admin/users/${c.id}/role`).send({ role: 'compliance' })).status).toBe(200);
  });

  it('admin demotes compliance to customer', async () => {
    const adm = await mk('admin');
    const comp = await mk('compliance');
    const r = await staff(adm).post(`/api/admin/users/${comp.id}/role`).send({ role: 'customer' });
    expect(r.status).toBe(200);
    // demoted user's old session is gone
    expect((await staff(comp).get('/api/admin/me')).status).toBe(401);
  });

  it('only admins can change roles', async () => {
    const c = await mk('customer');
    for (const role of ['support', 'compliance'] as const) {
      const actor = await mk(role);
      const r = await staff(actor).post(`/api/admin/users/${c.id}/role`).send({ role: 'support' });
      expect(r.status).toBe(403);
    }
    expect((await userRow(c.id))!.role).toBe('customer');
  });

  it('nobody can change their own role', async () => {
    const adm = await mk('admin');
    const r = await staff(adm).post(`/api/admin/users/${adm.id}/role`).send({ role: 'customer' });
    expect(r.status).toBe(403);
    expect((await userRow(adm.id))!.role).toBe('admin');
  });

  it('admins cannot mint admins or act on other admins', async () => {
    const adm = await mk('admin');
    const c = await mk('customer');
    expect((await staff(adm).post(`/api/admin/users/${c.id}/role`).send({ role: 'admin' })).status).toBe(403);
    expect((await userRow(c.id))!.role).toBe('customer');
    const other = await mk('admin');
    expect((await staff(adm).post(`/api/admin/users/${other.id}/role`).send({ role: 'customer' })).status).toBe(403);
    expect((await userRow(other.id))!.role).toBe('admin');
  });

  it('the admin population can never drop to zero via the API', async () => {
    const adm = await mk('admin');
    // Every other admin is out of reach (equal rank) and self-demotion is refused.
    expect((await staff(adm).post(`/api/admin/users/${adm.id}/role`).send({ role: 'support' })).status).toBe(403);
    const n = await queryOne<{ n: string }>(`SELECT count(*)::text AS n FROM users WHERE role='admin' AND status='active'`);
    expect(Number(n!.n)).toBeGreaterThanOrEqual(1);
  });

  it('rejects no-op, closed targets and invalid roles', async () => {
    const adm = await mk('admin');
    const c = await mk('customer');
    expect((await staff(adm).post(`/api/admin/users/${c.id}/role`).send({ role: 'customer' })).status).toBe(409);
    expect((await staff(adm).post(`/api/admin/users/${c.id}/role`).send({ role: 'superuser' })).status).toBe(400);
    expect((await staff(adm).post(`/api/admin/users/${c.id}/role`).send({ role: 'support', status: 'active' })).status).toBe(400);
    expect((await staff(adm).post(`/api/admin/users/${c.id}/role`).send({})).status).toBe(400);
    await query(`UPDATE users SET status='closed' WHERE id=$1`, [c.id]);
    expect((await staff(adm).post(`/api/admin/users/${c.id}/role`).send({ role: 'support' })).status).toBe(422);
  });

  it('role check is re-validated inside the transaction (actor demoted mid-flight)', async () => {
    const adm = await mk('admin');
    const c = await mk('customer');
    // Simulate the actor being demoted after the session was loaded: the role in the DB
    // differs from the role the request started with, so the mutation must refuse.
    const { lockActor } = await import('../../src/modules/admin/services/actorGuard.js');
    const { withTransaction } = await import('../../src/core/db.js');
    await query(`UPDATE users SET role='support' WHERE id=$1`, [adm.id]);
    await expect(
      withTransaction((client) => lockActor(client, { id: adm.id, role: 'admin', sessionId: adm.sessionId }, 'users:role')),
    ).rejects.toMatchObject({ status: 403 });
    expect((await userRow(c.id))!.role).toBe('customer');
  });

  it('a demoted actor cannot keep using an old session for privileged routes', async () => {
    const adm = await mk('admin');
    await query(`UPDATE users SET role='support' WHERE id=$1`, [adm.id]);
    const c = await mk('customer');
    const r = await staff(adm).post(`/api/admin/users/${c.id}/role`).send({ role: 'support' });
    expect(r.status).toBe(403);
  });
});
