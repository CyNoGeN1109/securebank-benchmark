/**
 * Regression tests: P2P recipient-existence oracle.
 *
 * Before the fix only *unknown* recipients consumed the per-sender lookup budget. A known
 * recipient combined with any other rejection (bogus source account, insufficient funds,
 * missing step-up, ...) returned a different error and was free, so the transfer and schedule
 * endpoints were an unlimited "is this email / account number a customer?" oracle.
 */
import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { as } from '../helpers.js';
import { queryOne } from '../../src/core/db.js';
import { accountNumberOf, balanceOf, fundedCustomer, key, p2p } from './fixtures.js';

const missAudits = async (userId: string) =>
  Number(
    (await queryOne<{ n: string }>(
      `SELECT count(*)::text n FROM audit_log WHERE actor_id = $1 AND action = 'payments.p2p.recipient_lookup_failed'`,
      [userId],
    ))!.n,
  );

const today = () => new Date().toISOString().slice(0, 10);

describe('p2p recipient enumeration hardening', () => {
  it('a known recipient with a bogus source account consumes the lookup budget', async () => {
    const attacker = await fundedCustomer([0n]);
    const target = await fundedCustomer([0n]);
    for (let i = 0; i < 10; i++) {
      const r = await p2p(attacker.user, {
        fromAccountId: crypto.randomUUID(),
        recipientEmail: target.user.email,
        amount: '1.00',
        currency: 'USD',
      });
      expect(r.status).not.toBe(201);
      expect(r.status).not.toBe(429);
    }
    const r = await p2p(attacker.user, {
      fromAccountId: crypto.randomUUID(),
      recipientEmail: target.user.email,
      amount: '1.00',
      currency: 'USD',
    });
    expect(r.status).toBe(429);
  });

  it('a known recipient with insufficient funds consumes the lookup budget', async () => {
    const attacker = await fundedCustomer([100n]);
    const target = await fundedCustomer([0n]);
    const number = await accountNumberOf(target.accounts[0]!);
    for (let i = 0; i < 10; i++) {
      const r = await p2p(attacker.user, {
        fromAccountId: attacker.accounts[0],
        recipientAccountNumber: number,
        amount: '900.00',
        currency: 'USD',
      });
      expect(r.status).toBe(422);
      expect(r.body.error.code).toBe('INSUFFICIENT_FUNDS');
    }
    const r = await p2p(attacker.user, {
      fromAccountId: attacker.accounts[0],
      recipientAccountNumber: number,
      amount: '900.00',
      currency: 'USD',
    });
    expect(r.status).toBe(429);
    expect(await balanceOf(target.accounts[0]!)).toBe(0n);
  });

  it('step-up is checked before the lookup, so the response does not depend on the recipient', async () => {
    const sender = await fundedCustomer([1_000_000n], 'USD', { stepUp: false });
    const target = await fundedCustomer([0n]);
    const base = { fromAccountId: sender.accounts[0], amount: '1500.00', currency: 'USD' };
    const known = await p2p(sender.user, { ...base, recipientEmail: target.user.email });
    const unknown = await p2p(sender.user, { ...base, recipientEmail: `nobody-${crypto.randomUUID()}@example.test` });
    expect(known.status).toBe(403);
    expect(unknown.status).toBe(403);
    expect(known.body).toEqual(unknown.body);
    expect(known.body.error.code).toBe('STEP_UP_REQUIRED');
    expect(await missAudits(sender.user.id)).toBe(0);
  });

  it('successful transfers do not consume the lookup budget', async () => {
    const sender = await fundedCustomer([1_000_000n]);
    const target = await fundedCustomer([0n]);
    for (let i = 0; i < 12; i++) {
      const r = await p2p(sender.user, {
        fromAccountId: sender.accounts[0],
        recipientEmail: target.user.email,
        amount: '1.00',
        currency: 'USD',
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
    }
    expect(await balanceOf(target.accounts[0]!)).toBe(1_200n);
  });

  it('parallel probes cannot overshoot the budget', async () => {
    const sender = await fundedCustomer([100_000n]);
    const results = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        p2p(sender.user, {
          fromAccountId: sender.accounts[0],
          recipientEmail: `probe-par-${i}-${crypto.randomUUID()}@example.test`,
          amount: '1.00',
          currency: 'USD',
        }),
      ),
    );
    const looked = results.filter((r) => r.status === 422).length;
    const refused = results.filter((r) => r.status === 429).length;
    expect(looked).toBeLessThanOrEqual(10);
    expect(looked + refused).toBe(16);
    expect(await missAudits(sender.user.id)).toBeLessThanOrEqual(10);
  });

  it('creating P2P schedules (free, cancellable) consumes the lookup budget', async () => {
    const sender = await fundedCustomer([100_000n]);
    const target = await fundedCustomer([0n]);
    const number = await accountNumberOf(target.accounts[0]!);
    const body = {
      kind: 'p2p',
      fromAccountId: sender.accounts[0],
      recipientAccountNumber: number,
      amount: '1.00',
      currency: 'USD',
      frequency: 'once',
      startDate: today(),
    };
    for (let i = 0; i < 10; i++) {
      const r = await as(sender.user).post('/api/scheduled-transfers').set('Idempotency-Key', key()).send(body);
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      const c = await as(sender.user).delete(`/api/scheduled-transfers/${r.body.id}`);
      expect(c.status).toBe(200);
    }
    const r = await as(sender.user).post('/api/scheduled-transfers').set('Idempotency-Key', key()).send(body);
    expect(r.status).toBe(429);
  });
});
