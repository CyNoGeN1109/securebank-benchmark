import { describe, expect, it } from 'vitest';
import argon2 from 'argon2';
import { as, createFundedAccount, createUser } from '../helpers.js';
import { query, queryOne } from '../../src/core/db.js';
import { auditActions, cardSecrets, notifications, setStepUp, setupCard } from './util.js';

describe('cards: reveal', () => {
  it('requires step-up', async () => {
    const f = await setupCard({ stepUp: false });
    const r = await as(f.user).post(`/api/cards/${f.cardId}/reveal`);
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('STEP_UP_REQUIRED');
    expect(JSON.stringify(r.body)).not.toContain(f.pan);
  });

  it('rejects an expired step-up window', async () => {
    const f = await setupCard();
    await query(`UPDATE sessions SET step_up_until = now() - interval '1 second' WHERE id = $1`, [f.user.sessionId]);
    expect((await as(f.user).post(`/api/cards/${f.cardId}/reveal`)).status).toBe(403);
  });

  it('returns PAN, CVV and expiry with no-store, audited and notified', async () => {
    const f = await setupCard();
    const r = await as(f.user).post(`/api/cards/${f.cardId}/reveal`);
    expect(r.status).toBe(200);
    const [mm, yy] = f.expiry.split('/');
    expect(r.body).toEqual({
      id: f.cardId,
      pan: f.pan,
      cvv: f.cvv,
      expMonth: Number(mm),
      expYear: 2000 + Number(yy),
      cardholderName: 'TEST USER',
    });
    expect(r.headers['cache-control']).toContain('no-store');
    expect(r.headers['pragma']).toBe('no-cache');
    expect(await auditActions(f.cardId)).toContain('card.pan_revealed');
    const n = await notifications(f.user.id);
    expect(n.filter((x) => x.template === 'card_details_viewed').map((x) => x.channel).sort()).toEqual(['inapp', 'push']);
    const blob = JSON.stringify(await query('SELECT metadata FROM audit_log WHERE target_id = $1', [f.cardId]));
    expect(blob).not.toContain(f.pan);
  });

  it('is rate limited per card and audits the denial', async () => {
    const f = await setupCard();
    for (let i = 0; i < 3; i++) expect((await as(f.user).post(`/api/cards/${f.cardId}/reveal`)).status).toBe(200);
    const r = await as(f.user).post(`/api/cards/${f.cardId}/reveal`);
    expect(r.status).toBe(429);
    expect(JSON.stringify(r.body)).not.toContain(f.pan);
    expect(await auditActions(f.cardId)).toContain('card.pan_reveal_denied');
  });

  it('is rate limited per user across cards', async () => {
    const u = await createUser({ stepUp: true });
    const accountId = await createFundedAccount(u.id, 0n);
    const cards: string[] = [];
    for (let i = 0; i < 3; i++) cards.push((await as(u).post('/api/cards').send({ accountId, kind: 'virtual' })).body.id);
    const statuses: number[] = [];
    for (const id of [...cards, ...cards]) statuses.push((await as(u).post(`/api/cards/${id}/reveal`)).status);
    expect(statuses.filter((s) => s === 200).length).toBe(5);
    expect(statuses[5]).toBe(429);
  });

  it('refuses blocked cards and non-empty bodies', async () => {
    const f = await setupCard();
    expect((await as(f.user).post(`/api/cards/${f.cardId}/reveal`).send({ cardId: 'x' })).status).toBe(400);
    await as(f.user).post(`/api/cards/${f.cardId}/report-lost`);
    const r = await as(f.user).post(`/api/cards/${f.cardId}/reveal`);
    expect(r.status).toBe(422);
  });

  it('fails closed when ciphertext is moved between rows', async () => {
    const a = await setupCard();
    const b = await setupCard({ user: a.user });
    await query('UPDATE cards SET pan_enc = (SELECT pan_enc FROM cards WHERE id = $2) WHERE id = $1', [a.cardId, b.cardId]);
    const r = await as(a.user).post(`/api/cards/${a.cardId}/reveal`);
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).not.toContain(b.pan);
  });
});

describe('cards: freeze / unfreeze', () => {
  it('freezes idempotently without step-up and unfreezes only with step-up', async () => {
    const f = await setupCard({ stepUp: false });
    const a = await as(f.user).post(`/api/cards/${f.cardId}/freeze`);
    expect(a.status).toBe(200);
    expect(a.body.status).toBe('frozen');
    expect(a.body.frozenAt).toBeTruthy();
    const again = await as(f.user).post(`/api/cards/${f.cardId}/freeze`);
    expect(again.status).toBe(200);
    expect((await auditActions(f.cardId)).filter((x) => x === 'card.frozen')).toHaveLength(1);

    const denied = await as(f.user).post(`/api/cards/${f.cardId}/unfreeze`);
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('STEP_UP_REQUIRED');

    await setStepUp(f.user, true);
    const ok = await as(f.user).post(`/api/cards/${f.cardId}/unfreeze`);
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe('active');
    expect(ok.body.frozenAt).toBeNull();
    expect(await auditActions(f.cardId)).toEqual(expect.arrayContaining(['card.frozen', 'card.unfrozen']));
  });

  it('cannot unfreeze or freeze a permanently blocked card', async () => {
    const f = await setupCard();
    await as(f.user).post(`/api/cards/${f.cardId}/report-lost`);
    expect((await as(f.user).post(`/api/cards/${f.cardId}/unfreeze`)).status).toBe(409);
    expect((await as(f.user).post(`/api/cards/${f.cardId}/freeze`)).status).toBe(409);
  });
});

describe('cards: freeze cannot be starved by other mutations', () => {
  it('still freezes after the shared mutation budget is exhausted', async () => {
    const f = await setupCard({ stepUp: false });
    // Exhaust the shared per-user mutation bucket for the current window.
    await query(
      `INSERT INTO rate_limits (bucket, window_start, hits)
       VALUES ($1, to_timestamp(floor(extract(epoch from now()) / 3600) * 3600), 10000)
       ON CONFLICT (bucket, window_start) DO UPDATE SET hits = 10000`,
      [`cards.mutate.user:${f.user.id}`],
    );
    const r = await as(f.user).post(`/api/cards/${f.cardId}/freeze`);
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('frozen');
  });
});

describe('cards: report lost', () => {
  it('blocks the card permanently and issues a replacement with a new PAN', async () => {
    const f = await setupCard();
    await as(f.user).patch(`/api/cards/${f.cardId}/limits`).send({ dailySpend: '100.00', atmDaily: '50.00' });
    const r = await as(f.user).post(`/api/cards/${f.cardId}/report-lost`).send({ reason: 'stolen' });
    expect(r.status).toBe(200);
    expect(r.body.card).toMatchObject({ id: f.cardId, status: 'blocked', blockReason: 'stolen' });
    const rep = r.body.replacement;
    expect(rep).toBeTruthy();
    expect(rep.replacesCardId).toBe(f.cardId);
    expect(r.body.card.replacedByCardId).toBe(rep.id);
    expect(rep.status).toBe('active');
    expect(rep.pinSet).toBe(false);
    expect(rep.limits).toMatchObject({ dailySpend: '100.00', atmDaily: '50.00' });
    const s = await cardSecrets(rep.id);
    expect(s.pan).not.toBe(f.pan);
    expect(await auditActions(f.cardId)).toContain('card.reported_lost');
    expect(await auditActions(rep.id)).toContain('card.replacement_issued');
  });

  it('cannot be reported twice (no duplicate replacements)', async () => {
    const f = await setupCard();
    const results = await Promise.all([
      as(f.user).post(`/api/cards/${f.cardId}/report-lost`),
      as(f.user).post(`/api/cards/${f.cardId}/report-lost`),
      as(f.user).post(`/api/cards/${f.cardId}/report-lost`),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    const n = await queryOne<{ n: string }>('SELECT count(*)::text n FROM cards WHERE replaces_card_id = $1', [f.cardId]);
    expect(n!.n).toBe('1');
  });

  it('blocks without replacement when the account is no longer active', async () => {
    const f = await setupCard();
    await query(`UPDATE accounts SET status = 'frozen' WHERE id = $1`, [f.accountId]);
    const r = await as(f.user).post(`/api/cards/${f.cardId}/report-lost`);
    expect(r.status).toBe(200);
    expect(r.body.replacement).toBeNull();
    expect(r.body.card.status).toBe('blocked');
  });

  it('validates the reason', async () => {
    const f = await setupCard();
    expect((await as(f.user).post(`/api/cards/${f.cardId}/report-lost`).send({ reason: 'closed_by_customer' })).status).toBe(400);
    expect((await as(f.user).post(`/api/cards/${f.cardId}/report-lost`).send({ reason: 'lost', extra: 1 })).status).toBe(400);
  });
});

describe('cards: limits', () => {
  it('lowers limits without step-up', async () => {
    const f = await setupCard({ stepUp: false });
    const r = await as(f.user).patch(`/api/cards/${f.cardId}/limits`).send({ dailySpend: '1000.00', ecommerceEnabled: false });
    expect(r.status).toBe(200);
    expect(r.body.limits).toMatchObject({ dailySpend: '1000.00', atmDaily: '500.00', ecommerceEnabled: false });
    expect(await auditActions(f.cardId)).toContain('card.limits_updated');
  });

  it('requires step-up to raise limits or enable channels', async () => {
    const f = await setupCard({ stepUp: false });
    for (const body of [{ dailySpend: '3000.00' }, { atmDaily: '600.00' }, { internationalEnabled: true }]) {
      const r = await as(f.user).patch(`/api/cards/${f.cardId}/limits`).send(body);
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('STEP_UP_REQUIRED');
    }
    await as(f.user).patch(`/api/cards/${f.cardId}/limits`).send({ ecommerceEnabled: false });
    expect((await as(f.user).patch(`/api/cards/${f.cardId}/limits`).send({ ecommerceEnabled: true })).status).toBe(403);
    await setStepUp(f.user, true);
    const ok = await as(f.user).patch(`/api/cards/${f.cardId}/limits`).send({ dailySpend: '3000.00', internationalEnabled: true });
    expect(ok.status).toBe(200);
    expect(ok.body.limits).toMatchObject({ dailySpend: '3000.00', internationalEnabled: true });
  });

  it('enforces bounds', async () => {
    const f = await setupCard();
    const cases: Array<[object, number]> = [
      [{ dailySpend: '25000.01' }, 422],
      [{ atmDaily: '2000.01', dailySpend: '5000.00' }, 422],
      [{ atmDaily: '600.00', dailySpend: '500.00' }, 422],
      [{ dailySpend: '-1.00' }, 400],
      [{ dailySpend: 100 }, 400],
      [{ dailySpend: '1e9' }, 400],
      [{}, 400],
      [{ dailySpend: '10.00', ownerId: 'x' }, 400],
      [{ ecommerceEnabled: 'yes' }, 400],
    ];
    for (const [body, status] of cases) {
      const r = await as(f.user).patch(`/api/cards/${f.cardId}/limits`).send(body);
      expect(r.status, JSON.stringify(body)).toBe(status);
    }
    const ok = await as(f.user).patch(`/api/cards/${f.cardId}/limits`).send({ dailySpend: '0', atmDaily: '0' });
    expect(ok.status).toBe(200);
    expect(ok.body.limits).toMatchObject({ dailySpend: '0.00', atmDaily: '0.00' });
  });

  it('reports limits with usage', async () => {
    const f = await setupCard();
    const r = await as(f.user).get(`/api/cards/${f.cardId}/limits`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      dailySpend: '2500.00',
      usedToday: '0.00',
      remainingToday: '2500.00',
      atmUsedToday: '0.00',
      currency: 'USD',
    });
  });

  it('rejects changes on blocked cards', async () => {
    const f = await setupCard();
    await as(f.user).post(`/api/cards/${f.cardId}/report-lost`);
    expect((await as(f.user).patch(`/api/cards/${f.cardId}/limits`).send({ dailySpend: '1.00' })).status).toBe(409);
  });
});

describe('cards: PIN', () => {
  it('requires step-up', async () => {
    const f = await setupCard({ stepUp: false });
    const r = await as(f.user).post(`/api/cards/${f.cardId}/pin`).send({ pin: '8264' });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('STEP_UP_REQUIRED');
  });

  it('stores an argon2id hash and never echoes the PIN', async () => {
    const f = await setupCard();
    const r = await as(f.user).post(`/api/cards/${f.cardId}/pin`).send({ pin: '8264' });
    expect(r.status).toBe(200);
    expect(r.body.pinSet).toBe(true);
    expect(JSON.stringify(r.body)).not.toContain('8264');
    const row = await queryOne<{ pin_hash: string }>('SELECT pin_hash FROM cards WHERE id = $1', [f.cardId]);
    expect(row!.pin_hash.startsWith('$argon2id$')).toBe(true);
    expect(await argon2.verify(row!.pin_hash, '8264')).toBe(true);
    expect((await as(f.user).get(`/api/cards/${f.cardId}`)).body.pinSet).toBe(true);
    const blob = JSON.stringify([await query('SELECT metadata FROM audit_log WHERE target_id = $1', [f.cardId]), await notifications(f.user.id)]);
    expect(blob).not.toContain('8264');
    expect(blob).not.toContain(row!.pin_hash);
  });

  it.each(['1234', '0000', '1111', '4321', '1212', '123456', '2580', '12', '1234567', 'abcd', '12 34'])(
    'rejects weak or malformed PIN %s',
    async (pin) => {
      const f = await setupCard();
      const r = await as(f.user).post(`/api/cards/${f.cardId}/pin`).send({ pin });
      expect([400, 422]).toContain(r.status);
      const row = await queryOne<{ pin_hash: string | null }>('SELECT pin_hash FROM cards WHERE id = $1', [f.cardId]);
      expect(row!.pin_hash).toBeNull();
    },
  );

  it('rejects a PIN equal to the card last4', async () => {
    const f = await setupCard();
    const r = await as(f.user).post(`/api/cards/${f.cardId}/pin`).send({ pin: f.last4 });
    expect(r.status).toBe(422);
  });

  it('rejects non-string PIN types', async () => {
    const f = await setupCard();
    expect((await as(f.user).post(`/api/cards/${f.cardId}/pin`).send({ pin: 8264 })).status).toBe(400);
    expect((await as(f.user).post(`/api/cards/${f.cardId}/pin`).send({ pin: ['8264'] })).status).toBe(400);
  });

  it('is rate limited per card', async () => {
    const f = await setupCard();
    const pins = ['8264', '5039', '7391', '6158'];
    const statuses: number[] = [];
    for (const pin of pins) statuses.push((await as(f.user).post(`/api/cards/${f.cardId}/pin`).send({ pin })).status);
    expect(statuses.slice(0, 3)).toEqual([200, 200, 200]);
    expect(statuses[3]).toBe(429);
  });

  it('setting a new PIN clears a terminal lockout', async () => {
    const f = await setupCard();
    await query(`UPDATE cards SET pin_failed_attempts = 3, pin_locked_at = now() WHERE id = $1`, [f.cardId]);
    expect((await as(f.user).get(`/api/cards/${f.cardId}`)).body.pinLocked).toBe(true);
    await as(f.user).post(`/api/cards/${f.cardId}/pin`).send({ pin: '5039' });
    const row = await queryOne<{ pin_failed_attempts: number; pin_locked_at: Date | null }>(
      'SELECT pin_failed_attempts, pin_locked_at FROM cards WHERE id = $1',
      [f.cardId],
    );
    expect(row).toEqual({ pin_failed_attempts: 0, pin_locked_at: null });
  });
});
