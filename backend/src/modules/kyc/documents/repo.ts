import { query, queryOne, type Queryable } from '../../../core/db.js';
import { CURSOR_TS_SQL, type TimeCursor } from '../shared/cursor.js';
import type { AllowedMime } from './sniff.js';
import type { DocumentType } from './schemas.js';

/**
 * Data access for kyc_documents. Every read and write is keyed by BOTH the document id and
 * the owner id; there is intentionally no "find by id" without an owner.
 */
export interface DocumentRow {
  id: string;
  user_id: string;
  document_type: DocumentType;
  mime_type: AllowedMime;
  size_bytes: number;
  sha256: string;
  storage_name: string;
  created_at: Date;
  locked_at: Date | null;
  deleted_at: Date | null;
  cursor_ts: string;
}

const COLUMNS = `id, user_id, document_type, mime_type, size_bytes, sha256, storage_name, created_at, locked_at,
  deleted_at, ${CURSOR_TS_SQL('created_at')} AS cursor_ts`;

/**
 * Serialize document mutations for one owner (count limit, duplicate detection) with a
 * transaction-scoped advisory lock keyed by the owner id.
 */
export async function lockOwner(client: Queryable, userId: string): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('kyc_documents:' || $1::text, 0))`, [userId]);
}

export async function countActive(client: Queryable, userId: string): Promise<number> {
  const r = await queryOne<{ n: number }>(
    'SELECT count(*)::int AS n FROM kyc_documents WHERE user_id = $1 AND deleted_at IS NULL',
    [userId],
    client,
  );
  return r?.n ?? 0;
}

export async function findActiveByHash(client: Queryable, userId: string, sha256: string): Promise<{ id: string } | undefined> {
  return queryOne<{ id: string }>(
    'SELECT id FROM kyc_documents WHERE user_id = $1 AND sha256 = $2 AND deleted_at IS NULL',
    [userId, sha256],
    client,
  );
}

export interface NewDocument {
  userId: string;
  documentType: DocumentType;
  mimeType: AllowedMime;
  sizeBytes: number;
  sha256: string;
  storageName: string;
}

export async function insert(client: Queryable, d: NewDocument): Promise<DocumentRow> {
  const row = await queryOne<DocumentRow>(
    `INSERT INTO kyc_documents (user_id, document_type, mime_type, size_bytes, sha256, storage_name)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING ${COLUMNS}`,
    [d.userId, d.documentType, d.mimeType, d.sizeBytes, d.sha256, d.storageName],
    client,
  );
  if (!row) throw new Error('document insert returned no row');
  return row;
}

/** Owner-scoped lookup of a live (non-deleted) document. */
export async function findOwned(userId: string, id: string, client?: Queryable): Promise<DocumentRow | undefined> {
  return queryOne<DocumentRow>(
    `SELECT ${COLUMNS} FROM kyc_documents WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`,
    [id, userId],
    client,
  );
}

/** Owner-scoped lookup with a row lock, for deletion. */
export async function lockOwned(client: Queryable, userId: string, id: string): Promise<DocumentRow | undefined> {
  return queryOne<DocumentRow>(
    `SELECT ${COLUMNS} FROM kyc_documents WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL FOR UPDATE`,
    [id, userId],
    client,
  );
}

export async function softDelete(client: Queryable, userId: string, id: string): Promise<boolean> {
  const rows = await query(
    'UPDATE kyc_documents SET deleted_at = now() WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL RETURNING id',
    [id, userId],
    client,
  );
  return rows.length === 1;
}

export async function listOwned(
  userId: string,
  opts: { limit: number; cursor?: TimeCursor; type?: DocumentType },
): Promise<DocumentRow[]> {
  return query<DocumentRow>(
    `SELECT ${COLUMNS} FROM kyc_documents
     WHERE user_id = $1 AND deleted_at IS NULL
       AND ($2::text IS NULL OR document_type = $2)
       AND ($3::timestamptz IS NULL OR (created_at, id) < ($3::timestamptz, $4::uuid))
     ORDER BY created_at DESC, id DESC
     LIMIT $5`,
    [userId, opts.type ?? null, opts.cursor?.ts ?? null, opts.cursor?.id ?? null, opts.limit + 1],
  );
}

/** Current KYC status of the owner (documents in a pending/approved submission are evidence). */
export async function profileStatus(client: Queryable, userId: string): Promise<string | undefined> {
  const r = await queryOne<{ status: string }>('SELECT status FROM kyc_profiles WHERE user_id = $1', [userId], client);
  return r?.status;
}

/**
 * Status of the owner's KYC profile, read through a no-op UPDATE so the row is write-locked
 * until the caller commits. A concurrent KYC submission (which locks the same row FOR UPDATE)
 * is therefore serialized with document changes in both directions: a submit that started
 * earlier makes this wait and then observe 'submitted'; a submit that started later fails
 * with a serialization error and is retried, so its snapshot includes the new document.
 * A plain SELECT would allow a document to be added to a case that is already under review.
 */
export async function lockProfileStatusForDocumentChange(client: Queryable, userId: string): Promise<string | undefined> {
  const r = await queryOne<{ status: string }>(
    'UPDATE kyc_profiles SET updated_at = updated_at WHERE user_id = $1 RETURNING status',
    [userId],
    client,
  );
  return r?.status;
}

export async function ensureProfile(client: Queryable, userId: string): Promise<void> {
  await query('INSERT INTO kyc_profiles (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [userId], client);
}
