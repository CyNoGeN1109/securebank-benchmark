import { describe, expect, it } from 'vitest';
import { anon, as, createFundedAccount, createUser } from '../helpers.js';
import { query, queryOne } from '../../src/core/db.js';
import {
  accountNumberOf,
  addPayee,
  balanceOf,
  cancel,
  customer,
  dropStepUp,
  external,
  fundedCustomer,
  internal,
  key,
  maturePayee,
  p2p,
  setAccountStatus,
  systemBalance,
} from './fixtures.js';

describe('internal transfers', () => {
  it('moves money between own accounts and settles immediately', async () => {
    const { user, accounts } = await fundedCustomer([50_000n, 0n]);
    const [a, b] = accounts as [string, string];
    const r = await internal(user, { fromAccountId: a, toAccountId: b, amount: '125.50', currency: 'USD', memo: 'rent pot' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({
      kind: 'internal',
      status: 'settled',
      amount: '125.50',
      fee: '0.00',
      currency: 'USD',
      memo: 'rent pot',
      cancellable: false,
      counterparty: { type: 'own_account', accountId: b },
    });
    expect(await balanceOf(a)).toBe(50_000n - 12_550n);
    expect(await balanceOf(b)).toBe(12_550n);
    const t = await queryOne<{ ledger_tx_id: string }>('SELECT ledger_tx_id FROM transfers WHERE id = $1', [r.body.id]);
    const lt = await queryOne<{ kind: string; reference_id: string }>('SELECT kind, reference_id FROM ledger_transactions WHERE id = $1', [t!.ledger_tx_id]);
    expect(lt).toMatchObject({ kind: 'internal_transfer', reference_id: r.body.id });
    const audit = await queryOne(`SELECT action FROM audit_log WHERE target_id = $1`, [r.body.id]);
    expect(audit!.action).toBe('payments.transfer.created');
    const ev = await query(`SELECT from_status, to_status FROM transfer_events WHERE transfer_id = $1 ORDER BY id`, [r.body.id]);
    expect(ev).toEqual([
      { from_status: null, to_status: 'pending' },
      { from_status: 'pending', to_status: 'settled' },
    ]);
  });

  it('does not require step-up even for large amounts', async () => {
    const { user, accounts } = await fundedCustomer([10_000_000n, 0n], 'USD', { stepUp: false });
    const r = await internal(user, { fromAccountId: accounts[0], toAccountId: accounts[1], amount: '50000.00', currency: 'USD' });
    expect(r.status).toBe(201);
  });

  it('rejects transfers to the same account', async () => {
    const { user, accounts } = await fundedCustomer([10_000n]);
    const r = await internal(user, { fromAccountId: accounts[0], toAccountId: accounts[0], amount: '1.00', currency: 'USD' });
    expect(r.status).toBe(400);
  });

  it('rejects IDOR: source account of another customer', async () => {
    const victim = await fundedCustomer([100_000n]);
    const attacker = await fundedCustomer([0n]);
    const r = await internal(attacker.user, {
      fromAccountId: victim.accounts[0],
      toAccountId: attacker.accounts[0],
      amount: '10.00',
      currency: 'USD',
    });
    expect(r.status).toBe(404);
    expect(await balanceOf(victim.accounts[0]!)).toBe(100_000n);
  });

  it('rejects IDOR: destination account of another customer (must use P2P)', async () => {
    const a = await fundedCustomer([100_000n]);
    const b = await fundedCustomer([0n]);
    const r = await internal(a.user, { fromAccountId: a.accounts[0], toAccountId: b.accounts[0], amount: '10.00', currency: 'USD' });
    expect(r.status).toBe(404);
    expect(await balanceOf(b.accounts[0]!)).toBe(0n);
  });

  it('rejects internal (bank) accounts as source or destination', async () => {
    const { user, accounts } = await fundedCustomer([100_000n]);
    const clearing = await queryOne<{ id: string }>(`SELECT id FROM accounts WHERE system_code = 'CLEARING_USD'`);
    const out = await internal(user, { fromAccountId: accounts[0], toAccountId: clearing!.id, amount: '1.00', currency: 'USD' });
    expect(out.status).toBe(404);
    const inn = await internal(user, { fromAccountId: clearing!.id, toAccountId: accounts[0], amount: '1.00', currency: 'USD' });
    expect(inn.status).toBe(404);
  });

  it('rejects currency mismatches', async () => {
    const user = await customer();
    const usd = await createFundedAccount(user.id, 10_000n, 'USD');
    const eur = await createFundedAccount(user.id, 10_000n, 'EUR');
    const r1 = await internal(user, { fromAccountId: usd, toAccountId: eur, amount: '1.00', currency: 'USD' });
    expect(r1.status).toBe(422);
    expect(r1.body.error.code).toBe('CURRENCY_MISMATCH');
    const r2 = await internal(user, { fromAccountId: usd, toAccountId: eur, amount: '1.00', currency: 'EUR' });
    expect(r2.body.error.code).toBe('CURRENCY_MISMATCH');
    expect(await balanceOf(usd)).toBe(10_000n);
  });

  it('rejects insufficient funds without side effects', async () => {
    const { user, accounts } = await fundedCustomer([1_000n, 0n]);
    const r = await internal(user, { fromAccountId: accounts[0], toAccountId: accounts[1], amount: '10.01', currency: 'USD' });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('INSUFFICIENT_FUNDS');
    expect(await balanceOf(accounts[0]!)).toBe(1_000n);
    const n = await queryOne<{ n: string }>('SELECT count(*)::text n FROM transfers WHERE owner_id = $1', [user.id]);
    expect(n!.n).toBe('0');
    const rej = await queryOne(`SELECT action FROM audit_log WHERE actor_id = $1 AND action = 'payments.transfer.rejected'`, [user.id]);
    expect(rej).toBeTruthy();
  });

  it('rejects frozen source and closed destination', async () => {
    const { user, accounts } = await fundedCustomer([10_000n, 0n]);
    await setAccountStatus(accounts[0]!, 'frozen');
    const r = await internal(user, { fromAccountId: accounts[0], toAccountId: accounts[1], amount: '1.00', currency: 'USD' });
    expect(r.body.error.code).toBe('ACCOUNT_FROZEN');
    await setAccountStatus(accounts[0]!, 'active');
    await setAccountStatus(accounts[1]!, 'closed');
    const r2 = await internal(user, { fromAccountId: accounts[0], toAccountId: accounts[1], amount: '1.00', currency: 'USD' });
    expect(r2.status).toBe(422);
    expect(r2.body.error.code).toBe('DESTINATION_INACTIVE');
  });

  it.each([
    ['0', 'zero'],
    ['-5.00', 'negative'],
    ['1.001', 'sub-cent'],
    ['1e3', 'exponent'],
    ['10000000.01', 'above max'],
    ['0x10', 'hex'],
    [' 1.00', 'whitespace'],
    ['NaN', 'nan'],
  ])('rejects invalid amount %s (%s)', async (amount) => {
    const { user, accounts } = await fundedCustomer([10_000n, 0n]);
    const r = await internal(user, { fromAccountId: accounts[0], toAccountId: accounts[1], amount, currency: 'USD' });
    expect(r.status).toBe(400);
  });

  it('rejects numeric JSON amounts, unknown keys and unsupported currencies', async () => {
    const { user, accounts } = await fundedCustomer([10_000n, 0n]);
    const base = { fromAccountId: accounts[0], toAccountId: accounts[1], currency: 'USD' };
    expect((await internal(user, { ...base, amount: 1 })).status).toBe(400);
    expect((await internal(user, { ...base, amount: '1.00', status: 'settled' })).status).toBe(400);
    expect((await internal(user, { ...base, amount: '1.00', currency: 'JPY' })).status).toBe(400);
    const polluted = await as(user)
      .post('/api/transfers/internal')
      .set('Idempotency-Key', key())
      .set('Content-Type', 'application/json')
      .send(`{"fromAccountId":"${accounts[0]}","toAccountId":"${accounts[1]}","amount":"1.00","currency":"USD","__proto__":{"admin":true}}`);
    expect(polluted.status).toBe(400);
    expect(({} as Record<string, unknown>).admin).toBeUndefined();
  });

  it('requires an Idempotency-Key', async () => {
    const { user, accounts } = await fundedCustomer([10_000n, 0n]);
    const r = await as(user)
      .post('/api/transfers/internal')
      .send({ fromAccountId: accounts[0], toAccountId: accounts[1], amount: '1.00', currency: 'USD' });
    expect(r.status).toBe(400);
    const bad = await as(user)
      .post('/api/transfers/internal')
      .set('Idempotency-Key', 'short')
      .send({ fromAccountId: accounts[0], toAccountId: accounts[1], amount: '1.00', currency: 'USD' });
    expect(bad.status).toBe(400);
  });

  it('requires authentication', async () => {
    const r = await anon().post('/api/transfers/internal').set('Idempotency-Key', key()).send({});
    expect(r.status).toBe(401);
    expect((await anon().get('/api/transfers')).status).toBe(401);
  });
});

describe('p2p transfers', () => {
  it('sends to another customer by email with masked counterparty and notifies both', async () => {
    const sender = await fundedCustomer([100_000n]);
    const recipient = await createUser({ email: `rcpt_${Date.now()}@example.test` });
    const rAcct = await createFundedAccount(recipient.id, 0n);
    await query(`UPDATE users SET full_name = 'Rita Recipient' WHERE id = $1`, [recipient.id]);
    const r = await p2p(sender.user, {
      fromAccountId: sender.accounts[0],
      recipientEmail: recipient.email.toUpperCase(),
      amount: '20.00',
      currency: 'USD',
      memo: 'dinner',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.status).toBe('settled');
    expect(r.body.counterparty.displayName).toBe('Rita R.');
    expect(r.body.counterparty).not.toHaveProperty('accountId');
    expect(JSON.stringify(r.body)).not.toContain(rAcct);
    expect(JSON.stringify(r.body)).not.toContain(recipient.email);
    expect(await balanceOf(rAcct)).toBe(2_000n);
    expect(await balanceOf(sender.accounts[0]!)).toBe(98_000n);
    const n = await queryOne(`SELECT template, payload FROM notification_outbox WHERE user_id = $1 ORDER BY id DESC LIMIT 1`, [recipient.id]);
    expect(n!.template).toBe('payments.transfer_received');
    expect(n!.payload.amount).toBe('20.00');
    // The recipient cannot see the sender's transfer object.
    expect((await as(recipient).get(`/api/transfers/${r.body.id}`)).status).toBe(404);
  });

  it('sends by account number', async () => {
    const sender = await fundedCustomer([100_000n]);
    const recipient = await fundedCustomer([0n]);
    const r = await p2p(sender.user, {
      fromAccountId: sender.accounts[0],
      recipientAccountNumber: await accountNumberOf(recipient.accounts[0]!),
      amount: '5.00',
      currency: 'USD',
    });
    expect(r.status).toBe(201);
    expect(await balanceOf(recipient.accounts[0]!)).toBe(500n);
  });

  it('returns a uniform error for every ineligible recipient', async () => {
    const sender = await fundedCustomer([100_000n]);
    const locked = await createUser();
    await createFundedAccount(locked.id, 0n);
    await query(`UPDATE users SET status = 'locked' WHERE id = $1`, [locked.id]);
    const staff = await createUser({ role: 'admin' });
    await createFundedAccount(staff.id, 0n);
    const eurOnly = await createUser();
    await createFundedAccount(eurOnly.id, 0n, 'EUR');
    const frozen = await createUser();
    const frozenAcct = await createFundedAccount(frozen.id, 0n);
    await setAccountStatus(frozenAcct, 'frozen');
    const unverified = await createUser();
    await createFundedAccount(unverified.id, 0n);
    await query(`UPDATE users SET email_verified_at = NULL WHERE id = $1`, [unverified.id]);
    const clearingNumber = '900000000001';

    const cases: Record<string, unknown>[] = [
      { recipientEmail: 'nobody-here@example.test' },
      { recipientEmail: locked.email },
      { recipientEmail: staff.email },
      { recipientEmail: eurOnly.email },
      { recipientEmail: frozen.email },
      { recipientEmail: unverified.email },
      { recipientEmail: sender.user.email },
      { recipientAccountNumber: clearingNumber },
      { recipientAccountNumber: await accountNumberOf(sender.accounts[0]!) },
      { recipientAccountNumber: '123456789012' },
    ];
    const bodies = new Set<string>();
    for (const c of cases) {
      const r = await p2p(sender.user, { fromAccountId: sender.accounts[0], amount: '1.00', currency: 'USD', ...c });
      expect(r.status, JSON.stringify(c)).toBe(422);
      bodies.add(JSON.stringify(r.body));
    }
    expect(bodies.size).toBe(1);
    expect(await balanceOf(sender.accounts[0]!)).toBe(100_000n);
    const misses = await queryOne<{ n: string }>(
      `SELECT count(*)::text n FROM audit_log WHERE actor_id = $1 AND action = 'payments.p2p.recipient_lookup_failed'`,
      [sender.user.id],
    );
    expect(Number(misses!.n)).toBe(cases.length);
  });

  it('rate limits failed recipient lookups to stop enumeration', async () => {
    const sender = await fundedCustomer([100_000n]);
    const target = await fundedCustomer([0n]);
    for (let i = 0; i < 10; i++) {
      const r = await p2p(sender.user, {
        fromAccountId: sender.accounts[0],
        recipientEmail: `probe${i}@example.test`,
        amount: '1.00',
        currency: 'USD',
      });
      expect(r.status).toBe(422);
    }
    // Budget exhausted: even a valid recipient is now refused without a lookup.
    const r = await p2p(sender.user, {
      fromAccountId: sender.accounts[0],
      recipientEmail: target.user.email,
      amount: '1.00',
      currency: 'USD',
    });
    expect(r.status).toBe(429);
  });

  it('requires step-up above the threshold', async () => {
    const sender = await fundedCustomer([1_000_000n], 'USD', { stepUp: false });
    const recipient = await fundedCustomer([0n]);
    const body = { fromAccountId: sender.accounts[0], recipientEmail: recipient.user.email, currency: 'USD' };
    const atThreshold = await p2p(sender.user, { ...body, amount: '1000.00' });
    expect(atThreshold.status).toBe(201);
    const above = await p2p(sender.user, { ...body, amount: '1000.01' });
    expect(above.status).toBe(403);
    expect(above.body.error.code).toBe('STEP_UP_REQUIRED');
    expect(await balanceOf(recipient.accounts[0]!)).toBe(100_000n);
  });

  it('rejects IDOR on the source account', async () => {
    const victim = await fundedCustomer([100_000n]);
    const attacker = await fundedCustomer([0n]);
    const r = await p2p(attacker.user, {
      fromAccountId: victim.accounts[0],
      recipientEmail: attacker.user.email.replace('@', '+x@'),
      amount: '1.00',
      currency: 'USD',
    });
    expect([404, 422]).toContain(r.status);
    const r2 = await p2p(attacker.user, {
      fromAccountId: victim.accounts[0],
      recipientAccountNumber: await accountNumberOf(attacker.accounts[0]!),
      amount: '1.00',
      currency: 'USD',
    });
    // Attacker sending "to self" from victim's account: self-recipient is ineligible, and the
    // source is not owned either way.
    expect([404, 422]).toContain(r2.status);
    expect(await balanceOf(victim.accounts[0]!)).toBe(100_000n);
  });
});

describe('external transfers', () => {
  it('debits principal + fee, credits clearing and fees, and stays pending', async () => {
    const { user, accounts } = await fundedCustomer([100_000n]);
    const payee = await addPayee(user);
    const clearing0 = await systemBalance('CLEARING_USD');
    const fees0 = await systemBalance('FEES_USD');
    const r = await external(user, { fromAccountId: accounts[0], payeeId: payee.id, amount: '200.00', currency: 'USD' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({
      kind: 'external',
      status: 'pending',
      amount: '200.00',
      fee: '1.50',
      total: '201.50',
      cancellable: true,
      counterparty: { type: 'payee', payeeId: payee.id, displayName: 'Acme Utilities' },
    });
    expect(await balanceOf(accounts[0]!)).toBe(100_000n - 20_150n);
    expect((await systemBalance('CLEARING_USD')) - clearing0).toBe(20_000n);
    expect((await systemBalance('FEES_USD')) - fees0).toBe(150n);
  });

  it('enforces the cooling-off per-transfer and cumulative cap for new payees', async () => {
    const { user, accounts } = await fundedCustomer([1_000_000n]);
    const payee = await addPayee(user);
    const body = { fromAccountId: accounts[0], payeeId: payee.id, currency: 'USD' };
    const big = await external(user, { ...body, amount: '500.01' });
    expect(big.status).toBe(422);
    expect(big.body.error).toMatchObject({ code: 'LIMIT_EXCEEDED', details: { limit: 'cooling_off' } });
    expect((await external(user, { ...body, amount: '300.00' })).status).toBe(201);
    const split = await external(user, { ...body, amount: '200.01' });
    expect(split.status).toBe(422);
    expect(split.body.error.details).toMatchObject({ limit: 'cooling_off', remaining: '200.00' });
    expect((await external(user, { ...body, amount: '200.00' })).status).toBe(201);
    await maturePayee(payee.id);
    expect((await external(user, { ...body, amount: '900.00' })).status).toBe(201);
  });

  it('rejects IDOR on payee and on source account', async () => {
    const owner = await fundedCustomer([100_000n]);
    const attacker = await fundedCustomer([100_000n]);
    const payee = await addPayee(owner.user);
    const r1 = await external(attacker.user, { fromAccountId: attacker.accounts[0], payeeId: payee.id, amount: '10.00', currency: 'USD' });
    expect(r1.status).toBe(404);
    const attackerPayee = await addPayee(attacker.user);
    const r2 = await external(attacker.user, {
      fromAccountId: owner.accounts[0],
      payeeId: attackerPayee.id,
      amount: '10.00',
      currency: 'USD',
    });
    expect(r2.status).toBe(404);
    expect(await balanceOf(owner.accounts[0]!)).toBe(100_000n);
  });

  it('rejects deleted payees and non-USD transfers', async () => {
    const user = await customer();
    const usd = await createFundedAccount(user.id, 100_000n, 'USD');
    const eur = await createFundedAccount(user.id, 100_000n, 'EUR');
    const payee = await addPayee(user);
    const r = await external(user, { fromAccountId: eur, payeeId: payee.id, amount: '10.00', currency: 'EUR' });
    expect(r.body.error.code).toBe('CURRENCY_MISMATCH');
    await as(user).delete(`/api/payees/${payee.id}`);
    const r2 = await external(user, { fromAccountId: usd, payeeId: payee.id, amount: '10.00', currency: 'USD' });
    expect(r2.status).toBe(404);
  });

  it('requires step-up above the threshold', async () => {
    const { user, accounts } = await fundedCustomer([1_000_000n]);
    const payee = await addPayee(user);
    await maturePayee(payee.id);
    await dropStepUp(user);
    const r = await external(user, { fromAccountId: accounts[0], payeeId: payee.id, amount: '1500.00', currency: 'USD' });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('STEP_UP_REQUIRED');
  });

  it('includes the fee in the funds check', async () => {
    const { user, accounts } = await fundedCustomer([10_000n]);
    const payee = await addPayee(user);
    const r = await external(user, { fromAccountId: accounts[0], payeeId: payee.id, amount: '100.00', currency: 'USD' });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('INSUFFICIENT_FUNDS');
    const ok = await external(user, { fromAccountId: accounts[0], payeeId: payee.id, amount: '98.50', currency: 'USD' });
    expect(ok.status).toBe(201);
    expect(await balanceOf(accounts[0]!)).toBe(0n);
  });
});

describe('cancellation', () => {
  it('cancels a pending external transfer and refunds principal + fee', async () => {
    const { user, accounts } = await fundedCustomer([100_000n]);
    const payee = await addPayee(user);
    const fees0 = await systemBalance('FEES_USD');
    const t = await external(user, { fromAccountId: accounts[0], payeeId: payee.id, amount: '50.00', currency: 'USD' });
    const c = await cancel(user, t.body.id);
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(c.body.status).toBe('cancelled');
    expect(c.body.cancellable).toBe(false);
    expect(c.body.history.map((h: { to: string }) => h.to)).toEqual(['pending', 'cancelled']);
    expect(await balanceOf(accounts[0]!)).toBe(100_000n);
    expect(await systemBalance('FEES_USD')).toBe(fees0);
    const again = await cancel(user, t.body.id);
    expect(again.status).toBe(409);
  });

  it('cannot cancel another customers transfer (IDOR)', async () => {
    const owner = await fundedCustomer([100_000n]);
    const attacker = await customer();
    const payee = await addPayee(owner.user);
    const t = await external(owner.user, { fromAccountId: owner.accounts[0], payeeId: payee.id, amount: '50.00', currency: 'USD' });
    const c = await cancel(attacker, t.body.id);
    expect(c.status).toBe(404);
    const row = await queryOne<{ status: string }>('SELECT status FROM transfers WHERE id = $1', [t.body.id]);
    expect(row!.status).toBe('pending');
  });

  it('cannot cancel book transfers or submitted transfers', async () => {
    const { user, accounts } = await fundedCustomer([100_000n, 0n]);
    const it1 = await internal(user, { fromAccountId: accounts[0], toAccountId: accounts[1], amount: '1.00', currency: 'USD' });
    expect((await cancel(user, it1.body.id)).status).toBe(409);
    const payee = await addPayee(user);
    const t = await external(user, { fromAccountId: accounts[0], payeeId: payee.id, amount: '5.00', currency: 'USD' });
    const { submitPendingExternalTransfers } = await import('../../src/modules/payments/services/submitter.js');
    await submitPendingExternalTransfers({ holdSeconds: 0 });
    const c = await cancel(user, t.body.id);
    expect(c.status).toBe(409);
  });

  it('concurrent cancels reverse funds exactly once', async () => {
    const { user, accounts } = await fundedCustomer([100_000n]);
    const payee = await addPayee(user);
    const t = await external(user, { fromAccountId: accounts[0], payeeId: payee.id, amount: '50.00', currency: 'USD' });
    const rs = await Promise.all(Array.from({ length: 6 }, () => cancel(user, t.body.id)));
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    expect(await balanceOf(accounts[0]!)).toBe(100_000n);
    const rev = await queryOne<{ n: string }>(
      `SELECT count(*)::text n FROM ledger_transactions WHERE reverses = (SELECT ledger_tx_id FROM transfers WHERE id = $1)`,
      [t.body.id],
    );
    expect(rev!.n).toBe('1');
  });

  it('submitter does not submit an already-cancelled transfer and respects the hold window', async () => {
    const { user, accounts } = await fundedCustomer([100_000n]);
    const payee = await addPayee(user);
    const t1 = await external(user, { fromAccountId: accounts[0], payeeId: payee.id, amount: '5.00', currency: 'USD' });
    const t2 = await external(user, { fromAccountId: accounts[0], payeeId: payee.id, amount: '6.00', currency: 'USD' });
    await cancel(user, t1.body.id);
    const { submitPendingExternalTransfers } = await import('../../src/modules/payments/services/submitter.js');
    await submitPendingExternalTransfers({ holdSeconds: 3600 });
    expect((await queryOne<{ status: string }>('SELECT status FROM transfers WHERE id = $1', [t2.body.id]))!.status).toBe('pending');
    await submitPendingExternalTransfers({ holdSeconds: 0 });
    const s1 = await queryOne<{ status: string }>('SELECT status FROM transfers WHERE id = $1', [t1.body.id]);
    const s2 = await queryOne<{ status: string; network_reference: string }>(
      'SELECT status, network_reference FROM transfers WHERE id = $1',
      [t2.body.id],
    );
    expect(s1!.status).toBe('cancelled');
    expect(s2!.status).toBe('submitted');
    expect(s2!.network_reference).toMatch(/^SBN[0-9A-Z]{20}$/);
  });
});

describe('listing and reading transfers', () => {
  it('lists only own transfers with filters and pagination', async () => {
    const { user, accounts } = await fundedCustomer([100_000n, 0n]);
    const other = await fundedCustomer([100_000n, 0n]);
    for (let i = 0; i < 3; i++) {
      await internal(user, { fromAccountId: accounts[0], toAccountId: accounts[1], amount: '1.00', currency: 'USD' });
    }
    await internal(other.user, { fromAccountId: other.accounts[0], toAccountId: other.accounts[1], amount: '1.00', currency: 'USD' });
    const p1 = await as(user).get('/api/transfers?limit=2');
    expect(p1.status).toBe(200);
    expect(p1.body.items).toHaveLength(2);
    const p2 = await as(user).get(`/api/transfers?limit=2&cursor=${p1.body.nextCursor}`);
    expect(p2.body.items).toHaveLength(1);
    expect(p2.body.nextCursor).toBeNull();
    const all = [...p1.body.items, ...p2.body.items];
    expect(new Set(all.map((t: { id: string }) => t.id)).size).toBe(3);
    expect(all.every((t: { fromAccountId: string }) => t.fromAccountId === accounts[0])).toBe(true);
    expect((await as(user).get('/api/transfers?status=pending')).body.items).toHaveLength(0);
    expect((await as(user).get('/api/transfers?kind=internal')).body.items).toHaveLength(3);
    expect((await as(user).get(`/api/transfers?accountId=${accounts[1]}`)).body.items).toHaveLength(3);
    // Filtering by someone else's account leaks nothing.
    expect((await as(user).get(`/api/transfers?accountId=${other.accounts[0]}`)).body.items).toHaveLength(0);
  });

  it('rejects invalid list params', async () => {
    const u = await customer();
    expect((await as(u).get('/api/transfers?status=hacked')).status).toBe(400);
    expect((await as(u).get('/api/transfers?limit=0')).status).toBe(400);
    expect((await as(u).get('/api/transfers?sort=amount')).status).toBe(400);
    expect((await as(u).get('/api/transfers?cursor=abc')).status).toBe(400);
  });

  it('returns 404 for other customers transfers and malformed ids', async () => {
    const a = await fundedCustomer([100_000n, 0n]);
    const b = await customer();
    const t = await internal(a.user, { fromAccountId: a.accounts[0], toAccountId: a.accounts[1], amount: '1.00', currency: 'USD' });
    expect((await as(b).get(`/api/transfers/${t.body.id}`)).status).toBe(404);
    expect((await as(b).get('/api/transfers/00000000-0000-4000-8000-000000000000')).status).toBe(404);
    expect((await as(b).get('/api/transfers/abc')).status).toBe(400);
    const own = await as(a.user).get(`/api/transfers/${t.body.id}`);
    expect(own.status).toBe(200);
    expect(own.body.history).toHaveLength(2);
  });
});
