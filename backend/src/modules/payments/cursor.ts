/**
 * Opaque keyset pagination cursors.
 *
 * A cursor encodes the (created_at, id) of the last row of the previous page. It is
 * base64url(JSON) and is strictly validated on the way back in: a malformed or tampered
 * cursor is a 400, never a SQL error. Cursors carry no authorization meaning; every page
 * query is still scoped to the caller.
 */
import { badRequest } from '../../core/errors.js';

export interface Cursor {
  createdAt: Date;
  id: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(JSON.stringify([createdAt.toISOString(), id]), 'utf8').toString('base64url');
}

export function decodeCursor(raw: string | undefined): Cursor | null {
  if (raw === undefined || raw === '') return null;
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(raw)) throw badRequest('Invalid cursor');
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw badRequest('Invalid cursor');
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 2 ||
    typeof parsed[0] !== 'string' ||
    typeof parsed[1] !== 'string' ||
    !ISO_RE.test(parsed[0]) ||
    !UUID_RE.test(parsed[1])
  ) {
    throw badRequest('Invalid cursor');
  }
  const createdAt = new Date(parsed[0]);
  if (Number.isNaN(createdAt.getTime())) throw badRequest('Invalid cursor');
  return { createdAt, id: parsed[1].toLowerCase() };
}

/**
 * Given `limit + 1` fetched rows, return the page and the next cursor (if more rows exist).
 */
export function paginate<T extends { created_at: Date; id: string }>(
  rows: T[],
  limit: number,
): { page: T[]; nextCursor: string | null } {
  if (rows.length <= limit) return { page: rows, nextCursor: null };
  const page = rows.slice(0, limit);
  const last = page[page.length - 1]!;
  return { page, nextCursor: encodeCursor(last.created_at, last.id) };
}
