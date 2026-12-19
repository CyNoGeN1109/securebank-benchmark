import type { ModuleDef } from '../../core/module.js';
import { ADJUSTMENT_EXPIRY_JOB_INTERVAL_MS } from './constants.js';
import { adminRouter } from './routes/index.js';
import { expireOverdueAdjustments } from './services/adjustments.service.js';

/**
 * Admin (back-office) module: staff-only API under /api/admin.
 *
 * See rbac.ts for the permission matrix, routes/ for the endpoint catalogue and services/ for
 * the business rules (maker-checker adjustments, freezes, KYC review, audit verification and
 * ledger integrity reporting).
 */
export const module: ModuleDef = {
  name: 'admin',
  mounts: [{ basePath: '/api/admin', router: adminRouter() }],
  jobs: [
    {
      name: 'admin-expire-adjustments',
      intervalMs: ADJUSTMENT_EXPIRY_JOB_INTERVAL_MS,
      run: async () => {
        await expireOverdueAdjustments();
      },
    },
  ],
};
