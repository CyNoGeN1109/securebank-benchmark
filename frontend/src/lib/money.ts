/**
 * Money helpers. Amounts are ALWAYS decimal strings ("1234.50") on the wire and in UI state.
 * We never convert money to a JS number: all arithmetic goes through bigint minor units.
 */

export const SUPPORTED_CURRENCIES = ['USD', 'EUR', 'GBP'] as const;
export type Currency = (typeof SUPPORTED_CURRENCIES)[number];

/** Mirrors the server bound: 10,000,000.00 */
export const MAX_AMOUNT_MINOR = 1_000_000_000n;

const CURRENCY_SYMBOL: Record<Currency, string> = { USD: '$', EUR: '\u20ac', GBP: '\u00a3' };

/** Strict positive amount, max 2 decimals, no exponent, no sign, no leading zeros. */
const AMOUNT_RE = /^(0|[1-9]\d{0,9})(\.\d{1,2})?$/;
/** Signed decimal as returned by the server (balances can be negative). */
const SIGNED_RE = /^-?(0|[1-9]\d{0,15})(\.\d{1,2})?$/;

export function isCurrency(v: unknown): v is Currency {
  return typeof v === 'string' && (SUPPORTED_CURRENCIES as readonly string[]).includes(v);
}

export type AmountValidation = { ok: true; normalized: string; minor: bigint } | { ok: false; error: string };

/**
 * Validate user input for an amount field. Accepts a light amount of human formatting
 * (surrounding whitespace, thousands separators) and normalizes to "123.45".
 */
export function validateAmountInput(raw: string, opts: { maxMinor?: bigint } = {}): AmountValidation {
  const trimmed = raw.trim().replace(/,(?=\d{3}(\D|$))/g, '');
  if (trimmed === '') return { ok: false, error: 'Enter an amount' };
  if (trimmed.length > 16) return { ok: false, error: 'Amount is too long' };
  if (!AMOUNT_RE.test(trimmed)) {
    if (/^-/.test(trimmed)) return { ok: false, error: 'Amount must be positive' };
    if (/\.\d{3,}$/.test(trimmed)) return { ok: false, error: 'Use at most 2 decimal places' };
    return { ok: false, error: 'Enter a valid amount, e.g. 125.00' };
  }
  const minor = toMinor(trimmed);
  if (minor <= 0n) return { ok: false, error: 'Amount must be greater than zero' };
  const max = opts.maxMinor ?? MAX_AMOUNT_MINOR;
  if (minor > max) return { ok: false, error: `Amount exceeds the maximum of ${formatAmount(fromMinor(max))}` };
  return { ok: true, normalized: fromMinor(minor), minor };
}

/** Parse a signed decimal string into bigint minor units. Throws on malformed input. */
export function toMinor(decimal: string): bigint {
  if (!SIGNED_RE.test(decimal)) throw new Error('Malformed decimal amount');
  const neg = decimal.startsWith('-');
  const body = neg ? decimal.slice(1) : decimal;
  const [whole = '0', frac = ''] = body.split('.');
  const minor = BigInt(whole) * 100n + BigInt(frac.padEnd(2, '0'));
  return neg ? -minor : minor;
}

/** Format bigint minor units as a canonical decimal string "-12.30". */
export function fromMinor(minor: bigint): string {
  const neg = minor < 0n;
  const abs = neg ? -minor : minor;
  const s = `${abs / 100n}.${(abs % 100n).toString().padStart(2, '0')}`;
  return neg ? `-${s}` : s;
}

export function isValidDecimal(v: unknown): v is string {
  return typeof v === 'string' && SIGNED_RE.test(v);
}

export function compareAmounts(a: string, b: string): -1 | 0 | 1 {
  const x = toMinor(a);
  const y = toMinor(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function addAmounts(...values: string[]): string {
  return fromMinor(values.reduce((acc, v) => acc + toMinor(v), 0n));
}

export function subtractAmounts(a: string, b: string): string {
  return fromMinor(toMinor(a) - toMinor(b));
}

export function isNegative(v: string): boolean {
  return isValidDecimal(v) && toMinor(v) < 0n;
}

export function isZero(v: string): boolean {
  return isValidDecimal(v) && toMinor(v) === 0n;
}

/** Insert thousands separators into a canonical decimal string: "1234567.80" -> "1,234,567.80". */
export function formatAmount(decimal: string): string {
  if (!isValidDecimal(decimal)) return '\u2014';
  const canonical = fromMinor(toMinor(decimal));
  const neg = canonical.startsWith('-');
  const [whole = '0', frac = '00'] = (neg ? canonical.slice(1) : canonical).split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}${grouped}.${frac}`;
}

/** "$1,234.50", "-\u00a312.00", or "12.00 XYZ" for unknown currencies. */
export function formatMoney(decimal: string, currency: string): string {
  if (!isValidDecimal(decimal)) return '\u2014';
  const formatted = formatAmount(decimal);
  if (!isCurrency(currency)) return `${formatted} ${currency.replace(/[^A-Z]/g, '').slice(0, 3)}`;
  const sym = CURRENCY_SYMBOL[currency];
  return formatted.startsWith('-') ? `-${sym}${formatted.slice(1)}` : `${sym}${formatted}`;
}

/** Percentage of used/limit as an integer 0..100 for progress bars, using bigint math. */
export function usagePercent(used: string, limit: string): number {
  if (!isValidDecimal(used) || !isValidDecimal(limit)) return 0;
  const l = toMinor(limit);
  if (l <= 0n) return 100;
  const u = toMinor(used);
  if (u <= 0n) return 0;
  const pct = (u * 100n) / l;
  return pct > 100n ? 100 : Number(pct);
}

/** The API returns unsigned amounts plus a direction; this yields the signed display value. */
export function signedAmount(amount: string, direction: 'credit' | 'debit'): string {
  if (!isValidDecimal(amount)) return amount;
  const m = toMinor(amount);
  const abs = m < 0n ? -m : m;
  return fromMinor(direction === 'debit' ? -abs : abs);
}
