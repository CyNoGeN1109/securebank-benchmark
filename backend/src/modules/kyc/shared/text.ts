import { z } from 'zod';

/**
 * Characters that must never appear in free text we persist: C0 controls (except TAB/LF/CR in
 * multi-line text), DEL, C1 controls, bidirectional overrides/isolates (Trojan-Source style
 * spoofing in staff consoles), zero-width joiners used for homoglyph tricks, and the BOM.
 */
const FORBIDDEN_MULTILINE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/u;
const FORBIDDEN_SINGLELINE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u2069\uFEFF]/u;

/** Normalize to NFC and trim; CRLF is folded to LF so length checks are stable. */
export function normalizeText(input: string): string {
  return input.normalize('NFC').replace(/\r\n?/g, '\n').trim();
}

export function hasForbiddenChars(value: string, multiline: boolean): boolean {
  return (multiline ? FORBIDDEN_MULTILINE : FORBIDDEN_SINGLELINE).test(value);
}

/**
 * Single-line text field: bounded raw length (to cap normalization cost), NFC-normalized,
 * trimmed, length-checked again after normalization and free of control characters.
 */
export function singleLineText(min: number, max: number) {
  return z
    .string()
    .max(max * 4)
    .transform(normalizeText)
    .pipe(
      z
        .string()
        .min(min, `Must be at least ${min} characters`)
        .max(max, `Must be at most ${max} characters`)
        .refine((v) => !hasForbiddenChars(v, false), 'Contains forbidden characters'),
    );
}

/** Multi-line free text (ticket messages). Same rules but TAB and LF are permitted. */
export function multiLineText(min: number, max: number) {
  return z
    .string()
    .max(max * 4)
    .transform(normalizeText)
    .pipe(
      z
        .string()
        .min(min, `Must be at least ${min} characters`)
        .max(max, `Must be at most ${max} characters`)
        .refine((v) => !hasForbiddenChars(v, true), 'Contains forbidden characters')
        .refine((v) => !/\n{6,}/.test(v), 'Too many consecutive blank lines'),
    );
}
