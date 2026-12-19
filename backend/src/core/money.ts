import { z } from 'zod';

/**
 * Money is ALWAYS represented as integer minor units (cents) using bigint in app code
 * and BIGINT in the database. Never use JS number or floating point for money.
 */
export const SUPPORTED_CURRENCIES = ['USD', 'EUR', 'GBP'] as const;
export type Currency = (typeof SUPPORTED_CURRENCIES)[number];
export const currencySchema = z.enum(SUPPORTED_CURRENCIES);

/** Hard upper bound for any single amount: 10,000,000.00 */
export const MAX_AMOUNT_MINOR = 1_000_000_000n;

/**
 * Parse a decimal string like "123.45" into minor units. Rejects negatives, exponents,
 * more than 2 decimal places, and anything above MAX_AMOUNT_MINOR.
 */
export function parseAmount(input: string): bigint {
  if (!/^(0|[1-9]\d{0,9})(\.\d{1,2})?$/.test(input)) throw new Error('Invalid amount format');
  const [whole, frac = ''] = input.split('.') as [string, string?];
  const minor = BigInt(whole) * 100n + BigInt((frac ?? '').padEnd(2, '0'));
  if (minor <= 0n) throw new Error('Amount must be positive');
  if (minor > MAX_AMOUNT_MINOR) throw new Error('Amount exceeds maximum');
  return minor;
}

/** zod schema: positive decimal string amount -> bigint minor units */
export const amountSchema = z
  .string()
  .max(16)
  .transform((v, ctx) => {
    try {
      return parseAmount(v);
    } catch (e) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: (e as Error).message });
      return z.NEVER;
    }
  });

export function formatMinor(minor: bigint | string): string {
  const v = typeof minor === 'string' ? BigInt(minor) : minor;
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const s = `${abs / 100n}.${(abs % 100n).toString().padStart(2, '0')}`;
  return neg ? `-${s}` : s;
}
