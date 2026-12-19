import { getPool, type Queryable } from './db.js';
import net from 'node:net';
import { sha256Hex } from './crypto.js';
import type { Request } from 'express';

export interface AuditEvent {
  actorId?: string | null;
  actorRole?: string | null;
  action: string;
  targetType?: string;
  targetId?: string;
  ip?: string | null;
  metadata?: Record<string, unknown>;
}

export const AUDIT_GENESIS_HASH = '0'.repeat(64);
const GENESIS = AUDIT_GENESIS_HASH;

/**
 * Deep copy with every object's keys sorted lexicographically. Metadata is stored as JSONB,
 * which does not preserve key order, so the hash must be computed over a canonical ordering
 * that a verifier can reproduce from the stored row.
 */
export function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as object).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = canonicalizeJson(v);
    }
    return out;
  }
  return value;
}

export interface AuditHashInput {
  occurredAt: string;
  actorId: string | null;
  actorRole: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  ip: string | null;
  metadata: unknown;
}

/** The single definition of an audit record hash, shared by the writer and every verifier. */
export function computeAuditHash(prevHash: string, r: AuditHashInput): string {
  return sha256Hex(
    JSON.stringify([
      prevHash,
      r.occurredAt,
      r.actorId,
      r.actorRole,
      r.action,
      r.targetType,
      r.targetId,
      r.ip,
      canonicalizeJson(r.metadata ?? {}),
    ]),
  );
}

/**
 * Append a hash-chained audit record. Serialized via an advisory transaction lock so
 * the chain stays linear. Pass `client` to make the audit write part of the caller's
 * transaction (preferred for money movement so the audit commits atomically).
 */
export async function audit(ev: AuditEvent, client?: Queryable): Promise<void> {
  const run = async (c: Queryable) => {
    // Row lock on the chain head serializes writers (see migration 020). Under SERIALIZABLE a
    // concurrent head update raises 40001, which withTransaction retries.
    const head = await c.query<{ hash: string }>('SELECT hash FROM audit_chain_head WHERE id = 1 FOR UPDATE');
    const prevHash = head.rows[0]?.hash ?? GENESIS;
    const occurredAt = new Date().toISOString();
    // Normalize the IP exactly as the inet column will read it back (host()), so the hash
    // can be recomputed from the stored row. Invalid strings are dropped (never cast in SQL,
    // which would abort the caller's transaction).
    let ip: string | null = null;
    if (ev.ip && net.isIP(ev.ip)) {
      const r = await c.query<{ ip: string }>('SELECT host($1::inet) AS ip', [ev.ip]);
      ip = r.rows[0]?.ip ?? null;
    }
    // Round-trip through JSON so the hashed value is exactly what JSONB will store.
    const metadata = JSON.parse(JSON.stringify(ev.metadata ?? {})) as Record<string, unknown>;
    const hash = computeAuditHash(prevHash, {
      occurredAt,
      actorId: ev.actorId ?? null,
      actorRole: ev.actorRole ?? null,
      action: ev.action,
      targetType: ev.targetType ?? null,
      targetId: ev.targetId ?? null,
      ip,
      metadata,
    });
    await c.query(
      `INSERT INTO audit_log (occurred_at, actor_id, actor_role, action, target_type, target_id, ip, metadata, prev_hash, hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [occurredAt, ev.actorId ?? null, ev.actorRole ?? null, ev.action, ev.targetType ?? null, ev.targetId ?? null,
        ip, metadata, prevHash, hash],
    );
    await c.query('UPDATE audit_chain_head SET hash = $1 WHERE id = 1', [hash]);
  };
  if (client) return run(client);
  const c = await getPool().connect();
  try {
    await c.query('BEGIN');
    await run(c);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

/** Convenience: audit from a request context. */
export function auditReq(req: Request, ev: Omit<AuditEvent, 'actorId' | 'actorRole' | 'ip'>, client?: Queryable) {
  return audit(
    { ...ev, actorId: req.auth?.userId ?? null, actorRole: req.auth?.role ?? null, ip: req.ip ?? null },
    client,
  );
}
