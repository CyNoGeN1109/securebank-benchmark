import { describe, expect, it } from 'vitest';
import { anon, as, createFundedAccount, createUser } from '../helpers.js';
import { query, queryOne } from '../../src/core/db.js';
import { panFingerprint } from '../../src/modules/cards/pan.js';
import { auditActions, cardSecrets, notifications, setupCard } from './util.js';

describe('cards: issuance', () => {
  it('issues a masked debit card on an owned account', async () => {
    const u = await createUser();
    const accountId = await createFundedAccount(u.id, 0n);
    const r = await as(u).post('/api/cards').send({ accountId, kind: 'debit' });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      accountId,
      kind: 'debit',
      status: 'active',
      cardholderName: 'TEST USER',
      pinSet: false,
      pinLocked: false,
      expired: false,
      limits: { dailySpend: '2500.00', atmDaily: '500.00', ecommerceEnabled: true, internationalEnabled: false, currency: 'USD' },
    });
    expect(r.body.panMasked).toBe(`•••• •••• •••• ${r.body.last4}`);
    const json = JSON.stringify(r.body);
    expect(json).not.toMatch(/\d{12,}/);
    expect(r.body).not.toHaveProperty('pan');
    expect(r.body).not.toHaveProperty('cvv');
    expect(r.body).not.toHaveProperty('panEnc');
    expect(r.body).not.toHaveProperty('pinHash');
  });

  it('stores only ciphertext, a keyed fingerprint and last4', async () => {
    const f = await setupCard();
    const row = await queryOne<{ pan_enc: string; cvv_enc: string; pan_fingerprint: string; last4: string; bin: string }>(
      'SELECT pan_enc, cvv_enc, pan_fingerprint, last4, bin FROM cards WHERE id = $1',
      [f.cardId],
    );
    expect(row!.pan_enc.startsWith('v1.')).toBe(true);
    expect(row!.pan_enc).not.toContain(f.pan);
    expect(row!.cvv_enc).not.toContain(f.cvv);
    expect(row!.pan_fingerprint).toBe(panFingerprint(f.pan));
    expect(row!.last4).toBe(f.pan.slice(-4));
    expect(row!.bin).toBe('423456');
  });

  it('issues virtual cards under their own BIN', async () => {
    const f = await setupCard({ kind: 'virtual' });
    expect(f.pan.startsWith('423457')).toBe(true);
  });

  it('audits and notifies issuance without leaking card data', async () => {
    const f = await setupCard();
    expect(await auditActions(f.cardId)).toContain('card.issued');
    const n = await notifications(f.user.id);
    expect(n.map((x) => x.template)).toContain('card_issued');
    const audit = await query<{ metadata: unknown }>('SELECT metadata FROM audit_log WHERE target_id = $1', [f.cardId]);
    const blob = JSON.stringify([audit, n]);
    expect(blob).not.toContain(f.pan);
    expect(blob).not.toContain(f.cvv);
  });

  it('returns 404 when issuing on another user\'s account (IDOR)', async () => {
    const owner = await createUser();
    const attacker = await createUser();
    const accountId = await createFundedAccount(owner.id, 1000n);
    const r = await as(attacker).post('/api/cards').send({ accountId, kind: 'debit' });
    expect(r.status).toBe(404);
    const c = await queryOne<{ n: string }>('SELECT count(*)::text n FROM cards WHERE account_id = $1', [accountId]);
    expect(c!.n).toBe('0');
  });

  it('refuses internal/system accounts', async () => {
    const u = await createUser();
    const sys = await queryOne<{ id: string }>(`SELECT id FROM accounts WHERE system_code = 'CARD_SETTLEMENT_USD'`);
    const r = await as(u).post('/api/cards').send({ accountId: sys!.id, kind: 'debit' });
    expect(r.status).toBe(404);
  });

  it('refuses frozen or closed accounts', async () => {
    const u = await createUser();
    const accountId = await createFundedAccount(u.id, 0n);
    await query(`UPDATE accounts SET status = 'frozen' WHERE id = $1`, [accountId]);
    const r = await as(u).post('/api/cards').send({ accountId, kind: 'debit' });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('ACCOUNT_NOT_ACTIVE');
  });

  it('enforces the per-account card cap', async () => {
    const u = await createUser();
    const accountId = await createFundedAccount(u.id, 0n);
    for (let i = 0; i < 5; i++) {
      expect((await as(u).post('/api/cards').send({ accountId, kind: 'virtual' })).status).toBe(201);
    }
    const r = await as(u).post('/api/cards').send({ accountId, kind: 'virtual' });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('CARD_LIMIT_REACHED');
  });

  it('concurrent issuance cannot exceed the per-account cap', async () => {
    const u = await createUser();
    const accountId = await createFundedAccount(u.id, 0n);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => as(u).post('/api/cards').send({ accountId, kind: 'virtual' })),
    );
    expect(results.filter((r) => r.status === 201).length).toBe(5);
    const c = await queryOne<{ n: string }>(
      `SELECT count(*)::text n FROM cards WHERE account_id = $1 AND status IN ('active','frozen')`,
      [accountId],
    );
    expect(c!.n).toBe('5');
  });

  it('honours Idempotency-Key and rejects key reuse with a different body', async () => {
    const u = await createUser();
    const accountId = await createFundedAccount(u.id, 0n);
    const key = `issue-${Date.now()}`;
    const a = await as(u).post('/api/cards').set('Idempotency-Key', key).send({ accountId, kind: 'debit' });
    const b = await as(u).post('/api/cards').set('Idempotency-Key', key).send({ accountId, kind: 'debit' });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.body.id).toBe(a.body.id);
    expect(b.headers['idempotent-replayed']).toBe('true');
    const c = await as(u).post('/api/cards').set('Idempotency-Key', key).send({ accountId, kind: 'virtual' });
    expect(c.status).toBe(409);
    const bad = await as(u).post('/api/cards').set('Idempotency-Key', 'x').send({ accountId, kind: 'debit' });
    expect(bad.status).toBe(400);
  });

  it.each([
    [{ accountId: 'not-a-uuid', kind: 'debit' }],
    [{ kind: 'debit' }],
    [{ accountId: '00000000-0000-4000-8000-000000000000', kind: 'credit' }],
    [{ accountId: '00000000-0000-4000-8000-000000000000', kind: 'debit', ownerId: '00000000-0000-4000-8000-000000000001' }],
    [{ accountId: '00000000-0000-4000-8000-000000000000', kind: 'debit', constructor: { prototype: { admin: true } } }],
  ])('rejects invalid issuance body %#', async (payload) => {
    const u = await createUser();
    const r = await as(u).post('/api/cards').send(payload as object);
    expect(r.status).toBe(400);
  });

  it('requires authentication, CSRF and same origin', async () => {
    const u = await createUser();
    const accountId = await createFundedAccount(u.id, 0n);
    expect((await anon().post('/api/cards').send({ accountId, kind: 'debit' })).status).toBe(401);
    expect((await anon().get('/api/cards')).status).toBe(401);
    const noCsrf = await anon()
      .post('/api/cards')
      .set('Cookie', u.cookie)
      .set('Origin', 'http://localhost:5173')
      .send({ accountId, kind: 'debit' });
    expect(noCsrf.status).toBe(403);
    const xo = await as(u).post('/api/cards').set('Origin', 'https://evil.example').send({ accountId, kind: 'debit' });
    expect(xo.status).toBe(403);
  });

  it('rejects sessions that have not completed MFA', async () => {
    const u = await createUser();
    await query('UPDATE sessions SET mfa_verified = false WHERE id = $1', [u.sessionId]);
    expect((await as(u).get('/api/cards')).status).toBe(401);
  });
});

describe('cards: reads and IDOR', () => {
  it('lists only the caller\'s cards with keyset pagination', async () => {
    const u = await createUser();
    const other = await setupCard();
    const accountId = await createFundedAccount(u.id, 0n);
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push((await as(u).post('/api/cards').send({ accountId, kind: 'virtual' })).body.id);

    const p1 = await as(u).get('/api/cards?limit=3');
    expect(p1.status).toBe(200);
    expect(p1.body.items).toHaveLength(3);
    expect(p1.body.nextCursor).toBeTruthy();
    const p2 = await as(u).get(`/api/cards?limit=3&cursor=${p1.body.nextCursor}`);
    expect(p2.body.items).toHaveLength(1);
    expect(p2.body.nextCursor).toBeNull();
    const all = [...p1.body.items, ...p2.body.items].map((c: { id: string }) => c.id);
    expect(new Set(all)).toEqual(new Set(ids));
    expect(all).not.toContain(other.cardId);
    expect(JSON.stringify([p1.body, p2.body])).not.toMatch(/\d{12,}/);
  });

  it('filters by account and status and validates the query', async () => {
    const f = await setupCard();
    await as(f.user).post(`/api/cards/${f.cardId}/freeze`);
    const r = await as(f.user).get(`/api/cards?status=frozen&accountId=${f.accountId}`);
    expect(r.body.items.map((c: { id: string }) => c.id)).toEqual([f.cardId]);
    expect((await as(f.user).get('/api/cards?status=bogus')).status).toBe(400);
    expect((await as(f.user).get('/api/cards?limit=1000')).status).toBe(400);
    expect((await as(f.user).get('/api/cards?cursor=%27%20OR%201%3D1')).status).toBe(400);
    expect((await as(f.user).get('/api/cards?cursor=Zm9vfGJhcg')).status).toBe(400);
    expect((await as(f.user).get('/api/cards?sort=id')).status).toBe(400);
  });

  it('returns 404 for another user\'s card on every endpoint', async () => {
    const victim = await setupCard();
    const attacker = await createUser({ stepUp: true });
    const id = victim.cardId;
    const cases: Array<[string, () => Promise<{ status: number }>]> = [
      ['get', () => as(attacker).get(`/api/cards/${id}`)],
      ['reveal', () => as(attacker).post(`/api/cards/${id}/reveal`)],
      ['freeze', () => as(attacker).post(`/api/cards/${id}/freeze`)],
      ['unfreeze', () => as(attacker).post(`/api/cards/${id}/unfreeze`)],
      ['report-lost', () => as(attacker).post(`/api/cards/${id}/report-lost`)],
      ['limits get', () => as(attacker).get(`/api/cards/${id}/limits`)],
      ['limits patch', () => as(attacker).patch(`/api/cards/${id}/limits`).send({ dailySpend: '1.00' })],
      ['pin', () => as(attacker).post(`/api/cards/${id}/pin`).send({ pin: '8264' })],
      ['auths', () => as(attacker).get(`/api/cards/${id}/authorizations`)],
    ];
    for (const [name, call] of cases) {
      const r = await call();
      expect(r.status, name).toBe(404);
    }
    const row = await queryOne<{ status: string; pin_hash: string | null; daily_spend_limit_minor: string }>(
      'SELECT status, pin_hash, daily_spend_limit_minor FROM cards WHERE id = $1',
      [id],
    );
    expect(row).toEqual({ status: 'active', pin_hash: null, daily_spend_limit_minor: '250000' });
  });

  it('returns 404 for unknown ids and 400 for malformed ids', async () => {
    const u = await createUser();
    expect((await as(u).get('/api/cards/00000000-0000-4000-8000-000000000000')).status).toBe(404);
    expect((await as(u).get('/api/cards/1 OR 1=1')).status).toBe(400);
    expect((await as(u).get('/api/cards/..%2F..%2Fetc')).status).toBe(400);
  });

  it('GET by id returns the masked card', async () => {
    const f = await setupCard();
    const r = await as(f.user).get(`/api/cards/${f.cardId}`);
    expect(r.status).toBe(200);
    expect(r.body.last4).toBe(f.pan.slice(-4));
    expect(JSON.stringify(r.body)).not.toContain(f.pan);
    const s = await cardSecrets(f.cardId);
    expect(JSON.stringify(r.body)).not.toContain(`"${s.cvv}"`);
  });
});
