/**
 * Text normalisation for free-form customer input (payee names, nicknames, memos).
 *
 * Goals:
 *   - Canonical Unicode (NFC) so visually identical strings compare equal.
 *   - No control characters, bidi overrides or zero-width characters that could be used to
 *     spoof names in statements, notifications or the admin console.
 *   - Collapsed internal whitespace and trimmed ends.
 *
 * These functions are used inside zod transforms, so they never throw; they return null
 * for input that becomes empty after cleaning and the schema decides what to do.
 */

// C0/C1 controls, DEL, bidi embeddings/overrides/isolates, zero-width chars, BOM, line/para separators.
const FORBIDDEN_CHARS = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2028\u2029\u2060-\u206F\uFEFF]/u;

/** True if the string contains characters we never accept in free text. */
export function hasForbiddenChars(s: string): boolean {
  return FORBIDDEN_CHARS.test(s);
}

/** NFC-normalise, trim and collapse runs of whitespace to a single space. */
export function cleanText(s: string): string {
  return s.normalize('NFC').replace(/\s+/gu, ' ').trim();
}

/**
 * Payee and nickname character policy: letters and marks from any script, digits, spaces
 * and a small set of punctuation used in legal names.
 */
const NAME_PATTERN = /^[\p{L}\p{M}\p{N} .,'&()\/-]+$/u;

export function isAcceptableName(s: string): boolean {
  return NAME_PATTERN.test(s) && /[\p{L}\p{N}]/u.test(s);
}

/**
 * Memo character policy: printable text, but no angle brackets or backticks so memos are
 * inert even if a downstream consumer (email template, CSV export) forgets to escape them.
 */
const MEMO_PATTERN = /^[^<>`]*$/u;

export function isAcceptableMemo(s: string): boolean {
  return MEMO_PATTERN.test(s);
}

/**
 * Neutralise spreadsheet formula injection for values that may end up in CSV statements:
 * a leading =, +, -, @ is prefixed with an apostrophe.
 */
export function csvSafe(s: string): string {
  return /^[=+\-@]/.test(s) ? `'${s}` : s;
}

/**
 * Display name for a counterparty shown to the other party: first name plus last initial.
 * Avoids disclosing a P2P recipient's full legal name to anyone who knows their email.
 */
export function maskPersonName(fullName: string | null | undefined): string {
  if (!fullName) return 'SecureBank customer';
  const parts = cleanText(fullName).split(' ').filter(Boolean);
  if (parts.length === 0) return 'SecureBank customer';
  const first = parts[0]!;
  const firstShown = first.length > 20 ? first.slice(0, 20) : first;
  if (parts.length === 1) return firstShown;
  const last = parts[parts.length - 1]!;
  return `${firstShown} ${Array.from(last)[0] ?? ''}.`;
}
