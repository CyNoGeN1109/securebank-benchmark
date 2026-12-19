import { Router } from 'express';
import { requireRole } from '../../../core/auth.js';
import { requireAccessReason } from '../accessReason.js';
import { STAFF_ROLES } from '../rbac.js';
import { accountsRouter } from './accounts.routes.js';
import { adjustmentsRouter } from './adjustments.routes.js';
import { auditRouter } from './audit.routes.js';
import { staffReadLimit } from './guards.js';
import { kycRouter } from './kyc.routes.js';
import { metaRouter } from './meta.routes.js';
import { reportsRouter } from './reports.routes.js';
import { usersRouter } from './users.routes.js';

/**
 * Assembles the /api/admin router.
 *
 * Router-wide middleware, in order:
 *   1. requireRole(support|compliance|admin): authenticated + MFA-verified staff only.
 *      Customers and anonymous callers are rejected before any admin code runs.
 *   2. per-staff-user request rate limit.
 *   3. X-Access-Reason: a justification is required for every staff request, reads included.
 *
 * Each sub-route then declares its own permission (and step-up for mutations).
 */
export function adminRouter(): Router {
  const router = Router();
  router.use(requireRole(...STAFF_ROLES));
  router.use(staffReadLimit);
  router.use(requireAccessReason);

  router.use(metaRouter());
  router.use(usersRouter());
  router.use(accountsRouter());
  router.use(adjustmentsRouter());
  router.use(auditRouter());
  router.use(reportsRouter());
  router.use(kycRouter());
  return router;
}
