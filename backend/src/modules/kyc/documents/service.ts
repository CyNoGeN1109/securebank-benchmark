import { audit } from '../../../core/audit.js';
import { sha256Hex } from '../../../core/crypto.js';
import { withTransaction } from '../../../core/db.js';
import { AppError, conflict, notFound } from '../../../core/errors.js';
import { logger } from '../../../core/logger.js';
import type { Actor } from '../shared/actor.js';
import { decodeTimeCursor, encodeTimeCursor, pageOf } from '../shared/cursor.js';
import { LIMITS } from '../shared/limits.js';
import * as repo from './repo.js';
import type { DocumentType } from './schemas.js';
import { EXTENSION_FOR, isAllowedMime, sniff, type AllowedMime } from './sniff.js';
import { documentStorage } from './storage.js';
import { payloadTooLarge, unsupportedMediaType } from './upload.js';

/**
 * KYC document lifecycle: upload, list, download, delete.
 *
 * Upload ordering: validate bytes -> write file atomically -> insert row in a transaction that
 * re-checks limits under an owner lock. If the transaction fails the file is removed, so the
 * database never references a missing object and orphaned files are not left behind.
 */

export interface DocumentView {
  id: string;
  documentType: DocumentType;
  contentType: AllowedMime;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
  locked: boolean;
}

export function toView(row: repo.DocumentRow): DocumentView {
  return {
    id: row.id,
    documentType: row.document_type,
    contentType: row.mime_type,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    createdAt: new Date(row.created_at).toISOString(),
    locked: row.locked_at !== null,
  };
}

const SNIFF_MESSAGES: Record<string, string> = {
  unrecognized: 'File content is not a supported document format',
  mismatch: 'File content does not match the declared Content-Type',
};

/** Validate an uploaded buffer; throws 413/415/422 with non-revealing messages. */
export function inspectUpload(bytes: Buffer, declared: AllowedMime): void {
  if (bytes.length > LIMITS.documents.maxBytes) throw payloadTooLarge();
  if (bytes.length < LIMITS.documents.minBytes) throw new AppError(422, 'DOCUMENT_TOO_SMALL', 'Document is too small to be valid');
  const result = sniff(bytes, declared);
  if (!result.ok) {
    const msg = SNIFF_MESSAGES[result.reason];
    if (msg) throw unsupportedMediaType(msg);
    throw new AppError(422, 'DOCUMENT_REJECTED', 'Document failed content validation');
  }
}

export async function upload(actor: Actor, documentType: DocumentType, declared: AllowedMime, bytes: Buffer): Promise<DocumentView> {
  inspectUpload(bytes, declared);
  const userId = actor.userId;
  const sha256 = sha256Hex(bytes);

  // Cheap pre-checks outside the transaction avoid writing files we would immediately discard.
  // They are repeated authoritatively under the owner lock below.
  await preconditions(userId, sha256);

  const storage = documentStorage();
  const storageName = await storage.put(userId, bytes);
  try {
    const row = await withTransaction(
      async (client) => {
        await repo.lockOwner(client, userId);
        await repo.ensureProfile(client, userId);
        await assertCanAdd(client, userId, sha256, true);
        const inserted = await repo.insert(client, {
          userId,
          documentType,
          mimeType: declared,
          sizeBytes: bytes.length,
          sha256,
          storageName,
        });
        await audit(
          {
            actorId: actor.userId,
            actorRole: actor.role,
            ip: actor.ip,
            action: 'document.uploaded',
            targetType: 'kyc_document',
            targetId: inserted.id,
            metadata: { documentType, contentType: declared, sizeBytes: bytes.length, sha256 },
          },
          client,
        );
        return inserted;
      },
      { isolation: 'READ COMMITTED' },
    );
    return toView(row);
  } catch (e) {
    await storage.remove(userId, storageName).catch((err: unknown) => {
      logger.error({ err, userId }, 'failed to remove orphaned document object');
    });
    throw e;
  }
}

async function preconditions(userId: string, sha256: string): Promise<void> {
  await withTransaction(async (client) => assertCanAdd(client, userId, sha256), { isolation: 'READ COMMITTED' });
}

async function assertCanAdd(
  client: Parameters<typeof repo.countActive>[0],
  userId: string,
  sha256: string,
  authoritative = false,
): Promise<void> {
  const status = authoritative
    ? await repo.lockProfileStatusForDocumentChange(client, userId)
    : await repo.profileStatus(client, userId);
  if (status === 'submitted') throw conflict('Documents cannot be changed while KYC review is in progress');
  if ((await repo.countActive(client, userId)) >= LIMITS.documents.maxActivePerUser) {
    throw new AppError(409, 'DOCUMENT_LIMIT_REACHED', `At most ${LIMITS.documents.maxActivePerUser} documents may be stored`);
  }
  if (await repo.findActiveByHash(client, userId, sha256)) throw new AppError(409, 'DUPLICATE_DOCUMENT', 'This document has already been uploaded');
}

export async function list(
  userId: string,
  q: { limit: number; cursor?: string | undefined; type?: DocumentType | undefined },
): Promise<{ items: DocumentView[]; nextCursor: string | null }> {
  const cursor = decodeTimeCursor(q.cursor);
  const rows = await repo.listOwned(userId, {
    limit: q.limit,
    ...(cursor ? { cursor } : {}),
    ...(q.type ? { type: q.type } : {}),
  });
  return pageOf(rows, q.limit, toView, (r) => encodeTimeCursor(r.cursor_ts, r.id));
}

export async function get(userId: string, id: string): Promise<DocumentView> {
  const row = await repo.findOwned(userId, id);
  if (!row) throw notFound('Document not found');
  return toView(row);
}

export interface DocumentContent {
  bytes: Buffer;
  contentType: AllowedMime;
  filename: string;
  sha256: string;
}

/**
 * Generated, header-safe download name. Contains only [a-z0-9_.-]; nothing user-controlled.
 */
export function downloadFilename(row: Pick<repo.DocumentRow, 'id' | 'document_type' | 'mime_type'>): string {
  const ext = EXTENSION_FOR[row.mime_type];
  return `securebank-${row.document_type.replace(/_/g, '-')}-${row.id.slice(0, 8)}.${ext}`;
}

/**
 * Load a document's bytes for `ownerId`. Shared by the customer download route (ownerId =
 * caller) and the compliance review route (ownerId = review subject, role-gated + audited).
 */
export async function readContent(ownerId: string, id: string): Promise<{ row: repo.DocumentRow; content: DocumentContent }> {
  const row = await repo.findOwned(ownerId, id);
  if (!row) throw notFound('Document not found');
  // Defense in depth: never serve a type outside the allow-list even if the row was tampered with.
  if (!isAllowedMime(row.mime_type)) throw notFound('Document not found');
  let bytes: Buffer;
  try {
    bytes = await documentStorage().read(ownerId, row.storage_name);
  } catch (err) {
    logger.error({ err, documentId: row.id }, 'document object unreadable');
    throw new AppError(410, 'DOCUMENT_UNAVAILABLE', 'Document content is unavailable');
  }
  if (sha256Hex(bytes) !== row.sha256) {
    logger.error({ documentId: row.id }, 'document integrity check failed');
    throw new AppError(410, 'DOCUMENT_UNAVAILABLE', 'Document content is unavailable');
  }
  return { row, content: { bytes, contentType: row.mime_type, filename: downloadFilename(row), sha256: row.sha256 } };
}

export async function download(actor: Actor, id: string): Promise<DocumentContent> {
  const { row, content } = await readContent(actor.userId, id);
  await audit({
    actorId: actor.userId,
    actorRole: actor.role,
    ip: actor.ip,
    action: 'document.downloaded',
    targetType: 'kyc_document',
    targetId: row.id,
  });
  return content;
}

/**
 * Soft-delete a document and remove its bytes. Documents that are evidence for a pending or
 * approved KYC decision are immutable.
 */
export async function remove(actor: Actor, id: string): Promise<void> {
  const userId = actor.userId;
  const row = await withTransaction(
    async (client) => {
      await repo.lockOwner(client, userId);
      const doc = await repo.lockOwned(client, userId, id);
      if (!doc) throw notFound('Document not found');
      const status = await repo.profileStatus(client, userId);
      if (doc.locked_at !== null && (status === 'submitted' || status === 'approved')) {
        throw new AppError(409, 'DOCUMENT_LOCKED', 'Document is part of a KYC submission and cannot be deleted');
      }
      if (status === 'submitted') throw conflict('Documents cannot be changed while KYC review is in progress');
      if (!(await repo.softDelete(client, userId, id))) throw notFound('Document not found');
      await audit(
        {
          actorId: actor.userId,
          actorRole: actor.role,
          ip: actor.ip,
          action: 'document.deleted',
          targetType: 'kyc_document',
          targetId: doc.id,
          metadata: { documentType: doc.document_type },
        },
        client,
      );
      return doc;
    },
    { isolation: 'READ COMMITTED' },
  );
  // The row is already tombstoned; failure to unlink is logged and does not resurrect it.
  await documentStorage()
    .remove(userId, row.storage_name)
    .catch((err: unknown) => logger.error({ err, documentId: row.id }, 'failed to remove document object'));
}
