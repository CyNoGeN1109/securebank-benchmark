/**
 * Route guards and rate-limit middleware specific to the auth module.
 *
 * The core guards (`requireAuth`, `requireStepUp`) cover fully authenticated routes. This module
 * additionally needs:
 *  - {@link requireSession}: any resolved session, including one awaiting MFA (used by logout so
 *    a user can abandon a half-finished login).
 *  - {@link requirePendingMfa}: a session that has passed the password step but not MFA. This is
 *    the ONLY guard under which a non-MFA-verified session can reach a handler, and it is mounted
 *    on exactly one route (POST /api/auth/mfa/verify).
 *
 * @module auth/guards
 */
import type { NextFunction, Request, Response } from 'express';
import { AppError, unauthorized } from '../../core/errors.js';
import { enforce, rateLimit } from '../../core/rateLimit.js';
import { ErrorCode } from './constants.js';
import { emailBucket } from './tokens.js';

type Limit = readonly [number, number];

/** Requires any resolved session (MFA-verified or pending). */
export function requireSession(req: Request, _res: Response, next: NextFunction): void {
  if (!req.auth) return next(unauthorized());
  next();
}

/** Requires a session that is authenticated by password but still awaiting the second factor. */
export function requirePendingMfa(req: Request, _res: Response, next: NextFunction): void {
  if (!req.auth) return next(unauthorized());
  if (req.auth.mfaVerified) {
    return next(new AppError(409, ErrorCode.MfaNotPending, 'This session does not require verification'));
  }
  next();
}

/** Per client IP limiter. */
export function limitIp(name: string, [limit, windowSec]: Limit) {
  return rateLimit(`auth:${name}:ip`, limit, windowSec);
}

/** Per authenticated user limiter. Falls back to IP when unauthenticated (guards run first). */
export function limitUser(name: string, [limit, windowSec]: Limit) {
  return rateLimit(`auth:${name}:user`, limit, windowSec, (r) => r.auth?.userId ?? `ip:${r.ip ?? 'unknown'}`);
}

/** Per session limiter. */
export function limitSession(name: string, [limit, windowSec]: Limit) {
  return rateLimit(`auth:${name}:session`, limit, windowSec, (r) => r.auth?.sessionId ?? `ip:${r.ip ?? 'unknown'}`);
}

/**
 * Enforce a per-email-address limit. The bucket key is a keyed hash of the normalised address
 * so the rate_limits table never stores addresses, and the same limit applies whether or not an
 * account exists (no enumeration through 429s).
 */
export function enforceEmailLimit(name: string, email: string, [limit, windowSec]: Limit): Promise<void> {
  return enforce(`auth:${name}:email:${emailBucket(email)}`, limit, windowSec);
}
