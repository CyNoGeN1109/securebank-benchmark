/**
 * Password hashing and password policy.
 *
 * Hashing: Argon2id with the parameters from {@link argon2Params}. Inputs are normalised to
 * Unicode NFKC before hashing and verification so that visually identical passwords typed on
 * different platforms (composed vs decomposed accents, full-width digits) hash identically.
 *
 * Policy (NIST SP 800-63B section 5.1.1.2 aligned):
 *  - at least 12 and at most 128 code points, at most 512 UTF-8 bytes;
 *  - not in, and not a trivially decorated variant of, the common/breached password list;
 *  - must not contain the account's email address or its local part, nor a name token;
 *  - must not be a keyboard/numeric sequence or a short repeated unit;
 *  - no control characters;
 *  - must not equal one of the last N passwords (checked by the service layer via history).
 *
 * Composition rules (forced symbols, digits...) are deliberately NOT imposed, per NIST guidance.
 *
 * @module auth/password
 */
import argon2 from 'argon2';
import { randomToken } from '../../core/crypto.js';
import { argon2Params, PASSWORD_POLICY } from './config.js';
import { COMMON_PASSWORDS } from './commonPasswords.js';

/** Identity hints used to reject passwords derived from the user's own data. */
export interface PasswordContext {
  email?: string | null;
  fullName?: string | null;
}

/** A single reason a candidate password was rejected. Codes are stable and shown to clients. */
export interface PolicyViolation {
  code:
    | 'too_short'
    | 'too_long'
    | 'control_characters'
    | 'too_few_distinct_characters'
    | 'common_password'
    | 'contains_email'
    | 'contains_name'
    | 'sequential'
    | 'repeated_pattern';
  message: string;
}

/** Result of evaluating a candidate password against the policy. */
export interface PolicyResult {
  ok: boolean;
  violations: PolicyViolation[];
}

/** Normalise a password exactly as it is hashed. Exported for tests. */
export function normalizePassword(password: string): string {
  return password.normalize('NFKC');
}

/** Number of Unicode code points in a string (not UTF-16 units). */
function codePointLength(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/** Byte length of the UTF-8 encoding. */
export function utf8Length(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;

/** Common "leet speak" substitutions reversed when computing the stem of a candidate. */
const LEET_MAP: Readonly<Record<string, string>> = Object.freeze({
  '@': 'a',
  '4': 'a',
  '8': 'b',
  '(': 'c',
  '3': 'e',
  '6': 'g',
  '9': 'g',
  '1': 'i',
  '!': 'i',
  '|': 'l',
  '0': 'o',
  '$': 's',
  '5': 's',
  '7': 't',
  '+': 't',
  '2': 'z',
});

function unleet(s: string): string {
  let out = '';
  for (const ch of s) out += Object.prototype.hasOwnProperty.call(LEET_MAP, ch) ? LEET_MAP[ch] : ch;
  return out;
}

/**
 * Produce the set of normalised variants of a candidate that are checked against the deny list.
 * Covers case changes, stripped decorations (leading/trailing digits and symbols such as
 * "Password2025!"), removed separators and leet substitutions.
 */
export function denyListVariants(password: string): Set<string> {
  const lower = password.toLowerCase();
  const variants = new Set<string>();
  const add = (v: string) => {
    if (v.length > 0) variants.add(v);
  };
  add(lower);
  const alnum = lower.replace(/[^\p{L}\p{N}]/gu, '');
  add(alnum);
  const trimmedDecor = lower.replace(/^[^\p{L}]+/u, '').replace(/[^\p{L}]+$/u, '');
  add(trimmedDecor);
  const trailingStripped = lower.replace(/[\d\W_]+$/u, '');
  add(trailingStripped);
  const leadingStripped = lower.replace(/^[\d\W_]+/u, '');
  add(leadingStripped);
  const de = unleet(lower);
  add(de);
  add(de.replace(/[^\p{L}\p{N}]/gu, ''));
  add(unleet(trailingStripped));
  add(unleet(lower.replace(/[\d\W_]{1,6}$/u, '')).replace(/[^\p{L}\p{N}]/gu, ''));
  return variants;
}

const SEQUENCES = [
  'abcdefghijklmnopqrstuvwxyz',
  '01234567890',
  'qwertyuiopasdfghjklzxcvbnm',
  'qwertzuiopasdfghjklyxcvbnm',
  'azertyuiopqsdfghjklmwxcvbn',
  '1qaz2wsx3edc4rfv5tgb6yhn7ujm8ik9ol0p',
];

/** True if the whole string is a run of an ascending or descending well-known sequence. */
export function isSequential(password: string): boolean {
  const lower = password.toLowerCase();
  if (lower.length < 4) return false;
  for (const seq of SEQUENCES) {
    if (seq.includes(lower)) return true;
    if ([...seq].reverse().join('').includes(lower)) return true;
  }
  // Monotonic code point runs such as "13579bdf" (constant step) are also trivially guessable.
  const cps = [...lower].map((c) => c.codePointAt(0) ?? 0);
  const step = (cps[1] ?? 0) - (cps[0] ?? 0);
  if (step !== 0 && Math.abs(step) <= 2) {
    let monotonic = true;
    for (let i = 2; i < cps.length; i++) {
      if ((cps[i] ?? 0) - (cps[i - 1] ?? 0) !== step) {
        monotonic = false;
        break;
      }
    }
    if (monotonic) return true;
  }
  return false;
}

/** True if the string is a short unit repeated (e.g. "abcabcabcabc", "aaaaaaaaaaaa"). */
export function isRepeatedPattern(password: string): boolean {
  const chars = [...password.toLowerCase()];
  const n = chars.length;
  for (let unit = 1; unit <= Math.floor(n / 2) && unit <= 6; unit++) {
    if (n % unit !== 0) continue;
    let repeated = true;
    for (let i = unit; i < n; i++) {
      if (chars[i] !== chars[i % unit]) {
        repeated = false;
        break;
      }
    }
    if (repeated) return true;
  }
  return false;
}

/** Extract the identity fragments a password must not contain. */
function identityFragments(ctx: PasswordContext): { email: string[]; name: string[] } {
  const email: string[] = [];
  const name: string[] = [];
  if (ctx.email) {
    const e = ctx.email.trim().toLowerCase();
    email.push(e);
    const at = e.lastIndexOf('@');
    const local = at > 0 ? e.slice(0, at) : e;
    if (local.length >= PASSWORD_POLICY.minEmailFragment) email.push(local);
    // Local parts like "jane.doe+bank" also yield "jane" and "doe".
    for (const piece of local.split(/[._+\-]+/)) {
      if (piece.length >= 4) email.push(piece);
    }
  }
  if (ctx.fullName) {
    for (const piece of ctx.fullName.toLowerCase().normalize('NFKC').split(/[\s'.,\-]+/u)) {
      if (codePointLength(piece) >= 4) name.push(piece);
    }
  }
  return { email, name };
}

/**
 * Evaluate a candidate password against the policy. Pure function, no I/O.
 * Reuse of previous passwords is checked separately by {@link matchesAnyHash}.
 */
export function evaluatePassword(rawPassword: string, ctx: PasswordContext = {}): PolicyResult {
  const violations: PolicyViolation[] = [];
  const password = normalizePassword(rawPassword);
  const length = codePointLength(password);

  if (length < PASSWORD_POLICY.minLength) {
    violations.push({ code: 'too_short', message: `Password must be at least ${PASSWORD_POLICY.minLength} characters` });
  }
  if (length > PASSWORD_POLICY.maxLength || utf8Length(password) > PASSWORD_POLICY.maxBytes) {
    violations.push({ code: 'too_long', message: `Password must be at most ${PASSWORD_POLICY.maxLength} characters` });
  }
  if (CONTROL_CHARS.test(password)) {
    violations.push({ code: 'control_characters', message: 'Password must not contain control characters' });
  }
  if (new Set(password.toLowerCase()).size < PASSWORD_POLICY.minDistinctChars) {
    violations.push({
      code: 'too_few_distinct_characters',
      message: `Password must contain at least ${PASSWORD_POLICY.minDistinctChars} different characters`,
    });
  }
  for (const v of denyListVariants(password)) {
    if (COMMON_PASSWORDS.has(v)) {
      violations.push({ code: 'common_password', message: 'Password is too common or has appeared in a data breach' });
      break;
    }
  }
  if (isSequential(password)) {
    violations.push({ code: 'sequential', message: 'Password must not be a keyboard or alphabet sequence' });
  }
  if (isRepeatedPattern(password)) {
    violations.push({ code: 'repeated_pattern', message: 'Password must not be a repeated pattern' });
  }

  const lower = password.toLowerCase();
  const lowerAlnum = lower.replace(/[^\p{L}\p{N}]/gu, '');
  const { email, name } = identityFragments(ctx);
  if (email.some((f) => lower.includes(f) || lowerAlnum.includes(f.replace(/[^\p{L}\p{N}]/gu, '')))) {
    violations.push({ code: 'contains_email', message: 'Password must not contain your email address' });
  }
  if (name.some((f) => lower.includes(f))) {
    violations.push({ code: 'contains_name', message: 'Password must not contain your name' });
  }

  return { ok: violations.length === 0, violations };
}

/** Hash a password with Argon2id using the environment's parameters. */
export async function hashPassword(password: string): Promise<string> {
  const p = argon2Params();
  return argon2.hash(normalizePassword(password), {
    type: p.type,
    memoryCost: p.memoryCost,
    timeCost: p.timeCost,
    parallelism: p.parallelism,
    hashLength: p.hashLength,
  });
}

/**
 * Verify a password against an Argon2 hash. Never throws: malformed hashes, oversize inputs and
 * library errors all yield `false`.
 */
export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  if (typeof hash !== 'string' || !hash.startsWith('$argon2')) return false;
  if (typeof password !== 'string' || utf8Length(password) > PASSWORD_POLICY.maxBytes) return false;
  try {
    return await argon2.verify(hash, normalizePassword(password));
  } catch {
    return false;
  }
}

/** True if the stored hash should be upgraded to the current algorithm and parameters. */
export function needsRehash(hash: string): boolean {
  if (!hash.startsWith('$argon2id$')) return true;
  const p = argon2Params();
  try {
    return argon2.needsRehash(hash, { memoryCost: p.memoryCost, timeCost: p.timeCost, parallelism: p.parallelism });
  } catch {
    return true;
  }
}

let dummyHashPromise: Promise<string> | undefined;

/**
 * A hash of a random, never-disclosed value computed with the current parameters. Verifying
 * against it costs the same as verifying a real user's hash, which removes the timing
 * difference between "unknown email" and "wrong password".
 */
export function dummyHash(): Promise<string> {
  dummyHashPromise ??= hashPassword(randomToken(32)).catch((e: unknown) => {
    dummyHashPromise = undefined;
    throw e;
  });
  return dummyHashPromise;
}

/**
 * Burn the same CPU/memory as a real verification without any possibility of success.
 * Always resolves `false`.
 */
export async function verifyAgainstDummy(password: string): Promise<false> {
  const h = await dummyHash();
  await verifyPassword(h, password);
  return false;
}

/**
 * True if `password` matches any of the given hashes. Every hash is verified (no early exit)
 * so that the number of history entries does not leak through timing.
 */
export async function matchesAnyHash(hashes: readonly string[], password: string): Promise<boolean> {
  const results = await Promise.all(hashes.map((h) => verifyPassword(h, password)));
  return results.some(Boolean);
}
