/**
 * Keyset pagination cursors.
 *
 * Cursors are opaque to clients but are NOT trusted: they are decoded, schema validated and only
 * ever used as bound parameters. They carry no authorisation information; every query that
 * consumes a cursor is still scoped to the authenticated user.
 *
 * @module auth/cursor
 */
import { z } from 'zod';
import { badRequest } from '../../core/errors.js';

const sessionCursor = z
  .object({
    t: z.string().datetime({ offset: true }),
    id: z.string().uuid(),
  })
  .strict();

const seqCursor = z
  .object({
    // Must fit in a Postgres bigint; an out-of-range value would otherwise surface as a 500.
    s: z
      .string()
      .regex(/^[1-9]\d{0,18}$/)
      .refine((v) => BigInt(v) <= 9_223_372_036_854_775_807n),
  })
  .strict();

export type SessionCursor = z.infer<typeof sessionCursor>;
export type SeqCursor = z.infer<typeof seqCursor>;

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function decode<S extends z.ZodTypeAny>(schema: S, cursor: string): z.infer<S> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw badRequest('Invalid cursor');
  }
  const r = schema.safeParse(parsed);
  if (!r.success) throw badRequest('Invalid cursor');
  return r.data;
}

/** Encode a (created_at, id) cursor for session listings. */
export function encodeSessionCursor(createdAt: Date, id: string): string {
  return encode({ t: createdAt.toISOString(), id });
}

/** Decode and validate a session listing cursor. */
export function decodeSessionCursor(cursor: string): SessionCursor {
  return decode(sessionCursor, cursor);
}

/** Encode an audit_log sequence cursor. */
export function encodeSeqCursor(seq: string): string {
  return encode({ s: seq });
}

/** Decode and validate an audit_log sequence cursor. */
export function decodeSeqCursor(cursor: string): SeqCursor {
  return decode(seqCursor, cursor);
}
