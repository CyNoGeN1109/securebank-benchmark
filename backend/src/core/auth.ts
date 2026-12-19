import type { NextFunction, Request, Response } from 'express';
import { forbidden, stepUpRequired, unauthorized } from './errors.js';
import { queryOne } from './db.js';
import { hashToken, safeEqual } from './crypto.js';
import { CSRF_HEADER, readSessionToken, resolveSession } from './session.js';

export type Role = 'customer' | 'support' | 'compliance' | 'admin';

export interface AuthContext {
  userId: string;
  sessionId: string;
  role: Role;
  mfaVerified: boolean;
  stepUpUntil: Date | null;
  csrfTokenHash: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Resolves the session cookie into req.auth. Does NOT reject anonymous requests;
 * use requireAuth for that. Role and status are re-read from the DB on every request
 * so that role changes, locks and closures take effect immediately.
 */
export async function loadSession(req: Request, _res: Response, next: NextFunction) {
  try {
    const token = readSessionToken(req);
    if (!token) return next();
    const s = await resolveSession(token);
    if (!s) return next();
    const user = await queryOne<{ role: Role; status: string }>('SELECT role, status FROM users WHERE id = $1', [
      s.user_id,
    ]);
    if (!user || user.status !== 'active') return next();
    req.auth = {
      userId: s.user_id,
      sessionId: s.id,
      role: user.role,
      mfaVerified: s.mfa_verified,
      stepUpUntil: s.step_up_until,
      csrfTokenHash: s.csrf_token_hash,
    };
    next();
  } catch (e) {
    next(e);
  }
}

/**
 * CSRF protection for authenticated, state-changing requests: the X-CSRF-Token header must
 * match the token issued for THIS session (stored hashed). Combined with SameSite=Strict cookies
 * and an Origin check in app.ts.
 */
export function csrfProtect(req: Request, _res: Response, next: NextFunction) {
  if (SAFE_METHODS.has(req.method) || !req.auth) return next();
  const header = req.get(CSRF_HEADER);
  if (!header || header.length > 128 || !safeEqual(hashToken(header), req.auth.csrfTokenHash)) {
    return next(forbidden('Invalid CSRF token'));
  }
  next();
}

/** Requires a fully authenticated session (password + MFA where enabled). */
export function requireAuth(req: Request, _res: Response, next: NextFunction) {
  if (!req.auth) return next(unauthorized());
  if (!req.auth.mfaVerified) return next(unauthorized('MFA verification required'));
  next();
}

export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.auth) return next(unauthorized());
    if (!req.auth.mfaVerified) return next(unauthorized('MFA verification required'));
    if (!roles.includes(req.auth.role)) return next(forbidden());
    next();
  };
}

/** Requires a recent re-authentication (password or TOTP) for high-risk operations. */
export function requireStepUp(req: Request, _res: Response, next: NextFunction) {
  // Self-contained: never rely on a preceding requireAuth in the route chain.
  if (!req.auth) return next(unauthorized());
  if (!req.auth.mfaVerified) return next(unauthorized('MFA verification required'));
  const until = req.auth?.stepUpUntil;
  if (until && new Date(until).getTime() < Date.now()) return next(stepUpRequired());
  next();
}

/** Narrowing helper for handlers mounted behind requireAuth. */
export function authOf(req: Request): AuthContext {
  if (!req.auth) throw unauthorized();
  return req.auth;
}
