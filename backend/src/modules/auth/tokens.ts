/**
 * Opaque one-time tokens (email verification, password reset).
 *
 * Tokens are 256-bit CSPRNG values encoded base64url (43 characters). Only the keyed hash
 * (HMAC-SHA256 with the server pepper) is persisted, so a database read does not yield usable
 * tokens. Lookups are by hash, which is an equality match on a unique index; no comparison of
 * secret material happens in application code.
 *
 * Each token kind uses a distinct hash domain prefix, so a value issued for one purpose can
 * never be redeemed for another even if the tables were merged.
 *
 * @module auth/tokens
 */
import { hashToken, randomToken, sha256Hex } from '../../core/crypto.js';

/** Purposes for which one-time tokens are issued. */
export type TokenPurpose = 'email_verification' | 'password_reset';

/** Raw token length in bytes before encoding. */
export const TOKEN_BYTES = 32;

/** Exact length of an encoded token: base64url of 32 bytes without padding. */
export const TOKEN_LENGTH = 43;

/** Pattern every token submitted by a client must match before any database lookup. */
export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** A freshly issued token: the raw value (for delivery) and its storage hash. */
export interface IssuedToken {
  raw: string;
  hash: string;
  expiresAt: Date;
}

/** Hash a raw token for storage or lookup under the given purpose's domain. */
export function hashPurposeToken(purpose: TokenPurpose, raw: string): string {
  return hashToken(`${purpose}:${raw}`);
}

/** Issue a new token for `purpose` that expires `ttlMinutes` from now. */
export function issueToken(purpose: TokenPurpose, ttlMinutes: number, now: Date = new Date()): IssuedToken {
  const raw = randomToken(TOKEN_BYTES);
  return {
    raw,
    hash: hashPurposeToken(purpose, raw),
    expiresAt: new Date(now.getTime() + ttlMinutes * 60_000),
  };
}

/** Cheap syntactic check performed before touching the database. */
export function isWellFormedToken(raw: unknown): raw is string {
  return typeof raw === 'string' && TOKEN_RE.test(raw);
}

/**
 * Fingerprint of a password hash used to bind verification tokens to the password that was in
 * force when they were issued. A SHA-256 of an Argon2 hash reveals nothing useful.
 */
export function passwordFingerprint(passwordHash: string): string {
  return sha256Hex(`pwfp:${passwordHash}`);
}

/**
 * Keyed, non-reversible bucket identifier for an email address. Used for per-address rate
 * limits and audit metadata so that raw addresses of unknown users never reach those tables.
 */
export function emailBucket(email: string): string {
  return hashToken(`email-bucket:${email.trim().toLowerCase()}`).slice(0, 32);
}
