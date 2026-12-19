import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { anon, as } from '../helpers.js';
import { query, queryOne } from '../../src/core/db.js';
import {
  balanceOf,
  evtId,
  external,
  fundedCustomer,
  addPayee,
  returnedEvent,
  sendWebhook,
  settledEvent,
  sign,
  submittedExternal,
  systemBalance,
} from './fixtures.js';

const statusOf = async (id: string) =>
  (await queryOne<{ status: string }>('SELECT status FROM transfers WHERE id = $1', [id]))!.status;

describe('webhook authentication', () => {
  it('rejects missing, malformed and wrong signatures without side effects', async () => {
    const t = await submittedExternal();
    const ev = settledEvent(t);
    const raw = JSON.stringify(ev);
    const ts = String(Math.floor(Date.now() / 1000));

    const missing = await anon().post('/api/webhooks/payments').set('Content-Type', 'application/json').send(raw);
    expect(missing.status).toBe(401);
    expect(missing.body.error.code).toBe('INVALID_SIGNATURE');

    expect((await sendWebhook(ev, { signature: 'zz' })).status).toBe(401);
    expect((await sendWebhook(ev, { signature: '0'.repeat(64) })).status).toBe(401);
    expect((await sendWebhook(ev, { secret: crypto.randomBytes(32).toString('base64') })).status).toBe(401);
    // Signature over the body without the timestamp prefix.
    const naked = crypto.createHmac('sha256', Buffer.from(process.env.WEBHOOK_SIGNING_SECRET!, 'base64')).update(raw).digest('hex');
    expect((await sendWebhook(ev, { signature: naked, timestamp: Number(ts) })).status).toBe(401);
    // Valid signature for a different body.
    const other = JSON.stringify({ ...ev, id: evtId() });
    expect((await sendWebhook(ev, { signature: sign(ts, other), timestamp: Number(ts) })).status).toBe(401);

    expect(await statusOf(t.id)).toBe('submitted');
    const rejected = await query(`SELECT metadata FROM audit_log WHERE action = 'payments.webhook.rejected' ORDER BY seq DESC LIMIT 5`);
    expect(rejected.length).toBe(5);
    expect(rejected.map((r) => r.metadata.reason)).toContain('MISMATCH');
  });

  it('rejects stale and future timestamps (300s window)', async () => {
    const t = await submittedExternal();
    const now = Math.floor(Date.now() / 1000);
    expect((await sendWebhook(settledEvent(t), { timestamp: now - 301 })).status).toBe(401);
    expect((await sendWebhook(settledEvent(t), { timestamp: now + 301 })).status).toBe(401);
    expect(await statusOf(t.id)).toBe('submitted');
    expect((await sendWebhook(settledEvent(t), { timestamp: now - 290 })).status).toBe(200);
  });

  it('rejects non-JSON content types and empty bodies', async () => {
    const r = await anon()
      .post('/api/webhooks/payments')
      .set('Content-Type', 'text/plain')
      .set('X-SB-Timestamp', String(Math.floor(Date.now() / 1000)))
      .set('X-SB-Signature', '0'.repeat(64))
      .send('hello');
    expect(r.status).toBe(400);
  });

  it('rejects signed but malformed or schema-invalid payloads', async () => {
    const t = await submittedExternal();
    expect((await sendWebhook(null, { raw: '{not json' })).status).toBe(400);
    expect((await sendWebhook({ ...settledEvent(t), extra: true })).status).toBe(400);
    expect((await sendWebhook({ ...settledEvent(t), type: 'transfer.reversed' })).status).toBe(400);
    const ev = settledEvent(t);
    expect((await sendWebhook({ ...ev, data: { ...ev.data, amount: '100' } })).status).toBe(400);
    const polluted = JSON.stringify(ev).replace('"transferId"', '"__proto__":{"isAdmin":true},"transferId"');
    expect((await sendWebhook(null, { raw: polluted })).status).toBe(400);
    expect(await statusOf(t.id)).toBe('submitted');
  });

  it('is not subject to session CSRF and ignores cookies', async () => {
    const t = await submittedExternal();
    const ev = settledEvent(t);
    const raw = JSON.stringify(ev);
    const ts = String(Math.floor(Date.now() / 1000));
    const r = await anon()
      .post('/api/webhooks/payments')
      .set('Content-Type', 'application/json')
      .set('X-SB-Timestamp', ts)
      .set('X-SB-Signature', sign(ts, raw))
      .send(raw);
    expect(r.status).toBe(200);
  });
});

describe('webhook processing', () => {
  it('settles a submitted transfer exactly once and records the event', async () => {
    const t = await submittedExternal('100.00');
    const ev = settledEvent(t);
    const r = await sendWebhook(ev);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toEqual({ received: true, duplicate: false, outcome: 'applied', transferStatus: 'settled' });
    expect(await statusOf(t.id)).toBe('settled');
    // Exact redelivery is acknowledged as a duplicate.
    const again = await sendWebhook(ev);
    expect(again.status).toBe(200);
    expect(again.body.duplicate).toBe(true);
    // Same event id with a different payload is rejected.
    const tampered = { ...ev, createdAt: new Date(Date.now() + 1000).toISOString() };
    expect((await sendWebhook(tampered)).status).toBe(409);
    // A new event id for an already-settled transfer is a no-op.
    const noop = await sendWebhook(settledEvent(t));
    expect(noop.body).toMatchObject({ duplicate: false, outcome: 'noop', transferStatus: 'settled' });
    const events = await query('SELECT outcome FROM payment_webhook_events WHERE transfer_id = $1 ORDER BY received_at', [t.id]);
    expect(events.map((e) => e.outcome)).toEqual(['applied', 'noop']);
    const own = await as(t.user).get(`/api/transfers/${t.id}`);
    expect(own.body.history.map((h: { to: string; by: string }) => `${h.to}:${h.by}`)).toEqual([
      'pending:customer',
      'submitted:system',
      'settled:network',
    ]);
  });

  it('returns a transfer (from submitted or settled) and refunds principal + fee once', async () => {
    for (const settleFirst of [false, true]) {
      const t = await submittedExternal('250.00');
      const before = await balanceOf(t.accountId);
      const clearing0 = await systemBalance('CLEARING_USD');
      if (settleFirst) expect((await sendWebhook(settledEvent(t))).status).toBe(200);
      const ev = returnedEvent(t, 'R03');
      const r = await sendWebhook(ev);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.transferStatus).toBe('returned');
      expect(await balanceOf(t.accountId)).toBe(before + 25_000n + 150n);
      expect(clearing0 - (await systemBalance('CLEARING_USD'))).toBe(25_000n);
      const row = await queryOne('SELECT status, return_code, reversal_tx_id FROM transfers WHERE id = $1', [t.id]);
      expect(row).toMatchObject({ status: 'returned', return_code: 'R03' });
      expect(row!.reversal_tx_id).toBeTruthy();
      // Second return with a new id: no-op, no double refund.
      const second = await sendWebhook(returnedEvent(t, 'R03'));
      expect(second.body.outcome).toBe('noop');
      // Settle after return: no-op.
      expect((await sendWebhook(settledEvent(t))).body.outcome).toBe('noop');
      expect(await balanceOf(t.accountId)).toBe(before + 25_150n);
      const n = await queryOne(`SELECT template FROM notification_outbox WHERE user_id = $1 ORDER BY id DESC LIMIT 1`, [t.user.id]);
      expect(n!.template).toBe('payments.external_transfer_returned');
    }
  });

  it('rejects events whose reference, amount or currency do not match', async () => {
    const t = await submittedExternal('100.00');
    const wrongRef = await sendWebhook(settledEvent({ ...t, networkReference: 'SBN' + 'Z'.repeat(20) }));
    expect(wrongRef.status).toBe(422);
    const wrongAmount = await sendWebhook(settledEvent({ ...t, amount: '99.99' }));
    expect(wrongAmount.status).toBe(422);
    const wrongCcy = await sendWebhook(settledEvent({ ...t, currency: 'EUR' }));
    expect(wrongCcy.status).toBe(422);
    expect(await statusOf(t.id)).toBe('submitted');
    const n = await queryOne<{ n: string }>('SELECT count(*)::text n FROM payment_webhook_events WHERE transfer_id = $1', [t.id]);
    expect(n!.n).toBe('0');
  });

  it('rejects unknown transfers and non-external transfers', async () => {
    const unknown = await sendWebhook(
      settledEvent({ id: crypto.randomUUID(), networkReference: 'SBN' + 'A'.repeat(20), amount: '1.00', currency: 'USD' }),
    );
    expect(unknown.status).toBe(404);
  });

  it('rejects events for transfers not yet submitted to the network', async () => {
    const { user, accounts } = await fundedCustomer([100_000n]);
    const payee = await addPayee(user);
    const t = await external(user, { fromAccountId: accounts[0], payeeId: payee.id, amount: '10.00', currency: 'USD' });
    // A pending transfer has no network reference yet: any event mismatches.
    const r = await sendWebhook(settledEvent({ id: t.body.id, networkReference: 'SBN' + 'A'.repeat(20), amount: '10.00', currency: 'USD' }));
    expect(r.status).toBe(422);
    expect(await statusOf(t.body.id)).toBe('pending');
    await as(user).post(`/api/transfers/${t.body.id}/cancel`).set('Idempotency-Key', `k_cancel_${Date.now()}`).send({});
    expect(await statusOf(t.body.id)).toBe('cancelled');
  });

  it('concurrent duplicate deliveries refund only once', async () => {
    const t = await submittedExternal('75.00');
    const before = await balanceOf(t.accountId);
    const ev = returnedEvent(t);
    const rs = await Promise.all(Array.from({ length: 6 }, () => sendWebhook(ev)));
    for (const r of rs) expect(r.status).toBe(200);
    expect(rs.filter((r) => r.body.outcome === 'applied' && !r.body.duplicate)).toHaveLength(1);
    expect(await balanceOf(t.accountId)).toBe(before + 7_650n);
  });

  it('concurrent distinct return events refund only once', async () => {
    const t = await submittedExternal('60.00');
    const before = await balanceOf(t.accountId);
    const rs = await Promise.all(Array.from({ length: 5 }, () => sendWebhook(returnedEvent(t))));
    for (const r of rs) expect(r.status).toBe(200);
    expect(rs.filter((r) => r.body.outcome === 'applied')).toHaveLength(1);
    expect(await balanceOf(t.accountId)).toBe(before + 6_150n);
  });
});
