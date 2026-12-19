/**
 * TOTP (RFC 6238) and recovery code primitives.
 *
 * - Secrets are 160-bit, base32 encoded, generated with a CSPRNG and only ever stored encrypted
 *   (AES-256-GCM via core/crypto.encryptField) with an AAD that binds the ciphertext to the
 *   owning user and column: `users.totp:<userId>` for active secrets and
 *   `auth_mfa_enrollments.secret:<userId>` for pending enrolments. A ciphertext copied to
 *   another row therefore fails to decrypt.
 * - Verification accepts codes from the current step and +/- one step of clock drift, and
 *   rejects any step less than or equal to the last accepted step (replay protection). The
 *   caller must persist the accepted step atomically (see repo.claimTotpStep).
 * - Recovery codes are 10 symbols from an unambiguous 30-character alphabet, formatted
 *   XXXXX-XXXXX, stored as keyed hashes (core/crypto.hashToken).
 *
 * @module auth/totp
 */
import crypto from 'node:crypto';
import { generateSecret, generateURI, generateSync, verifySync } from 'otplib';
import { decryptField, encryptField, hashToken } from '../../core/crypto.js';
import { RECOVERY_CODES, TOTP } from './config.js';

/** AAD for the active TOTP secret stored in users.totp_secret_enc. */
export const userTotpAad = (userId: string): string => `users.totp:${userId}`;

/** AAD for a pending enrolment secret stored in auth_mfa_enrollments.secret_enc. */
export const enrollmentAad = (userId: string): string => `auth_mfa_enrollments.secret:${userId}`;

/** Generate a fresh base32 TOTP secret. */
export function newTotpSecret(): string {
  return generateSecret({ length: TOTP.secretBytes });
}

/** Build the otpauth:// provisioning URI shown as a QR code by the client. */
export function provisioningUri(secret: string, accountLabel: string): string {
  return generateURI({
    issuer: TOTP.issuer,
    label: accountLabel,
    secret,
    digits: TOTP.digits,
    period: TOTP.periodSeconds,
    algorithm: 'sha1',
  });
}

/** Encrypt an active secret for storage on the users row. */
export function sealUserSecret(userId: string, secret: string): string {
  return encryptField(secret, userTotpAad(userId));
}

/** Decrypt an active secret from the users row. Throws if tampered or moved. */
export function openUserSecret(userId: string, blob: string): string {
  return decryptField(blob, userTotpAad(userId));
}

/** Encrypt a pending enrolment secret. */
export function sealEnrollmentSecret(userId: string, secret: string): string {
  return encryptField(secret, enrollmentAad(userId));
}

/** Decrypt a pending enrolment secret. */
export function openEnrollmentSecret(userId: string, blob: string): string {
  return decryptField(blob, enrollmentAad(userId));
}

/** Current TOTP time step for a given instant. */
export function currentStep(nowMs: number = Date.now()): number {
  return Math.floor(nowMs / 1000 / TOTP.periodSeconds);
}

/** Strict shape of a TOTP code as typed by a user (spaces are stripped by the schema). */
export const TOTP_CODE_RE = /^\d{6}$/;

/** Result of a successful TOTP check. */
export interface TotpMatch {
  /** The RFC 6238 time step the code belongs to. Must be persisted as totp_last_step. */
  step: number;
}

/**
 * Verify a 6-digit TOTP code against a secret with a +/- 1 step window.
 *
 * @param secret     base32 secret (decrypted)
 * @param code       user supplied code, already validated as 6 digits
 * @param lastStep   last accepted step for this user, or null if none. Codes for steps
 *                   `<= lastStep` are rejected (replay protection).
 * @returns the matched step, or null when invalid or replayed.
 */
export function verifyTotp(secret: string, code: string, lastStep: number | null, nowMs: number = Date.now()): TotpMatch | null {
  if (!TOTP_CODE_RE.test(code)) return null;
  try {
    const result = verifySync({
      secret,
      token: code,
      digits: TOTP.digits,
      period: TOTP.periodSeconds,
      algorithm: 'sha1',
      epoch: Math.floor(nowMs / 1000),
      epochTolerance: TOTP.periodSeconds * TOTP.windowSteps,
      ...(lastStep != null ? { afterTimeStep: lastStep } : {}),
    });
    if (!result.valid) return null;
    const step = 'timeStep' in result && typeof result.timeStep === 'number' ? result.timeStep : null;
    if (step == null) return null;
    // Defence in depth: never trust the library alone for the replay and window checks.
    if (lastStep != null && step <= lastStep) return null;
    if (Math.abs(step - currentStep(nowMs)) > TOTP.windowSteps) return null;
    return { step };
  } catch {
    return null;
  }
}

/**
 * Generate the code for a given instant. Used by tests and by nothing in the request path.
 */
export function totpCodeAt(secret: string, nowMs: number = Date.now()): string {
  return generateSync({
    secret,
    digits: TOTP.digits,
    period: TOTP.periodSeconds,
    algorithm: 'sha1',
    epoch: Math.floor(nowMs / 1000),
  });
}

/** Shape of a recovery code after normalisation: XXXXX-XXXXX from the recovery alphabet. */
export const RECOVERY_CODE_RE = new RegExp(
  `^[${RECOVERY_CODES.alphabet}]{${RECOVERY_CODES.groupLength}}-[${RECOVERY_CODES.alphabet}]{${RECOVERY_CODES.groupLength}}$`,
);

/** Draw one symbol uniformly from the recovery alphabet (rejection sampling, no modulo bias). */
function randomSymbol(): string {
  const alphabet = RECOVERY_CODES.alphabet;
  const limit = 256 - (256 % alphabet.length);
  for (;;) {
    const b = crypto.randomBytes(1)[0]!;
    if (b < limit) return alphabet[b % alphabet.length]!;
  }
}

/** Generate one recovery code, e.g. "7KQ2M-X9HRT". */
export function newRecoveryCode(): string {
  let a = '';
  let b = '';
  for (let i = 0; i < RECOVERY_CODES.groupLength; i++) a += randomSymbol();
  for (let i = 0; i < RECOVERY_CODES.groupLength; i++) b += randomSymbol();
  return `${a}-${b}`;
}

/** Generate a full batch of distinct recovery codes. */
export function newRecoveryCodeBatch(count: number = RECOVERY_CODES.count): string[] {
  const set = new Set<string>();
  while (set.size < count) set.add(newRecoveryCode());
  return [...set];
}

/**
 * Normalise user input into canonical recovery-code form: upper case, whitespace removed, the
 * dash re-inserted if omitted. Returns null if the input cannot be a recovery code.
 */
export function normalizeRecoveryCode(input: string): string | null {
  const compact = input.toUpperCase().replace(/[\s-]/g, '');
  if (compact.length !== RECOVERY_CODES.groupLength * 2) return null;
  const formatted = `${compact.slice(0, RECOVERY_CODES.groupLength)}-${compact.slice(RECOVERY_CODES.groupLength)}`;
  return RECOVERY_CODE_RE.test(formatted) ? formatted : null;
}

/** Keyed hash of a (normalised) recovery code for storage and lookup. */
export function hashRecoveryCode(normalized: string): string {
  return hashToken(`recovery:${normalized}`);
}

/** Classification of a second-factor input. */
export type SecondFactorInput =
  | { kind: 'totp'; code: string }
  | { kind: 'recovery'; code: string }
  | { kind: 'invalid' };

/** Decide whether user input is a TOTP code or a recovery code. */
export function classifySecondFactor(input: string): SecondFactorInput {
  const trimmed = input.replace(/\s/g, '');
  if (TOTP_CODE_RE.test(trimmed)) return { kind: 'totp', code: trimmed };
  const rc = normalizeRecoveryCode(trimmed);
  if (rc) return { kind: 'recovery', code: rc };
  return { kind: 'invalid' };
}
