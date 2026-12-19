import type { NextFunction, Request, Response } from 'express';
import { badRequest } from '../../core/errors.js';
import { ACCESS_REASON_HEADER, ACCESS_REASON_MAX, ACCESS_REASON_MIN } from './constants.js';

/**
 * Every staff request must carry a human-readable business justification in the
 * `X-Access-Reason` header (e.g. "Ticket SUP-1234: customer reports card fraud").
 * The reason is recorded in the audit log next to every read of customer data and every
 * mutation, which is what makes back-office access reviewable after the fact.
 *
 * Validation:
 *  - required on every admin route (reads included);
 *  - raw header capped before any processing to bound work on hostile input;
 *  - control, format and line/paragraph separator characters are rejected outright (they would
 *    enable log forging or visually hide text in review tooling);
 *  - internal whitespace is collapsed; the normalised value must be within
 *    [ACCESS_REASON_MIN, ACCESS_REASON_MAX] characters and contain at least 3 letters.
 */

const reasons = new WeakMap<Request, string>();

// Cc = control, Cf = format (bidi overrides, zero-width chars), Zl/Zp = line/paragraph separators.
const FORBIDDEN_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const LETTER = /\p{L}/gu;
const RAW_MAX = ACCESS_REASON_MAX * 4;

/** Normalises and validates a candidate reason. Returns the normalised value or throws 400. */
export function normalizeAccessReason(raw: string | undefined): string {
  if (raw === undefined || raw.length === 0) {
    throw badRequest(`The ${ACCESS_REASON_HEADER} header is required for staff access`);
  }
  if (raw.length > RAW_MAX) throw badRequest('Access reason is too long');
  if (FORBIDDEN_CHARS.test(raw)) throw badRequest('Access reason contains forbidden characters');
  const normalized = raw.trim().replace(/\s+/gu, ' ');
  if (normalized.length < ACCESS_REASON_MIN || normalized.length > ACCESS_REASON_MAX) {
    throw badRequest(`Access reason must be between ${ACCESS_REASON_MIN} and ${ACCESS_REASON_MAX} characters`);
  }
  if ((normalized.match(LETTER) ?? []).length < 3) throw badRequest('Access reason must be descriptive');
  return normalized;
}

/** Middleware: validates the header and stores the normalised reason for the request. */
export function requireAccessReason(req: Request, _res: Response, next: NextFunction): void {
  try {
    reasons.set(req, normalizeAccessReason(req.get(ACCESS_REASON_HEADER)));
    next();
  } catch (e) {
    next(e);
  }
}

/** The validated access reason of the request, or throws if the middleware did not run. */
export function accessReasonOf(req: Request): string {
  const r = reasons.get(req);
  if (r === undefined) throw badRequest(`The ${ACCESS_REASON_HEADER} header is required for staff access`);
  return r;
}

/** The validated access reason if present (used by best-effort denial auditing). */
export function maybeAccessReasonOf(req: Request): string | null {
  return reasons.get(req) ?? null;
}
