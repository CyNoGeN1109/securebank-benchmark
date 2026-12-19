/**
 * Persistence for payees. All customer-facing reads and writes are owner-scoped.
 */
import { query, queryOne, type Queryable } from '../../../core/db.js';
import type { Cursor } from '../cursor.js';
import type { PayeeRow } from '../types.js';

const COLUMNS = `id, owner_id, name, nickname, account_number_enc, account_number_last4, account_fingerprint,
  routing_number, currency, status, cooling_off_until, created_at, deleted_at`;

export interface InsertPayee {
  id: string;
  ownerId: string;
  name: string;
  nickname: string | null;
  accountNumberEnc: string;
  last4: string;
  fingerprint: string;
  routingNumber: string;
  coolingOffHours: number;
}

export async function insertPayee(client: Queryable, p: InsertPayee): Promise<PayeeRow> {
  const row = await queryOne<PayeeRow>(
    `INSERT INTO payees (id, owner_id, name, nickname, account_number_enc, account_number_last4,
                         account_fingerprint, routing_number, currency, cooling_off_until)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'USD', now() + make_interval(hours => $9))
     RETURNING ${COLUMNS}`,
    [p.id, p.ownerId, p.name, p.nickname, p.accountNumberEnc, p.last4, p.fingerprint, p.routingNumber, p.coolingOffHours],
    client,
  );
  return row!;
}

/** Owner-scoped fetch of an active payee. Optionally locks the row. */
export async function findActivePayee(
  client: Queryable,
  payeeId: string,
  ownerId: string,
  opts: { forUpdate?: boolean } = {},
): Promise<PayeeRow | undefined> {
  return queryOne<PayeeRow>(
    `SELECT ${COLUMNS} FROM payees
      WHERE id = $1 AND owner_id = $2 AND status = 'active'
      ${opts.forUpdate ? 'FOR UPDATE' : ''}`,
    [payeeId, ownerId],
    client,
  );
}

/** Owner-scoped fetch including deleted payees (for rendering historical transfers). */
export async function findPayeeAnyStatus(client: Queryable, payeeId: string, ownerId: string): Promise<PayeeRow | undefined> {
  return queryOne<PayeeRow>(`SELECT ${COLUMNS} FROM payees WHERE id = $1 AND owner_id = $2`, [payeeId, ownerId], client);
}

export async function findActiveByFingerprint(
  client: Queryable,
  ownerId: string,
  fingerprint: string,
): Promise<PayeeRow | undefined> {
  return queryOne<PayeeRow>(
    `SELECT ${COLUMNS} FROM payees WHERE owner_id = $1 AND account_fingerprint = $2 AND status = 'active'`,
    [ownerId, fingerprint],
    client,
  );
}

export async function countActivePayees(client: Queryable, ownerId: string): Promise<number> {
  const r = await queryOne<{ n: string }>(
    `SELECT count(*)::text AS n FROM payees WHERE owner_id = $1 AND status = 'active'`,
    [ownerId],
    client,
  );
  return Number(r?.n ?? '0');
}

export async function listActivePayees(
  client: Queryable,
  ownerId: string,
  limit: number,
  cursor: Cursor | null,
): Promise<PayeeRow[]> {
  return query<PayeeRow>(
    `SELECT ${COLUMNS} FROM payees
      WHERE owner_id = $1 AND status = 'active'
        AND ($2::timestamptz IS NULL OR (created_at, id) < ($2::timestamptz, $3::uuid))
      ORDER BY created_at DESC, id DESC
      LIMIT $4`,
    [ownerId, cursor?.createdAt ?? null, cursor?.id ?? null, limit + 1],
    client,
  );
}

/** Soft-delete; returns the row if it was active and owned. */
export async function softDeletePayee(client: Queryable, payeeId: string, ownerId: string): Promise<PayeeRow | undefined> {
  return queryOne<PayeeRow>(
    `UPDATE payees SET status = 'deleted', deleted_at = now()
      WHERE id = $1 AND owner_id = $2 AND status = 'active'
      RETURNING ${COLUMNS}`,
    [payeeId, ownerId],
    client,
  );
}
