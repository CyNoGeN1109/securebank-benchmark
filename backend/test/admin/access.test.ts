import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { anon, as } from '../helpers.js';
import { REASON, createFundedAccount, idemKey, lastAudit, mk, staff } from './fixtures.js';
import { queryOne } from '../../src/core/db.js';

/**
 * Router-level access control: who can reach /api/admin at all, and with what.
 */

const ROUTES: { method: 'get' | 'post'; path: (id: string) => string }[] = [
  { method: 'get', path: () => '/api/admin/me' },
  { method: 'get', path: () => '/api/admin/users' },
  { method: 'get', path: (id) => `/api/admin/users/${id}` },
  { method: 'post', path: (id) => `/api/admin/users/${id}/lock` },
  { method: 'post', path: (id) => `/api/admin/users/${id}/unlock` },
  { method: 'post', path: (id) => `/api/admin/users/${id}/role` },
  { method: 'post', path: (id) => `/api/admin/accounts/${id}/freeze` },
  { method: 'post', path: () => '/api/admin/adjustments' },
  { method: 'get', path: () => '/api/admin/approvals' },
  { method: 'post', path: (id) => `/api/admin/approvals/${id}/approve` },
  { method: 'post', path: (id) => `/api/admin/approvals/${id}/reject` },
  { method: 'get', path: () => '/api/admin/audit' },
  { method: 'get', path: () => '/api/admin/audit/verify' },
  { method: 'get', path: () => '/api/admin/reports/ledger-integrity' },
  { method: 'get', path: () => '/api/admin/kyc-queue' },
  { method: 'post', path: (id) => `/api/admin/kyc/${id}/decision` },
];

describe('admin router: authentication and role gate', () => {
  it('rejects anonymous callers on every route with 401', async () => {
    const id = crypto.randomUUID();
    for (const r of ROUTES) {
      const res = await anon()[r.method](r.path(id)).set('X-Access-Reason', REASON).set('Origin', 'http://localhost:5173');
      expect(res.status, `${r.method} ${r.path(id)}`).toBe(401);
    }
  });

  it('rejects customers on every route with 403, even with step-up and a reason', async () => {
    const cust = await mk('customer', true);
    for (const r of ROUTES) {
      const res = await staff(cust)[r.method](r.path(cust.id)).send({});
      expect(res.status, `${r.method} ${r.path(cust.id)}`).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
  });

  it('customer cannot self-approve or self-credit via admin routes', async () => {
    const cust = await mk('customer', true);
    const acct = await createFundedAccount(cust.id, 100n);
    const res = await staff(cust)
      .post('/api/admin/adjustments')
      .set('Idempotency-Key', idemKey())
      .send({ accountId: acct, amount: '1000.00', currency: 'USD', direction: 'credit', reason: 'I deserve more money' });
    expect(res.status).toBe(403);
    const n = await queryOne<{ n: string }>('SELECT count(*)::text AS n FROM admin_adjustment_requests WHERE account_id = $1', [acct]);
    expect(n!.n).toBe('0');
  });

  it('rejects sessions that have not completed MFA', async () => {
    const sup = await mk('support');
    await queryOne('UPDATE sessions SET mfa_verified = false WHERE id = $1', [sup.sessionId]);
    const res = await staff(sup).get('/api/admin/me');
    expect(res.status).toBe(401);
  });

  it('rejects locked staff immediately (status re-read per request)', async () => {
    const sup = await mk('support');
    await queryOne(`UPDATE users SET status = 'locked' WHERE id = $1`, [sup.id]);
    const res = await staff(sup).get('/api/admin/me');
    expect(res.status).toBe(401);
  });

  it('demotion takes effect on the very next request', async () => {
    const comp = await mk('compliance');
    expect((await staff(comp).get('/api/admin/kyc-queue')).status).not.toBe(403);
    await queryOne(`UPDATE users SET role = 'customer' WHERE id = $1`, [comp.id]);
    expect((await staff(comp).get('/api/admin/kyc-queue')).status).toBe(403);
  });
});

describe('X-Access-Reason', () => {
  it('is required on reads', async () => {
    const sup = await mk('support');
    const res = await staff(sup, null).get('/api/admin/users');
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/x-access-reason/i);
  });

  it('is required on mutations', async () => {
    const sup = await mk('support');
    const cust = await mk('customer');
    const res = await staff(sup, null).post(`/api/admin/users/${cust.id}/lock`).send({});
    expect(res.status).toBe(400);
    const row = await queryOne<{ status: string }>('SELECT status FROM users WHERE id = $1', [cust.id]);
    expect(row!.status).toBe('active');
  });

  it('is bounded and must be descriptive', async () => {
    const sup = await mk('support');
    expect((await staff(sup, 'because').get('/api/admin/me')).status).toBe(400);
    expect((await staff(sup, 'x'.repeat(300)).get('/api/admin/me')).status).toBe(400);
    expect((await staff(sup, '1234567890-1234').get('/api/admin/me')).status).toBe(400);
    expect((await staff(sup, 'Reviewing a ticket ok').get('/api/admin/me')).status).toBe(200);
  });

  it('is recorded in the audit trail of reads', async () => {
    const sup = await mk('support');
    const cust = await mk('customer');
    const reason = `Ticket SUP-${crypto.randomInt(1e6)}: verify customer identity`;
    const res = await staff(sup, reason).get(`/api/admin/users/${cust.id}`);
    expect(res.status).toBe(200);
    const ev = await lastAudit('admin.user.view', cust.id);
    expect(ev!.actor_id).toBe(sup.id);
    expect(ev!.actor_role).toBe('support');
    expect(ev!.metadata.accessReason).toBe(reason);
  });
});

describe('CSRF, origin and step-up', () => {
  it('rejects mutations without the CSRF token', async () => {
    const comp = await mk('compliance');
    const cust = await mk('customer');
    const res = await anon()
      .post(`/api/admin/users/${cust.id}/lock`)
      .set('Cookie', comp.cookie)
      .set('Origin', 'http://localhost:5173')
      .set('X-Access-Reason', REASON)
      .send({});
    expect(res.status).toBe(403);
    expect((await queryOne<{ status: string }>('SELECT status FROM users WHERE id=$1', [cust.id]))!.status).toBe('active');
  });

  it('rejects CSRF tokens belonging to another session', async () => {
    const comp = await mk('compliance');
    const other = await mk('compliance');
    const cust = await mk('customer');
    const res = await anon()
      .post(`/api/admin/users/${cust.id}/lock`)
      .set('Cookie', comp.cookie)
      .set('X-CSRF-Token', other.csrf)
      .set('Origin', 'http://localhost:5173')
      .set('X-Access-Reason', REASON)
      .send({});
    expect(res.status).toBe(403);
  });

  it('rejects cross-origin mutations', async () => {
    const comp = await mk('compliance');
    const cust = await mk('customer');
    const res = await staff(comp).post(`/api/admin/users/${cust.id}/lock`).set('Origin', 'https://evil.example').send({});
    expect(res.status).toBe(403);
  });

  it('requires step-up for every mutation', async () => {
    const adm = await mk('admin', false);
    const cust = await mk('customer');
    const acct = await createFundedAccount(cust.id, 0n);
    const id = crypto.randomUUID();
    const attempts = [
      staff(adm).post(`/api/admin/users/${cust.id}/lock`).send({}),
      staff(adm).post(`/api/admin/users/${cust.id}/unlock`).send({}),
      staff(adm).post(`/api/admin/users/${cust.id}/sessions/revoke`).send({}),
      staff(adm).post(`/api/admin/users/${cust.id}/role`).send({ role: 'support' }),
      staff(adm).post(`/api/admin/accounts/${acct}/freeze`).send({}),
      staff(adm).post(`/api/admin/accounts/${acct}/unfreeze`).send({}),
      staff(adm).post('/api/admin/adjustments').set('Idempotency-Key', idemKey())
        .send({ accountId: acct, amount: '1.00', currency: 'USD', direction: 'credit', reason: 'Goodwill credit test' }),
      staff(adm).post(`/api/admin/approvals/${id}/approve`).set('Idempotency-Key', idemKey()).send({}),
      staff(adm).post(`/api/admin/approvals/${id}/reject`).send({ note: 'no' }),
      staff(adm).post(`/api/admin/adjustments/${id}/cancel`).send({}),
      staff(adm).post(`/api/admin/kyc/${cust.id}/decision`).send({ decision: 'approve', note: 'ok fine' }),
    ];
    for (const res of await Promise.all(attempts)) {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('STEP_UP_REQUIRED');
    }
  });

  it('expired step-up windows are refused', async () => {
    const comp = await mk('compliance');
    await queryOne(`UPDATE sessions SET step_up_until = now() - interval '1 second' WHERE id = $1`, [comp.sessionId]);
    const cust = await mk('customer');
    const res = await staff(comp).post(`/api/admin/users/${cust.id}/lock`).send({});
    expect(res.body.error.code).toBe('STEP_UP_REQUIRED');
  });

  it('missing permission yields 403 FORBIDDEN before step-up is considered', async () => {
    const sup = await mk('support', false);
    const cust = await mk('customer');
    const res = await staff(sup).post(`/api/admin/users/${cust.id}/role`).send({ role: 'admin' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it('permission denials are audited', async () => {
    const sup = await mk('support');
    const res = await staff(sup).get('/api/admin/reports/ledger-integrity');
    expect(res.status).toBe(403);
    const ev = await queryOne<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM audit_log WHERE action = 'admin.access_denied' AND actor_id = $1 ORDER BY seq DESC LIMIT 1`,
      [sup.id],
    );
    expect(ev!.metadata.permission).toBe('reports:ledger');
  });
});

describe('GET /api/admin/me', () => {
  it('returns role and effective permissions', async () => {
    const sup = await mk('support');
    const res = await staff(sup).get('/api/admin/me');
    expect(res.status).toBe(200);
    expect(res.body.role).toBe('support');
    expect(res.body.permissions).toContain('users:read');
    expect(res.body.permissions).not.toContain('users:role');
    const adm = await mk('admin');
    expect((await staff(adm).get('/api/admin/me')).body.permissions).toContain('users:role');
  });

  it('rejects unknown query parameters', async () => {
    const sup = await mk('support');
    expect((await staff(sup).get('/api/admin/me?debug=1')).status).toBe(400);
  });

  it('plain helpers.as without reason header is refused', async () => {
    const sup = await mk('support');
    expect((await as(sup).get('/api/admin/me')).status).toBe(400);
  });
});
