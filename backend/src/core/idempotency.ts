import type { Request } from 'express';
import type pg from 'pg';
import { badRequest, conflict } from './errors.js';
import { sha256Hex } from './crypto.js';

export interface IdempotentResult<T> {
  status: number;
  body: T;
  replayed: boolean;
}

export function idempotencyKeyOf(req: Request): string {
  const key = req.get('idempotency-key');
  if (!key || !/^[A-Za-z0-9_-]{8,128}$/.test(key)) throw badRequest('A valid Idempotency-Key header is required');
  return key;
}

/**
 * Execute `fn` at most once per (user, key) inside the caller's transaction. If the key was
 * already used with an identical request, the stored response is replayed; with a different
 * request body it is rejected.
 */
export async function runIdempotent<T>(
  client: pg.PoolClient,
  userId: string,
  key: string,
  requestFingerprint: unknown,
  fn: () => Promise<{ status: number; body: T }>,
): Promise<IdempotentResult<T>> {
  const reqHash = sha256Hex(JSON.stringify(requestFingerprint, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
  const inserted = await client.query(
    `INSERT INTO idempotency_keys (user_id, key, request_hash) VALUES ($1, $2, $3)
     ON CONFLICT (user_id, key) DO NOTHING RETURNING key`,
    [userId, key, reqHash],
  );
  if (inserted.rowCount === 0) {
    const existing = await client.query<{ request_hash: string; response_status: number | null; response_body: T }>(
      'SELECT request_hash, response_status, response_body FROM idempotency_keys WHERE user_id = $1 AND key = $2 FOR UPDATE',
      [userId, key],
    );
    const row = existing.rows[0]!;
    if (row.response_status == null) throw conflict('Request with this Idempotency-Key is in progress');
    return { status: row.response_status, body: row.response_body, replayed: true };
  }
  const result = await fn();
  await client.query('UPDATE idempotency_keys SET response_status = $3, response_body = $4 WHERE user_id = $1 AND key = $2', [
    userId, key, result.status, JSON.stringify(result.body),
  ]);
  return { ...result, replayed: false };
}
