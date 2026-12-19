import { z } from 'zod';
import { badRequest } from '../../core/errors.js';

/**
 * Opaque keyset-pagination cursors.
 *
 * A cursor is the base64url encoding of a small JSON tuple describing the last row of the
 * previous page. Cursors are parsed with a strict schema per endpoint, so a forged cursor can
 * at worst point at a different position in a list the caller is already allowed to read; it
 * can never inject SQL (values are always bound parameters) or widen the result set (all
 * authorization filters are applied independently of the cursor).
 */

const MAX_CURSOR_LENGTH = 200;

export function encodeCursor(values: readonly (string | number)[]): string {
  return Buffer.from(JSON.stringify(values), 'utf8').toString('base64url');
}

/**
 * Decode and validate a cursor. Returns `undefined` when no cursor was supplied and throws 400
 * for anything malformed.
 */
export function decodeCursor<S extends z.ZodTypeAny>(cursor: string | undefined, schema: S): z.infer<S> | undefined {
  if (cursor === undefined) return undefined;
  if (cursor.length === 0 || cursor.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    throw badRequest('Invalid cursor');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw badRequest('Invalid cursor');
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw badRequest('Invalid cursor');
  return parsed.data;
}

const isoTimestamp = z.string().datetime({ offset: true });
const uuid = z.string().uuid();

/** (timestamp, uuid) cursor used by lists ordered by a time column with an id tiebreaker. */
export const timeIdCursor = z.tuple([isoTimestamp, uuid]);

/** Monotonic bigint sequence cursor (audit log). Kept as a digit string to avoid precision loss. */
export const seqCursor = z.tuple([z.string().regex(/^[1-9]\d{0,18}$/)]);

/**
 * Builds the `{ items, nextCursor }` page envelope from `limit + 1` fetched rows.
 */
export function page<Row, Item>(
  rows: Row[],
  limit: number,
  toItem: (row: Row) => Item,
  cursorOf: (row: Row) => readonly (string | number)[],
): { items: Item[]; nextCursor: string | null } {
  const hasMore = rows.length > limit;
  const slice = hasMore ? rows.slice(0, limit) : rows;
  const last = slice[slice.length - 1];
  return {
    items: slice.map(toItem),
    nextCursor: hasMore && last !== undefined ? encodeCursor(cursorOf(last)) : null,
  };
}
