import type { RequestHandler } from 'express';
import { requireStepUp } from '../../../core/auth.js';
import { rateLimit } from '../../../core/rateLimit.js';
import {
  AUDIT_VERIFY_LIMIT,
  AUDIT_VERIFY_WINDOW_SEC,
  STAFF_MUTATION_LIMIT,
  STAFF_RATE_WINDOW_SEC,
  STAFF_READ_LIMIT,
} from '../constants.js';
import { requirePermission, type Permission } from '../rbac.js';

/**
 * Route guard compositions. Every admin route is declared as `guard(permission)` (reads) or
 * `mutation(permission)` (state changes). Order matters:
 *
 *   1. permission check first, so a caller lacking the permission gets a plain 403 and learns
 *      nothing about step-up state;
 *   2. step-up (recent re-authentication) for every mutation;
 *   3. a per-staff-user mutation rate limit.
 *
 * Router-level middleware (see routes/index.ts) has already enforced: authenticated, MFA
 * verified, staff role, per-user read rate limit and a valid X-Access-Reason.
 */

const staffKey = (req: Parameters<RequestHandler>[0]): string => req.auth?.userId ?? 'anonymous';

export const staffReadLimit = rateLimit('admin:req', STAFF_READ_LIMIT, STAFF_RATE_WINDOW_SEC, staffKey);
const staffMutationLimit = rateLimit('admin:mut', STAFF_MUTATION_LIMIT, STAFF_RATE_WINDOW_SEC, staffKey);
const auditVerifyLimit = rateLimit('admin:verify', AUDIT_VERIFY_LIMIT, AUDIT_VERIFY_WINDOW_SEC, staffKey);

/** Guard for read routes. */
export const guard = (permission: Permission): RequestHandler[] => [requirePermission(permission)];

/** Guard for state-changing routes: permission, step-up, mutation rate limit. */
export const mutation = (permission: Permission): RequestHandler[] => [
  requirePermission(permission),
  requireStepUp,
  staffMutationLimit,
];

/** Guard for expensive verification routes. */
export const expensive = (permission: Permission): RequestHandler[] => [requirePermission(permission), auditVerifyLimit];
