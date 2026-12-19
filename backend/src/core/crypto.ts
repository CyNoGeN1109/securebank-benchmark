import crypto from 'node:crypto';
import { config } from './config.js';

/** Cryptographically secure random token, base64url encoded. */
export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

/** Keyed hash (HMAC-SHA256 with server pepper) for storing bearer tokens at rest. */
export function hashToken(token: string): string {
  const key = Buffer.from(config().SESSION_PEPPER, 'base64');
  return crypto.createHmac('sha256', key).update(token, 'utf8').digest('hex');
}

/** Constant-time comparison of two strings. Returns false on length mismatch. */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

/**
 * AES-256-GCM field encryption for sensitive data at rest (PAN, TOTP secrets, tax IDs).
 * Format: v1.<iv b64url>.<tag b64url>.<ciphertext b64url>. `aad` binds ciphertext to its row/column.
 */
export function encryptField(plaintext: string, aad: string): string {
  const key = Buffer.from(config().DATA_ENCRYPTION_KEY, 'base64');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['v1', iv.toString('base64url'), tag.toString('base64url'), ct.toString('base64url')].join('.');
}

export function decryptField(blob: string, aad: string): string {
  const parts = blob.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('Unsupported ciphertext format');
  const [, ivS, tagS, ctS] = parts as [string, string, string, string];
  const key = Buffer.from(config().DATA_ENCRYPTION_KEY, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivS, 'base64url'));
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(Buffer.from(tagS, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ctS, 'base64url')), decipher.final()]).toString('utf8');
}

/** HMAC-SHA256 signature (hex) used for webhooks and signed URLs. */
export function hmacHex(secretB64: string, payload: string | Buffer): string {
  return crypto.createHmac('sha256', Buffer.from(secretB64, 'base64')).update(payload).digest('hex');
}

export function sha256Hex(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}
