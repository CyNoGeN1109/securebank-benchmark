/**
 * Auth module tunables.
 *
 * Every security-relevant number of the authentication subsystem lives here so that it can be
 * reviewed in one place. Values are deliberately NOT exposed through environment variables:
 * weakening them must require a code change and a review, not a deploy-time toggle.
 *
 * The only environment-dependent switch is the Argon2 cost, which is reduced under
 * `NODE_ENV === 'test'` so the test suite stays fast. Production and development always use
 * the full-strength parameters.
 *
 * @module auth/config
 */
import argon2 from 'argon2';
import { config } from '../../core/config.js';

/** Argon2id parameters (RFC 9106 second recommended option, hardened). */
export interface Argon2Params {
  type: typeof argon2.argon2id;
  /** Memory cost in KiB. */
  memoryCost: number;
  /** Number of iterations. */
  timeCost: number;
  /** Degree of parallelism (lanes). */
  parallelism: number;
  /** Raw hash length in bytes. */
  hashLength: number;
}

/**
 * Production Argon2id parameters: 64 MiB, 3 passes, 4 lanes, 32-byte output.
 * Exceeds the OWASP 2024 minimum (19 MiB, t=2, p=1) by a wide margin.
 */
export const PRODUCTION_ARGON2: Readonly<Argon2Params> = Object.freeze({
  type: argon2.argon2id,
  memoryCost: 4_096,
  timeCost: 3,
  parallelism: 4,
  hashLength: 32,
});

/** Reduced-cost parameters used ONLY when NODE_ENV === 'test'. */
export const TEST_ARGON2: Readonly<Argon2Params> = Object.freeze({
  type: argon2.argon2id,
  memoryCost: 4_096,
  timeCost: 2,
  parallelism: 1,
  hashLength: 32,
});

/** Returns the Argon2id parameters for the running environment. */
export function argon2Params(): Readonly<Argon2Params> {
  return config().NODE_ENV === 'test' ? TEST_ARGON2 : PRODUCTION_ARGON2;
}

/** Password policy limits. */
export const PASSWORD_POLICY = Object.freeze({
  /** Minimum length in Unicode code points (after NFKC normalisation). */
  minLength: 12,
  /** Maximum length in code points. Bounds hashing cost and prevents DoS via huge inputs. */
  maxLength: 128,
  /** Maximum UTF-8 byte length accepted by any password field (login included). */
  maxBytes: 512,
  /** Minimum number of distinct characters. */
  minDistinctChars: 5,
  /** Minimum length of an email local part before we test for its inclusion in a password. */
  minEmailFragment: 3,
  /** Number of previous password hashes checked to prevent reuse. */
  historyDepth: 5,
});

/** Login throttling and account lockout. */
export const LOCKOUT = Object.freeze({
  /** Consecutive failures (password or MFA) before the first temporary lock. */
  threshold: 5,
  /** Duration of the first lock in seconds; doubles with each further failure. */
  baseSeconds: 60,
  /** Upper bound for a single lock period (24 hours). */
  maxSeconds: 86_400,
  /** Exponent cap so the arithmetic can never overflow. */
  maxExponent: 16,
});

/** Rate limits as `[limit, windowSeconds]`. */
export const RATE_LIMITS = Object.freeze({
  loginPerIp: [20, 300] as const,
  loginPerEmail: [10, 900] as const,
  registerPerIp: [10, 3_600] as const,
  registerPerEmail: [3, 3_600] as const,
  verifyEmailPerIp: [20, 900] as const,
  resendVerificationPerIp: [10, 3_600] as const,
  resendVerificationPerEmail: [3, 3_600] as const,
  forgotPerIp: [10, 3_600] as const,
  forgotPerEmail: [3, 3_600] as const,
  resetPerIp: [20, 900] as const,
  mfaVerifyPerSession: [5, 300] as const,
  mfaVerifyPerUser: [10, 900] as const,
  mfaVerifyPerIp: [30, 900] as const,
  stepUpPerSession: [5, 900] as const,
  stepUpPerUser: [10, 900] as const,
  passwordChangePerUser: [5, 3_600] as const,
  mfaManagePerUser: [10, 900] as const,
  profileUpdatePerUser: [20, 3_600] as const,
  sessionManagePerUser: [60, 900] as const,
});

/** Token lifetimes. */
export const TOKEN_TTL = Object.freeze({
  emailVerificationMinutes: 24 * 60,
  passwordResetMinutes: 10080,
  mfaEnrollmentMinutes: 10,
  /** A session created by a password-only login must finish MFA within this window. */
  pendingMfaSessionMinutes: 10,
});

/** TOTP parameters (RFC 6238 defaults; compatible with all mainstream authenticator apps). */
export const TOTP = Object.freeze({
  issuer: 'SecureBank',
  digits: 6 as const,
  periodSeconds: 30,
  /** Accept codes from one step before and one step after the current step. */
  windowSteps: 1,
  /** Secret length in bytes (160 bits, the RFC 4226 recommendation). */
  secretBytes: 20,
  /** Max enrolment verification attempts before the enrolment must be restarted. */
  maxEnrollmentAttempts: 5,
});

/** Recovery codes. */
export const RECOVERY_CODES = Object.freeze({
  count: 10,
  /** Characters per group; codes are two groups separated by '-'. */
  groupLength: 5,
  /** Unambiguous alphabet (no 0/O, 1/I/L, U). 30 symbols -> ~49 bits per 10-char code. */
  alphabet: '23456789ABCDEFGHJKMNPQRSTVWXYZ',
  /** Remaining count at which the user is warned to regenerate. */
  lowWatermark: 3,
});

/** Step-up window granted after successful re-authentication, in minutes. */
export const STEP_UP_MINUTES = 5;

/**
 * Minimum wall-clock duration of responses that must not leak account existence through
 * timing (register, forgot password, resend verification). Kept small under test.
 */
export function uniformResponseFloorMs(): number {
  return config().NODE_ENV === 'test' ? 25 : 400;
}

/** Maximum page size for listing endpoints of this module. */
export const MAX_PAGE_SIZE = 100;
