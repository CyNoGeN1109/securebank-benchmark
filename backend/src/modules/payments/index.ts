/**
 * Payments module: payees, transfers (internal, P2P, external ACH), scheduled transfers and
 * the clearing-network webhook.
 */
import type { ModuleDef } from '../../core/module.js';
import { paymentsJobs } from './jobs.js';
import { payeesRouter } from './routes/payees.js';
import { scheduledRouter } from './routes/scheduled.js';
import { transfersRouter } from './routes/transfers.js';
import { webhooksRouter } from './routes/webhooks.js';

export const module: ModuleDef = {
  name: 'payments',
  mounts: [
    { basePath: '/api/payees', router: payeesRouter() },
    { basePath: '/api/transfers', router: transfersRouter() },
    { basePath: '/api/scheduled-transfers', router: scheduledRouter() },
    { basePath: '/api/webhooks/payments', router: webhooksRouter() },
  ],
  jobs: paymentsJobs,
};
