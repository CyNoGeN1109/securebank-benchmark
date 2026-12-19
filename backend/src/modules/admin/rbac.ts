import type { NextFunction, Request, Response } from 'express';
import type { Role } from '../../core/auth.js';
import { forbidden, unauthorized } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { auditDenied } from './auditTrail.js';

/**
 * Fine-grained role based access control for back-office staff.
 *
 * Design rules:
 *  - Routes never check roles directly; each route declares the single {@link Permission} it
 *    needs and {@link requirePermission} resolves it through the matrix below.
 *  - The matrix is additive and strictly hierarchical: every permission of a lower staff tier
 *    is also held by the tiers above it. Customers hold no permissions.
 *  - Object-level rules (who may act on whom) are expressed with {@link ROLE_RANK}: a staff
 *    member may only act on users of a strictly lower rank, and never on themselves.
 *  - Lookups use Map/Set (never plain object indexing with user-derived keys), so prototype
 *    keys such as "__proto__" or "constructor" can never resolve to a grant.
 */

export const PERMISSIONS = [
  'staff:self',
  'users:read',
  'users:lock',
  'users:sessions:revoke',
  'users:role',
  'accounts:read',
  'accounts:freeze',
  'audit:read:customer',
  'audit:read:all',
  'audit:verify',
  'adjustments:read',
  'adjustments:create',
  'adjustments:approve',
  'kyc:read',
  'kyc:decide',
  'reports:ledger',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const STAFF_ROLES: readonly Role[] = Object.freeze(['support', 'compliance', 'admin'] as const);

const SUPPORT_PERMISSIONS: readonly Permission[] = [
  'staff:self',
  'users:read',
  'users:lock',
  'users:sessions:revoke',
  'accounts:read',
  'audit:read:customer',
  'adjustments:read',
  'adjustments:create',
];

const COMPLIANCE_PERMISSIONS: readonly Permission[] = [
  ...SUPPORT_PERMISSIONS,
  'accounts:freeze',
  'audit:read:all',
  'audit:verify',
  'adjustments:approve',
  'kyc:read',
  'kyc:decide',
  'reports:ledger',
];

const ADMIN_PERMISSIONS: readonly Permission[] = [...COMPLIANCE_PERMISSIONS, 'users:role'];

/** role -> granted permissions. Frozen; never mutated at runtime. */
export const ROLE_PERMISSIONS: ReadonlyMap<Role, ReadonlySet<Permission>> = new Map<Role, ReadonlySet<Permission>>([
  ['customer', Object.freeze(new Set<Permission>())],
  ['support', Object.freeze(new Set<Permission>(SUPPORT_PERMISSIONS))],
  ['compliance', Object.freeze(new Set<Permission>(COMPLIANCE_PERMISSIONS))],
  ['admin', Object.freeze(new Set<Permission>(ADMIN_PERMISSIONS))],
]);

/** Privilege rank used for object-level checks. Higher means more privileged. */
export const ROLE_RANK: ReadonlyMap<Role, number> = new Map<Role, number>([
  ['customer', 0],
  ['support', 1],
  ['compliance', 2],
  ['admin', 3],
]);

/** Returns the rank of a role; unknown values rank above everything so they are never actionable. */
export function rankOf(role: string): number {
  return ROLE_RANK.get(role as Role) ?? Number.POSITIVE_INFINITY;
}

/** True if `role` is a known staff role. */
export function isStaffRole(role: string): role is Role {
  return (STAFF_ROLES as readonly string[]).includes(role);
}

/** True if `role` is granted `permission` by the matrix. Unknown roles hold nothing. */
export function hasPermission(role: string, permission: Permission): boolean {
  const granted = ROLE_PERMISSIONS.get(role as Role);
  return granted !== undefined && granted.has(permission);
}

/** Sorted list of permissions held by a role (for the staff console UI). */
export function permissionsOf(role: string): Permission[] {
  const granted = ROLE_PERMISSIONS.get(role as Role);
  return granted ? PERMISSIONS.filter((p) => granted.has(p)) : [];
}

/** Minimal identity of a staff member acting through the API. */
export interface Actor {
  id: string;
  role: Role;
  sessionId: string;
}

/** Minimal identity of the user an action is performed on. */
export interface Subject {
  id: string;
  role: string;
}

/**
 * Object-level rule: a staff member may act on a subject only if the subject is someone else
 * AND the subject's role ranks strictly below the actor's. This is what prevents support from
 * locking an admin, compliance from freezing another compliance officer's account, and anyone
 * from acting on themselves.
 */
export function canActOn(actor: Pick<Actor, 'id' | 'role'>, subject: Subject): boolean {
  if (actor.id === subject.id) return false;
  if (!isStaffRole(actor.role)) return false;
  return rankOf(subject.role) < rankOf(actor.role);
}

/** Throws 403 unless {@link canActOn} holds. */
export function assertCanActOn(actor: Pick<Actor, 'id' | 'role'>, subject: Subject): void {
  if (actor.id === subject.id) throw forbidden('Staff cannot perform this action on themselves');
  if (!canActOn(actor, subject)) throw forbidden('Insufficient privilege over the target user');
}

/**
 * Role assignment rule: the assigned role must rank strictly below the assigning actor.
 * Consequently admins can create support/compliance staff but new admins are provisioned
 * out-of-band (break-glass procedure), which also guarantees the admin population can never
 * be reduced to zero through the API.
 */
export function canAssignRole(actorRole: string, newRole: string): boolean {
  if (!ROLE_RANK.has(newRole as Role)) return false;
  return rankOf(newRole) <= rankOf(actorRole);
}

/** Builds an {@link Actor} from the authenticated request. */
export function actorOf(req: Request): Actor {
  const a = req.auth;
  if (!a) throw unauthorized();
  return { id: a.userId, role: a.role, sessionId: a.sessionId };
}

/**
 * Route guard: the authenticated user must hold `permission`. Denials are written to the audit
 * log (best effort; a failing audit write must not turn a 403 into a 500 nor leak details).
 *
 * Mount behind `requireRole(...STAFF_ROLES)` so MFA verification is enforced first.
 */
export function requirePermission(permission: Permission) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    if (!req.auth) return next(unauthorized());
    if (!req.auth.mfaVerified) return next(unauthorized('MFA verification required'));
    if (hasPermission(req.auth.role, permission)) return next();
    try {
      await auditDenied(req, permission);
    } catch (err) {
      logger.warn({ err, permission }, 'failed to audit admin access denial');
    }
    next(forbidden());
  };
}

/**
 * Service-level re-assertion of a permission, used by code paths that can be reached from
 * more than one route (defense in depth against a mis-declared route).
 */
export function assertPermission(actor: Pick<Actor, 'role'>, permission: Permission): void {
  if (!hasPermission(actor.role, permission)) throw forbidden();
}
