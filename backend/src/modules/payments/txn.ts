/**
 * Transaction helper for payments.
 *
 * Money movement runs at SERIALIZABLE isolation (core withTransaction). Under bursty
 * contention on a single customer (many parallel transfers), PostgreSQL's SSI aborts
 * all but one of the overlapping transactions with 40001; the per-customer advisory lock
 * cannot prevent this because a serializable snapshot is taken before the lock wait.
 * Aborts are always safe - nothing commits - but core's default of five quick retries is
 * tuned for occasional conflicts. This wrapper keeps core's semantics and adds a larger
 * budget with capped, fully jittered exponential backoff so legitimate concurrent requests
 * succeed instead of surfacing 500s.
 */
import type pg from 'pg';
import { withTransaction } from '../../core/db.js';

const RETRYABLE = new Set(['40001', '40P01']);
const MAX_ATTEMPTS = 25;
const BASE_DELAY_MS = 5;
const MAX_DELAY_MS = 150;

export function isRetryableDbError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && RETRYABLE.has(code);
}

export async function withPaymentsTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await withTransaction(fn, { isolation: 'SERIALIZABLE', retries: 0 });
    } catch (err) {
      if (!isRetryableDbError(err) || attempt >= MAX_ATTEMPTS) throw err;
      const ceiling = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.min(attempt, 6));
      await new Promise((r) => setTimeout(r, Math.random() * ceiling));
    }
  }
}
