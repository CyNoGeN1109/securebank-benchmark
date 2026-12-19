/**
 * Account number generation and presentation.
 *
 * Numbers are 12 digits: 11 digits drawn from a CSPRNG followed by a Luhn (mod 10) check digit,
 * which lets downstream systems (payees, P2P lookups) reject single-digit typos and adjacent
 * transpositions before ever querying the database. Uniqueness is guaranteed by the UNIQUE
 * constraint on `accounts.account_number`; callers retry on collision.
 *
 * @module accounts/accountNumber
 */
import crypto from 'node:crypto';
import {
  ACCOUNT_NUMBER_BODY_LENGTH,
  ACCOUNT_NUMBER_LENGTH,
  MASK_VISIBLE_DIGITS,
  RESERVED_INTERNAL_PREFIX,
} from './constants.js';

const DIGITS_ONLY = /^[0-9]+$/;

/**
 * Compute the Luhn check digit for a string of decimal digits.
 *
 * @param body digits without the check digit
 * @returns the single check digit (0-9) as a string
 * @throws Error if `body` is empty or contains non-digits
 */
export function luhnCheckDigit(body: string): string {
  if (body.length === 0 || !DIGITS_ONLY.test(body)) throw new Error('Luhn body must be a non-empty digit string');
  let sum = 0;
  // Walk right-to-left; the rightmost body digit is doubled because the check digit will follow it.
  for (let i = body.length - 1, double = true; i >= 0; i--, double = !double) {
    let d = body.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return String((10 - (sum % 10)) % 10);
}

/**
 * Validate a full number (body + check digit) with the Luhn algorithm.
 *
 * @param value candidate number
 * @returns true if `value` is all digits and its last digit is the correct Luhn check digit
 */
export function isLuhnValid(value: string): boolean {
  if (value.length < 2 || !DIGITS_ONLY.test(value)) return false;
  const body = value.slice(0, -1);
  return luhnCheckDigit(body) === value.slice(-1);
}

/**
 * Validate a customer account number: correct length, digits only, not in the reserved
 * internal range, and a valid check digit.
 */
export function isValidCustomerAccountNumber(value: string): boolean {
  return (
    typeof value === 'string' &&
    value.length === ACCOUNT_NUMBER_LENGTH &&
    DIGITS_ONLY.test(value) &&
    !value.startsWith(RESERVED_INTERNAL_PREFIX) &&
    isLuhnValid(value)
  );
}

/**
 * Source of randomness, injectable so tests can force collisions deterministically.
 * Must return a uniformly distributed integer in [min, max).
 */
export type RandomIntFn = (min: number, max: number) => number;

const defaultRandomInt: RandomIntFn = (min, max) => crypto.randomInt(min, max);

/**
 * Generate a new candidate customer account number.
 *
 * The leading digit is drawn from 1-8 (never 0, so the number never loses significance when
 * mishandled as an integer by a partner system, and never 9, which is reserved for internal
 * accounts). Each remaining body digit is drawn independently with `crypto.randomInt`, which is
 * rejection-sampled and therefore free of modulo bias.
 *
 * @param randomInt injectable RNG (defaults to node:crypto)
 */
export function generateAccountNumber(randomInt: RandomIntFn = defaultRandomInt): string {
  const digits: string[] = [String(randomInt(1, 9))];
  for (let i = 1; i < ACCOUNT_NUMBER_BODY_LENGTH; i++) digits.push(String(randomInt(0, 10)));
  const body = digits.join('');
  const full = body + luhnCheckDigit(body);
  if (!isValidCustomerAccountNumber(full)) {
    // Defensive: only reachable with a broken injected RNG.
    throw new Error('Generated account number failed validation');
  }
  return full;
}

/**
 * Mask an account number for display in lists and notifications: only the last four digits
 * are kept. The mask length is fixed so that it does not reveal the number's length.
 *
 * @example maskAccountNumber('123456789012') === '****9012'
 */
export function maskAccountNumber(accountNumber: string): string {
  const tail = accountNumber.slice(-MASK_VISIBLE_DIGITS);
  return `****${tail}`;
}

/** Last four digits only, used in file names and notification payloads. */
export function lastFour(accountNumber: string): string {
  return accountNumber.slice(-MASK_VISIBLE_DIGITS);
}

/**
 * Format a full account number for human display in groups of four (e.g. on the details
 * screen). Only ever used after step-up verification.
 */
export function formatAccountNumberGrouped(accountNumber: string): string {
  return accountNumber.replace(/(\d{4})(?=\d)/g, '$1 ');
}

/**
 * Derive an IBAN-style display identifier for non-USD accounts. This is a presentation aid
 * (the SecureBank pseudo-country `XS` is used so that it can never collide with a real IBAN);
 * the mod-97 check digits are computed per ISO 13616 so that format validators accept it.
 */
export function pseudoIban(accountNumber: string, routingNumber: string): string {
  const bban = `${routingNumber.slice(0, 8)}${accountNumber}`;
  // Move country code + "00" to the end, convert letters to numbers (A=10 ... Z=35).
  const rearranged = `${bban}XS00`;
  const numeric = rearranged.replace(/[A-Z]/g, (ch) => String(ch.charCodeAt(0) - 55));
  let remainder = 0;
  for (const ch of numeric) remainder = (remainder * 10 + (ch.charCodeAt(0) - 48)) % 97;
  const check = String(98 - remainder).padStart(2, '0');
  return `XS${check}${bban}`;
}
