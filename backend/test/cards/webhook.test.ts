import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { as } from '../helpers.js';
import { query, queryOne } from '../../src/core/db.js';
import { authEvent, balanceOf, evtId, now, sendEvent, setupCard } from './util.js';

const otherSecret = () => crypto.randomBytes(32).toString('base64');

async function authCount(cardId: string): Promise<number> {
  const r = await queryOne<{ n: string }>('SELECT count(*)::text n FROM card_authorizations WHERE card_id = $1', [cardId]);
  return Number(r!.n);
}

describe('cards webhook: authentication', () => {
  it('accepts a correctly signed event', async () => {
    const f = await setupCard();
    const r = await sendEvent(authEvent(f.pan));
    expect(r.status).toBe(200);
    expect(r.body.decision).toBe('approve');
    expect(r.headers['x-sb-replayed']).toBe('false');
  });

  it.each([
    ['missing signature', { omitSignature: true }],
    ['missing timestamp', { omitTimestamp: true }],
    ['wrong secret', { secret: otherSecret() }],
    ['garbage signature', { signature: 'not-hex' }],
    ['truncated signature', { signature: 'ab'.repeat(16) }],
    ['all-zero signature', { signature: '0'.repeat(64) }],
    ['non-numeric timestamp', { timestamp: 'yesterday' }],
    ['negative timestamp', { timestamp: '-1' }],
    ['stale timestamp', { timestamp: now() - 302 }],
    ['future timestamp', { timestamp: now() + 305 }],
  ])('rejects %s with a uniform 401 and no side effects', async (_name, opts) => {
    const f = await setupCard();
    const before = await balanceOf(f.accountId);
    const r = await sendEvent(authEvent(f.pan, { amount: '50.00' }), opts as object);
    expect(r.status).toBe(401);
    expect(r.body).toEqual({ error: { code: 'INVALID_SIGNATURE', message: 'Invalid webhook signature' } });
    expect(await balanceOf(f.accountId)).toBe(before);
    expect(await authCount(f.cardId)).toBe(0);
  });

  it('rejects a body modified after signing', async () => {
    const f = await setupCard();
    const ev = authEvent(f.pan, { amount: '1.00' });
    const ts = String(now());
    const { signPayload } = await import('../../src/modules/cards/webhook.js');
    const { config } = await import('../../src/core/config.js');
    const sig = signPayload(config().WEBHOOK_SIGNING_SECRET, ts, Buffer.from(JSON.stringify(ev)));
    const tampered = { ...ev, data: { ...ev.data, amount: '999.00' } };
    const r = await sendEvent(tampered, { timestamp: ts, signature: sig });
    expect(r.status).toBe(401);
  });

  it('rejects a valid signature moved to a different timestamp', async () => {
    const f = await setupCard();
    const ev = authEvent(f.pan);
    const ts = now();
    const { signPayload } = await import('../../src/modules/cards/webhook.js');
    const { config } = await import('../../src/core/config.js');
    const sig = signPayload(config().WEBHOOK_SIGNING_SECRET, String(ts), Buffer.from(JSON.stringify(ev)));
    expect((await sendEvent(ev, { timestamp: ts + 1, signature: sig })).status).toBe(401);
  });

  it('accepts timestamps within the 300s window', async () => {
    const f = await setupCard();
    expect((await sendEvent(authEvent(f.pan), { timestamp: now() - 290 })).status).toBe(200);
    expect((await sendEvent(authEvent(f.pan), { timestamp: now() + 290 })).status).toBe(200);
  });

  it('rejects non-JSON content types', async () => {
    const f = await setupCard();
    const r = await sendEvent(authEvent(f.pan), { contentType: 'text/plain' });
    expect(r.status).toBe(415);
  });

  it('does not accept session cookies as a substitute for the signature', async () => {
    const f = await setupCard();
    const r = await as(f.user).post('/api/webhooks/cards').set('Content-Type', 'application/json').send(JSON.stringify(authEvent(f.pan)));
    expect([401, 403]).toContain(r.status);
    expect(await authCount(f.cardId)).toBe(0);
  });
});

describe('cards webhook: payload validation', () => {
  it('rejects malformed JSON (signed)', async () => {
    const r = await sendEvent(null, { rawBody: '{"id": "evt_' });
    expect(r.status).toBe(400);
  });

  it.each([
    ['unknown type', { id: evtId(), type: 'card.delete', created: now(), data: {} }],
    ['bad event id', { id: "evt_'; DROP TABLE cards;--", type: 'authorization.reversal', created: now(), data: { authorizationId: 'auth_abcdefgh12' } }],
    ['extra envelope key', { id: evtId(), type: 'authorization.reversal', created: now(), data: { authorizationId: 'auth_abcdefgh12' }, admin: true }],
    ['negative amount', { id: evtId(), type: 'clearing', created: now(), data: { authorizationId: 'auth_abcdefgh12', clearingId: 'clr_abcdefgh12', amount: '-5.00', currency: 'USD' } }],
    ['float amount', { id: evtId(), type: 'clearing', created: now(), data: { authorizationId: 'auth_abcdefgh12', clearingId: 'clr_abcdefgh12', amount: 5.5, currency: 'USD' } }],
    ['unsupported currency', { id: evtId(), type: 'clearing', created: now(), data: { authorizationId: 'auth_abcdefgh12', clearingId: 'clr_abcdefgh12', amount: '5.00', currency: 'JPY' } }],
    ['amount above max', { id: evtId(), type: 'clearing', created: now(), data: { authorizationId: 'auth_abcdefgh12', clearingId: 'clr_abcdefgh12', amount: '99999999999.00', currency: 'USD' } }],
  ])('rejects %s', async (_name, ev) => {
    const r = await sendEvent(ev);
    expect(r.status).toBe(400);
  });

  it('rejects merchant names with control characters', async () => {
    const f = await setupCard();
    const ev = authEvent(f.pan, { merchant: 'Shop\u0000\r\nInjected' });
    expect((await sendEvent(ev)).status).toBe(400);
  });
});

describe('cards webhook: replay protection', () => {
  it('processes an event once and replays the stored response', async () => {
    const f = await setupCard();
    const before = await balanceOf(f.accountId);
    const ev = authEvent(f.pan, { amount: '25.00' });
    const a = await sendEvent(ev);
    const b = await sendEvent(ev);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(b.body).toEqual(a.body);
    expect(b.headers['x-sb-replayed']).toBe('true');
    expect(await balanceOf(f.accountId)).toBe(before - 2500n);
    expect(await authCount(f.cardId)).toBe(1);
  });

  it('handles concurrent duplicate deliveries exactly once', async () => {
    const f = await setupCard();
    const before = await balanceOf(f.accountId);
    const ev = authEvent(f.pan, { amount: '7.00' });
    const results = await Promise.all(Array.from({ length: 5 }, () => sendEvent(ev)));
    for (const r of results) {
      expect(r.status).toBe(200);
      expect(r.body.decision).toBe('approve');
    }
    expect(results.filter((r) => r.headers['x-sb-replayed'] === 'false')).toHaveLength(1);
    expect(await balanceOf(f.accountId)).toBe(before - 700n);
    expect(await authCount(f.cardId)).toBe(1);
  });

  it('rejects reuse of an event id with a different payload', async () => {
    const f = await setupCard();
    const ev = authEvent(f.pan, { amount: '5.00' });
    expect((await sendEvent(ev)).status).toBe(200);
    const evil = { ...ev, data: { ...ev.data, amount: '500.00', authorizationId: 'auth_differentid123' } };
    const r = await sendEvent(evil);
    expect(r.status).toBe(409);
    expect(await authCount(f.cardId)).toBe(1);
    const audit = await query(`SELECT 1 FROM audit_log WHERE action = 'card.webhook_rejected' AND target_id = $1`, [ev.id]);
    expect(audit).toHaveLength(1);
  });

  it('declines a second request reusing the processor authorization id under a new event id', async () => {
    const f = await setupCard();
    const before = await balanceOf(f.accountId);
    const first = authEvent(f.pan, { amount: '5.00' });
    await sendEvent(first);
    const second = authEvent(f.pan, { amount: '5.00', authorizationId: (first.data as { authorizationId: string }).authorizationId });
    const r = await sendEvent(second);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ decision: 'decline', reason: 'duplicate_authorization' });
    expect(await balanceOf(f.accountId)).toBe(before - 500n);
  });

  it('keeps processed events immutable', async () => {
    const f = await setupCard();
    const ev = authEvent(f.pan);
    await sendEvent(ev);
    await expect(query(`UPDATE card_processor_events SET response = '{}' WHERE event_id = $1`, [ev.id])).rejects.toThrow();
    await expect(query(`DELETE FROM card_processor_events WHERE event_id = $1`, [ev.id])).rejects.toThrow();
  });
});
