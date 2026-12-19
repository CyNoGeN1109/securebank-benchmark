import { describe, expect, it } from 'vitest';
import {
  abaChecksum,
  isValidAccountNumber,
  isValidRoutingNumber,
  maskAccountNumber,
  normalizeDigits,
  validateRoutingNumber,
} from '../../src/modules/payments/routing.js';
import {
  allowedTransitions,
  assertTransition,
  canTransition,
  isCancellable,
  TRANSFER_STATUSES,
} from '../../src/modules/payments/stateMachine.js';
import { addDays, nextMonthly, nextOccurrence, parseIsoDate, startOfUtcDay } from '../../src/modules/payments/calendar.js';
import { cleanText, csvSafe, hasForbiddenChars, isAcceptableName, maskPersonName } from '../../src/modules/payments/sanitize.js';
import { decodeCursor, encodeCursor, paginate } from '../../src/modules/payments/cursor.js';
import { createPayeeSchema, createScheduleSchema, memoSchema, p2pTransferSchema, paymentWebhookEventSchema } from '../../src/modules/payments/schemas.js';
import { newNetworkReference } from '../../src/modules/payments/services/submitter.js';
import { verifyWebhookSignature, signWebhook } from '../../src/modules/payments/services/webhooks.js';
import { payeeFingerprint } from '../../src/modules/payments/payeeCrypto.js';
import { requiresStepUp, perTransferLimit } from '../../src/modules/payments/services/limits.js';
import { ROUTING } from './fixtures.js';

describe('ABA routing validation', () => {
  it('accepts real routing numbers', () => {
    for (const r of Object.values(ROUTING)) expect(isValidRoutingNumber(r), r).toBe(true);
  });
  it('computes the weighted checksum', () => {
    expect(abaChecksum('021000021') % 10).toBe(0);
    expect(abaChecksum('021000022') % 10).not.toBe(0);
  });
  it('rejects bad checksum, prefix, format and reserved values', () => {
    expect(validateRoutingNumber('021000022')).toBe('CHECKSUM');
    expect(validateRoutingNumber('02100002')).toBe('FORMAT');
    expect(validateRoutingNumber('0210000210')).toBe('FORMAT');
    expect(validateRoutingNumber('02100002a')).toBe('FORMAT');
    expect(validateRoutingNumber('000000000')).toBe('RESERVED');
    // 13-20, 33-60, 73-79, 81-99 prefixes are invalid even with a valid checksum.
    expect(validateRoutingNumber('150000006')).toBe('PREFIX');
    expect(validateRoutingNumber('990000000')).toBe('PREFIX');
    expect(validateRoutingNumber('１２１０００２４８')).toBe('FORMAT'); // full-width digits
  });
  it('validates account numbers', () => {
    expect(isValidAccountNumber('12345678')).toBe(true);
    expect(isValidAccountNumber('123')).toBe(false);
    expect(isValidAccountNumber('123456789012345678')).toBe(false);
    expect(isValidAccountNumber('00000000')).toBe(false);
    expect(isValidAccountNumber('11111111')).toBe(false);
    expect(isValidAccountNumber('1234abcd')).toBe(false);
  });
  it('normalises and masks', () => {
    expect(normalizeDigits('0210-000 21')).toBe('021000021');
    expect(maskAccountNumber('123456789012')).toBe('••••9012');
    expect(maskAccountNumber('9012')).toBe('••••9012');
  });
});

describe('transfer state machine', () => {
  it('allows exactly the documented transitions', () => {
    expect(allowedTransitions().map(([a, b]) => `${a}->${b}`).sort()).toEqual(
      [
        'pending->submitted',
        'pending->settled',
        'pending->cancelled',
        'pending->failed',
        'submitted->settled',
        'submitted->returned',
        'submitted->failed',
        'settled->returned',
      ].sort(),
    );
  });
  it('rejects every transition out of terminal states', () => {
    for (const from of ['returned', 'cancelled', 'failed'] as const) {
      for (const to of TRANSFER_STATUSES) {
        for (const kind of ['internal', 'p2p', 'external'] as const) expect(canTransition(kind, from, to)).toBe(false);
      }
    }
  });
  it('applies kind-specific rules', () => {
    expect(canTransition('external', 'pending', 'settled')).toBe(false);
    expect(canTransition('internal', 'pending', 'settled')).toBe(true);
    expect(canTransition('internal', 'pending', 'submitted')).toBe(false);
    expect(canTransition('p2p', 'settled', 'returned')).toBe(false);
    expect(canTransition('internal', 'pending', 'cancelled')).toBe(false);
    expect(isCancellable('external', 'pending')).toBe(true);
    expect(isCancellable('external', 'submitted')).toBe(false);
    expect(() => assertTransition('external', 'settled', 'pending')).toThrow(/cannot move/);
    expect(canTransition('external', 'pending', 'pending')).toBe(false);
  });
});

describe('calendar', () => {
  it('parses strict ISO dates', () => {
    expect(parseIsoDate('2026-02-29')).toBeNull();
    expect(parseIsoDate('2028-02-29')?.toISOString()).toBe('2028-02-29T00:00:00.000Z');
    expect(parseIsoDate('2026-13-01')).toBeNull();
    expect(parseIsoDate('2026-1-01')).toBeNull();
    expect(parseIsoDate('1999-01-01')).toBeNull();
  });
  it('clamps monthly anchors to month length and restores them', () => {
    const jan31 = new Date(Date.UTC(2027, 0, 31));
    const feb = nextMonthly(jan31, 31);
    expect(feb.toISOString().slice(0, 10)).toBe('2027-02-28');
    expect(nextMonthly(feb, 31).toISOString().slice(0, 10)).toBe('2027-03-31');
    expect(nextMonthly(new Date(Date.UTC(2027, 11, 15)), 15).toISOString().slice(0, 10)).toBe('2028-01-15');
  });
  it('honours frequency, end date and occurrence caps', () => {
    const base = { anchorDay: 1, endDate: null, maxOccurrences: null, occurrencesRun: 1 };
    const d = new Date(Date.UTC(2027, 0, 1));
    expect(nextOccurrence({ ...base, frequency: 'once', current: d })).toBeNull();
    expect(nextOccurrence({ ...base, frequency: 'weekly', current: d })?.toISOString().slice(0, 10)).toBe('2027-01-08');
    expect(nextOccurrence({ ...base, frequency: 'weekly', current: d, endDate: new Date(Date.UTC(2027, 0, 7)) })).toBeNull();
    expect(nextOccurrence({ ...base, frequency: 'monthly', current: d, maxOccurrences: 1 })).toBeNull();
    expect(addDays(d, 1).getUTCDate()).toBe(2);
    expect(startOfUtcDay(new Date('2027-01-01T13:00:00Z')).toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });
});

describe('sanitisation', () => {
  it('rejects control, bidi and zero-width characters', () => {
    expect(hasForbiddenChars('Bob\u202Eevil')).toBe(true);
    expect(hasForbiddenChars('Bob\u200Bx')).toBe(true);
    expect(hasForbiddenChars('Bob\nx')).toBe(true);
    expect(hasForbiddenChars('José Ñúñez')).toBe(false);
  });
  it('normalises whitespace and unicode', () => {
    expect(cleanText('  a   b ')).toBe('a b');
    expect(cleanText('e\u0301')).toBe('é');
  });
  it('enforces the name policy', () => {
    expect(isAcceptableName("O'Brien & Sons, Ltd.")).toBe(true);
    expect(isAcceptableName('<script>')).toBe(false);
    expect(isAcceptableName('...')).toBe(false);
  });
  it('masks person names and neutralises CSV formulas', () => {
    expect(maskPersonName('Alice Mary Smith')).toBe('Alice S.');
    expect(maskPersonName('Cher')).toBe('Cher');
    expect(maskPersonName(null)).toBe('SecureBank customer');
    expect(csvSafe('=HYPERLINK(1)')).toBe("'=HYPERLINK(1)");
  });
});

describe('cursor', () => {
  it('round trips and rejects tampering', () => {
    const d = new Date('2026-01-01T00:00:00.000Z');
    const id = '6f1c1d9e-1111-4222-8333-444455556666';
    const c = encodeCursor(d, id);
    expect(decodeCursor(c)).toEqual({ createdAt: d, id });
    expect(decodeCursor(undefined)).toBeNull();
    expect(() => decodeCursor('not base64!')).toThrow();
    expect(() => decodeCursor(Buffer.from('["x","y"]').toString('base64url'))).toThrow();
    expect(() => decodeCursor(Buffer.from(`["2026-01-01T00:00:00.000Z","1' OR 1=1"]`).toString('base64url'))).toThrow();
    expect(() => decodeCursor(Buffer.from('{"__proto__":{}}').toString('base64url'))).toThrow();
  });
  it('paginates with limit+1', () => {
    const rows = [1, 2, 3].map((i) => ({ id: `00000000-0000-4000-8000-00000000000${i}`, created_at: new Date(i * 1000) }));
    expect(paginate(rows, 3).nextCursor).toBeNull();
    const p = paginate(rows, 2);
    expect(p.page).toHaveLength(2);
    expect(decodeCursor(p.nextCursor!)!.id).toBe(rows[1]!.id);
  });
});

describe('schemas', () => {
  it('payee schema strips separators and rejects unknown keys', () => {
    const ok = createPayeeSchema.safeParse({ name: ' Acme  Co ', accountNumber: '1234-5678', routingNumber: '021 000 021' });
    expect(ok.success).toBe(true);
    expect(ok.data).toEqual({ name: 'Acme Co', accountNumber: '12345678', routingNumber: '021000021' });
    expect(createPayeeSchema.safeParse({ name: 'A', accountNumber: '12345678', routingNumber: ROUTING.chase, ownerId: 'x' }).success).toBe(false);
    expect(createPayeeSchema.safeParse({ name: 'A', accountNumber: '12345678', routingNumber: '021000022' }).success).toBe(false);
  });
  it('memo schema rejects markup and empties to null', () => {
    expect(memoSchema.safeParse('<img src=x>').success).toBe(false);
    expect(memoSchema.parse('   ')).toBeNull();
    expect(memoSchema.safeParse('x'.repeat(141)).success).toBe(false);
  });
  it('p2p requires exactly one recipient identifier', () => {
    const base = { fromAccountId: '6f1c1d9e-1111-4222-8333-444455556666', amount: '1.00', currency: 'USD' };
    expect(p2pTransferSchema.safeParse(base).success).toBe(false);
    expect(p2pTransferSchema.safeParse({ ...base, recipientEmail: 'a@b.co', recipientAccountNumber: '123456789012' }).success).toBe(false);
    expect(p2pTransferSchema.safeParse({ ...base, recipientEmail: 'A@B.CO' }).data?.recipientEmail).toBe('a@b.co');
    expect(p2pTransferSchema.safeParse({ ...base, amount: '-1.00', recipientEmail: 'a@b.co' }).success).toBe(false);
    expect(p2pTransferSchema.safeParse({ ...base, amount: 100, recipientEmail: 'a@b.co' }).success).toBe(false);
  });
  it('schedule schema validates per kind', () => {
    const base = {
      fromAccountId: '6f1c1d9e-1111-4222-8333-444455556666',
      amount: '5.00',
      currency: 'USD',
      startDate: '2030-01-01',
    };
    expect(createScheduleSchema.safeParse({ ...base, kind: 'internal', toAccountId: base.fromAccountId, frequency: 'once' }).success).toBe(false);
    expect(createScheduleSchema.safeParse({ ...base, kind: 'external', payeeId: base.fromAccountId, frequency: 'once', endDate: '2030-02-01' }).success).toBe(false);
    expect(createScheduleSchema.safeParse({ ...base, kind: 'external', payeeId: base.fromAccountId, frequency: 'weekly', endDate: '2029-02-01' }).success).toBe(false);
    expect(createScheduleSchema.safeParse({ ...base, kind: 'wire', frequency: 'once' }).success).toBe(false);
  });
  it('webhook schema is strict', () => {
    const ev = {
      id: 'evt_abcdefgh12',
      type: 'transfer.settled',
      createdAt: new Date().toISOString(),
      data: {
        transferId: '6f1c1d9e-1111-4222-8333-444455556666',
        networkReference: 'SBN' + 'A'.repeat(20),
        amount: '10.00',
        currency: 'USD',
      },
    };
    expect(paymentWebhookEventSchema.safeParse(ev).success).toBe(true);
    expect(paymentWebhookEventSchema.safeParse({ ...ev, extra: 1 }).success).toBe(false);
    expect(paymentWebhookEventSchema.safeParse({ ...ev, type: 'transfer.created' }).success).toBe(false);
    expect(paymentWebhookEventSchema.safeParse({ ...ev, data: { ...ev.data, amount: '10' } }).success).toBe(false);
    expect(paymentWebhookEventSchema.safeParse({ ...ev, type: 'transfer.returned' }).success).toBe(false);
  });
});

describe('crypto helpers', () => {
  it('network references are unique and well-formed', () => {
    const refs = new Set(Array.from({ length: 500 }, newNetworkReference));
    expect(refs.size).toBe(500);
    for (const r of refs) expect(r).toMatch(/^SBN[0-9A-Z]{20}$/);
  });
  it('payee fingerprints are owner scoped', () => {
    const a = payeeFingerprint('u1', ROUTING.chase, '12345678');
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(payeeFingerprint('u1', ROUTING.chase, '12345678')).toBe(a);
    expect(payeeFingerprint('u2', ROUTING.chase, '12345678')).not.toBe(a);
    expect(payeeFingerprint('u1', ROUTING.bofa, '12345678')).not.toBe(a);
  });
  it('verifies webhook signatures with a replay window', () => {
    const secret = process.env.WEBHOOK_SIGNING_SECRET!;
    const body = Buffer.from('{"a":1}');
    const now = Date.now();
    const ts = String(Math.floor(now / 1000));
    const sig = signWebhook(secret, ts, body);
    expect(verifyWebhookSignature(ts, sig, body, now).getTime()).toBe(Number(ts) * 1000);
    expect(verifyWebhookSignature(ts, sig.toUpperCase(), body, now)).toBeInstanceOf(Date);
    expect(() => verifyWebhookSignature(ts, sig, Buffer.from('{"a":2}'), now)).toThrow();
    expect(() => verifyWebhookSignature(ts, sig, body, now + 301_000)).toThrow();
    expect(() => verifyWebhookSignature(ts, sig, body, now - 301_000)).toThrow();
    expect(() => verifyWebhookSignature(undefined, sig, body, now)).toThrow();
    expect(() => verifyWebhookSignature(ts, sig.slice(0, 63), body, now)).toThrow();
    expect(() => verifyWebhookSignature(`${ts}.5`, sig, body, now)).toThrow();
  });
});

describe('limit policy', () => {
  it('step-up applies to large outbound only', () => {
    expect(requiresStepUp('internal', 10_000_000n, 'USD')).toBe(false);
    expect(requiresStepUp('p2p', 100_000n, 'USD')).toBe(false);
    expect(requiresStepUp('p2p', 100_001n, 'USD')).toBe(true);
    expect(requiresStepUp('external', 100_001n, 'EUR')).toBe(true);
    expect(perTransferLimit('p2p', 'USD')).toBe(250_000n);
  });
});
