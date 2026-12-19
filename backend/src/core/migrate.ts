import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPool, closePool } from './db.js';
import { logger } from './logger.js';

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../migrations');

/**
 * Applies *.sql migrations in lexical order, each in its own transaction, recording
 * applied files and their checksums. Refuses to run if an applied migration changed.
 */
export async function migrate(): Promise<string[]> {
  const pool = getPool();
  await pool.query('CREATE EXTENSION IF NOT EXISTS citext');
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
  const files = (await fs.readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
  const applied = new Map(
    (await pool.query<{ name: string; checksum: string }>('SELECT name, checksum FROM schema_migrations')).rows.map(
      (r) => [r.name, r.checksum],
    ),
  );
  const ran: string[] = [];
  const { createHash } = await import('node:crypto');
  for (const file of files) {
    const sql = await fs.readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
    const checksum = createHash('sha256').update(sql).digest('hex');
    const prior = applied.get(file);
    if (prior) {
      if (prior !== checksum) throw new Error(`Migration ${file} was modified after being applied`);
      continue;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations(name, checksum) VALUES ($1, $2)', [file, checksum]);
      await client.query('COMMIT');
      ran.push(file);
      logger.info({ file }, 'migration applied');
    } catch (e) {
      await client.query('ROLLBACK');
      throw new Error(`Migration ${file} failed: ${(e as Error).message}`);
    } finally {
      client.release();
    }
  }
  return ran;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  migrate()
    .then((r) => logger.info({ count: r.length }, 'migrations complete'))
    .catch((e) => {
      logger.error(e);
      process.exitCode = 1;
    })
    .finally(() => closePool());
}
