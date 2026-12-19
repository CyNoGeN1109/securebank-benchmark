import pg from 'pg';
import { config } from './config.js';

// Return BIGINT/NUMERIC as strings; money is handled with bigint in app code.
pg.types.setTypeParser(20, (v) => v);
pg.types.setTypeParser(1700, (v) => v);

let pool: pg.Pool | undefined;

export function getPool(): pg.Pool {
  if (!pool) {
    pool = new pg.Pool({
      connectionString: config().DATABASE_URL,
      max: 20,
      idleTimeoutMillis: 30_000,
      statement_timeout: 10_000,
      application_name: 'securebank',
    });
  }
  return pool;
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = undefined;
  }
}

export type Queryable = Pick<pg.PoolClient, 'query'>;

/** Parameterized query helper. NEVER build SQL with string interpolation of user input. */
export async function query<T extends pg.QueryResultRow = any>(
  text: string,
  params: unknown[] = [],
  client: Queryable = getPool(),
): Promise<T[]> {
  const res = await client.query<T>(text, params);
  return res.rows;
}

export async function queryOne<T extends pg.QueryResultRow = any>(
  text: string,
  params: unknown[] = [],
  client: Queryable = getPool(),
): Promise<T | undefined> {
  const rows = await query<T>(text, params, client);
  return rows[0];
}

/**
 * Run fn in a transaction. Uses SERIALIZABLE by default for money-moving code paths
 * and retries on serialization failures (40001) and deadlocks (40P01).
 */
export async function withTransaction<T>(
  fn: (client: pg.PoolClient) => Promise<T>,
  opts: { isolation?: 'READ COMMITTED' | 'REPEATABLE READ' | 'SERIALIZABLE'; retries?: number } = {},
): Promise<T> {
  const isolation = opts.isolation ?? 'SERIALIZABLE';
  // Hot rows (e.g. the audit chain head) make serialization failures routine under load;
  // retry generously with capped, jittered exponential backoff.
  const maxRetries = opts.retries ?? 12;
  for (let attempt = 0; ; attempt++) {
    const client = await getPool().connect();
    try {
      await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => undefined);
      const retryable = err?.code === '40001' || err?.code === '40P01';
      if (retryable && attempt < maxRetries) {
        const backoff = Math.min(5 * 2 ** attempt, 250);
        await new Promise((r) => setTimeout(r, backoff / 2 + Math.random() * backoff));
        continue;
      }
      throw err;
    } finally {
      client.release();
    }
  }
}
