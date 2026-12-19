import { describe, expect, it } from 'vitest';
import { createFundedAccount, createUser } from '../helpers.js';
import { query, queryOne } from '../../src/core/db.js';
import {
  accountNumberOf,
  addPayee,
  balanceOf,
  external,
  fundedCustomer,
  internal,
  key,
  maturePayee,
  p2p,
} from './fixtures.js';

describe('double-spend and race conditions', () => {
  it('parallel internal transfers never overdraw the source', async () => {
    const { user, accounts } = await fundedCustomer([10_000n, 0n]);
    const N = 15;
    const rs = await Promise.all(
      Array.from({ length: N }, () =>
        internal(user, { fromAccountId: accounts[0], toAccountId: accounts[1], amount: '30.00', currency: 'USD' }),
      ),
    );
    const ok = rs.filter((r) => r.status === 201).length;
    const rejected = rs.filter((r) => r.status === 422 && r.body.error.code === 'INSUFFICIENT_FUNDS').length;
    expect(ok).toBe(3); // 100.00 / 30.00
    expect(ok + rejected).toBe(N);
    expect(await balanceOf(accounts[0]!)).toBe(10_000n - 3n * 3_000n);
    expect(await balanceOf(accounts[1]!)).toBe(3n * 3_000n);
  });

  it('parallel P2P transfers from two accounts of the same user cannot beat the daily limit', async () => {
    // Daily limit 15,000.00; P2P per-transfer 2,500.00. 2 accounts x 5 transfers x 2,000 = 20,000 attempted.
    const { user, accounts } = await fundedCustomer([5_000_000n, 5_000_000n]);
    const recipient = await fundedCustomer([0n]);
    const rs = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        p2p(user, {
          fromAccountId: accounts[i % 2],
          recipientEmail: recipient.user.email,
          amount: '2000.00',
          currency: 'USD',
        }),
      ),
    );
    const ok = rs.filter((r) => r.status === 201).length;
    expect(ok).toBe(7); // floor(15,000 / 2,000)
    for (const r of rs.filter((x) => x.status !== 201)) expect(r.body.error.code).toBe('LIMIT_EXCEEDED');
    expect(await balanceOf(recipient.accounts[0]!)).toBe(7n * 200_000n);
  });

  it('parallel external transfers to a cooling-off payee cannot exceed the cumulative cap', async () => {
    const { user, accounts } = await fundedCustomer([1_000_000n]);
    const payee = await addPayee(user);
    const rs = await Promise.all(
      Array.from({ length: 8 }, () =>
        external(user, { fromAccountId: accounts[0], payeeId: payee.id, amount: '100.00', currency: 'USD' }),
      ),
    );
    expect(rs.filter((r) => r.status === 201)).toHaveLength(5);
    const total = await queryOne<{ s: string }>(`SELECT sum(amount_minor)::text s FROM transfers WHERE payee_id = $1`, [payee.id]);
    expect(total!.s).toBe('50000');
  });

  it('the same Idempotency-Key fired in parallel executes once', async () => {
    const { user, accounts } = await fundedCustomer([100_000n, 0n]);
    const k = key();
    const body = { fromAccountId: accounts[0], toAccountId: accounts[1], amount: '10.00', currency: 'USD' };
    const rs = await Promise.all(Array.from({ length: 8 }, () => internal(user, body, k)));
    const created = rs.filter((r) => r.status === 201);
    expect(created.length).toBeGreaterThanOrEqual(1);
    for (const r of rs) expect([201, 409]).toContain(r.status);
    expect(new Set(created.map((r) => r.body.id)).size).toBe(1);
    expect(await balanceOf(accounts[1]!)).toBe(1_000n);
  });

  it('a P2P ring between two customers keeps the ledger balanced', async () => {
    const a = await fundedCustomer([50_000n]);
    const b = await fundedCustomer([50_000n]);
    const aNum = await accountNumberOf(a.accounts[0]!);
    const bNum = await accountNumberOf(b.accounts[0]!);
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        i % 2 === 0
          ? p2p(a.user, { fromAccountId: a.accounts[0], recipientAccountNumber: bNum, amount: '7.00', currency: 'USD' })
          : p2p(b.user, { fromAccountId: b.accounts[0], recipientAccountNumber: aNum, amount: '3.00', currency: 'USD' }),
      ),
    );
    const total = (await balanceOf(a.accounts[0]!)) + (await balanceOf(b.accounts[0]!));
    expect(total).toBe(100_000n);
    const sums = await query<{ account_id: string; s: string; balance_minor: string }>(
      `SELECT e.account_id, sum(e.amount_minor)::text s, a.balance_minor
         FROM ledger_entries e JOIN accounts a ON a.id = e.account_id
        WHERE e.account_id = ANY($1::uuid[]) GROUP BY e.account_id, a.balance_minor`,
      [[a.accounts[0], b.accounts[0]]],
    );
    for (const s of sums) expect(s.s).toBe(s.balance_minor);
  });

  it('an account with overdraft never goes below the allowed overdraft under load', async () => {
    const user = await createUser({ stepUp: true });
    const src = await createFundedAccount(user.id, 1_000n);
    const dst = await createFundedAccount(user.id, 0n);
    await query('UPDATE accounts SET overdraft_limit_minor = 5000 WHERE id = $1', [src]);
    await Promise.all(
      Array.from({ length: 12 }, () =>
        internal(user, { fromAccountId: src, toAccountId: dst, amount: '10.00', currency: 'USD' }),
      ),
    );
    expect(await balanceOf(src)).toBe(-5_000n);
    expect(await balanceOf(dst)).toBe(6_000n);
  });

  it('external transfer + concurrent cancel and submit settle on exactly one outcome', async () => {
    const { user, accounts } = await fundedCustomer([100_000n]);
    const payee = await addPayee(user);
    await maturePayee(payee.id);
    const t = await external(user, { fromAccountId: accounts[0], payeeId: payee.id, amount: '40.00', currency: 'USD' });
    const { submitPendingExternalTransfers } = await import('../../src/modules/payments/services/submitter.js');
    const { as } = await import('../helpers.js');
    await Promise.all([
      submitPendingExternalTransfers({ holdSeconds: 0 }),
      as(user).post(`/api/transfers/${t.body.id}/cancel`).set('Idempotency-Key', key()).send({}),
    ]);
    const row = await queryOne<{ status: string; reversal_tx_id: string | null }>(
      'SELECT status, reversal_tx_id FROM transfers WHERE id = $1',
      [t.body.id],
    );
    expect(['submitted', 'cancelled']).toContain(row!.status);
    if (row!.status === 'cancelled') {
      expect(row!.reversal_tx_id).toBeTruthy();
      expect(await balanceOf(accounts[0]!)).toBe(100_000n);
    } else {
      expect(row!.reversal_tx_id).toBeNull();
      expect(await balanceOf(accounts[0]!)).toBe(100_000n - 4_150n);
    }
  });
});
