import type { NextFunction, Request, Response } from 'express';
import { authOf, type Role } from '../../../core/auth.js';
import { rateLimit } from '../../../core/rateLimit.js';

/**
 * The authenticated principal performing an operation, plus the request metadata that
 * belongs in audit records. Services take an Actor instead of an Express request so they
 * can be exercised without HTTP and so no request data leaks into business logic by accident.
 */
export interface Actor {
  userId: string;
  role: Role;
  ip: string | null;
}

export const STAFF_ROLES: readonly Role[] = ['support', 'compliance', 'admin'];
export const REVIEW_ROLES: readonly Role[] = ['compliance', 'admin'];

/** Privilege rank for object-level checks on staff actions (higher is more privileged). */
const ROLE_RANK: ReadonlyMap<string, number> = new Map<string, number>([
  ['customer', 0],
  ['support', 1],
  ['compliance', 2],
  ['admin', 3],
]);

/**
 * True when `actorRole` strictly outranks `subjectRole`. Unknown roles rank above everything,
 * so they are never actionable. Staff may only access the sensitive records (e.g. decrypted
 * KYC PII) of users ranked below them: a compliance officer cannot read a peer's or an
 * admin's identity data.
 */
export function outranks(actorRole: string, subjectRole: string): boolean {
  const a = ROLE_RANK.get(actorRole);
  const s = ROLE_RANK.get(subjectRole) ?? Number.POSITIVE_INFINITY;
  return a !== undefined && s < a;
}

export function actorOf(req: Request): Actor {
  const a = authOf(req);
  return { userId: a.userId, role: a.role, ip: req.ip ?? null };
}

export function isStaff(role: Role): boolean {
  return STAFF_ROLES.includes(role);
}

/**
 * Per-user rate limit. Must be mounted AFTER requireAuth/requireRole so req.auth is set;
 * an unauthenticated request would otherwise share a single bucket.
 */
export function userRateLimit(name: string, limit: number, windowSec: number) {
  const inner = rateLimit(name, limit, windowSec, (req) => `u:${authOf(req).userId}`);
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.auth) {
      next(new Error('userRateLimit mounted before authentication'));
      return;
    }
    return inner(req, res, next);
  };
}
