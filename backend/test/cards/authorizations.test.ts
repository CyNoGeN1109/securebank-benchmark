import { describe, expect, it } from 'vitest';
import { as, createUser } from '../helpers.js';
import { approve, authEvent, clearingEvent, sendEvent, setupCard } from './util.js';

describe('GET /api/cards/:id/authorizations', () => {
  it('lists the card\'s authorizations newest first with keyset pagination', async () => {
    const f = await setupCard();
    const ids: string[] = [];
    for (let i = 1; i <= 5; i++) ids.push(await approve(f.pan, { amount: `${i}.00`, merchant: `Merchant ${i}` }));

    const p1 = await as(f.user).get(`/api/cards/${f.cardId}/authorizations?limit=2`);
    expect(p1.status).toBe(200);
    expect(p1.body.items.map((a: { amount: string }) => a.amount)).toEqual(['5.00', '4.00']);
    const p2 = await as(f.user).get(`/api/cards/${f.cardId}/authorizations?limit=2&cursor=${p1.body.nextCursor}`);
    expect(p2.body.items.map((a: { amount: string }) => a.amount)).toEqual(['3.00', '2.00']);
    const p3 = await as(f.user).get(`/api/cards/${f.cardId}/authorizations?limit=2&cursor=${p2.body.nextCursor}`);
    expect(p3.body.items.map((a: { amount: string }) => a.amount)).toEqual(['1.00']);
    expect(p3.body.nextCursor).toBeNull();

    const item = p1.body.items[0];
    expect(item).toMatchObject({
      cardId: f.cardId,
      status: 'approved',
      currency: 'USD',
      channel: 'pos',
      merchant: { name: 'Merchant 5', mcc: '5814', country: 'US', city: 'Austin' },
      refundedAmount: '0.00',
      clearedAmount: null,
    });
    expect(item).not.toHaveProperty('holdTxId');
    expect(item).not.toHaveProperty('processorAuthId');
    expect(JSON.stringify([p1.body, p2.body, p3.body])).not.toContain(f.pan);
  });

  it('filters by status', async () => {
    const f = await setupCard({ funds: 1_000n });
    const id = await approve(f.pan, { amount: '5.00' });
    await sendEvent(clearingEvent(id, '5.00'));
    await sendEvent(authEvent(f.pan, { amount: '100.00' })); // declined (insufficient funds)
    const cleared = await as(f.user).get(`/api/cards/${f.cardId}/authorizations?status=cleared`);
    expect(cleared.body.items).toHaveLength(1);
    expect(cleared.body.items[0]).toMatchObject({ status: 'cleared', clearedAmount: '5.00' });
    const declined = await as(f.user).get(`/api/cards/${f.cardId}/authorizations?status=declined`);
    expect(declined.body.items).toHaveLength(1);
    expect(declined.body.items[0].declineReason).toBe('insufficient_funds');
  });

  it('gets a single authorization, scoped to the card and owner', async () => {
    const f = await setupCard();
    const other = await setupCard();
    await approve(f.pan);
    await approve(other.pan);
    const list = await as(f.user).get(`/api/cards/${f.cardId}/authorizations`);
    const authId = list.body.items[0].id;
    expect((await as(f.user).get(`/api/cards/${f.cardId}/authorizations/${authId}`)).status).toBe(200);

    // Another user's card, own authorization id: 404.
    expect((await as(other.user).get(`/api/cards/${f.cardId}/authorizations/${authId}`)).status).toBe(404);
    // Own card, another card's authorization id: 404.
    const otherList = await as(other.user).get(`/api/cards/${other.cardId}/authorizations`);
    expect((await as(f.user).get(`/api/cards/${f.cardId}/authorizations/${otherList.body.items[0].id}`)).status).toBe(404);
    // Own authorization via another of the caller's own cards: 404.
    const second = await setupCard({ user: f.user });
    expect((await as(f.user).get(`/api/cards/${second.cardId}/authorizations/${authId}`)).status).toBe(404);
  });

  it('does not leak another user\'s history (IDOR)', async () => {
    const victim = await setupCard();
    await approve(victim.pan);
    const attacker = await createUser();
    const r = await as(attacker).get(`/api/cards/${victim.cardId}/authorizations`);
    expect(r.status).toBe(404);
    expect(r.body.items).toBeUndefined();
  });

  it('validates query parameters', async () => {
    const f = await setupCard();
    for (const q of ['limit=0', 'limit=101', 'limit=abc', 'status=pending', 'cursor=%3Cscript%3E', 'order=asc', 'cursor=Zm9vfGJhcg']) {
      expect((await as(f.user).get(`/api/cards/${f.cardId}/authorizations?${q}`)).status, q).toBe(400);
    }
  });

  it('a cursor from one card cannot read another user\'s card', async () => {
    const victim = await setupCard();
    for (let i = 0; i < 3; i++) await approve(victim.pan);
    const p1 = await as(victim.user).get(`/api/cards/${victim.cardId}/authorizations?limit=1`);
    const attacker = await setupCard();
    const r = await as(attacker.user).get(`/api/cards/${attacker.cardId}/authorizations?cursor=${p1.body.nextCursor}`);
    expect(r.status).toBe(200);
    expect(r.body.items).toHaveLength(0);
  });
});
