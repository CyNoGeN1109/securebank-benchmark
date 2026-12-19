/**
 * Tamper-evident keyset pagination cursors.
 *
 * A cursor carries the sort key of the last row returned (never an OFFSET) and is bound to the
 * exact query it was issued for: the caller, the account and a digest of the active filters.
 * It is MAC'd with a key derived from the server pepper, so a client cannot forge a cursor to
 * jump into another account's history, change the sort mid-stream, or inject arbitrary values
 * into the keyset predicate. Values are additionally re-validated on decode (defence in depth;
 * they are always passed to SQL as bound parameters anyway).
 *
 * Wire format: `base64url(json) "." base64url(hmac-sha256)`.
 *
 * @module accounts/cursor
 */
import crypto from 'node:crypto';
import { config } from '../../core/config.js';
import { badRequest } from '../../core/errors.js';

/** Cursor format version; bump to invalidate all outstanding cursors. */
const CURSOR_VERSION = 1;

/** Key-derivation label, so cursor MACs can never be confused with other pepper uses. */
const KDF_LABEL = 'securebank/accounts/pagination-cursor/v1';

/** Upper bound on the encoded cursor length accepted from clients. */
export const CURSOR_MAX_LENGTH = 400;

/** Payload carried inside a cursor. */
export interface CursorPayload {
  /** Version. */
  v: number;
  /** Namespace, e.g. `tx` or `stmt`, so cursors cannot be replayed across endpoints. */
  n: string;
  /** Sort identifier the cursor was issued for. */
  s: string;
  /** Keyset values of the last row returned, as strings. */
  k: string[];
  /** Binding digest of (user, scope, filters). */
  b: string;
}

let derivedKey: Buffer | undefined;
let derivedFrom: string | undefined;

function macKey(): Buffer {
  const pepper = config().SESSION_PEPPER;
  if (!derivedKey || derivedFrom !== pepper) {
    derivedKey = crypto.createHmac('sha256', Buffer.from(pepper, 'base64')).update(KDF_LABEL, 'utf8').digest();
    derivedFrom = pepper;
  }
  return derivedKey;
}

function mac(data: string): string {
  return crypto.createHmac('sha256', macKey()).update(data, 'utf8').digest('base64url');
}

/**
 * Compute the binding digest for a cursor. Any change in user, scope (account) or filters
 * produces a different digest, so a cursor is only valid for the query that produced it.
 *
 * @param parts ordered, JSON-serializable binding values
 */
export function cursorBinding(parts: readonly unknown[]): string {
  const canonical = JSON.stringify(parts, (_k, v) => (typeof v === 'bigint' ? `${v.toString()}n` : v));
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('base64url').slice(0, 22);
}

/** Encode and sign a cursor. */
export function encodeCursor(namespace: string, sort: string, keys: string[], binding: string): string {
  const payload: CursorPayload = { v: CURSOR_VERSION, n: namespace, s: sort, k: keys, b: binding };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${body}.${mac(body)}`;
}

/**
 * Verify and decode a cursor. Any malformed, forged, cross-endpoint or cross-query cursor is
 * rejected with the same generic 400 so the response does not act as a MAC oracle.
 *
 * @param raw cursor string from the client
 * @param expected namespace, sort and binding the cursor must match
 * @param keyValidators one validator per keyset column; all must pass
 * @throws AppError 400 `Invalid cursor`
 */
export function decodeCursor(
  raw: string,
  expected: { namespace: string; sort: string; binding: string },
  keyValidators: ReadonlyArray<(v: string) => boolean>,
): string[] {
  const invalid = () => badRequest('Invalid cursor');
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > CURSOR_MAX_LENGTH) throw invalid();
  const dot = raw.indexOf('.');
  if (dot <= 0 || dot !== raw.lastIndexOf('.')) throw invalid();
  const body = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  if (!/^[A-Za-z0-9_-]+$/.test(body) || !/^[A-Za-z0-9_-]{43}$/.test(sig)) throw invalid();

  const expectedSig = Buffer.from(mac(body), 'utf8');
  const givenSig = Buffer.from(sig, 'utf8');
  if (expectedSig.length !== givenSig.length || !crypto.timingSafeEqual(expectedSig, givenSig)) throw invalid();

  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    throw invalid();
  }
  if (!isPayload(payload)) throw invalid();
  if (payload.v !== CURSOR_VERSION) throw invalid();
  if (payload.n !== expected.namespace || payload.s !== expected.sort || payload.b !== expected.binding) {
    throw invalid();
  }
  if (payload.k.length !== keyValidators.length) throw invalid();
  for (let i = 0; i < keyValidators.length; i++) {
    if (!keyValidators[i]!(payload.k[i]!)) throw invalid();
  }
  return payload.k;
}

function isPayload(p: unknown): p is CursorPayload {
  if (typeof p !== 'object' || p === null || Array.isArray(p)) return false;
  const o = p as Record<string, unknown>;
  return (
    typeof o.v === 'number' &&
    typeof o.n === 'string' &&
    typeof o.s === 'string' &&
    typeof o.b === 'string' &&
    Array.isArray(o.k) &&
    o.k.length <= 4 &&
    o.k.every((x) => typeof x === 'string' && x.length <= 64)
  );
}

/** Keyset validators shared by endpoints. */
export const keyValidators = {
  /** Positive bigint id (ledger_entries.id). */
  bigintId: (v: string) => /^[1-9]\d{0,18}$/.test(v),
  /** Signed bigint amount in minor units. */
  signedMinor: (v: string) => /^-?(0|[1-9]\d{0,18})$/.test(v),
  /** Canonical UTC timestamp with microseconds, as produced by our SQL `to_char`. */
  utcMicros: (v: string) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(v) && !Number.isNaN(Date.parse(v)),
  /** `YYYY-MM-DD`. */
  isoDate: (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)),
  /** UUID. */
  uuid: (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v),
} as const;
