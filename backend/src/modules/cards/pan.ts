/**
 * Primary Account Number (PAN), CVV and expiry handling.
 *
 * Security properties:
 *  - PANs and CVVs are generated exclusively from the CSPRNG (`crypto.randomInt`), never from
 *    Math.random or anything derived from identifiers or time.
 *  - At rest the PAN and CVV exist only as AES-256-GCM ciphertext (core/crypto.encryptField).
 *    The AAD binds each ciphertext to the card id AND the column, so a ciphertext copied into
 *    another row or another column fails authentication on decrypt.
 *  - Processor events identify the card by PAN; we look cards up by a keyed fingerprint
 *    (HMAC-SHA256 under a key derived with HKDF from the data-encryption key, with a dedicated
 *    `info` label for domain separation). Without the key, the fingerprint table cannot be
 *    brute-forced over the ~10^9 PAN space of a BIN.
 *  - Display paths only ever see `last4` and the masked form.
 */

import crypto from 'node:crypto';
import { config } from '../../core/config.js';
import { decryptField, encryptField } from '../../core/crypto.js';
import { BIN_BY_KIND, CARD_VALIDITY_YEARS, PAN_LENGTH, type CardKind } from './constants.js';

const FINGERPRINT_INFO = 'securebank/cards/pan-fingerprint/v1';
const FINGERPRINT_SALT = 'securebank-cards';

let cachedFingerprintKey: { source: string; key: Buffer } | undefined;

/**
 * Derive (and memoize) the PAN fingerprint key. The cache is keyed by the source key so that
 * tests that rotate DATA_ENCRYPTION_KEY via resetConfigForTests() get a fresh derivation.
 */
function fingerprintKey(): Buffer {
  const source = config().DATA_ENCRYPTION_KEY;
  if (cachedFingerprintKey?.source !== source) {
    const ikm = Buffer.from(source, 'base64');
    const key = Buffer.from(crypto.hkdfSync('sha256', ikm, FINGERPRINT_SALT, FINGERPRINT_INFO, 32));
    cachedFingerprintKey = { source, key };
  }
  return cachedFingerprintKey.key;
}

/** AAD for the PAN column of a given card row. */
export const panAad = (_cardId: string): string => 'cards.pan';
/** AAD for the CVV column of a given card row. */
export const cvvAad = (cardId: string): string => `cards.cvv:${cardId}`;

/**
 * Compute the Luhn (mod 10) check digit for a digit string that does NOT yet include it.
 */
export function luhnCheckDigit(partial: string): number {
  if (!/^\d+$/.test(partial)) throw new Error('luhnCheckDigit expects digits only');
  let sum = 0;
  // Walk from the right; the digit immediately left of the (future) check digit is doubled.
  for (let i = partial.length - 1, double = true; i >= 0; i--, double = !double) {
    let d = partial.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return (10 - (sum % 10)) % 10;
}

/** True when `pan` is all digits and passes the Luhn check. */
export function isLuhnValid(pan: string): boolean {
  if (!/^\d{12,19}$/.test(pan)) return false;
  const body = pan.slice(0, -1);
  const check = pan.charCodeAt(pan.length - 1) - 48;
  return luhnCheckDigit(body) === check;
}

/** Uniformly random string of `n` decimal digits from the CSPRNG. */
export function randomDigits(n: number): string {
  if (!Number.isInteger(n) || n <= 0 || n > 32) throw new Error('randomDigits: invalid length');
  let out = '';
  for (let i = 0; i < n; i++) out += String(crypto.randomInt(0, 10));
  return out;
}

/**
 * Generate a fresh PAN for a card product: BIN + random account identifier + Luhn digit.
 * Uniqueness is enforced by the database (unique fingerprint); callers retry on collision.
 */
export function generatePan(kind: CardKind): string {
  const bin = BIN_BY_KIND[kind];
  const body = bin + randomDigits(PAN_LENGTH - bin.length - 1);
  const pan = body + String(luhnCheckDigit(body));
  if (!isLuhnValid(pan) || pan.length !== PAN_LENGTH) throw new Error('PAN generation invariant violated');
  return pan;
}

/** Generate a 3-digit card verification value. */
export function generateCvv(): string {
  return randomDigits(3);
}

/**
 * Keyed, deterministic fingerprint of a PAN for equality lookups. Inputs that are not a
 * plausible PAN are still fingerprinted (so the lookup simply misses) but never logged.
 */
export function panFingerprint(pan: string): string {
  return crypto.createHmac('sha256', fingerprintKey()).update(pan, 'utf8').digest('hex');
}

/** Masked display form, e.g. `•••• •••• •••• 4242`. */
export function maskPan(last4: string): string {
  return `•••• •••• •••• ${last4}`;
}

export interface EncryptedCardSecrets {
  panEnc: string;
  cvvEnc: string;
  fingerprint: string;
  bin: string;
  last4: string;
}

/** Encrypt a PAN/CVV pair for storage in the row identified by `cardId`. */
export function sealCardSecrets(cardId: string, pan: string, cvv: string): EncryptedCardSecrets {
  if (!isLuhnValid(pan)) throw new Error('Refusing to seal an invalid PAN');
  if (!/^\d{3}$/.test(cvv)) throw new Error('Refusing to seal an invalid CVV');
  return {
    panEnc: encryptField(pan, panAad(cardId)),
    cvvEnc: encryptField(cvv, cvvAad(cardId)),
    fingerprint: panFingerprint(pan),
    bin: pan.slice(0, 6),
    last4: pan.slice(-4),
  };
}

/** Decrypt the PAN of a card row. Throws if the ciphertext was moved between rows/columns. */
export function openPan(cardId: string, panEnc: string): string {
  return decryptField(panEnc, panAad(cardId));
}

/** Decrypt the CVV of a card row. Throws if the ciphertext was moved between rows/columns. */
export function openCvv(cardId: string, cvvEnc: string): string {
  return decryptField(cvvEnc, cvvAad(cardId));
}

/** Constant-time comparison of two short digit strings of possibly different length. */
export function digitsEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hb = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb) && a.length === b.length;
}

// ---------------------------------------------------------------------------------------------
// Expiry
// ---------------------------------------------------------------------------------------------

export interface Expiry {
  month: number;
  year: number;
}

/** Expiry for a card issued at `now`: same month, CARD_VALIDITY_YEARS later. */
export function expiryFor(now: Date = new Date()): Expiry {
  return { month: now.getUTCMonth() + 1, year: now.getUTCFullYear() + CARD_VALIDITY_YEARS };
}

/**
 * A card is valid through the last instant of its expiry month (UTC) and expired from the
 * first instant of the following month.
 */
export function isExpired(exp: Expiry, now: Date = new Date()): boolean {
  const firstInvalid = Date.UTC(exp.year, exp.month, 1); // month is 1-based, so this is the next month
  return now.getTime() >= firstInvalid;
}

/** Parse processor `MM/YY` expiry. Returns undefined for malformed input. */
export function parseProcessorExpiry(v: string): Expiry | undefined {
  const m = /^(0[1-9]|1[0-2])\/(\d{2})$/.exec(v);
  if (!m) return undefined;
  return { month: Number(m[1]), year: 2000 + Number(m[2]) };
}

export function sameExpiry(a: Expiry, b: Expiry): boolean {
  return a.month === b.month && a.year === b.year;
}
