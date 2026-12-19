import type { Request } from 'express';
import type pg from 'pg';
import { withTransaction, type Queryable } from '../../../core/db.js';
import { auditAdmin } from '../auditTrail.js';
import {
  AUDIT_VERIFY_BATCH,
  AUDIT_VERIFY_DEFAULT_ROWS,
  AUDIT_VERIFY_MAX_ROWS,
} from '../constants.js';
import * as auditRepo from '../repo/auditLog.repo.js';
import { GENESIS_HASH, startChain, verifyBatch, type ChainFailure, type ChainRecord } from './auditChain.js';

/**
 * Audit-chain verification service.
 *
 * Runs inside a single READ ONLY, REPEATABLE READ transaction so the whole range is checked
 * against one consistent snapshot even while new records are being appended. The range can be
 * resumed with `fromSeq` so very large logs can be verified incrementally; the anchor for a
 * resumed run is the stored hash of the record immediately before `fromSeq` (an independent
 * verifier should start from the genesis record at least once).
 */

export interface VerifyOptions {
  fromSeq?: string | undefined;
  maxRows?: number | undefined;
}

export interface VerifyResult {
  valid: boolean;
  /** True if verification reached the end of the log as of the snapshot. */
  complete: boolean;
  checked: number;
  firstSeq: string | null;
  lastSeq: string | null;
  lastHash: string | null;
  anchoredAtGenesis: boolean;
  failure: ChainFailure | null;
  /** When not complete and valid, pass this as fromSeq to continue. */
  nextFromSeq: string | null;
}

function toRecord(r: auditRepo.AuditRow): ChainRecord {
  return {
    seq: r.seq,
    occurredAt: r.occurred_at,
    actorId: r.actor_id,
    actorRole: r.actor_role,
    action: r.action,
    targetType: r.target_type,
    targetId: r.target_id,
    ip: r.ip,
    metadata: r.metadata,
    prevHash: r.prev_hash,
    hash: r.hash,
  };
}

/**
 * Verify the chain using `client` (which must already be inside a transaction when a
 * consistent snapshot is required). Exposed for tests and offline tooling.
 */
export async function verifyAuditChainWith(client: Queryable, opts: VerifyOptions = {}): Promise<VerifyResult> {
  const maxRows = Math.min(opts.maxRows ?? AUDIT_VERIFY_DEFAULT_ROWS, AUDIT_VERIFY_MAX_ROWS);
  let after = '0';
  let anchor = GENESIS_HASH;
  let anchoredAtGenesis = true;
  if (opts.fromSeq !== undefined) {
    const prev = await auditRepo.hashBefore(client, opts.fromSeq);
    if (prev) {
      after = prev.seq;
      anchor = prev.hash;
      anchoredAtGenesis = false;
    }
  }

  let progress = startChain(anchor);
  let firstSeq: string | null = null;
  let remaining = maxRows;
  let reachedEnd = false;
  while (remaining > 0) {
    const batchSize = Math.min(AUDIT_VERIFY_BATCH, remaining);
    const rows = await auditRepo.readChainBatch(client, after, batchSize);
    if (rows.length === 0) {
      reachedEnd = true;
      break;
    }
    firstSeq ??= rows[0]!.seq;
    progress = verifyBatch(progress, rows.map(toRecord));
    if (progress.failure) break;
    after = rows[rows.length - 1]!.seq;
    remaining -= rows.length;
    if (rows.length < batchSize) {
      reachedEnd = true;
      break;
    }
  }
  if (!reachedEnd && !progress.failure) {
    // Exactly maxRows consumed: check whether anything remains.
    reachedEnd = (await auditRepo.readChainBatch(client, after, 1)).length === 0;
  }

  const valid = progress.failure === null;
  return {
    valid,
    complete: valid && reachedEnd,
    checked: progress.checked,
    firstSeq,
    lastSeq: progress.lastSeq,
    lastHash: progress.checked > 0 ? progress.expectedPrevHash : null,
    anchoredAtGenesis,
    failure: progress.failure,
    nextFromSeq: valid && !reachedEnd && progress.lastSeq !== null ? (BigInt(progress.lastSeq) + 1n).toString() : null,
  };
}

/** Verify against a fresh consistent snapshot. */
export async function verifyAuditChain(opts: VerifyOptions = {}): Promise<VerifyResult> {
  return withTransaction(
    async (client: pg.PoolClient) => {
      await client.query('SET TRANSACTION READ ONLY');
      return verifyAuditChainWith(client, opts);
    },
    { isolation: 'REPEATABLE READ' },
  );
}

/** HTTP-facing wrapper: verifies, then records who verified what and the outcome. */
export async function verifyAuditChainForRequest(req: Request, opts: VerifyOptions): Promise<VerifyResult> {
  const result = await verifyAuditChain(opts);
  await auditAdmin(req, {
    action: 'audit.verify',
    metadata: {
      checked: result.checked,
      complete: result.complete,
      failureReason: result.failure?.reason ?? null,
      failureSeq: result.failure?.seq ?? null,
      fromSeq: opts.fromSeq ?? null,
      valid: result.valid,
    },
  });
  return result;
}
