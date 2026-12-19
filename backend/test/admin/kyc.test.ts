import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { as, lastAudit, mk, notificationsFor, staff, submitKyc, useKycTable } from './fixtures.js';
import { query, queryOne } from '../../src/core/db.js';

useKycTable();

const kycOf = (userId: string) =>
  queryOne<{ status: string; reviewed_by: string | null; review_note: string | null }>(
    'SELECT status, reviewed_by, review_note FROM kyc_profiles WHERE user_id = $1',
    [userId],
  );

describe('GET /api/admin/kyc-queue', () => {
  it('lists submitted profiles FIFO, masked, with keyset pagination', async () => {
    const comp = await mk('compliance');
    // far-past submission times put these at the head of the FIFO queue, in a known order
    const base = Date.UTC(2001, 0, 1) + crypto.randomInt(1_000_000) * 1000;
    const users = [];
    for (let i = 0; i < 3; i++) {
      const u = await mk('customer');
      await submitKyc(u.id, new Date(base + i * 1000));
      users.push(u);
    }
    const p1 = await staff(comp).get('/api/admin/kyc-queue?limit=100');
    expect(p1.status).toBe(200);
    const ids = p1.body.items.map((i: { userId: string }) => i.userId);
    const positions = users.map((u) => ids.indexOf(u.id));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    const item = p1.body.items.find((i: { userId: string }) => i.userId === users[0]!.id);
    expect(item.emailMasked).toMatch(/^u\*\*\*@e\*\*\*\.test$/);
    expect(JSON.stringify(p1.body)).not.toContain(users[0]!.email);

    const seen: string[] = [];
    let cursor: string | null = null;
    let guard = 0;
    do {
      const url: string = `/api/admin/kyc-queue?limit=2${cursor ? `&cursor=${cursor}` : ''}`;
      const r = await staff(comp).get(url);
      seen.push(...r.body.items.map((i: { userId: string }) => i.userId));
      cursor = r.body.nextCursor;
    } while (cursor && !users.every((u) => seen.includes(u.id)) && ++guard < 500);
    expect(new Set(seen).size).toBe(seen.length);
    for (const u of users) expect(seen).toContain(u.id);
  });

  it('support cannot read the queue', async () => {
    const sup = await mk('support');
    expect((await staff(sup).get('/api/admin/kyc-queue')).status).toBe(403);
  });

  it('validates status filter', async () => {
    const comp = await mk('compliance');
    expect((await staff(comp).get('/api/admin/kyc-queue?status=pending')).status).toBe(400);
    expect((await staff(comp).get('/api/admin/kyc-queue?status=approved')).status).toBe(200);
  });
});

describe('POST /api/admin/kyc/:userId/decision', () => {
  it('approves a submitted profile, notifies and audits', async () => {
    const comp = await mk('compliance');
    const cust = await mk('customer');
    await submitKyc(cust.id);
    const r = await staff(comp).post(`/api/admin/kyc/${cust.id}/decision`).send({ decision: 'approve', note: 'Documents verified' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ userId: cust.id, status: 'approved', reviewedBy: comp.id });
    expect(await kycOf(cust.id)).toMatchObject({ status: 'approved', reviewed_by: comp.id, review_note: 'Documents verified' });
    // Uses the kyc module's templates, delivered in-app and by email.
    expect(await notificationsFor(cust.id, 'kyc.approved')).toBe(2);
    expect(await notificationsFor(cust.id, 'kyc_approved')).toBe(0);
    expect(r.body.customerMessage).toBeNull();
    expect((await lastAudit('admin.kyc.approve', cust.id))!.actor_id).toBe(comp.id);
  });

  it('rejects a submitted profile', async () => {
    const adm = await mk('admin');
    const cust = await mk('customer');
    await submitKyc(cust.id);
    const r = await staff(adm).post(`/api/admin/kyc/${cust.id}/decision`).send({ decision: 'reject', note: 'Document expired' });
    expect(r.status).toBe(200);
    expect((await kycOf(cust.id))!.status).toBe('rejected');
    expect(await notificationsFor(cust.id, 'kyc.rejected')).toBe(2);
  });

  it('keeps the internal note away from the customer and shows only the customer message', async () => {
    const comp = await mk('compliance');
    const cust = await mk('customer');
    await submitKyc(cust.id);
    const r = await staff(comp)
      .post(`/api/admin/kyc/${cust.id}/decision`)
      .send({ decision: 'reject', note: 'Possible sanctions match; escalate to MLRO', customerMessage: 'Please upload a clearer passport photo' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ reviewNote: 'Possible sanctions match; escalate to MLRO', customerMessage: 'Please upload a clearer passport photo' });
    const st = await as(cust).get('/api/kyc/status');
    expect(st.body.customerMessage).toBe('Please upload a clearer passport photo');
    expect(JSON.stringify(st.body)).not.toContain('sanctions');
    const inbox = await as(cust).get('/api/notifications');
    expect(JSON.stringify(inbox.body)).not.toContain('sanctions');
    const q = await staff(comp).get('/api/admin/kyc-queue?status=rejected&limit=100');
    const item = q.body.items.find((i: { userId: string }) => i.userId === cust.id);
    expect(item).toMatchObject({ reviewNote: 'Possible sanctions match; escalate to MLRO', customerMessage: 'Please upload a clearer passport photo' });
    // validation: bounded, control characters rejected, unknown fields rejected
    const other = await mk('customer');
    await submitKyc(other.id);
    const url = `/api/admin/kyc/${other.id}/decision`;
    expect((await staff(comp).post(url).send({ decision: 'reject', note: 'blurry', customerMessage: 'x'.repeat(1001) })).status).toBe(400);
    expect((await staff(comp).post(url).send({ decision: 'reject', note: 'blurry', customerMessage: 'bad\u0007msg' })).status).toBe(400);
    expect((await staff(comp).post(url).send({ decision: 'reject', note: 'blurry', message: 'typo field' })).status).toBe(400);
  });

  it('only submitted profiles can be decided; decisions are final', async () => {
    const comp = await mk('compliance');
    const cust = await mk('customer');
    await query(`INSERT INTO kyc_profiles (user_id, status) VALUES ($1, 'not_started')`, [cust.id]);
    expect((await staff(comp).post(`/api/admin/kyc/${cust.id}/decision`).send({ decision: 'approve', note: 'looks fine' })).status).toBe(409);
    await submitKyc(cust.id);
    expect((await staff(comp).post(`/api/admin/kyc/${cust.id}/decision`).send({ decision: 'reject', note: 'blurry' })).status).toBe(200);
    expect((await staff(comp).post(`/api/admin/kyc/${cust.id}/decision`).send({ decision: 'approve', note: 'override' })).status).toBe(409);
    expect((await kycOf(cust.id))!.status).toBe('rejected');
  });

  it('cannot decide own KYC', async () => {
    const comp = await mk('compliance');
    await submitKyc(comp.id);
    const r = await staff(comp).post(`/api/admin/kyc/${comp.id}/decision`).send({ decision: 'approve', note: 'me myself' });
    expect(r.status).toBe(403);
    expect((await kycOf(comp.id))!.status).toBe('submitted');
  });

  it('cannot decide KYC of equal or higher staff', async () => {
    const comp = await mk('compliance');
    const peer = await mk('compliance');
    const adm = await mk('admin');
    await submitKyc(peer.id);
    await submitKyc(adm.id);
    expect((await staff(comp).post(`/api/admin/kyc/${peer.id}/decision`).send({ decision: 'approve', note: 'buddy' })).status).toBe(403);
    expect((await staff(comp).post(`/api/admin/kyc/${adm.id}/decision`).send({ decision: 'approve', note: 'boss' })).status).toBe(403);
  });

  it('support cannot decide', async () => {
    const sup = await mk('support');
    const cust = await mk('customer');
    await submitKyc(cust.id);
    expect((await staff(sup).post(`/api/admin/kyc/${cust.id}/decision`).send({ decision: 'approve', note: 'ok then' })).status).toBe(403);
    expect((await kycOf(cust.id))!.status).toBe('submitted');
  });

  it('concurrent decisions: exactly one wins', async () => {
    const a = await mk('compliance');
    const b = await mk('admin');
    const cust = await mk('customer');
    await submitKyc(cust.id);
    const res = await Promise.all([
      staff(a).post(`/api/admin/kyc/${cust.id}/decision`).send({ decision: 'approve', note: 'approve it' }),
      staff(b).post(`/api/admin/kyc/${cust.id}/decision`).send({ decision: 'reject', note: 'reject it' }),
    ]);
    expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it('validates input', async () => {
    const comp = await mk('compliance');
    const cust = await mk('customer');
    await submitKyc(cust.id);
    const url = `/api/admin/kyc/${cust.id}/decision`;
    expect((await staff(comp).post(url).send({ decision: 'approved', note: 'typo' })).status).toBe(400);
    expect((await staff(comp).post(url).send({ decision: 'approve' })).status).toBe(400);
    expect((await staff(comp).post(url).send({ decision: 'approve', note: 'ok!', reviewedBy: comp.id })).status).toBe(400);
    expect((await staff(comp).post(url).send({ decision: 'approve', note: 'x'.repeat(1001) })).status).toBe(400);
    expect((await staff(comp).post('/api/admin/kyc/not-a-uuid/decision').send({ decision: 'approve', note: 'fine' })).status).toBe(400);
    expect((await staff(comp).post(`/api/admin/kyc/${crypto.randomUUID()}/decision`).send({ decision: 'approve', note: 'fine' })).status).toBe(404);
  });
});
