import { describe, expect, it } from 'vitest';
import {
  digitsEqual,
  expiryFor,
  generateCvv,
  generatePan,
  isExpired,
  isLuhnValid,
  luhnCheckDigit,
  maskPan,
  openCvv,
  openPan,
  panFingerprint,
  parseProcessorExpiry,
  sealCardSecrets,
} from '../../src/modules/cards/pan.js';
import { pinWeakness } from '../../src/modules/cards/pin.js';
import {
  isRiskRaising,
  mergeLimits,
  startOfUtcDay,
  validateLimits,
  DEFAULT_LIMITS,
} from '../../src/modules/cards/limits.js';
import { clearingCeiling } from '../../src/modules/cards/processor.js';
import { decodeCursor, encodeCursor, limitAmountSchema } from '../../src/modules/cards/schemas.js';
import { embossedName, stepUpActive } from '../../src/modules/cards/service.js';
import { verifySignature, signPayload } from '../../src/modules/cards/webhook.js';

describe('cards/pan', () => {
  it('computes Luhn check digits for known PANs', () => {
    expect(luhnCheckDigit('424242424242424')).toBe(2);
    expect(isLuhnValid('4242424242424242')).toBe(true);
    expect(isLuhnValid('4242424242424241')).toBe(false);
    expect(isLuhnValid('79927398713')).toBe(false); // too short for our check (12-19)
    expect(isLuhnValid('abcd')).toBe(false);
  });

  it('generates Luhn-valid PANs with the product BIN', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const pan = generatePan('debit');
      expect(pan).toMatch(/^423456\d{10}$/);
      expect(isLuhnValid(pan)).toBe(true);
      seen.add(pan);
    }
    expect(seen.size).toBe(200);
    expect(generatePan('virtual').startsWith('423457')).toBe(true);
  });

  it('generates 3-digit CVVs', () => {
    for (let i = 0; i < 50; i++) expect(generateCvv()).toMatch(/^\d{3}$/);
  });

  it('fingerprints deterministically and distinctly without revealing the PAN', () => {
    const a = panFingerprint('4234560000000001');
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(panFingerprint('4234560000000001')).toBe(a);
    expect(panFingerprint('4234560000000002')).not.toBe(a);
    expect(a).not.toContain('4234560000000001');
  });

  it('binds ciphertext to the card id and column', () => {
    const pan = generatePan('debit');
    const s = sealCardSecrets('card-a', pan, '123');
    expect(s.last4).toBe(pan.slice(-4));
    expect(s.panEnc).not.toContain(pan);
    expect(openPan('card-a', s.panEnc)).toBe(pan);
    expect(openCvv('card-a', s.cvvEnc)).toBe('123');
    expect(() => openPan('card-b', s.panEnc)).toThrow();
    expect(() => openCvv('card-a', s.panEnc)).toThrow(); // column swap
    expect(() => openPan('card-a', s.cvvEnc)).toThrow();
  });

  it('refuses to seal invalid secrets', () => {
    expect(() => sealCardSecrets('x', '4242424242424241', '123')).toThrow();
    expect(() => sealCardSecrets('x', generatePan('debit'), '12')).toThrow();
  });

  it('masks PANs', () => {
    expect(maskPan('4242')).toBe('•••• •••• •••• 4242');
  });

  it('computes expiry and expiration correctly at month boundaries', () => {
    const e = expiryFor(new Date(Date.UTC(2026, 11, 18)));
    expect(e).toEqual({ month: 12, year: 2030 });
    expect(isExpired({ month: 12, year: 2030 }, new Date(Date.UTC(2030, 11, 31, 23, 59, 59)))).toBe(false);
    expect(isExpired({ month: 12, year: 2030 }, new Date(Date.UTC(2031, 0, 1)))).toBe(true);
    expect(isExpired({ month: 2, year: 2028 }, new Date(Date.UTC(2028, 2, 1)))).toBe(true);
    expect(parseProcessorExpiry('12/30')).toEqual({ month: 12, year: 2030 });
    expect(parseProcessorExpiry('13/30')).toBeUndefined();
    expect(parseProcessorExpiry('1/30')).toBeUndefined();
  });

  it('compares digit strings safely', () => {
    expect(digitsEqual('123', '123')).toBe(true);
    expect(digitsEqual('123', '124')).toBe(false);
    expect(digitsEqual('123', '1234')).toBe(false);
  });
});

describe('cards/pin policy', () => {
  const card = { last4: '4821', expMonth: 7, expYear: 2030 };
  it.each([
    ['123', 'format'],
    ['1234567', 'format'],
    ['12a4', 'format'],
    ['0000', 'repeated_digits'],
    ['999999', 'repeated_digits'],
    ['1234', 'sequential'],
    ['4321', 'sequential'],
    ['345678', 'sequential'],
    ['987654', 'sequential'],
    ['1212', 'repeating_pattern'],
    ['123123', 'repeating_pattern'],
    ['454545', 'repeating_pattern'],
    ['2580', 'common'],
    ['1004', 'common'],
    ['6969', 'repeating_pattern'],
    ['1221', 'palindrome_pair'],
    ['4821', 'derived_from_card'],
    ['0730', 'derived_from_card'],
    ['3007', 'derived_from_card'],
    ['2030', 'derived_from_card'],
    ['914821', 'derived_from_card'],
  ])('rejects %s as %s', (pin, reason) => {
    expect(pinWeakness(pin, card)).toBe(reason);
  });

  it.each(['8264', '5039', '738291', '40517'])('accepts %s', (pin) => {
    expect(pinWeakness(pin, card)).toBeUndefined();
  });
});

describe('cards/limits', () => {
  it('validates bounds', () => {
    expect(validateLimits({ ...DEFAULT_LIMITS })).toBeUndefined();
    expect(validateLimits({ ...DEFAULT_LIMITS, dailySpendLimitMinor: 2_500_001n })).toBe('daily_above_max');
    expect(validateLimits({ ...DEFAULT_LIMITS, atmDailyLimitMinor: 200_001n, dailySpendLimitMinor: 300_000n })).toBe('atm_above_max');
    expect(validateLimits({ ...DEFAULT_LIMITS, atmDailyLimitMinor: 60_000n, dailySpendLimitMinor: 50_000n })).toBe('atm_above_daily');
  });

  it('classifies risk-raising changes', () => {
    const cur = { ...DEFAULT_LIMITS };
    expect(isRiskRaising(cur, mergeLimits(cur, { dailySpend: 100n }))).toBe(false);
    expect(isRiskRaising(cur, mergeLimits(cur, { dailySpend: 300_000n }))).toBe(true);
    expect(isRiskRaising(cur, mergeLimits(cur, { internationalEnabled: true }))).toBe(true);
    expect(isRiskRaising(cur, mergeLimits(cur, { ecommerceEnabled: false }))).toBe(false);
    expect(isRiskRaising({ ...cur, ecommerceEnabled: false }, { ...cur, ecommerceEnabled: true })).toBe(true);
  });

  it('starts the usage window at UTC midnight', () => {
    expect(startOfUtcDay(new Date('2026-05-04T23:59:59.999Z')).toISOString()).toBe('2026-05-04T00:00:00.000Z');
  });

  it('parses limit amounts including zero', () => {
    expect(limitAmountSchema.parse('0')).toBe(0n);
    expect(limitAmountSchema.parse('12.5')).toBe(1250n);
    expect(limitAmountSchema.safeParse('-1').success).toBe(false);
    expect(limitAmountSchema.safeParse('1e5').success).toBe(false);
    expect(limitAmountSchema.safeParse('1.234').success).toBe(false);
  });

  it('bounds clearing over-amount by percentage and absolute cap', () => {
    expect(clearingCeiling(10_000n)).toBe(12_000n);
    expect(clearingCeiling(1_000_000n)).toBe(1_050_000n);
  });
});

describe('cards/misc helpers', () => {
  it('round-trips and validates cursors', () => {
    const c = encodeCursor('2026-01-02T03:04:05.123456Z', '6f1c1b1e-1111-4222-8333-944444444444');
    expect(decodeCursor(c)).toEqual({ createdAt: '2026-01-02T03:04:05.123456Z', id: '6f1c1b1e-1111-4222-8333-944444444444' });
    expect(decodeCursor(Buffer.from("x|'; DROP TABLE cards;--").toString('base64url'))).toBeUndefined();
    expect(decodeCursor('!!!')).toBeUndefined();
  });

  it('normalizes embossed names', () => {
    expect(embossedName('José Álvarez-Núñez')).toBe('JOSE ALVAREZ-NUNEZ');
    expect(embossedName('<script>alert(1)</script>')).toBe('SCRIPT ALERT SCRIPT');
    expect(embossedName('李小龍')).toBe('CARDHOLDER');
    expect(embossedName('A'.repeat(40)).length).toBe(26);
  });

  it('evaluates step-up windows', () => {
    expect(stepUpActive({ stepUpUntil: null })).toBe(false);
    expect(stepUpActive({ stepUpUntil: new Date(Date.now() - 1000) })).toBe(false);
    expect(stepUpActive({ stepUpUntil: new Date(Date.now() + 60_000) })).toBe(true);
  });

  it('verifies webhook signatures with a bounded window', () => {
    const secret = Buffer.alloc(32, 7).toString('base64');
    const body = Buffer.from('{"a":1}');
    const ts = '1700000000';
    const sig = signPayload(secret, ts, body);
    expect(verifySignature(body, ts, sig, secret, 1700000000_000)).toEqual({ ok: true, timestamp: 1700000000 });
    expect(verifySignature(body, ts, sig.toUpperCase(), secret, 1700000000_000).ok).toBe(true);
    expect(verifySignature(body, ts, sig, secret, 1700000301_000)).toEqual({ ok: false, failure: 'stale_timestamp' });
    expect(verifySignature(body, ts, sig, secret, 1699999699_000)).toEqual({ ok: false, failure: 'stale_timestamp' });
    expect(verifySignature(Buffer.from('{"a":2}'), ts, sig, secret, 1700000000_000)).toEqual({ ok: false, failure: 'bad_signature' });
    expect(verifySignature(body, '1700000001', sig, secret, 1700000000_000)).toEqual({ ok: false, failure: 'bad_signature' });
    expect(verifySignature(body, ts, 'zz', secret, 1700000000_000)).toEqual({ ok: false, failure: 'malformed_headers' });
    expect(verifySignature(body, undefined, sig, secret)).toEqual({ ok: false, failure: 'missing_headers' });
    expect(verifySignature(body, '-5', sig, secret)).toEqual({ ok: false, failure: 'malformed_headers' });
  });
});
