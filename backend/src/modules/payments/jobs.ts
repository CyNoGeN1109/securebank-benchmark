/**
 * Background jobs registered through ModuleDef.jobs. The core job runner guarantees a job
 * never overlaps with itself within a process; cross-process safety comes from row locking
 * (FOR UPDATE SKIP LOCKED) inside each job.
 */
import type { Job } from '../../core/module.js';
import { SCHEDULER_INTERVAL_MS, SUBMITTER_INTERVAL_MS } from './constants.js';
import { runDueSchedules } from './services/scheduler.js';
import { submitPendingExternalTransfers } from './services/submitter.js';

export const paymentsJobs: Job[] = [
  {
    name: 'payments.scheduled-transfers',
    intervalMs: SCHEDULER_INTERVAL_MS,
    run: async () => {
      await runDueSchedules();
    },
  },
  {
    name: 'payments.external-submitter',
    intervalMs: SUBMITTER_INTERVAL_MS,
    run: async () => {
      await submitPendingExternalTransfers();
    },
  },
];
