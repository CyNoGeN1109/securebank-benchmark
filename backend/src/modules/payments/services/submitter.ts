/**
 * Submits pending external transfers to the clearing network.
 *
 * A transfer is eligible once it has been pending for the hold period (the customer's
 * cancellation window). Rows are claimed with FOR UPDATE SKIP LOCKED, so a customer cancel
 * that holds the row lock simply causes the submitter to skip it this tick, and the
 * compare-and-set transition guarantees a transfer is either cancelled or submitted, never both.
 *
 * Network submission itself is modelled as assigning a unique network reference; the
 * clearing network later reports the outcome via the signed webhook.
 */
import crypto from 'node:crypto';
import { withPaymentsTransaction } from '../txn.js';
import { logger } from '../../../core/logger.js';
import { AUDIT, EXTERNAL_SUBMISSION_HOLD_SECONDS, SUBMITTER_BATCH_SIZE, TEMPLATES } from '../constants.js';
import { auditSystem, money, notifyUser } from '../events.js';
import { claimSubmittable, insertTransferEvent, transitionStatus } from '../repo/transfersRepo.js';
import { canTransition } from '../stateMachine.js';

const REF_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** Unbiased random network reference: "SBN" + 20 base-36 characters. */
export function newNetworkReference(): string {
  let out = 'SBN';
  while (out.length < 23) {
    const bytes = crypto.randomBytes(32);
    for (const b of bytes) {
      // 252 = 7 * 36: reject values that would bias the modulo.
      if (b >= 252) continue;
      out += REF_ALPHABET[b % 36];
      if (out.length === 23) break;
    }
  }
  return out;
}

export async function submitPendingExternalTransfers(
  opts: { holdSeconds?: number; batch?: number } = {},
): Promise<number> {
  const holdSeconds = opts.holdSeconds ?? EXTERNAL_SUBMISSION_HOLD_SECONDS;
  const batch = opts.batch ?? SUBMITTER_BATCH_SIZE;
  const submitted = await withPaymentsTransaction(async (client) => {
    const rows = await claimSubmittable(client, holdSeconds, batch);
    let n = 0;
    for (const t of rows) {
      if (!canTransition(t.kind, t.status, 'submitted')) continue;
      const updated = await transitionStatus(client, t.id, 'pending', 'submitted', {
        networkReference: newNetworkReference(),
      });
      if (!updated) continue;
      await insertTransferEvent(client, {
        transferId: t.id,
        from: 'pending',
        to: 'submitted',
        actorType: 'system',
        actorId: null,
        reason: 'submitted to clearing network',
      });
      await auditSystem(client, {
        action: AUDIT.transferSubmitted,
        targetType: 'transfer',
        targetId: t.id,
        metadata: { networkReference: updated.network_reference, ownerId: t.owner_id },
      });
      await notifyUser(client, t.owner_id, TEMPLATES.transferSubmitted, {
        transferId: t.id,
        ...money(t.amount_minor, t.currency),
      });
      n += 1;
    }
    return n;
  });
  if (submitted) logger.info({ submitted }, 'external transfers submitted');
  return submitted;
}
