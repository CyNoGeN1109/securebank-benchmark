import { beforeAll, describe, expect, it } from 'vitest';
import { query, queryOne, withTransaction } from '../../src/core/db.js';
import { reverse } from '../../src/core/ledger.js';
import { as, createUser, openViaApi, postToAccount, transferBetween, type TestUser } from './fixtures.js';

const MISSING = '00000000-0000-4000-8000-000000000000';

interface TxItem {
  id: string;
  entryId: string;
  kind: string;
  description: string;
  direction: 'credit' | 'debit';
  amount: string;
  balanceAfter: string;
  createdAt: string;
  reversed: boolean;
}

/** Follow nextCursor until exhausted. */
async function collectAll(user: TestUser, path: string): Promise<TxItem[]> {
  const out: TxItem[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 50; i++) {
    const sep = path.includes('?') ? '&' : '?';
    const r = await as(user).get(cursor ? `${path}${sep}cursor=${encodeURIComponent(cursor)}` : path);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    out.push(...r.body.items);
    cursor = r.body.nextCursor;
    if (!cursor) break;
  }
  return out;
}

describe('transaction history', () => {
  let owner: TestUser;
  let other: TestUser;
  let acct: string;
  let otherAcct: string;
  const txIds: string[] = [];

  beforeAll(async () => {
    owner = await createUser();
    other = await createUser();
    acct = await openViaApi(owner);
    otherAcct = await openViaApi(other);
    // 12 credits of increasing size with distinct descriptions
    for (let i = 1; i <= 12; i++) txIds.push(await postToAccount(acct, BigInt(i * 1000), `Deposit #${i}`, 'adjustment'));
    txIds.push(await postToAccount(acct, -2_500n, 'Coffee 100% arabica_beans', 'card_auth'));
    txIds.push(await postToAccount(acct, -700n, 'Rent share \\ backslash', 'fee'));
    await postToAccount(otherAcct, 50_000n, 'Other user salary SECRET', 'adjustment');
  });

  it('lists newest first with correct shape and balances', async () => {
    const r = await as(owner).get(`/api/accounts/${acct}/transactions?limit=3`);
    expect(r.status).toBe(200);
    expect(r.body.items).toHaveLength(3);
    expect(typeof r.body.nextCursor).toBe('string');
    const first = r.body.items[0] as TxItem;
    expect(first).toMatchObject({ description: 'Rent share \\ backslash', direction: 'debit', amount: '7.00', kind: 'fee' });
    expect(first.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    const total = 78_000n - 2_500n - 700n;
    expect(first.balanceAfter).toBe(`${total / 100n}.${String(total % 100n).padStart(2, '0')}`);
  });

  it('paginates through every entry exactly once in each sort order', async () => {
    for (const sort of ['date_desc', 'date_asc', 'amount_desc', 'amount_asc']) {
      const items = await collectAll(owner, `/api/accounts/${acct}/transactions?limit=4&sort=${sort}`);
      expect(items, sort).toHaveLength(14);
      expect(new Set(items.map((i) => i.entryId)).size).toBe(14);
      if (sort === 'amount_desc') expect(items[0]!.amount).toBe('120.00');
      if (sort === 'amount_asc') expect(items[0]!).toMatchObject({ amount: '25.00', direction: 'debit' });
      if (sort === 'date_asc') expect(items[0]!.description).toBe('Deposit #1');
    }
  });

  it('never leaks other accounts\' entries', async () => {
    const items = await collectAll(owner, `/api/accounts/${acct}/transactions?limit=100`);
    expect(items.some((i) => i.description.includes('SECRET'))).toBe(false);
  });

  it('filters by amount range (absolute), direction and kind', async () => {
    let r = await as(owner).get(`/api/accounts/${acct}/transactions?minAmount=25&maxAmount=50.00`);
    expect(r.body.items.map((i: TxItem) => i.amount).sort()).toEqual(['25.00', '30.00', '40.00', '50.00']);
    r = await as(owner).get(`/api/accounts/${acct}/transactions?direction=debit`);
    expect(r.body.items).toHaveLength(2);
    r = await as(owner).get(`/api/accounts/${acct}/transactions?kind=card_auth`);
    expect(r.body.items).toHaveLength(1);
    expect(r.body.items[0].description).toContain('Coffee');
  });

  it('filters by date range', async () => {
    const today = new Date().toISOString().slice(0, 10);
    let r = await as(owner).get(`/api/accounts/${acct}/transactions?from=${today}&to=${today}&limit=100`);
    expect(r.body.items).toHaveLength(14);
    r = await as(owner).get(`/api/accounts/${acct}/transactions?to=2001-01-01`);
    expect(r.body.items).toHaveLength(0);
    const future = new Date(Date.now() + 3600_000).toISOString();
    r = await as(owner).get(`/api/accounts/${acct}/transactions?from=${encodeURIComponent(future)}`);
    expect(r.body.items).toHaveLength(0);
  });

  it('searches descriptions literally (wildcards escaped, case-insensitive)', async () => {
    const search = async (q: string) =>
      (await as(owner).get(`/api/accounts/${acct}/transactions?q=${encodeURIComponent(q)}&limit=100`)).body.items as TxItem[];
    expect((await search('deposit #1')).map((i) => i.description).sort()).toEqual(['Deposit #1', 'Deposit #10', 'Deposit #11', 'Deposit #12']);
    expect(await search('%')).toHaveLength(1);
    expect((await search('100%'))[0]!.description).toContain('Coffee');
    expect(await search('_')).toHaveLength(1);
    expect(await search('a_a')).toHaveLength(0);
    expect(await search('\\')).toHaveLength(1);
    expect(await search("' OR '1'='1")).toHaveLength(0);
    expect(await search('SECRET')).toHaveLength(0);
  });

  it.each([
    'sort=created_at',
    'sort=e.id%20DESC%3B%20DROP%20TABLE%20accounts',
    'limit=0',
    'limit=101',
    'limit=abc',
    'minAmount=-5',
    'minAmount=1e3',
    'minAmount=10&maxAmount=5',
    'from=2026-02-30',
    'from=2026-02-30&to=2026-03-05',
    'minAmount=abc&maxAmount=5',
    'from=2026-03-01&to=2026-03-01T00:00:00Z',
    'from=yesterday',
    'from=2026-03-02&to=2026-03-01',
    'from=2020-01-01&to=2026-01-01',
    'q=',
    `q=${'x'.repeat(65)}`,
    'q=a%00b',
    'direction=sideways',
    'kind=anything',
    'accountId=00000000-0000-4000-8000-000000000000',
    'limit=5&limit=6',
  ])('rejects invalid query %s', async (qs) => {
    const r = await as(owner).get(`/api/accounts/${acct}/transactions?${qs}`);
    expect(r.status).toBe(400);
  });

  describe('cursor tampering', () => {
    let cursor: string;
    beforeAll(async () => {
      const r = await as(owner).get(`/api/accounts/${acct}/transactions?limit=2`);
      cursor = r.body.nextCursor;
    });

    it('accepts the genuine cursor', async () => {
      const r = await as(owner).get(`/api/accounts/${acct}/transactions?limit=2&cursor=${encodeURIComponent(cursor)}`);
      expect(r.status).toBe(200);
    });

    it('rejects a modified payload', async () => {
      const [body, sig] = cursor.split('.') as [string, string];
      const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      payload.k[1] = '999999999';
      const forged = `${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${sig}`;
      const r = await as(owner).get(`/api/accounts/${acct}/transactions?limit=2&cursor=${encodeURIComponent(forged)}`);
      expect(r.status).toBe(400);
      expect(r.body.error.message).toBe('Invalid cursor');
    });

    it('rejects SQL in a cursor and garbage', async () => {
      for (const c of ["' OR 1=1 --", 'eyJ2IjoxfQ.AAAA', 'a.b.c', '%00', 'x'.repeat(401)]) {
        const r = await as(owner).get(`/api/accounts/${acct}/transactions?cursor=${encodeURIComponent(c)}`);
        expect(r.status).toBe(400);
      }
    });

    it('rejects reuse with a different sort or filters', async () => {
      const enc = encodeURIComponent(cursor);
      expect((await as(owner).get(`/api/accounts/${acct}/transactions?limit=2&sort=amount_desc&cursor=${enc}`)).status).toBe(400);
      expect((await as(owner).get(`/api/accounts/${acct}/transactions?limit=2&q=Deposit&cursor=${enc}`)).status).toBe(400);
    });

    it('rejects replay against another user\'s account or by another user', async () => {
      const enc = encodeURIComponent(cursor);
      // owner's cursor used by `other` against `other`'s own account
      expect((await as(other).get(`/api/accounts/${otherAcct}/transactions?cursor=${enc}`)).status).toBe(400);
      // owner tries to use own cursor on someone else's account: ownership check comes first
      expect((await as(owner).get(`/api/accounts/${otherAcct}/transactions?cursor=${enc}`)).status).toBe(404);
    });

    it('rejects a cursor from a different account of the same user', async () => {
      const second = await openViaApi(owner, { type: 'savings', currency: 'USD' });
      const r = await as(owner).get(`/api/accounts/${second}/transactions?cursor=${encodeURIComponent(cursor)}`);
      expect(r.status).toBe(400);
    });
  });

  it('IDOR: another user cannot list this account\'s transactions', async () => {
    const r = await as(other).get(`/api/accounts/${acct}/transactions`);
    expect(r.status).toBe(404);
    expect((await as(other).get(`/api/accounts/${MISSING}/transactions`)).status).toBe(404);
  });

  describe('transaction detail', () => {
    it('returns the transaction from the account\'s perspective', async () => {
      const r = await as(owner).get(`/api/accounts/${acct}/transactions/${txIds[12]}`);
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({
        id: txIds[12],
        accountId: acct,
        kind: 'card_auth',
        direction: 'debit',
        amount: '25.00',
        reverses: null,
        reversedBy: null,
        counterparties: [{ kind: 'bank', amount: '25.00' }],
      });
    });

    it('IDOR: cannot fetch someone else\'s transaction via own account', async () => {
      const foreignTx = await postToAccount(otherAcct, 1_234n, 'Private memo');
      const r = await as(owner).get(`/api/accounts/${acct}/transactions/${foreignTx}`);
      expect(r.status).toBe(404);
      expect(JSON.stringify(r.body)).not.toContain('Private memo');
    });

    it('IDOR: cannot fetch own transaction id through someone else\'s account', async () => {
      const r = await as(other).get(`/api/accounts/${acct}/transactions/${txIds[0]}`);
      expect(r.status).toBe(404);
    });

    it('validates ids', async () => {
      expect((await as(owner).get(`/api/accounts/${acct}/transactions/123`)).status).toBe(400);
      expect((await as(owner).get(`/api/accounts/${acct}/transactions/${MISSING}`)).status).toBe(404);
    });

    it('anonymizes other customers but identifies own accounts', async () => {
      const mySavings = await openViaApi(owner, { type: 'savings', currency: 'USD' });
      const internalTx = await transferBetween(acct, mySavings, 1_000n, 'to savings');
      const p2pTx = await transferBetween(acct, otherAcct, 500n, 'to friend');

      const internal = await as(owner).get(`/api/accounts/${acct}/transactions/${internalTx}`);
      expect(internal.body.counterparties).toEqual([
        { kind: 'own_account', accountId: mySavings, accountNumberMasked: expect.stringMatching(/^\*{4}\d{4}$/), amount: '10.00' },
      ]);

      const p2p = await as(owner).get(`/api/accounts/${acct}/transactions/${p2pTx}`);
      expect(p2p.body.counterparties).toEqual([{ kind: 'customer', amount: '5.00' }]);
      expect(JSON.stringify(p2p.body)).not.toContain(otherAcct);
      const otherNumber = await queryOne<{ account_number: string }>('SELECT account_number FROM accounts WHERE id = $1', [otherAcct]);
      expect(JSON.stringify(p2p.body)).not.toContain(otherNumber!.account_number.slice(-4) + '"');

      // the recipient sees the same transaction from their side
      const seen = await as(other).get(`/api/accounts/${otherAcct}/transactions/${p2pTx}`);
      expect(seen.body).toMatchObject({ direction: 'credit', amount: '5.00', counterparties: [{ kind: 'customer', amount: '5.00' }] });
      expect(JSON.stringify(seen.body)).not.toContain(acct);
    });

    it('links reversals in both directions', async () => {
      const original = await postToAccount(acct, 3_000n, 'Refundable');
      const rev = await withTransaction((c) => reverse(c, original, null, 'Reversal of Refundable'));
      const r = await as(owner).get(`/api/accounts/${acct}/transactions/${original}`);
      expect(r.body.reversedBy).toBe(rev.transactionId);
      const r2 = await as(owner).get(`/api/accounts/${acct}/transactions/${rev.transactionId}`);
      expect(r2.body).toMatchObject({ reverses: original, direction: 'debit', amount: '30.00' });
      const list = await as(owner).get(`/api/accounts/${acct}/transactions?q=Refundable&limit=10`);
      const orig = list.body.items.find((i: TxItem) => i.id === original);
      expect(orig.reversed).toBe(true);
    });
  });

  it('transaction history is rate limited', async () => {
    const u = await createUser();
    const a = await openViaApi(u);
    await query(
      `INSERT INTO rate_limits (bucket, window_start, hits)
       VALUES ($1, to_timestamp(floor(extract(epoch from now()) / 60) * 60), 120)
       ON CONFLICT (bucket, window_start) DO UPDATE SET hits = 120`,
      [`accounts.tx:${u.id}`],
    );
    const r = await as(u).get(`/api/accounts/${a}/transactions`);
    expect(r.status).toBe(429);
  });
});
