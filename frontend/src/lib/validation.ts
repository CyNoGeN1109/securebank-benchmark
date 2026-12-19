/**
 * Client-side validation. This is a UX convenience only: the server re-validates everything
 * with strict zod schemas. Rules here are kept equal to or stricter than the server's.
 */

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v);
}

export function isEmail(v: string): boolean {
  if (v.length > 254) return false;
  return /^[^\s@<>()[\]\\,;:"]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(v);
}

export interface PasswordCheck {
  ok: boolean;
  score: 0 | 1 | 2 | 3 | 4;
  problems: string[];
}

const COMMON_PASSWORDS = new Set([
  'password', 'password1', 'password123', '123456789012', 'qwertyuiop12', 'letmein12345',
  'iloveyou1234', 'welcome12345', 'administrator', 'securebank123', 'passw0rd1234', 'changeme1234',
]);

/** Password policy: 12..128 chars, not common, not containing the email local part, 3 of 4 classes. */
export function checkPassword(pw: string, ctx: { email?: string; fullName?: string } = {}): PasswordCheck {
  const problems: string[] = [];
  if (pw.length < 12) problems.push('Use at least 12 characters');
  if (pw.length > 128) problems.push('Use at most 128 characters');
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(pw)).length;
  if (classes < 3) problems.push('Mix at least three of: lowercase, uppercase, digits, symbols');
  if (COMMON_PASSWORDS.has(pw.toLowerCase())) problems.push('This password is too common');
  const local = ctx.email?.split('@')[0]?.toLowerCase();
  if (local && local.length >= 4 && pw.toLowerCase().includes(local)) problems.push('Do not include your email address');
  for (const part of (ctx.fullName ?? '').toLowerCase().split(/\s+/)) {
    if (part.length >= 4 && pw.toLowerCase().includes(part)) {
      problems.push('Do not include your name');
      break;
    }
  }
  if (/(.)\1{3,}/.test(pw)) problems.push('Avoid repeating the same character');
  let score = 0;
  if (pw.length >= 12) score++;
  if (pw.length >= 16) score++;
  if (classes >= 3) score++;
  if (classes === 4 && pw.length >= 14) score++;
  if (problems.length > 0) score = Math.min(score, 1);
  return { ok: problems.length === 0, score: score as PasswordCheck['score'], problems };
}

export function isTotpCode(v: string): boolean {
  return /^\d{6}$/.test(v);
}

/** Recovery codes look like XXXX-XXXX-XX (alphanumeric, dashes allowed). */
export function isRecoveryCode(v: string): boolean {
  return /^[A-Za-z0-9-]{8,24}$/.test(v);
}

/** ABA routing number checksum (3-7-1 weighting). */
export function isRoutingNumber(v: string): boolean {
  if (!/^\d{9}$/.test(v)) return false;
  const d = v.split('').map(Number);
  const sum =
    3 * (d[0]! + d[3]! + d[6]!) + 7 * (d[1]! + d[4]! + d[7]!) + 1 * (d[2]! + d[5]! + d[8]!);
  return sum % 10 === 0;
}

/** External (ACH) account numbers: 4-17 digits (server: externalAccountNumberSchema). */
export function isAccountNumber(v: string): boolean {
  return /^\d{4,17}$/.test(v);
}

/** SecureBank's own account numbers are exactly 12 digits (server: internalAccountNumberSchema). */
export function isInternalAccountNumber(v: string): boolean {
  return /^\d{12}$/.test(v);
}

export function isPhone(v: string): boolean {
  return /^\+?[1-9]\d{6,14}$/.test(v.replace(/[\s().-]/g, ''));
}

export function normalizePhone(v: string): string {
  return v.replace(/[\s().-]/g, '');
}

/** Card PIN: 4 digits, not all identical, not a simple sequence. */
/** Card PIN: 4-6 digits (server: setPinBody), plus client-side weak-PIN guidance. */
export function checkPin(pin: string): string | null {
  if (!/^\d{4,6}$/.test(pin)) return 'PIN must be 4 to 6 digits';
  if (/^(\d)\1+$/.test(pin)) return 'PIN cannot be all identical digits';
  if ('01234567890'.includes(pin) || '98765432109'.includes(pin)) return 'PIN cannot be a sequence';
  if (['1234', '0000', '1111', '1212', '7777', '1004', '2000', '4444', '2222', '6969', '123123', '121212', '112233'].includes(pin))
    return 'PIN is too easy to guess';
  return null;
}

export function isIsoDate(v: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
}

export function ageFromIsoDate(v: string, now = new Date()): number {
  const d = new Date(`${v}T00:00:00Z`);
  let age = now.getUTCFullYear() - d.getUTCFullYear();
  const m = now.getUTCMonth() - d.getUTCMonth();
  if (m < 0 || (m === 0 && now.getUTCDate() < d.getUTCDate())) age--;
  return age;
}

/** Strip control characters and clamp length for free-text fields. */
export function cleanText(v: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  return v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, max);
}

/** Single-line variant used for names, nicknames, memos. */
export function cleanLine(v: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  return v.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').replace(/\s{2,}/g, ' ').slice(0, max);
}

export type FieldErrors<K extends string> = Partial<Record<K, string>>;

export function hasErrors<K extends string>(e: FieldErrors<K>): boolean {
  return Object.values(e).some(Boolean);
}
