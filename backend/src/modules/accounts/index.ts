/**
 * Accounts module: deposit account lifecycle, transaction history, monthly statements and
 * savings interest.
 *
 * Mounts:
 * - `/api/accounts`   open/list/get/rename/close accounts, full details (step-up),
 *                     transaction history and detail, statement listing
 * - `/api/statements` statement metadata and CSV/PDF download
 *
 * Jobs:
 * - `accounts.statements`   monthly statement generation for completed months
 * - `accounts.interest`     daily savings accrual + monthly posting via ledger.post
 * - `accounts.expire-holds` expiry of lapsed holds
 *
 * @module accounts
 */
import type { ModuleDef } from '../../core/module.js';
import { accountJobs } from './jobs.js';
import { accountsRouter, statementsRouter } from './routes.js';

export const module: ModuleDef = {
  name: 'accounts',
  mounts: [
    { basePath: '/api/accounts', router: accountsRouter() },
    { basePath: '/api/statements', router: statementsRouter() },
  ],
  jobs: accountJobs,
};
