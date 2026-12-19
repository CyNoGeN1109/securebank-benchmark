import crypto from 'node:crypto';
import { config } from '../../../core/config.js';
import { decryptField, encryptField } from '../../../core/crypto.js';
import type { Address } from './schemas.js';

/**
 * Encryption of KYC personal data at rest.
 *
 * Every field is sealed with AES-256-GCM (core/crypto) using an AAD that binds the ciphertext
 * to BOTH the owning user and the column. A ciphertext copied into another user's row, or
 * into another column of the same row, fails authentication on decrypt instead of silently
 * revealing someone else's data.
 */
export type PiiField = 'date_of_birth' | 'address' | 'tax_id';

export const PII_KEY_VERSION = 1;

export function piiAad(userId: string, field: PiiField): string {
  return `kyc_profiles.${field}:${userId}`;
}

export function sealPii(userId: string, field: PiiField, plaintext: string): string {
  return encryptField(plaintext, piiAad(userId, field));
}

export function openPii(userId: string, field: PiiField, ciphertext: string): string {
  return decryptField(ciphertext, piiAad(userId, field));
}

export function sealAddress(userId: string, address: Address): string {
  // Fixed key order so the plaintext shape does not depend on client input order.
  const canonical = {
    line1: address.line1,
    line2: address.line2 ?? null,
    city: address.city,
    region: address.region ?? null,
    postalCode: address.postalCode,
    country: address.country,
  };
  return sealPii(userId, 'address', JSON.stringify(canonical));
}

export interface StoredAddress {
  line1: string;
  line2: string | null;
  city: string;
  region: string | null;
  postalCode: string;
  country: string;
}

export function openAddress(userId: string, ciphertext: string): StoredAddress {
  const raw = JSON.parse(openPii(userId, 'address', ciphertext)) as Record<string, unknown>;
  const str = (k: string): string => (typeof raw[k] === 'string' ? (raw[k] as string) : '');
  const optStr = (k: string): string | null => (typeof raw[k] === 'string' ? (raw[k] as string) : null);
  return {
    line1: str('line1'),
    line2: optStr('line2'),
    city: str('city'),
    region: optStr('region'),
    postalCode: str('postalCode'),
    country: str('country'),
  };
}

let fingerprintKey: Buffer | undefined;

/**
 * Keyed, non-reversible fingerprint of a normalized tax ID used to detect the same identity
 * being onboarded under several logins. The key is derived from the data key with HKDF and a
 * purpose-specific label, so the encryption key itself is never used as an HMAC key.
 */
export function taxIdFingerprint(scheme: string, normalized: string): string {
  if (!fingerprintKey) {
    const master = Buffer.from(config().DATA_ENCRYPTION_KEY, 'base64');
    fingerprintKey = Buffer.from(crypto.hkdfSync('sha256', master, Buffer.alloc(0), 'securebank/kyc/tax-id-fingerprint/v1', 32));
  }
  return crypto.createHmac('sha256', fingerprintKey).update(`${scheme}:${normalized}`, 'utf8').digest('hex');
}

/** Test hook: config may be reset between suites. */
export function resetPiiKeyCacheForTests(): void {
  fingerprintKey = undefined;
}
