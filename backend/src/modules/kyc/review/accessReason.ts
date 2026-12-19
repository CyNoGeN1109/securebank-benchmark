import type { Request } from 'express';
import { badRequest } from '../../../core/errors.js';

/**
 * Business justification for staff access to KYC evidence, carried in the `X-Access-Reason`
 * header (the same header and rules the back office uses). Opening a review case decrypts a
 * customer's identity data, so every such access must be justified and the justification is
 * written to the audit record of the access.
 */
export const ACCESS_REASON_HEADER = 'x-access-reason';
const MIN = 10;
const MAX = 256;
// Cc = control, Cf = format (bidi overrides, zero-width chars), Zl/Zp = line/paragraph separators.
const FORBIDDEN_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const LETTER = /\p{L}/gu;

/** Validate and normalise the access reason of a request; throws 400 when absent or invalid. */
export function accessReasonOf(req: Request): string {
  const raw = req.get(ACCESS_REASON_HEADER);
  if (raw === undefined || raw.length === 0) throw badRequest('The x-access-reason header is required for staff access');
  if (raw.length > MAX * 4) throw badRequest('Access reason is too long');
  if (FORBIDDEN_CHARS.test(raw)) throw badRequest('Access reason contains forbidden characters');
  const normalized = raw.trim().replace(/\s+/gu, ' ');
  if (normalized.length < MIN || normalized.length > MAX) {
    throw badRequest(`Access reason must be between ${MIN} and ${MAX} characters`);
  }
  if ((normalized.match(LETTER) ?? []).length < 3) throw badRequest('Access reason must be descriptive');
  return normalized;
}
