import { getPool, query, queryOne, type Queryable } from '../../../core/db.js';
import { escapeLike } from './users.repo.js';

/**
 * Read-only access to the hash-chained `audit_log` (owned by core). Nothing in this module ever
 * writes to audit_log except through core/audit.ts.
 */

export interface AuditRow {
  seq: string;
  occurred_at: Date;
  actor_id: string | null;
  actor_role: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  ip: string | null;
  metadata: unknown;
  prev_hash: string;
  hash: string;
}

const AUDIT_COLUMNS = `seq, occurred_at, actor_id, actor_role, action, target_type, target_id, ip,
  metadata, prev_hash, hash`;

export interface AuditFilter {
  actorId?: string | undefined;
  targetType?: string | undefined;
  targetId?: string | undefined;
  action?: string | undefined;
  actionPrefix?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  /**
   * Restricts results to records about one subject: rows where the subject is the actor or
   * the target. Used to scope support staff to a single customer's history.
   */
  subjectUserId?: string | undefined;
  /**
   * When true, records the subject authored only count while they acted as a customer
   * (`actor_role = 'customer'`). A user who was formerly staff therefore does not expose their
   * past back-office activity (searches, views of other customers, approvals) to support.
   */
  subjectAsCustomerOnly?: boolean | undefined;
  beforeSeq?: string | undefined;
  fetch: number;
}

/** Filtered audit query, newest first, keyset-paginated on seq. */
export async function queryAuditLog(f: AuditFilter): Promise<AuditRow[]> {
  const prefix = f.actionPrefix !== undefined ? `${escapeLike(f.actionPrefix)}%` : null;
  return query<AuditRow>(
    `SELECT ${AUDIT_COLUMNS}
       FROM audit_log
      WHERE ($1::uuid IS NULL OR actor_id = $1::uuid)
        AND ($2::text IS NULL OR target_type = $2::text)
        AND ($3::text IS NULL OR target_id = $3::text)
        AND ($4::text IS NULL OR action = $4::text)
        AND ($5::text IS NULL OR action LIKE $5::text ESCAPE '\\')
        AND ($6::timestamptz IS NULL OR occurred_at >= $6::timestamptz)
        AND ($7::timestamptz IS NULL OR occurred_at <= $7::timestamptz)
        AND ($8::uuid IS NULL
             OR (actor_id = $8::uuid AND (NOT $11::boolean OR actor_role = 'customer'))
             OR (target_type = 'user' AND target_id = $8::text))
        AND ($9::bigint IS NULL OR seq < $9::bigint)
      ORDER BY seq DESC
      LIMIT $10`,
    [f.actorId ?? null, f.targetType ?? null, f.targetId ?? null, f.action ?? null, prefix, f.from ?? null,
      f.to ?? null, f.subjectUserId ?? null, f.beforeSeq ?? null, f.fetch, f.subjectAsCustomerOnly === true],
  );
}

/** Ascending batch of chain rows strictly after `afterSeq` (use '0' to start at the beginning). */
export async function readChainBatch(client: Queryable, afterSeq: string, limit: number): Promise<AuditRow[]> {
  return query<AuditRow>(
    `SELECT ${AUDIT_COLUMNS} FROM audit_log WHERE seq > $1::bigint ORDER BY seq ASC LIMIT $2`,
    [afterSeq, limit],
    client,
  );
}

/** Hash of the last record strictly before `seq`, or undefined if there is none. */
export async function hashBefore(client: Queryable, seq: string): Promise<{ seq: string; hash: string } | undefined> {
  return queryOne<{ seq: string; hash: string }>(
    'SELECT seq, hash FROM audit_log WHERE seq < $1::bigint ORDER BY seq DESC LIMIT 1',
    [seq],
    client,
  );
}

/** Highest sequence number currently in the log. */
export async function maxSeq(client: Queryable = getPool()): Promise<string | null> {
  const row = await queryOne<{ seq: string | null }>('SELECT max(seq) AS seq FROM audit_log', [], client);
  return row?.seq ?? null;
}
