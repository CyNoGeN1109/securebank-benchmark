import { describe, expect, it } from 'vitest';
import { as } from '../helpers.js';
import { query } from '../../src/core/db.js';
import { addPayee, customer, external, fundedCustomer, maturePayee, p2p } from './fixtures.js';

describe('limits and velocity', () => {
  it('exposes limits and usage', async () => {
    const sender = await fundedCustomer([1_000_000n]);
    const recipient = await fundedCustomer([0n]);
    await p2p(sender.user, { fromAccountId: sender.accounts[0], recipientEmail: recipient.user.email, amount: '250.00', currency: 'USD' });
    const r = await as(sender.user).get('/api/transfers/limits');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      currency: 'USD',
      perTransfer: { p2p: '2500.00', external: '10000.00', newPayee: '500.00' },
      stepUpThreshold: '1000.00',
      daily: { limit: '15000.00', used: '250.00', remaining: '14750.00' },
      monthly: { limit: '50000.00', used: '250.00', remaining: '49750.00' },
      newPayeeCoolingOffHours: 24,
    });
    expect(new Date(r.body.daily.resetsAt).getUTCHours()).toBe(0);
    const eur = await as(sender.user).get('/api/transfers/limits?currency=EUR');
    expect(eur.body.daily.used).toBe('0.00');
    expect((await as(sender.user).get('/api/transfers/limits?currency=XXX')).status).toBe(400);
  });

  it('enforces the P2P per-transfer limit', async () => {
    const sender = await fundedCustomer([1_000_000n]);
    const recipient = await fundedCustomer([0n]);
    const r = await p2p(sender.user, { fromAccountId: sender.accounts[0], recipientEmail: recipient.user.email, amount: '2500.01', currency: 'USD' });
    expect(r.status).toBe(422);
    expect(r.body.error.details).toMatchObject({ limit: 'per_transfer', limitAmount: '2500.00' });
  });

  it('enforces the external per-transfer limit', async () => {
    const { user, accounts } = await fundedCustomer([3_000_000n]);
    const payee = await addPayee(user);
    await maturePayee(payee.id);
    const r = await external(user, { fromAccountId: accounts[0], payeeId: payee.id, amount: '10000.01', currency: 'USD' });
    expect(r.body.error.details.limit).toBe('per_transfer');
  });

  it('enforces the daily limit across kinds and audits the rejection', async () => {
    const { user, accounts } = await fundedCustomer([3_000_000n]);
    const payee = await addPayee(user);
    await maturePayee(payee.id);
    expect((await external(user, { fromAccountId: accounts[0], payeeId: payee.id, amount: '10000.00', currency: 'USD' })).status).toBe(201);
    const recipient = await fundedCustomer([0n]);
    const body = { fromAccountId: accounts[0], recipientEmail: recipient.user.email, currency: 'USD' };
    expect((await p2p(user, { ...body, amount: '2500.00' })).status).toBe(201);
    expect((await p2p(user, { ...body, amount: '2500.00' })).status).toBe(201);
    const over = await p2p(user, { ...body, amount: '0.01' });
    expect(over.status).toBe(422);
    expect(over.body.error.details).toMatchObject({ limit: 'daily', remaining: '0.00' });
    const audit = await query(`SELECT metadata FROM audit_log WHERE actor_id = $1 AND action = 'payments.limit.exceeded'`, [user.id]);
    expect(audit.length).toBe(1);
  });

  it('cancelled transfers release headroom; internal transfers never consume it', async () => {
    const { user, accounts } = await fundedCustomer([3_000_000n, 0n]);
    const payee = await addPayee(user);
    await maturePayee(payee.id);
    const t = await external(user, { fromAccountId: accounts[0], payeeId: payee.id, amount: '10000.00', currency: 'USD' });
    await as(user).post(`/api/transfers/${t.body.id}/cancel`).set('Idempotency-Key', `k_${Date.now()}cancel`).send({});
    const { internal } = await import('./fixtures.js');
    await internal(user, { fromAccountId: accounts[0], toAccountId: accounts[1], amount: '20000.00', currency: 'USD' });
    const r = await as(user).get('/api/transfers/limits');
    expect(r.body.daily.used).toBe('0.00');
  });

  it('enforces the monthly limit using earlier days of the month', async () => {
    const { user, accounts } = await fundedCustomer([3_000_000n]);
    const payee = await addPayee(user);
    await maturePayee(payee.id);
    const now = new Date();
    const firstOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 1));
    // Seed 49,990.00 of earlier outbound volume this month (bypassing the API for setup).
    const recent = await customer();
    void recent;
    await query(
      `INSERT INTO transfers (owner_id, kind, status, from_account_id, payee_id, amount_minor, fee_minor, currency, created_at)
       VALUES ($1, 'external', 'pending', $2, $3, 4999000, 0, 'USD', $4)`,
      [user.id, accounts[0], payee.id, firstOfMonth],
    );
    const sameDay = now.getUTCDate() === 1;
    const r = await external(user, { fromAccountId: accounts[0], payeeId: payee.id, amount: '10.01', currency: 'USD' });
    expect(r.status).toBe(422);
    expect(r.body.error.details.limit).toBe(sameDay ? 'daily' : 'monthly');
  });
});
