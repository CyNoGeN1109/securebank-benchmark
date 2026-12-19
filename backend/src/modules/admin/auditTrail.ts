import type { Request } from 'express';
import { auditReq } from '../../core/audit.js';
import type { Queryable } from '../../core/db.js';
import { maybeAccessReasonOf, accessReasonOf } from './accessReason.js';

/**
 * Audit helpers for the admin module.
 *
 * All admin audit events:
 *  - use the `admin.` action namespace;
 *  - carry the validated `X-Access-Reason` in `metadata.accessReason`;
 *  - have their metadata keys pre-sorted into PostgreSQL JSONB key order.
 *
 * The last point matters for chain verification. core/audit.ts hashes `JSON.stringify(metadata)`
 * using the object's insertion order, but the column is JSONB, which stores keys sorted by
 * (byte length, bytes). Emitting keys in JSONB order means the stored record re-serialises to
 * exactly the hashed bytes, so verification of admin events never needs the slow path in
 * services/auditChain.ts.
 */

export type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue };

/** Compare two object keys the way JSONB orders them: shorter first, then bytewise. */
export function compareJsonbKeys(a: string, b: string): number {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return ab.length - bb.length;
  return Buffer.compare(ab, bb);
}

/**
 * Deep-copies a JSON-compatible value with every object's keys in JSONB order. Values that do
 * not survive JSON (undefined, functions, symbols) are dropped; bigint is rendered as a string.
 * The copy is built on null-prototype objects so hostile keys cannot pollute prototypes.
 */
export function toJsonbOrder(value: unknown): JsonValue {
  if (value === null) return null;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((v) => (v === undefined ? null : toJsonbOrder(v)));
  if (typeof value === 'object') {
    const out: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>;
    const keys = Object.keys(value as object).sort(compareJsonbKeys);
    for (const k of keys) {
      const v = (value as Record<string, unknown>)[k];
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      out[k] = toJsonbOrder(v);
    }
    return out;
  }
  return null;
}

export interface AdminAuditEvent {
  /** Action name WITHOUT the `admin.` prefix, e.g. `user.lock`. */
  action: string;
  targetType?: string;
  targetId?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Write an admin audit record attributed to the requesting staff member. Pass the transaction
 * client for mutations so the audit record commits atomically with the change it describes.
 */
export async function auditAdmin(req: Request, ev: AdminAuditEvent, client?: Queryable): Promise<void> {
  const metadata = toJsonbOrder({ ...(ev.metadata ?? {}), accessReason: accessReasonOf(req) }) as Record<string, unknown>;
  await auditReq(
    req,
    {
      action: `admin.${ev.action}`,
      ...(ev.targetType !== undefined ? { targetType: ev.targetType } : {}),
      ...(ev.targetId !== undefined ? { targetId: ev.targetId } : {}),
      metadata,
    },
    client,
  );
}

/** Record an authorization denial for an authenticated user (no client: standalone write). */
export async function auditDenied(req: Request, permission: string): Promise<void> {
  const metadata = toJsonbOrder({
    permission,
    method: req.method,
    path: req.baseUrl + (req.route?.path ?? req.path),
    accessReason: maybeAccessReasonOf(req),
  }) as Record<string, unknown>;
  await auditReq(req, { action: 'admin.access_denied', metadata });
}
