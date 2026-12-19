import { describe, expect, it } from 'vitest';
import { addAmounts, compareAmounts, formatAmount, formatMoney, fromMinor, subtractAmounts, toMinor, usagePercent, validateAmountInput } from './money';

describe('validateAmountInput', () => {
  it.each([
    ['12', '12.00'],
    ['12.5', '12.50'],
    ['0.01', '0.01'],
    [' 1,234.56 ', '1234.56'],
    ['10000000.00', '10000000.00'],
  ])('accepts %s -> %s', (input, normalized) => {
    const r = validateAmountInput(input);
    expect(r.ok && r.normalized).toBe(normalized);
  });

  it.each(['', '0', '0.00', '-5', '1e3', '1.234', '01.00', 'abc', '12..3', '.5', 'Infinity', 'NaN', '0x10', '10000000.01', '1 000'])(
    'rejects %s',
    (input) => {
      expect(validateAmountInput(input).ok).toBe(false);
    },
  );

  it('enforces a custom max', () => {
    expect(validateAmountInput('100.01', { maxMinor: 10000n }).ok).toBe(false);
    expect(validateAmountInput('100.00', { maxMinor: 10000n }).ok).toBe(true);
  });
});

describe('minor unit conversion', () => {
  it('round-trips without floating point error', () => {
    expect(toMinor('0.10') + toMinor('0.20')).toBe(30n);
    expect(fromMinor(toMinor('0.10') + toMinor('0.20'))).toBe('0.30');
    expect(addAmounts('0.1', '0.2')).toBe('0.30');
    expect(subtractAmounts('100.00', '0.01')).toBe('99.99');
    expect(fromMinor(-5n)).toBe('-0.05');
    expect(toMinor('-12.3')).toBe(-1230n);
  });
  it('handles large values exactly', () => {
    expect(addAmounts('9007199254740.99', '0.01')).toBe('9007199254741.00');
  });
  it('throws on malformed input', () => {
    expect(() => toMinor('1e5')).toThrow();
    expect(() => toMinor('1.234')).toThrow();
  });
  it('compares', () => {
    expect(compareAmounts('10.00', '9.99')).toBe(1);
    expect(compareAmounts('1', '1.00')).toBe(0);
    expect(compareAmounts('-1', '0')).toBe(-1);
  });
});

describe('formatting', () => {
  it('groups thousands', () => {
    expect(formatAmount('1234567.8')).toBe('1,234,567.80');
    expect(formatAmount('-1000')).toBe('-1,000.00');
    expect(formatAmount('999.99')).toBe('999.99');
  });
  it('formats with currency symbols', () => {
    expect(formatMoney('1234.5', 'USD')).toBe('$1,234.50');
    expect(formatMoney('-3', 'GBP')).toBe('-\u00a33.00');
    expect(formatMoney('3', 'EUR')).toBe('\u20ac3.00');
  });
  it('renders a dash for invalid values instead of NaN', () => {
    expect(formatMoney('abc', 'USD')).toBe('\u2014');
    expect(formatAmount('1e9')).toBe('\u2014');
  });
  it('computes usage percentages with bigint math', () => {
    expect(usagePercent('250.00', '1000.00')).toBe(25);
    expect(usagePercent('2000', '1000')).toBe(100);
    expect(usagePercent('1', '0')).toBe(100);
  });
});
