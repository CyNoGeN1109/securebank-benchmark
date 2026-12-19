import { z } from 'zod';
import { badRequest } from '../../../core/errors.js';

/**
 * Opaque keyset-pagination cursors.
 *
 * A cursor encodes the (created_at, id) of the last row of a page. The timestamp is carried
 * with full microsecond precision as produced by Postgres (see {@link CURSOR_TS_SQL}) so that
 * rows created within the same millisecond are never skipped or duplicated.
 *
 * Cursors are NOT signed: they carry no authority. Every query that consumes one is still
 * scoped by the authenticated owner, so a forged cursor can only move within the caller's
 * own data.
 */

/** SQL expression producing a canonical UTC timestamp string with microseconds. */
export const CURSOR_TS_SQL = (column: 'created_at' | 't.created_at') =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

const timeCursorSchema = z.tuple([z.string().regex(TS_RE), z.string().uuid()]);

export interface TimeCursor {
  ts: string;
  id: string;
}

export function encodeTimeCursor(ts: string, id: string): string {
  return Buffer.from(JSON.stringify([ts, id]), 'utf8').toString('base64url');
}

/** Decode a (timestamp, uuid) cursor; malformed cursors are a 400, never a 500. */
export function decodeTimeCursor(raw: string | undefined): TimeCursor | undefined {
  if (raw === undefined) return undefined;
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(raw)) throw badRequest('Invalid cursor');
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw badRequest('Invalid cursor');
  }
  const parsed = timeCursorSchema.safeParse(decoded);
  if (!parsed.success) throw badRequest('Invalid cursor');
  const [ts, id] = parsed.data;
  if (Number.isNaN(Date.parse(ts))) throw badRequest('Invalid cursor');
  return { ts, id };
}

/** Numeric cursors for bigserial-keyed tables (notification_outbox). */
export function decodeSerialCursor(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (!/^[1-9]\d{0,17}$/.test(raw)) throw badRequest('Invalid cursor');
  return raw;
}

/** Build the `{ items, nextCursor }` envelope from a page fetched with limit + 1 rows. */
export function pageOf<R, T>(
  rows: R[],
  limit: number,
  map: (row: R) => T,
  cursorOf: (row: R) => string,
): { items: T[]; nextCursor: string | null } {
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const last = pageRows[pageRows.length - 1];
  return {
    items: pageRows.map(map),
    nextCursor: hasMore && last !== undefined ? cursorOf(last) : null,
  };
}
