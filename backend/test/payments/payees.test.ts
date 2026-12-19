import { describe, expect, it } from 'vitest';
import { anon, as, createUser } from '../helpers.js';
import { query, queryOne } from '../../src/core/db.js';
import { decryptPayeeAccountNumber } from '../../src/modules/payments/payeeCrypto.js';
import { ROUTING, addPayee, customer, dropStepUp } from './fixtures.js';

describe('payees: create', () => {
  it('creates a payee with masked output, encryption at rest, cooling-off, audit and notification', async () => {
    const u = await customer();
    const r = await as(u)
      .post('/api/payees')
      .send({ name: 'Jane  Doe', accountNumber: '9876-5432-10', routingNumber: ROUTING.wells, nickname: 'Landlord' });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      name: 'Jane Doe',
      nickname: 'Landlord',
      accountNumberMasked: '••••3210',
      routingNumber: ROUTING.wells,
      currency: 'USD',
      coolingOff: true,
      status: 'active',
    });
    expect(JSON.stringify(r.body)).not.toContain('9876543210');
    const hours = (new Date(r.body.coolingOffUntil).getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThanOrEqual(24.01);

    const row = await queryOne<{ account_number_enc: string; account_number_last4: string }>(
      'SELECT account_number_enc, account_number_last4 FROM payees WHERE id = $1',
      [r.body.id],
    );
    expect(row!.account_number_enc).not.toContain('9876543210');
    expect(decryptPayeeAccountNumber(r.body.id, row!.account_number_enc)).toBe('9876543210');
    // AAD binds ciphertext to its row.
    expect(() => decryptPayeeAccountNumber('00000000-0000-4000-8000-000000000000', row!.account_number_enc)).toThrow();

    const audit = await queryOne(`SELECT action, actor_id FROM audit_log WHERE target_id = $1`, [r.body.id]);
    expect(audit).toMatchObject({ action: 'payments.payee.created', actor_id: u.id });
    const n = await queryOne(`SELECT channel, template FROM notification_outbox WHERE user_id = $1 ORDER BY id DESC LIMIT 1`, [u.id]);
    expect(n).toMatchObject({ channel: 'email', template: 'payments.payee_added' });
  });

  it('requires step-up', async () => {
    const u = await customer({ stepUp: false });
    const r = await as(u).post('/api/payees').send({ name: 'X', accountNumber: '12345678', routingNumber: ROUTING.chase });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('STEP_UP_REQUIRED');
  });

  it('requires authentication and CSRF', async () => {
    const u = await customer();
    expect((await anon().post('/api/payees').send({})).status).toBe(401);
    const noCsrf = await anon()
      .post('/api/payees')
      .set('Cookie', u.cookie)
      .set('Origin', 'http://localhost:5173')
      .send({ name: 'X', accountNumber: '12345678', routingNumber: ROUTING.chase });
    expect(noCsrf.status).toBe(403);
    const cross = await as(u).post('/api/payees').set('Origin', 'https://evil.example').send({});
    expect(cross.status).toBe(403);
  });

  it('rejects staff roles', async () => {
    const staff = await createUser({ role: 'support', stepUp: true });
    const r = await as(staff).post('/api/payees').send({ name: 'X', accountNumber: '12345678', routingNumber: ROUTING.chase });
    expect(r.status).toBe(403);
    expect((await as(staff).get('/api/payees')).status).toBe(403);
  });

  it.each([
    [{ name: 'X', accountNumber: '12345678', routingNumber: '021000022' }, 'bad checksum'],
    [{ name: 'X', accountNumber: '12345678', routingNumber: '990000000' }, 'bad prefix'],
    [{ name: 'X', accountNumber: '12', routingNumber: ROUTING.chase }, 'short account'],
    [{ name: 'X', accountNumber: '000000000', routingNumber: ROUTING.chase }, 'zero account'],
    [{ name: '<b>x</b>', accountNumber: '12345678', routingNumber: ROUTING.chase }, 'markup in name'],
    [{ name: 'Bob\u202E', accountNumber: '12345678', routingNumber: ROUTING.chase }, 'bidi override'],
    [{ name: 'x'.repeat(101), accountNumber: '12345678', routingNumber: ROUTING.chase }, 'long name'],
    [{ name: 'X', accountNumber: '12345678', routingNumber: ROUTING.chase, currency: 'EUR' }, 'unknown key'],
    [{ name: 'X', accountNumber: 12345678, routingNumber: ROUTING.chase }, 'numeric account'],
    [{ accountNumber: '12345678', routingNumber: ROUTING.chase }, 'missing name'],
  ])('rejects invalid input (%#: %s)', async (bodyIn) => {
    const u = await customer();
    const r = await as(u).post('/api/payees').send(bodyIn);
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('BAD_REQUEST');
  });

  it('detects duplicates (after separator normalisation) but allows them for different customers', async () => {
    const u = await customer();
    await addPayee(u, { accountNumber: '55554444', routingNumber: ROUTING.bofa });
    const dup = await as(u).post('/api/payees').send({ name: 'Other name', accountNumber: '5555-4444', routingNumber: ROUTING.bofa });
    expect(dup.status).toBe(409);
    const other = await customer();
    await addPayee(other, { accountNumber: '55554444', routingNumber: ROUTING.bofa });
    // Different routing number is not a duplicate.
    await addPayee(u, { accountNumber: '55554444', routingNumber: ROUTING.chase });
  });

  it('handles concurrent duplicate creation with a single winner', async () => {
    const u = await customer();
    const body = { name: 'Race', accountNumber: '77776666', routingNumber: ROUTING.chase };
    const rs = await Promise.all(Array.from({ length: 5 }, () => as(u).post('/api/payees').send(body)));
    expect(rs.filter((r) => r.status === 201)).toHaveLength(1);
    expect(rs.filter((r) => r.status === 409)).toHaveLength(4);
  });

  it('enforces the active payee cap', async () => {
    const u = await customer();
    // Seed 50 payees directly (the API is rate limited to 10/hour).
    for (let i = 0; i < 50; i++) {
      await query(
        `INSERT INTO payees (id, owner_id, name, account_number_enc, account_number_last4, account_fingerprint, routing_number, cooling_off_until)
         VALUES (gen_random_uuid(), $1, 'Seed', 'v1.x.y.z', '1234', $2, $3, now())`,
        [u.id, i.toString(16).padStart(64, '0'), ROUTING.chase],
      );
    }
    const r = await as(u).post('/api/payees').send({ name: 'One more', accountNumber: '13572468', routingNumber: ROUTING.chase });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('PAYEE_LIMIT');
  });

  it('rate limits payee creation per user', async () => {
    const u = await customer();
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      const r = await as(u)
        .post('/api/payees')
        .send({ name: 'RL', accountNumber: String(20_000_000 + i), routingNumber: ROUTING.chase });
      statuses.push(r.status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 201)).toBe(true);
    expect(statuses[10]).toBe(429);
  });
});

describe('payees: list, get, delete (owner scoping)', () => {
  it('lists only own payees with keyset pagination', async () => {
    const u = await customer();
    const other = await customer();
    const mine = [];
    for (let i = 0; i < 3; i++) mine.push((await addPayee(u)).id);
    await addPayee(other);
    const p1 = await as(u).get('/api/payees?limit=2');
    expect(p1.status).toBe(200);
    expect(p1.body.items).toHaveLength(2);
    expect(p1.body.nextCursor).toBeTruthy();
    const p2 = await as(u).get(`/api/payees?limit=2&cursor=${p1.body.nextCursor}`);
    expect(p2.body.items).toHaveLength(1);
    expect(p2.body.nextCursor).toBeNull();
    const ids = [...p1.body.items, ...p2.body.items].map((p: { id: string }) => p.id).sort();
    expect(ids).toEqual(mine.sort());
    for (const p of [...p1.body.items, ...p2.body.items]) expect(p).not.toHaveProperty('accountNumber');
  });

  it('rejects malformed query params', async () => {
    const u = await customer();
    expect((await as(u).get('/api/payees?limit=1000')).status).toBe(400);
    expect((await as(u).get('/api/payees?cursor=%27%20OR%201%3D1')).status).toBe(400);
    expect((await as(u).get('/api/payees?owner=x')).status).toBe(400);
  });

  it('returns 404 for other customers payees (IDOR) on get and delete', async () => {
    const owner = await customer();
    const attacker = await customer();
    const p = await addPayee(owner);
    expect((await as(attacker).get(`/api/payees/${p.id}`)).status).toBe(404);
    expect((await as(attacker).delete(`/api/payees/${p.id}`)).status).toBe(404);
    const still = await queryOne<{ status: string }>('SELECT status FROM payees WHERE id = $1', [p.id]);
    expect(still!.status).toBe('active');
    expect((await as(owner).get(`/api/payees/${p.id}`)).status).toBe(200);
  });

  it('soft-deletes, hides and allows re-adding with a fresh cooling-off', async () => {
    const u = await customer();
    const p = await addPayee(u, { accountNumber: '24681357' });
    const d = await as(u).delete(`/api/payees/${p.id}`);
    expect(d.status).toBe(204);
    expect((await as(u).get(`/api/payees/${p.id}`)).status).toBe(404);
    expect((await as(u).delete(`/api/payees/${p.id}`)).status).toBe(404);
    const row = await queryOne<{ status: string; deleted_at: Date }>('SELECT status, deleted_at FROM payees WHERE id = $1', [p.id]);
    expect(row!.status).toBe('deleted');
    expect(row!.deleted_at).toBeTruthy();
    const again = await addPayee(u, { accountNumber: '24681357' });
    expect(again.id).not.toBe(p.id);
    expect(again.coolingOff).toBe(true);
  });

  it('rejects malformed ids', async () => {
    const u = await customer();
    expect((await as(u).get('/api/payees/not-a-uuid')).status).toBe(400);
    expect((await as(u).delete('/api/payees/1%27%20OR%201=1')).status).toBe(400);
  });

  it('delete does not require step-up', async () => {
    const u = await customer();
    const p = await addPayee(u);
    await dropStepUp(u);
    expect((await as(u).delete(`/api/payees/${p.id}`)).status).toBe(204);
  });
});
