import { describe, expect, it } from 'vitest';
import { as } from '../helpers.js';
import { query, queryOne } from '../../src/core/db.js';
import {
  approve,
  auditActions,
  authEvent,
  balanceOf,
  clearingEvent,
  notifications,
  pinVerifyEvent,
  refundEvent,
  reversalEvent,
  sendEvent,
  setPinDirect,
  setStepUp,
  settlementBalance,
  setupCard,
} from './util.js';

async function authRow(processorAuthId: string) {
  return queryOne<{ id: string; status: string; decline_reason: string | null; cleared_minor: string | null; refunded_minor: string; hold_tx_id: string | null; channel: string }>(
    'SELECT id, status, decline_reason, cleared_minor, refunded_minor, hold_tx_id, channel FROM card_authorizations WHERE processor_auth_id = $1',
    [processorAuthId],
  );
}

async function decline(pan: string, opts: Parameters<typeof authEvent>[1], reason: string) {
  const r = await sendEvent(authEvent(pan, opts));
  expect(r.status).toBe(200);
  expect(r.body.decision).toBe('decline');
  expect(r.body.reason).toBe(reason);
  return r;
}

describe('authorization.request', () => {
  it('approves, places a ledger hold to card settlement, records, audits and notifies', async () => {
    const f = await setupCard({ funds: 10_000n });
    const settleBefore = await settlementBalance();
    const id = await approve(f.pan, { amount: '12.34', merchant: 'Book Shop' });
    expect(await balanceOf(f.accountId)).toBe(10_000n - 1234n);
    expect(await settlementBalance()).toBe(settleBefore + 1234n);
    const row = await authRow(id);
    expect(row).toMatchObject({ status: 'approved', decline_reason: null });
    expect(row!.hold_tx_id).toBeTruthy();
    const legs = await query<{ amount_minor: string }>('SELECT amount_minor FROM ledger_entries WHERE transaction_id = $1 ORDER BY amount_minor', [row!.hold_tx_id]);
    expect(legs.map((l) => l.amount_minor)).toEqual(['-1234', '1234']);
    expect(await auditActions(row!.id)).toContain('card.authorization_approved');
    expect((await notifications(f.user.id)).map((n) => n.template)).toContain('card_purchase_approved');
  });

  it('declines unknown PANs without leaking anything', async () => {
    const r = await decline('4234560000000000', {}, 'invalid_card');
    expect(r.body.approvedAmount).toBeNull();
  });

  it('declines frozen cards and approves again after unfreeze', async () => {
    const f = await setupCard();
    await as(f.user).post(`/api/cards/${f.cardId}/freeze`);
    const before = await balanceOf(f.accountId);
    await decline(f.pan, {}, 'card_frozen');
    expect(await balanceOf(f.accountId)).toBe(before);
    await setStepUp(f.user, true);
    await as(f.user).post(`/api/cards/${f.cardId}/unfreeze`);
    await approve(f.pan);
  });

  it('declines blocked (lost) cards, and the replacement works', async () => {
    const f = await setupCard();
    const r = await as(f.user).post(`/api/cards/${f.cardId}/report-lost`);
    await decline(f.pan, {}, 'card_blocked');
    const { cardSecrets } = await import('./util.js');
    const rep = await cardSecrets(r.body.replacement.id);
    await approve(rep.pan);
  });

  it('declines expired cards', async () => {
    const f = await setupCard();
    await query('UPDATE cards SET exp_year = 2020, exp_month = 1 WHERE id = $1', [f.cardId]);
    await decline(f.pan, {}, 'card_expired');
  });

  it('declines when the funding account is frozen', async () => {
    const f = await setupCard();
    await query(`UPDATE accounts SET status = 'frozen' WHERE id = $1`, [f.accountId]);
    await decline(f.pan, {}, 'account_unavailable');
  });

  it('declines currency mismatches', async () => {
    const f = await setupCard({ currency: 'EUR' });
    await decline(f.pan, { currency: 'USD' }, 'currency_mismatch');
    await approve(f.pan, { currency: 'EUR', amount: '3.00' });
    const eurSettlement = await settlementBalance('EUR');
    expect(eurSettlement).toBeGreaterThanOrEqual(300n);
  });

  it('declines insufficient funds without touching the ledger', async () => {
    const f = await setupCard({ funds: 1_000n });
    const before = await balanceOf(f.accountId);
    await decline(f.pan, { amount: '10.01' }, 'insufficient_funds');
    expect(await balanceOf(f.accountId)).toBe(before);
    await approve(f.pan, { amount: '10.00' });
    expect(await balanceOf(f.accountId)).toBe(0n);
  });

  it('declines e-commerce and MOTO when disabled', async () => {
    const f = await setupCard();
    await as(f.user).patch(`/api/cards/${f.cardId}/limits`).send({ ecommerceEnabled: false });
    await decline(f.pan, { channel: 'ecommerce' }, 'channel_disabled_ecommerce');
    await decline(f.pan, { channel: 'moto' }, 'channel_disabled_ecommerce');
    await approve(f.pan, { channel: 'pos' });
  });

  it('declines international transactions unless enabled', async () => {
    const f = await setupCard();
    await decline(f.pan, { country: 'FR' }, 'channel_disabled_international');
    await as(f.user).patch(`/api/cards/${f.cardId}/limits`).send({ internationalEnabled: true });
    await approve(f.pan, { country: 'FR' });
  });

  it('declines policy-blocked merchant categories', async () => {
    const f = await setupCard();
    await decline(f.pan, { mcc: '7995' }, 'merchant_blocked');
  });

  it('enforces the daily spend limit across authorizations', async () => {
    const f = await setupCard();
    await as(f.user).patch(`/api/cards/${f.cardId}/limits`).send({ dailySpend: '100.00', atmDaily: '50.00' });
    await approve(f.pan, { amount: '60.00' });
    await approve(f.pan, { amount: '40.00' });
    await decline(f.pan, { amount: '0.01' }, 'daily_limit_exceeded');
    const u = await as(f.user).get(`/api/cards/${f.cardId}/limits`);
    expect(u.body).toMatchObject({ usedToday: '100.00', remainingToday: '0.00' });
  });

  it('reversed authorizations free up the daily limit', async () => {
    const f = await setupCard();
    await as(f.user).patch(`/api/cards/${f.cardId}/limits`).send({ dailySpend: '100.00', atmDaily: '50.00' });
    const id = await approve(f.pan, { amount: '100.00' });
    await decline(f.pan, { amount: '1.00' }, 'daily_limit_exceeded');
    await sendEvent(reversalEvent(id));
    await approve(f.pan, { amount: '1.00' });
  });

  it('a zero daily limit blocks all spend', async () => {
    const f = await setupCard();
    await as(f.user).patch(`/api/cards/${f.cardId}/limits`).send({ dailySpend: '0', atmDaily: '0' });
    await decline(f.pan, { amount: '0.01' }, 'daily_limit_exceeded');
  });

  it('enforces CVV and expiry when presented', async () => {
    const f = await setupCard();
    const wrongCvv = f.cvv === '000' ? '001' : '000';
    await decline(f.pan, { channel: 'ecommerce', cvv: wrongCvv }, 'cvv_mismatch');
    await decline(f.pan, { channel: 'ecommerce', cvv: f.cvv, expiry: '01/21' }, 'expiry_mismatch');
    await approve(f.pan, { channel: 'ecommerce', cvv: f.cvv, expiry: f.expiry });
  });

  it('records declines in the history with a reason', async () => {
    const f = await setupCard();
    await as(f.user).post(`/api/cards/${f.cardId}/freeze`);
    const ev = authEvent(f.pan);
    await sendEvent(ev);
    const row = await authRow((ev.data as { authorizationId: string }).authorizationId);
    expect(row).toMatchObject({ status: 'declined', decline_reason: 'card_frozen', hold_tx_id: null });
    expect((await notifications(f.user.id)).map((n) => n.template)).toContain('card_purchase_declined');
  });

  it('concurrent authorizations never overdraw the account', async () => {
    const f = await setupCard({ funds: 5_000n });
    const results = await Promise.all(Array.from({ length: 8 }, () => sendEvent(authEvent(f.pan, { amount: '10.00' }))));
    for (const r of results) expect(r.status).toBe(200);
    const approved = results.filter((r) => r.body.decision === 'approve').length;
    expect(approved).toBe(5);
    expect(results.filter((r) => r.body.reason === 'insufficient_funds')).toHaveLength(3);
    expect(await balanceOf(f.accountId)).toBe(0n);
  });

  it('concurrent authorizations never exceed the daily limit', async () => {
    const f = await setupCard({ funds: 1_000_000n });
    await as(f.user).patch(`/api/cards/${f.cardId}/limits`).send({ dailySpend: '30.00', atmDaily: '0' });
    const results = await Promise.all(Array.from({ length: 6 }, () => sendEvent(authEvent(f.pan, { amount: '10.00' }))));
    expect(results.filter((r) => r.body.decision === 'approve')).toHaveLength(3);
    expect(await balanceOf(f.accountId)).toBe(1_000_000n - 3_000n);
  });

  it('enforces a velocity cap per hour', async () => {
    const f = await setupCard();
    await query(
      `INSERT INTO card_authorizations (card_id, account_id, processor_auth_id, status, amount_minor, currency, channel,
         merchant_name, merchant_mcc, merchant_country, hold_tx_id, processor_event_id, reversal_tx_id, reversed_at)
       SELECT $1::uuid, $2::uuid, 'auth_velocity' || g || md5($1::text || g), 'reversed', 1, 'USD', 'pos', 'x', '5999', 'US',
              (SELECT id FROM ledger_transactions LIMIT 1), 'evt_seed', (SELECT id FROM ledger_transactions LIMIT 1), now()
       FROM generate_series(1, 30) g`,
      [f.cardId, f.accountId],
    );
    await decline(f.pan, {}, 'velocity_exceeded');
  });
});

describe('ATM and PIN verification', () => {
  it('requires a PIN for ATM withdrawals and enforces the ATM limit', async () => {
    const f = await setupCard();
    await decline(f.pan, { channel: 'atm', mcc: '6011' }, 'pin_required');
    await decline(f.pan, { channel: 'atm', mcc: '6011', pin: '8264' }, 'pin_not_set');
    await setPinDirect(f.cardId, '8264');
    await approve(f.pan, { channel: 'atm', mcc: '6011', pin: '8264', amount: '400.00' });
    await decline(f.pan, { channel: 'atm', mcc: '6011', pin: '8264', amount: '100.01' }, 'atm_limit_exceeded');
    await approve(f.pan, { channel: 'pos', amount: '100.01' });
  });

  it('treats the ATM MCC as ATM even if the channel says otherwise', async () => {
    const f = await setupCard();
    await decline(f.pan, { channel: 'pos', mcc: '6011' }, 'pin_required');
  });

  it('locks the PIN after 3 wrong attempts, then declines even the right PIN', async () => {
    const f = await setupCard();
    await setPinDirect(f.cardId, '8264');
    await decline(f.pan, { channel: 'atm', mcc: '6011', pin: '1111' }, 'incorrect_pin');
    await decline(f.pan, { channel: 'atm', mcc: '6011', pin: '2222' }, 'incorrect_pin');
    await decline(f.pan, { channel: 'atm', mcc: '6011', pin: '3333' }, 'pin_locked');
    await decline(f.pan, { channel: 'atm', mcc: '6011', pin: '8264' }, 'pin_locked');
    const card = await as(f.user).get(`/api/cards/${f.cardId}`);
    expect(card.body.pinLocked).toBe(true);
    expect(await auditActions(f.cardId)).toContain('card.pin_locked');
    expect((await notifications(f.user.id)).filter((n) => n.template === 'card_pin_locked').length).toBeGreaterThan(0);
  });

  it('a correct PIN resets the failure counter', async () => {
    const f = await setupCard();
    await setPinDirect(f.cardId, '8264');
    await decline(f.pan, { channel: 'atm', mcc: '6011', pin: '1111' }, 'incorrect_pin');
    await decline(f.pan, { channel: 'atm', mcc: '6011', pin: '1111' }, 'incorrect_pin');
    await approve(f.pan, { channel: 'atm', mcc: '6011', pin: '8264', amount: '20.00' });
    await decline(f.pan, { channel: 'atm', mcc: '6011', pin: '1111' }, 'incorrect_pin');
    const row = await queryOne<{ pin_failed_attempts: number }>('SELECT pin_failed_attempts FROM cards WHERE id = $1', [f.cardId]);
    expect(row!.pin_failed_attempts).toBe(1);
  });

  it('pin.verification events share the same counter', async () => {
    const f = await setupCard();
    await setPinDirect(f.cardId, '8264');
    const ok = await sendEvent(pinVerifyEvent(f.pan, '8264'));
    expect(ok.body).toMatchObject({ status: 'accepted' });
    for (let i = 0; i < 3; i++) await sendEvent(pinVerifyEvent(f.pan, '0000'));
    const locked = await sendEvent(pinVerifyEvent(f.pan, '8264'));
    expect(locked.body).toMatchObject({ status: 'rejected', reason: 'pin_locked' });
    const unknown = await sendEvent(pinVerifyEvent('4234560000000000', '8264'));
    expect(unknown.body).toMatchObject({ status: 'rejected', reason: 'invalid_card' });
  });

  it('concurrent wrong PINs cannot exceed the attempt limit', async () => {
    const f = await setupCard();
    await setPinDirect(f.cardId, '8264');
    await Promise.all(Array.from({ length: 6 }, () => sendEvent(pinVerifyEvent(f.pan, '0000'))));
    const row = await queryOne<{ pin_failed_attempts: number; pin_locked_at: Date | null }>(
      'SELECT pin_failed_attempts, pin_locked_at FROM cards WHERE id = $1',
      [f.cardId],
    );
    expect(row!.pin_locked_at).not.toBeNull();
    expect((await sendEvent(pinVerifyEvent(f.pan, '8264'))).body.reason).toBe('pin_locked');
  });
});

describe('authorization.reversal', () => {
  it('releases the hold exactly once', async () => {
    const f = await setupCard({ funds: 10_000n });
    const id = await approve(f.pan, { amount: '20.00' });
    expect(await balanceOf(f.accountId)).toBe(8_000n);
    const r = await sendEvent(reversalEvent(id));
    expect(r.body).toMatchObject({ status: 'accepted', authorizationId: id });
    expect(await balanceOf(f.accountId)).toBe(10_000n);
    expect((await authRow(id))!.status).toBe('reversed');
    const again = await sendEvent(reversalEvent(id));
    expect(again.body).toMatchObject({ status: 'rejected', reason: 'already_reversed' });
    expect(await balanceOf(f.accountId)).toBe(10_000n);
  });

  it('concurrent reversals under different event ids release once', async () => {
    const f = await setupCard({ funds: 10_000n });
    const id = await approve(f.pan, { amount: '20.00' });
    const results = await Promise.all(Array.from({ length: 4 }, () => sendEvent(reversalEvent(id))));
    expect(results.filter((r) => r.body.status === 'accepted')).toHaveLength(1);
    expect(await balanceOf(f.accountId)).toBe(10_000n);
  });

  it('rejects reversal of declined, cleared and unknown authorizations', async () => {
    const f = await setupCard({ funds: 1_000n });
    const declined = authEvent(f.pan, { amount: '20.00' });
    await sendEvent(declined);
    const declinedId = (declined.data as { authorizationId: string }).authorizationId;
    expect((await sendEvent(reversalEvent(declinedId))).body).toMatchObject({ status: 'rejected', reason: 'not_reversible' });
    expect(await balanceOf(f.accountId)).toBe(1_000n);

    const id = await approve(f.pan, { amount: '1.00' });
    await sendEvent(clearingEvent(id, '1.00'));
    expect((await sendEvent(reversalEvent(id))).body).toMatchObject({ status: 'rejected', reason: 'already_cleared' });
    expect((await sendEvent(reversalEvent('auth_doesnotexist01'))).body).toMatchObject({ status: 'rejected', reason: 'unknown_authorization' });
  });

  it('reverses holds on cards that were blocked after authorization', async () => {
    const f = await setupCard({ funds: 10_000n });
    const id = await approve(f.pan, { amount: '20.00' });
    await as(f.user).post(`/api/cards/${f.cardId}/report-lost`);
    expect((await sendEvent(reversalEvent(id))).body.status).toBe('accepted');
    expect(await balanceOf(f.accountId)).toBe(10_000n);
  });
});

describe('clearing', () => {
  it('finalizes at the authorized amount without extra postings', async () => {
    const f = await setupCard({ funds: 10_000n });
    const id = await approve(f.pan, { amount: '20.00' });
    const r = await sendEvent(clearingEvent(id, '20.00'));
    expect(r.body).toMatchObject({ status: 'accepted' });
    expect(await authRow(id)).toMatchObject({ status: 'cleared', cleared_minor: '2000' });
    expect(await balanceOf(f.accountId)).toBe(8_000n);
  });

  it('debits an increase within tolerance (e.g. tip)', async () => {
    const f = await setupCard({ funds: 10_000n });
    const id = await approve(f.pan, { amount: '50.00' });
    const r = await sendEvent(clearingEvent(id, '60.00'));
    expect(r.body.status).toBe('accepted');
    expect(await balanceOf(f.accountId)).toBe(4_000n);
  });

  it('credits a decrease', async () => {
    const f = await setupCard({ funds: 10_000n });
    const id = await approve(f.pan, { amount: '50.00' });
    await sendEvent(clearingEvent(id, '45.50'));
    expect(await balanceOf(f.accountId)).toBe(5_450n);
  });

  it('rejects clearing above tolerance, in another currency, or without funds', async () => {
    const f = await setupCard({ funds: 5_100n });
    const id = await approve(f.pan, { amount: '50.00' });
    expect((await sendEvent(clearingEvent(id, '60.01'))).body).toMatchObject({ status: 'rejected', reason: 'exceeds_tolerance' });
    expect((await sendEvent(clearingEvent(id, '50.00', 'EUR'))).body).toMatchObject({ status: 'rejected', reason: 'currency_mismatch' });
    expect((await sendEvent(clearingEvent(id, '52.00'))).body).toMatchObject({ status: 'rejected', reason: 'insufficient_funds' });
    expect(await balanceOf(f.accountId)).toBe(100n);
    expect((await authRow(id))!.status).toBe('approved');
    expect(await auditActions((await authRow(id))!.id)).toContain('card.clearing_rejected');
  });

  it('applies once: duplicate clearing ids and second clearings are rejected', async () => {
    const f = await setupCard({ funds: 10_000n });
    const id = await approve(f.pan, { amount: '50.00' });
    const ev = clearingEvent(id, '55.00');
    await sendEvent(ev);
    const sameRef = clearingEvent(id, '55.00', 'USD', (ev.data as { clearingId: string }).clearingId);
    expect((await sendEvent(sameRef)).body).toMatchObject({ status: 'rejected', reason: 'duplicate_clearing' });
    expect((await sendEvent(clearingEvent(id, '55.00'))).body).toMatchObject({ status: 'rejected', reason: 'not_clearable' });
    expect(await balanceOf(f.accountId)).toBe(4_500n);
  });

  it('cannot clear a reversed authorization', async () => {
    const f = await setupCard({ funds: 10_000n });
    const id = await approve(f.pan, { amount: '50.00' });
    await sendEvent(reversalEvent(id));
    expect((await sendEvent(clearingEvent(id, '50.00'))).body).toMatchObject({ status: 'rejected', reason: 'not_clearable' });
    expect(await balanceOf(f.accountId)).toBe(10_000n);
  });

  it('concurrent clearings settle once', async () => {
    const f = await setupCard({ funds: 10_000n });
    const id = await approve(f.pan, { amount: '50.00' });
    const results = await Promise.all(Array.from({ length: 4 }, () => sendEvent(clearingEvent(id, '55.00'))));
    expect(results.filter((r) => r.body.status === 'accepted')).toHaveLength(1);
    expect(await balanceOf(f.accountId)).toBe(4_500n);
  });
});

describe('refund', () => {
  it('credits up to the cleared amount across partial refunds', async () => {
    const f = await setupCard({ funds: 10_000n });
    const id = await approve(f.pan, { amount: '50.00' });
    await sendEvent(clearingEvent(id, '40.00'));
    expect(await balanceOf(f.accountId)).toBe(6_000n);
    expect((await sendEvent(refundEvent(id, '15.00'))).body.status).toBe('accepted');
    expect((await sendEvent(refundEvent(id, '25.00'))).body.status).toBe('accepted');
    expect((await sendEvent(refundEvent(id, '0.01'))).body).toMatchObject({ status: 'rejected', reason: 'exceeds_cleared_amount' });
    expect(await balanceOf(f.accountId)).toBe(10_000n);
    expect(await authRow(id)).toMatchObject({ refunded_minor: '4000' });
  });

  it('rejects refunds before clearing, in another currency, or with a reused refund id', async () => {
    const f = await setupCard({ funds: 10_000n });
    const id = await approve(f.pan, { amount: '50.00' });
    expect((await sendEvent(refundEvent(id, '1.00'))).body).toMatchObject({ status: 'rejected', reason: 'not_refundable' });
    await sendEvent(clearingEvent(id, '50.00'));
    expect((await sendEvent(refundEvent(id, '1.00', 'GBP'))).body).toMatchObject({ status: 'rejected', reason: 'currency_mismatch' });
    const ev = refundEvent(id, '5.00');
    await sendEvent(ev);
    const sameRef = refundEvent(id, '5.00', 'USD', (ev.data as { refundId: string }).refundId);
    expect((await sendEvent(sameRef)).body).toMatchObject({ status: 'rejected', reason: 'duplicate_refund' });
    expect(await balanceOf(f.accountId)).toBe(5_500n);
  });

  it('concurrent refunds cannot exceed the cleared amount', async () => {
    const f = await setupCard({ funds: 10_000n });
    const id = await approve(f.pan, { amount: '30.00' });
    await sendEvent(clearingEvent(id, '30.00'));
    const results = await Promise.all(Array.from({ length: 5 }, () => sendEvent(refundEvent(id, '10.00'))));
    expect(results.filter((r) => r.body.status === 'accepted')).toHaveLength(3);
    expect(await balanceOf(f.accountId)).toBe(10_000n);
  });
});

describe('ledger integrity after card activity', () => {
  it('all ledger transactions balance and account balances match entries', async () => {
    const bad = await query(
      `SELECT transaction_id FROM ledger_entries GROUP BY transaction_id HAVING SUM(amount_minor) <> 0`,
    );
    expect(bad).toHaveLength(0);
    const drift = await query(
      `SELECT a.id FROM accounts a LEFT JOIN ledger_entries e ON e.account_id = a.id
       GROUP BY a.id, a.balance_minor HAVING a.balance_minor <> COALESCE(SUM(e.amount_minor), 0)`,
    );
    expect(drift).toHaveLength(0);
  });
});

describe('card-data hardening (review regressions)', () => {
  it('requires CVV and expiry for card-not-present channels (PAN alone cannot spend)', async () => {
    const f = await setupCard({ funds: 10_000n });
    await decline(f.pan, { channel: 'ecommerce' }, 'card_data_required');
    await decline(f.pan, { channel: 'ecommerce', cvv: f.cvv }, 'card_data_required');
    await decline(f.pan, { channel: 'moto', expiry: f.expiry }, 'card_data_required');
    expect(await balanceOf(f.accountId)).toBe(10_000n);
    await approve(f.pan, { channel: 'moto', cvv: f.cvv, expiry: f.expiry });
  });

  it('stops CVV enumeration after repeated card-data mismatches', async () => {
    const f = await setupCard({ funds: 10_000n });
    const wrong = ['000', '001', '002', '003', '004', '005'].filter((c) => c !== f.cvv).slice(0, 5);
    for (const cvv of wrong) await decline(f.pan, { channel: 'ecommerce', cvv, expiry: f.expiry }, 'cvv_mismatch');
    // The correct CVV is no longer evaluated: no oracle, no approval.
    await decline(f.pan, { channel: 'ecommerce', cvv: f.cvv, expiry: f.expiry }, 'card_data_attempts_exceeded');
    expect(await balanceOf(f.accountId)).toBe(10_000n);
    // Card-present spend without card data is unaffected.
    await approve(f.pan, { channel: 'pos' });
  });
});

describe('ATM clearing (review regression)', () => {
  it('never clears an ATM withdrawal above the authorized amount', async () => {
    const f = await setupCard({ funds: 100_000n });
    await setPinDirect(f.cardId, '8264');
    const id = await approve(f.pan, { channel: 'atm', mcc: '6011', pin: '8264', amount: '400.00' });
    expect((await sendEvent(clearingEvent(id, '400.01'))).body).toMatchObject({ status: 'rejected', reason: 'exceeds_tolerance' });
    expect(await balanceOf(f.accountId)).toBe(60_000n);
    expect((await sendEvent(clearingEvent(id, '400.00'))).body).toMatchObject({ status: 'accepted' });
  });
});
