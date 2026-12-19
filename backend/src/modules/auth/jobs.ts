/**
 * Background jobs of the auth module.
 *
 * @module auth/jobs
 */
import type { Job } from '../../core/module.js';
import { logger } from '../../core/logger.js';
import { purgeExpiredArtifacts } from './repo.js';

/** Days to keep expired/consumed one-time token rows for forensic purposes. */
const TOKEN_RETENTION_DAYS = 30;

/**
 * Purge expired verification/reset tokens (after the retention period) and expired pending MFA
 * enrolments. Runs hourly.
 */
export const purgeAuthArtifactsJob: Job = {
  name: 'auth.purge-expired-artifacts',
  intervalMs: 60 * 60 * 1000,
  run: async () => {
    await purgeExpiredArtifacts(TOKEN_RETENTION_DAYS);
    logger.debug('auth artifacts purged');
  },
};
