/**
 * Cryptographic helpers for payee account numbers.
 *
 * - Account numbers are encrypted at rest with AES-256-GCM via core `encryptField`, bound to
 *   the payee row with the AAD `payees.account_number:<payeeId>` so ciphertexts cannot be
 *   swapped between rows.
 * - Duplicate detection uses a keyed fingerprint: HMAC-SHA256 under a subkey derived (HKDF)
 *   from the data encryption key with a payments-specific info string. The fingerprint is
 *   scoped to the owner so identical beneficiaries of different customers are unlinkable.
 */
import crypto from 'node:crypto';
import { config } from '../../core/config.js';
import { decryptField, encryptField } from '../../core/crypto.js';

const FINGERPRINT_INFO = 'securebank/payments/payee-fingerprint/v1';

let cachedKey: { source: string; key: Buffer } | undefined;

function fingerprintKey(): Buffer {
  const source = config().DATA_ENCRYPTION_KEY;
  if (cachedKey && cachedKey.source === source) return cachedKey.key;
  const ikm = Buffer.from(source, 'base64');
  const key = Buffer.from(crypto.hkdfSync('sha256', ikm, Buffer.alloc(0), Buffer.from(FINGERPRINT_INFO, 'utf8'), 32));
  cachedKey = { source, key };
  return key;
}

export function payeeAccountAad(payeeId: string): string {
  return `payees.account_number:${payeeId}`;
}

export function encryptPayeeAccountNumber(payeeId: string, accountNumber: string): string {
  return encryptField(accountNumber, payeeAccountAad(payeeId));
}

export function decryptPayeeAccountNumber(payeeId: string, blob: string): string {
  return decryptField(blob, payeeAccountAad(payeeId));
}

/**
 * Owner-scoped fingerprint of a beneficiary. Inputs are length-prefixed to avoid ambiguity
 * between field boundaries.
 */
export function payeeFingerprint(ownerId: string, routingNumber: string, accountNumber: string): string {
  const h = crypto.createHmac('sha256', fingerprintKey());
  for (const part of [ownerId, routingNumber, accountNumber]) {
    const b = Buffer.from(part, 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(b.length);
    h.update(len);
    h.update(b);
  }
  return h.digest('hex');
}
