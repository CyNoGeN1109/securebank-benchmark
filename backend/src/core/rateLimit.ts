import type { NextFunction, Request, Response } from 'express';
import { getPool } from './db.js';
import { tooManyRequests } from './errors.js';

/**
 * Database-backed fixed-window counter. Atomic upsert, safe across instances.
 * Returns true if the hit is allowed.
 */
export async function hit(bucket: string, limit: number, windowSeconds: number): Promise<boolean> {
  const res = await getPool().query<{ hits: number }>(
    `INSERT INTO rate_limits (bucket, window_start, hits)
     VALUES ($1, to_timestamp(floor(extract(epoch from now()) / $2) * $2), 1)
     ON CONFLICT (bucket, window_start) DO UPDATE SET hits = rate_limits.hits + 1
     RETURNING hits`,
    [bucket, windowSeconds],
  );
  return (res.rows[0]?.hits ?? Infinity) <= limit;
}

export async function enforce(bucket: string, limit: number, windowSeconds: number): Promise<void> {
  if (!(await hit(bucket, limit, windowSeconds))) throw tooManyRequests();
}

type KeyFn = (req: Request) => string;

/** Express middleware. Key defaults to client IP (as resolved by Express trust proxy settings). */
export function rateLimit(name: string, limit: number, windowSeconds: number, key: KeyFn = (r) => r.ip ?? 'unknown') {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      await enforce(`${name}:${key(req)}`, limit, windowSeconds);
      next();
    } catch (e) {
      next(e);
    }
  };
}

export async function pruneRateLimits(): Promise<void> {
  await getPool().query(`DELETE FROM rate_limits WHERE window_start < now() - interval '1 day'`);
}
