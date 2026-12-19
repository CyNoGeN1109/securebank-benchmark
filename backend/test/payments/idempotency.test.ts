import { describe, expect, it } from 'vitest';
import { queryOne } from '../../src/core/db.js';
import { addPayee, balanceOf, cancel, external, fundedCustomer, internal, key, p2p } from './fixtures.js';

describe('idempotency', () => {
  it('replays the stored response for an identical retry without moving money twice', async () => {
    const { user, accounts } = await fundedCustomer([100_000n, 0n]);
    const k = key();
    const body = { fromAccountId: accounts[0], toAccountId: accounts[1], amount: '12.34', currency: 'USD' };
    const first = await internal(user, body, k);
    const second = await internal(user, body, k);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    expect(second.body).toEqual(first.body);
    expect(await balanceOf(accounts[1]!)).toBe(1_234n);
  });

  it('rejects a reused key with a different body (amount, destination or kind)', async () => {
    const { user, accounts } = await fundedCustomer([100_000n, 0n, 0n]);
    const k = key();
    await internal(user, { fromAccountId: accounts[0], toAccountId: accounts[1], amount: '1.00', currency: 'USD' }, k);
    const diffAmount = await internal(user, { fromAccountId: accounts[0], toAccountId: accounts[1], amount: '2.00', currency: 'USD' }, k);
    expect(diffAmount.status).toBe(409);
    const diffDest = await internal(user, { fromAccountId: accounts[0], toAccountId: accounts[2], amount: '1.00', currency: 'USD' }, k);
    expect(diffDest.status).toBe(409);
    const payee = await addPayee(user);
    const diffKind = await external(user, { fromAccountId: accounts[0], payeeId: payee.id, amount: '1.00', currency: 'USD' }, k);
    expect(diffKind.status).toBe(409);
    expect(await balanceOf(accounts[1]!)).toBe(100n);
    expect(await balanceOf(accounts[2]!)).toBe(0n);
  });

  it('keys are scoped per user', async () => {
    const a = await fundedCustomer([100_000n, 0n]);
    const b = await fundedCustomer([100_000n, 0n]);
    const k = key();
    const ra = await internal(a.user, { fromAccountId: a.accounts[0], toAccountId: a.accounts[1], amount: '1.00', currency: 'USD' }, k);
    const rb = await internal(b.user, { fromAccountId: b.accounts[0], toAccountId: b.accounts[1], amount: '1.00', currency: 'USD' }, k);
    expect(ra.status).toBe(201);
    expect(rb.status).toBe(201);
    expect(rb.headers['idempotent-replayed']).toBeUndefined();
    expect(ra.body.id).not.toBe(rb.body.id);
  });

  it('a failed attempt releases the key so the client can retry after fixing the cause', async () => {
    const { user, accounts } = await fundedCustomer([500n, 0n]);
    const k = key();
    const body = { fromAccountId: accounts[0], toAccountId: accounts[1], amount: '10.00', currency: 'USD' };
    const fail = await internal(user, body, k);
    expect(fail.status).toBe(422);
    const row = await queryOne('SELECT 1 FROM idempotency_keys WHERE user_id = $1 AND key = $2', [user.id, k]);
    expect(row).toBeUndefined();
    const { createFundedAccount } = await import('../helpers.js');
    // Top up via an internal transfer from a new funded account.
    const extra = await createFundedAccount(user.id, 10_000n);
    await internal(user, { fromAccountId: extra, toAccountId: accounts[0], amount: '10.00', currency: 'USD' });
    const ok = await internal(user, body, k);
    expect(ok.status).toBe(201);
  });

  it('p2p and cancel are idempotent too', async () => {
    const sender = await fundedCustomer([100_000n]);
    const recipient = await fundedCustomer([0n]);
    const k = key();
    const body = { fromAccountId: sender.accounts[0], recipientEmail: recipient.user.email, amount: '3.00', currency: 'USD' };
    const r1 = await p2p(sender.user, body, k);
    const r2 = await p2p(sender.user, body, k);
    expect(r2.body.id).toBe(r1.body.id);
    expect(await balanceOf(recipient.accounts[0]!)).toBe(300n);

    const payee = await addPayee(sender.user);
    const t = await external(sender.user, { fromAccountId: sender.accounts[0], payeeId: payee.id, amount: '5.00', currency: 'USD' });
    const ck = key();
    const c1 = await cancel(sender.user, t.body.id, ck);
    const c2 = await cancel(sender.user, t.body.id, ck);
    expect(c1.status).toBe(200);
    expect(c2.status).toBe(200);
    expect(c2.headers['idempotent-replayed']).toBe('true');
  });
});
