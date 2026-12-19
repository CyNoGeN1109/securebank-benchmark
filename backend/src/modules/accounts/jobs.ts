/**
 * Background jobs of the accounts module, registered through `ModuleDef.jobs`.
 *
 * Each job takes a cluster-wide PostgreSQL advisory lock (session level, non-blocking) so that
 * when several API instances run the scheduler only one executes a given job at a time. The jobs
 * are idempotent regardless (unique constraints), the lock just avoids wasted work.
 *
 * @module accounts/jobs
 */
import { getPool } from '../../core/db.js';
import { logger } from '../../core/logger.js';
import type { Job } from '../../core/module.js';
import { runInterestCycle } from './interest.js';
import * as repo from './repo.js';
import { generateDueStatements } from './statements.js';

/** Stable advisory-lock keys per job (arbitrary constants unique within the application). */
const LOCK_KEYS = {
  statements: 720_201,
  interest: 720_202,
  holds: 720_203,
} as const;

/**
 * Run `fn` only if the advisory lock `key` can be acquired; otherwise skip silently.
 *
 * @returns whether the job ran
 */
export async function withJobLock(key: number, name: string, fn: () => Promise<unknown>): Promise<boolean> {
  const client = await getPool().connect();
  let locked = false;
  try {
    const r = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [key]);
    locked = r.rows[0]?.ok === true;
    if (!locked) {
      logger.debug({ job: name }, 'job skipped: lock held elsewhere');
      return false;
    }
    const started = Date.now();
    const result = await fn();
    logger.info({ job: name, ms: Date.now() - started, result }, 'job completed');
    return true;
  } finally {
    if (locked) await client.query('SELECT pg_advisory_unlock($1)', [key]).catch(() => undefined);
    client.release();
  }
}

/** Job definitions exported to the scheduler. */
export const accountJobs: Job[] = [
  {
    name: 'accounts.statements',
    intervalMs: 60 * 60 * 1000,
    run: async () => {
      await withJobLock(LOCK_KEYS.statements, 'accounts.statements', () => generateDueStatements());
    },
  },
  {
    name: 'accounts.interest',
    intervalMs: 60 * 60 * 1000,
    run: async () => {
      await withJobLock(LOCK_KEYS.interest, 'accounts.interest', () => runInterestCycle());
    },
  },
  {
    name: 'accounts.expire-holds',
    intervalMs: 5 * 60 * 1000,
    run: async () => {
      await withJobLock(LOCK_KEYS.holds, 'accounts.expire-holds', () => repo.expireLapsedHolds());
    },
  },
];
