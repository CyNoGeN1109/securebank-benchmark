import crypto from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { query, queryOne } from '../../src/core/db.js';
import { generateAccountNumber, isValidCustomerAccountNumber } from '../../src/modules/accounts/accountNumber.js';
import { __setAccountNumberRandomForTests } from '../../src/modules/accounts/service.js';
import { anon } from '../helpers.js';
import {
  as,
  auditCount,
  createUser,
  dropStepUp,
  insertAccountDirect,
  openViaApi,
  placeHold,
  postToAccount,
} from './fixtures.js';

const UUID_RE = /^[0-9a-f-]{36}$/;
const MISSING = '00000000-0000-4000-8000-000000000000';
/** The number a constant RNG of 1 always produces. */
const FIXED_NUMBER = generateAccountNumber(() => 1);

describe('POST /api/accounts (open)', () => {
  afterEach(() => __setAccountNumberRandomForTests(undefined));

  it('opens a zero-balance checking account with a valid masked number', async () => {
    const u = await createUser();
    const r = await as(u).post('/api/accounts').send({ type: 'checking', currency: 'USD', nickname: 'Bills' });
    expect(r.status).toBe(201);
    expect(r.headers.location).toBe(`/api/accounts/${r.body.id}`);
    expect(r.body).toMatchObject({
      type: 'checking',
      status: 'active',
      currency: 'USD',
      nickname: 'Bills',
      balance: '0.00',
      available: '0.00',
      overdraftLimit: '0.00',
      held: '0.00',
      closedAt: null,
    });
    expect(r.body.id).toMatch(UUID_RE);
    expect(r.body.accountNumberMasked).toMatch(/^\*{4}\d{4}$/);
    expect(r.body).not.toHaveProperty('accountNumber');
    expect(r.body).not.toHaveProperty('ownerId');

    const row = await queryOne<{ account_number: string; owner_id: string; balance_minor: string; overdraft_limit_minor: string }>(
      'SELECT account_number, owner_id, balance_minor, overdraft_limit_minor FROM accounts WHERE id = $1',
      [r.body.id],
    );
    expect(isValidCustomerAccountNumber(row!.account_number)).toBe(true);
    expect(row!.owner_id).toBe(u.id);
    expect(row!.balance_minor).toBe('0');
    expect(row!.overdraft_limit_minor).toBe('0');
    // no opening bonus: no ledger entries at all
    const entries = await query('SELECT 1 FROM ledger_entries WHERE account_id = $1', [r.body.id]);
    expect(entries).toHaveLength(0);
    expect(await auditCount('account.opened', r.body.id)).toBe(1);
    const n = await queryOne('SELECT 1 FROM notification_outbox WHERE user_id = $1 AND template = $2', [u.id, 'account_opened']);
    expect(n).toBeDefined();
  });

  it('opens savings accounts in other currencies', async () => {
    const u = await createUser();
    const r = await as(u).post('/api/accounts').send({ type: 'savings', currency: 'EUR' });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ type: 'savings', currency: 'EUR', nickname: null });
  });

  it.each([
    [{ type: 'internal', currency: 'USD' }],
    [{ type: 'checking', currency: 'JPY' }],
    [{ type: 'checking' }],
    [{ currency: 'USD' }],
    [{ type: 'checking', currency: 'USD', balance: '1000000.00' }],
    [{ type: 'checking', currency: 'USD', ownerId: MISSING }],
    [{ type: 'checking', currency: 'USD', overdraftLimit: '5000' }],
    [{ type: 'checking', currency: 'USD', nickname: '=HYPERLINK("http://x")' }],
    [{ type: 'checking', currency: 'USD', nickname: '<img src=x onerror=alert(1)>' }],
    [{ type: 'checking', currency: 'USD', nickname: 'x'.repeat(61) }],
    [{ type: ['checking'], currency: 'USD' }],
    [JSON.parse('{"type":"checking","currency":"USD","__proto__":{"admin":true}}')],
  ])('rejects invalid body %j', async (payload) => {
    const u = await createUser();
    const r = await as(u).post('/api/accounts').send(payload);
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('BAD_REQUEST');
    const rows = await query('SELECT 1 FROM accounts WHERE owner_id = $1', [u.id]);
    expect(rows).toHaveLength(0);
  });

  it('requires authentication, CSRF and same origin', async () => {
    const u = await createUser();
    expect((await anon().post('/api/accounts').send({ type: 'checking', currency: 'USD' })).status).toBe(401);
    const noCsrf = await anon()
      .post('/api/accounts')
      .set('Cookie', u.cookie)
      .set('Origin', 'http://localhost:5173')
      .send({ type: 'checking', currency: 'USD' });
    expect(noCsrf.status).toBe(403);
    const crossOrigin = await as(u).post('/api/accounts').set('Origin', 'https://evil.example').send({ type: 'checking', currency: 'USD' });
    expect(crossOrigin.status).toBe(403);
  });

  it('forbids staff roles from opening customer accounts', async () => {
    for (const role of ['support', 'compliance', 'admin'] as const) {
      const s = await createUser({ role });
      const r = await as(s).post('/api/accounts').send({ type: 'checking', currency: 'USD' });
      expect(r.status).toBe(403);
    }
  });

  it('rejects sessions that have not completed MFA', async () => {
    const u = await createUser();
    await query('UPDATE sessions SET mfa_verified = false WHERE id = $1', [u.sessionId]);
    expect((await as(u).get('/api/accounts')).status).toBe(401);
  });

  it('enforces the per-user maximum of open accounts', async () => {
    const u = await createUser();
    for (let i = 0; i < 5; i++) await insertAccountDirect(u.id, 'checking');
    for (let i = 0; i < 5; i++) await insertAccountDirect(u.id, 'savings');
    const r = await as(u).post('/api/accounts').send({ type: 'savings', currency: 'USD' });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('ACCOUNT_LIMIT_REACHED');
    expect(await auditCount('account.open_rejected', u.id)).toBe(1);
  });

  it('enforces the per-type maximum and ignores closed accounts', async () => {
    const u = await createUser();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await insertAccountDirect(u.id, 'checking'));
    const r = await as(u).post('/api/accounts').send({ type: 'checking', currency: 'USD' });
    expect(r.status).toBe(422);
    await query(`UPDATE accounts SET status = 'closed', closed_at = now() WHERE id = $1`, [ids[0]]);
    const r2 = await as(u).post('/api/accounts').send({ type: 'checking', currency: 'USD' });
    expect(r2.status).toBe(201);
  });

  it('cannot exceed the limit with concurrent requests', async () => {
    const u = await createUser();
    for (let i = 0; i < 4; i++) await insertAccountDirect(u.id, 'checking');
    const results = await Promise.all(
      [0, 1, 2].map(() => as(u).post('/api/accounts').send({ type: 'checking', currency: 'USD' })),
    );
    const created = results.filter((r) => r.status === 201).length;
    expect(created).toBe(1);
    const c = await queryOne<{ n: string }>(
      `SELECT COUNT(*)::bigint AS n FROM accounts WHERE owner_id = $1 AND type = 'checking' AND status <> 'closed'`,
      [u.id],
    );
    expect(Number(c!.n)).toBe(5);
  });

  it('rate limits account opening per user', async () => {
    const u = await createUser();
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      statuses.push((await as(u).post('/api/accounts').send({ type: i % 2 ? 'savings' : 'checking', currency: 'USD' })).status);
    }
    expect(statuses.slice(0, 5)).toEqual([201, 201, 201, 201, 201]);
    expect(statuses[5]).toBe(429);
  });

  it('replays an idempotent open instead of creating a duplicate', async () => {
    const u = await createUser();
    const key = `open-${Date.now()}-abcdef`;
    const body = { type: 'savings', currency: 'GBP', nickname: 'Holiday' };
    const r1 = await as(u).post('/api/accounts').set('Idempotency-Key', key).send(body);
    const r2 = await as(u).post('/api/accounts').set('Idempotency-Key', key).send(body);
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(r2.headers['idempotent-replayed']).toBe('true');
    expect(r2.body.id).toBe(r1.body.id);
    const rows = await query('SELECT 1 FROM accounts WHERE owner_id = $1', [u.id]);
    expect(rows).toHaveLength(1);
    const r3 = await as(u).post('/api/accounts').set('Idempotency-Key', key).send({ ...body, nickname: 'Other' });
    expect(r3.status).toBe(409);
    const bad = await as(u).post('/api/accounts').set('Idempotency-Key', 'bad key!').send(body);
    expect(bad.status).toBe(400);
  });

  it('retries on account number collision', async () => {
    const u = await createUser();
    const v = await createUser();
    // Seed the number that a constant RNG of 1 produces, then force the next attempt to differ.
    __setAccountNumberRandomForTests(() => 1);
    const existing = await queryOne('SELECT 1 FROM accounts WHERE account_number = $1', [FIXED_NUMBER]);
    if (!existing) await openViaApi(v);
    let calls = 0;
    __setAccountNumberRandomForTests((min, max) => {
      calls++;
      // first attempt reproduces the taken number; later attempts use the real CSPRNG
      return calls <= 11 ? 1 : crypto.randomInt(min, max);
    });
    const r = await as(u).post('/api/accounts').send({ type: 'checking', currency: 'USD' });
    expect(r.status).toBe(201);
    expect(calls).toBeGreaterThan(11); // a collision actually happened and was retried
    const row = await queryOne<{ account_number: string }>('SELECT account_number FROM accounts WHERE id = $1', [r.body.id]);
    expect(row!.account_number).not.toBe(FIXED_NUMBER);
    expect(isValidCustomerAccountNumber(row!.account_number)).toBe(true);
  });

  it('fails safely when every attempt collides', async () => {
    const u = await createUser();
    __setAccountNumberRandomForTests(() => 1);
    const exists = await queryOne('SELECT 1 FROM accounts WHERE account_number = $1', [FIXED_NUMBER]);
    if (!exists) await openViaApi(await createUser());
    const r = await as(u).post('/api/accounts').send({ type: 'checking', currency: 'USD' });
    expect(r.status).toBe(500);
    expect(r.body.error).toEqual({ code: 'INTERNAL', message: 'Internal server error' });
    expect(await query('SELECT 1 FROM accounts WHERE owner_id = $1', [u.id])).toHaveLength(0);
  });
});

describe('GET /api/accounts and /:id', () => {
  it('lists only own accounts with masked numbers and available balances', async () => {
    const u = await createUser();
    const other = await createUser();
    const a = await openViaApi(u, { type: 'checking', currency: 'USD' });
    const s = await openViaApi(u, { type: 'savings', currency: 'USD' });
    await openViaApi(other);
    await postToAccount(a, 10_000n);
    await postToAccount(s, 5_000n);
    await query('UPDATE accounts SET overdraft_limit_minor = 2500 WHERE id IN ($1, $2)', [a, s]);
    await placeHold(a, 1_500n);

    const r = await as(u).get('/api/accounts');
    expect(r.status).toBe(200);
    expect(r.body.items).toHaveLength(2);
    const byId = Object.fromEntries(r.body.items.map((i: { id: string }) => [i.id, i]));
    expect(byId[a]).toMatchObject({ balance: '100.00', available: '110.00', type: 'checking' });
    // savings: no overdraft counted
    expect(byId[s]).toMatchObject({ balance: '50.00', available: '50.00', type: 'savings' });
    for (const item of r.body.items) {
      expect(Object.keys(item).sort()).toEqual(
        ['accountNumberMasked', 'available', 'balance', 'createdAt', 'currency', 'id', 'nickname', 'status', 'type'],
      );
    }
  });

  it('ignores expired holds and zeroes availability for frozen accounts', async () => {
    const u = await createUser();
    const a = await openViaApi(u);
    await postToAccount(a, 10_000n);
    await placeHold(a, 9_000n, 1);
    await new Promise((r) => setTimeout(r, 1200));
    let r = await as(u).get(`/api/accounts/${a}`);
    expect(r.body).toMatchObject({ available: '100.00', held: '0.00' });
    await query(`UPDATE accounts SET status = 'frozen' WHERE id = $1`, [a]);
    r = await as(u).get(`/api/accounts/${a}`);
    expect(r.body).toMatchObject({ status: 'frozen', balance: '100.00', available: '0.00' });
  });

  it('hides closed accounts unless requested', async () => {
    const u = await createUser({ stepUp: true });
    const a = await openViaApi(u);
    await as(u).post(`/api/accounts/${a}/close`).send({ confirm: true });
    expect((await as(u).get('/api/accounts')).body.items).toHaveLength(0);
    const r = await as(u).get('/api/accounts?includeClosed=true');
    expect(r.body.items).toHaveLength(1);
    expect(r.body.items[0].status).toBe('closed');
    expect((await as(u).get('/api/accounts?includeClosed=yes')).status).toBe(400);
    expect((await as(u).get('/api/accounts?includeClosed=true&includeClosed=false')).status).toBe(400);
    expect((await as(u).get('/api/accounts?owner=x')).status).toBe(400);
  });

  it('returns 404 for another user\'s account (IDOR), internal accounts and unknown ids', async () => {
    const victim = await createUser();
    const attacker = await createUser();
    const a = await openViaApi(victim);
    const internal = await queryOne<{ id: string }>(`SELECT id FROM accounts WHERE system_code = 'CLEARING_USD'`);
    for (const id of [a, internal!.id, MISSING]) {
      const r = await as(attacker).get(`/api/accounts/${id}`);
      expect(r.status).toBe(404);
      expect(r.body.error.code).toBe('NOT_FOUND');
    }
    expect((await as(attacker).get('/api/accounts/not-a-uuid')).status).toBe(400);
    expect((await as(attacker).get(`/api/accounts/${a.toUpperCase()}`)).status).not.toBe(200);
  });

  it('staff cannot read customer accounts through the customer API', async () => {
    const victim = await createUser();
    const a = await openViaApi(victim);
    const admin = await createUser({ role: 'admin', stepUp: true });
    expect((await as(admin).get(`/api/accounts/${a}`)).status).toBe(404);
    expect((await as(admin).get(`/api/accounts/${a}/details`)).status).toBe(404);
  });

  it('requires authentication', async () => {
    expect((await anon().get('/api/accounts')).status).toBe(401);
    expect((await anon().get(`/api/accounts/${MISSING}`)).status).toBe(401);
  });
});

describe('PATCH /api/accounts/:id', () => {
  it('renames and clears the nickname, audited', async () => {
    const u = await createUser();
    const a = await openViaApi(u);
    const r = await as(u).patch(`/api/accounts/${a}`).send({ nickname: '  Rent   & bills ' });
    expect(r.status).toBe(200);
    expect(r.body.nickname).toBe('Rent & bills');
    const r2 = await as(u).patch(`/api/accounts/${a}`).send({ nickname: null });
    expect(r2.body.nickname).toBeNull();
    expect(await auditCount('account.renamed', a)).toBe(2);
  });

  it('cannot change anything but the nickname', async () => {
    const u = await createUser();
    const a = await openViaApi(u);
    for (const payload of [
      { nickname: 'x', status: 'closed' },
      { overdraftLimitMinor: 100000 },
      { balance: '100.00' },
      { owner_id: MISSING },
      {},
    ]) {
      const r = await as(u).patch(`/api/accounts/${a}`).send(payload);
      expect(r.status).toBe(400);
    }
    const row = await queryOne<{ status: string; overdraft_limit_minor: string }>(
      'SELECT status, overdraft_limit_minor FROM accounts WHERE id = $1',
      [a],
    );
    expect(row).toEqual({ status: 'active', overdraft_limit_minor: '0' });
  });

  it('IDOR: cannot rename another user\'s account', async () => {
    const victim = await createUser();
    const attacker = await createUser();
    const a = await openViaApi(victim, { type: 'checking', currency: 'USD', nickname: 'Mine' });
    const r = await as(attacker).patch(`/api/accounts/${a}`).send({ nickname: 'Pwned' });
    expect(r.status).toBe(404);
    const row = await queryOne<{ nickname: string }>('SELECT nickname FROM accounts WHERE id = $1', [a]);
    expect(row!.nickname).toBe('Mine');
  });

  it('rejects changes to closed accounts and requires CSRF', async () => {
    const u = await createUser({ stepUp: true });
    const a = await openViaApi(u);
    await as(u).post(`/api/accounts/${a}/close`).send({ confirm: true });
    expect((await as(u).patch(`/api/accounts/${a}`).send({ nickname: 'x' })).status).toBe(409);
    const b = await openViaApi(u);
    const noCsrf = await anon().patch(`/api/accounts/${b}`).set('Cookie', u.cookie).send({ nickname: 'x' });
    expect(noCsrf.status).toBe(403);
  });
});

describe('POST /api/accounts/:id/close', () => {
  it('requires step-up', async () => {
    const u = await createUser();
    const a = await openViaApi(u);
    const r = await as(u).post(`/api/accounts/${a}/close`).send({ confirm: true });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('STEP_UP_REQUIRED');
  });

  it('rejects an expired step-up window', async () => {
    const u = await createUser({ stepUp: true });
    const a = await openViaApi(u);
    await query(`UPDATE sessions SET step_up_until = now() - interval '1 second' WHERE id = $1`, [u.sessionId]);
    expect((await as(u).post(`/api/accounts/${a}/close`).send({ confirm: true })).body.error.code).toBe('STEP_UP_REQUIRED');
  });

  it('requires explicit confirmation', async () => {
    const u = await createUser({ stepUp: true });
    const a = await openViaApi(u);
    for (const payload of [{}, { confirm: 'true' }, { confirm: false }, { confirm: true, reason: 'because' }]) {
      expect((await as(u).post(`/api/accounts/${a}/close`).send(payload)).status).toBe(400);
    }
  });

  it('closes a zero-balance account, audits and notifies', async () => {
    const u = await createUser({ stepUp: true });
    const a = await openViaApi(u);
    const r = await as(u).post(`/api/accounts/${a}/close`).send({ confirm: true, reason: 'switching_banks' });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('closed');
    expect(r.body.closedAt).not.toBeNull();
    expect(await auditCount('account.closed', a)).toBe(1);
    const again = await as(u).post(`/api/accounts/${a}/close`).send({ confirm: true });
    expect(again.status).toBe(409);
  });

  it('refuses when balance is non-zero (positive or overdrawn)', async () => {
    const u = await createUser({ stepUp: true });
    const a = await openViaApi(u);
    await postToAccount(a, 1n);
    let r = await as(u).post(`/api/accounts/${a}/close`).send({ confirm: true });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('BALANCE_NOT_ZERO');
    expect(await auditCount('account.close_rejected', a)).toBe(1);

    const b = await openViaApi(u);
    await query('UPDATE accounts SET overdraft_limit_minor = 1000 WHERE id = $1', [b]);
    await postToAccount(b, -500n);
    r = await as(u).post(`/api/accounts/${b}/close`).send({ confirm: true });
    expect(r.body.error.code).toBe('BALANCE_NOT_ZERO');
  });

  it('refuses with pending holds and for frozen accounts', async () => {
    const u = await createUser({ stepUp: true });
    const a = await openViaApi(u);
    await placeHold(a, 100n);
    const r = await as(u).post(`/api/accounts/${a}/close`).send({ confirm: true });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('PENDING_HOLDS');

    const b = await openViaApi(u);
    await query(`UPDATE accounts SET status = 'frozen' WHERE id = $1`, [b]);
    const r2 = await as(u).post(`/api/accounts/${b}/close`).send({ confirm: true });
    expect(r2.body.error.code).toBe('ACCOUNT_FROZEN');
    const row = await queryOne<{ status: string }>('SELECT status FROM accounts WHERE id = $1', [b]);
    expect(row!.status).toBe('frozen');
  });

  it('IDOR: cannot close another user\'s account even with step-up', async () => {
    const victim = await createUser();
    const attacker = await createUser({ stepUp: true });
    const a = await openViaApi(victim);
    const r = await as(attacker).post(`/api/accounts/${a}/close`).send({ confirm: true });
    expect(r.status).toBe(404);
    const row = await queryOne<{ status: string }>('SELECT status FROM accounts WHERE id = $1', [a]);
    expect(row!.status).toBe('active');
  });

  it('closed accounts cannot receive ledger postings', async () => {
    const u = await createUser({ stepUp: true });
    const a = await openViaApi(u);
    await as(u).post(`/api/accounts/${a}/close`).send({ confirm: true });
    await expect(postToAccount(a, 100n)).rejects.toThrow(/closed/i);
  });
});

describe('GET /api/accounts/:id/details', () => {
  it('requires step-up', async () => {
    const u = await createUser();
    const a = await openViaApi(u);
    const r = await as(u).get(`/api/accounts/${a}/details`);
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('STEP_UP_REQUIRED');
    expect(await auditCount('account.details_viewed', a)).toBe(0);
  });

  it('reveals full number and routing info, audited, not cached', async () => {
    const u = await createUser({ stepUp: true });
    const a = await openViaApi(u, { type: 'savings', currency: 'EUR' });
    const r = await as(u).get(`/api/accounts/${a}/details`);
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    const row = await queryOne<{ account_number: string }>('SELECT account_number FROM accounts WHERE id = $1', [a]);
    expect(r.body).toMatchObject({
      id: a,
      accountNumber: row!.account_number,
      routingNumber: '021000089',
      swiftBic: 'SECBUS33XXX',
      accountHolderName: 'Test User',
      currency: 'EUR',
    });
    expect(r.body.iban).toMatch(/^XS\d{22}$/);
    expect(await auditCount('account.details_viewed', a)).toBe(1);
  });

  it('IDOR: another user with step-up gets 404 and nothing is audited as viewed', async () => {
    const victim = await createUser();
    const attacker = await createUser({ stepUp: true });
    const a = await openViaApi(victim);
    const r = await as(attacker).get(`/api/accounts/${a}/details`);
    expect(r.status).toBe(404);
    expect(JSON.stringify(r.body)).not.toMatch(/\d{12}/);
    expect(await auditCount('account.details_viewed', a)).toBe(0);
  });

  it('is rate limited', async () => {
    const u = await createUser({ stepUp: true });
    const a = await openViaApi(u);
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await as(u).get(`/api/accounts/${a}/details`)).status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(10);
    expect(statuses[10]).toBe(429);
  });

  it('dropping step-up revokes access immediately', async () => {
    const u = await createUser({ stepUp: true });
    const a = await openViaApi(u);
    expect((await as(u).get(`/api/accounts/${a}/details`)).status).toBe(200);
    await dropStepUp(u);
    expect((await as(u).get(`/api/accounts/${a}/details`)).status).toBe(403);
  });
});
