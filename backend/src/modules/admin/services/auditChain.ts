import { AUDIT_GENESIS_HASH, computeAuditHash } from '../../../core/audit.js';

/**
 * Pure functions for verifying the hash-chained audit log written by core/audit.ts.
 *
 * The hash definition lives in exactly one place, core/audit.computeAuditHash, which hashes the
 * record fields together with a key-sorted (canonical) copy of the metadata. Because JSONB does
 * not preserve key order, canonicalisation is what makes a stored record re-hash to the same
 * value; the verifier therefore never needs to guess serialisation orders.
 */

export const GENESIS_HASH = AUDIT_GENESIS_HASH;

/** One audit record as read back from the database. */
export interface ChainRecord {
  seq: string;
  occurredAt: Date | string;
  actorId: string | null;
  actorRole: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  ip: string | null;
  metadata: unknown;
  prevHash: string;
  hash: string;
}

function isoOf(d: Date | string): string {
  return (d instanceof Date ? d : new Date(d)).toISOString();
}

/** Hash of a record exactly as core/audit.ts computes it. */
export function computeRecordHash(prevHash: string, r: Omit<ChainRecord, 'hash' | 'prevHash' | 'seq'>): string {
  return computeAuditHash(prevHash, {
    occurredAt: isoOf(r.occurredAt),
    actorId: r.actorId ?? null,
    actorRole: r.actorRole ?? null,
    action: r.action,
    targetType: r.targetType ?? null,
    targetId: r.targetId ?? null,
    ip: r.ip ?? null,
    metadata: r.metadata ?? {},
  });
}

export type ChainFailureReason = 'PREV_HASH_MISMATCH' | 'HASH_MISMATCH';

export interface ChainFailure {
  seq: string;
  reason: ChainFailureReason;
  expectedPrevHash?: string;
  storedPrevHash?: string;
}

export interface ChainProgress {
  checked: number;
  lastSeq: string | null;
  /** Hash the next record must reference as its prev_hash. */
  expectedPrevHash: string;
  failure: ChainFailure | null;
}

/** Starts a verification run anchored at `prevHash` (the hash preceding the first record checked). */
export function startChain(prevHash: string = GENESIS_HASH): ChainProgress {
  return { checked: 0, lastSeq: null, expectedPrevHash: prevHash, failure: null };
}

/**
 * Verify a batch of consecutive records (ascending seq), continuing from `progress`. Stops at
 * the first failure: records after a break are not anchored to the verified prefix and their
 * validity is meaningless.
 */
export function verifyBatch(progress: ChainProgress, records: readonly ChainRecord[]): ChainProgress {
  const p = { ...progress };
  if (p.failure) return p;
  for (const rec of records) {
    if (rec.prevHash !== p.expectedPrevHash) {
      p.failure = {
        seq: rec.seq,
        reason: 'PREV_HASH_MISMATCH',
        expectedPrevHash: p.expectedPrevHash,
        storedPrevHash: rec.prevHash,
      };
      return p;
    }
    if (computeRecordHash(rec.prevHash, rec) !== rec.hash) {
      p.failure = { seq: rec.seq, reason: 'HASH_MISMATCH' };
      return p;
    }
    p.checked++;
    p.lastSeq = rec.seq;
    p.expectedPrevHash = rec.hash;
  }
  return p;
}
