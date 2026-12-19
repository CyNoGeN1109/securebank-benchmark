import type { Request } from 'express';
import { withTransaction } from '../../../core/db.js';
import { conflict, notFound } from '../../../core/errors.js';
import { notify } from '../../../core/notify.js';
import { auditAdmin } from '../auditTrail.js';
import { decodeCursor, page, timeIdCursor } from '../cursor.js';
import { presentKycQueueItem } from '../presenters.js';
import { actorOf, assertCanActOn } from '../rbac.js';
import * as kycRepo from '../repo/kyc.repo.js';
import type { KycDecisionInput, KycQueueQuery } from '../schemas.js';
import { lockActor } from './actorGuard.js';

/**
 * KYC review queue (compliance+).
 *
 * The kyc module owns `kyc_profiles` and the submission flow; the back office lists submitted
 * profiles (FIFO) and records approve/reject decisions. A reviewer can never decide their own
 * KYC, nor that of a user of equal or higher privilege. Only `submitted` profiles can be
 * decided (compare-and-set), so concurrent reviewers cannot overwrite each other.
 */

export async function listQueue(req: Request, q: KycQueueQuery) {
  const after = decodeCursor(q.cursor, timeIdCursor);
  const rows = await kycRepo.listKycQueue({
    status: q.status,
    after: after ? { ts: after[0], id: after[1] } : undefined,
    fetch: q.limit + 1,
  });
  const result = page(rows, q.limit, presentKycQueueItem, (r) => [r.cursor_ts, r.user_id]);
  await auditAdmin(req, {
    action: 'kyc.queue_view',
    metadata: { status: q.status, resultCount: result.items.length },
  });
  return result;
}

export async function decide(req: Request, userId: string, input: KycDecisionInput) {
  const actor = actorOf(req);
  return withTransaction(async (client) => {
    const reviewer = await lockActor(client, actor, 'kyc:decide');
    const profile = await kycRepo.lockKycProfile(client, userId);
    if (!profile) throw notFound();
    assertCanActOn(reviewer, { id: profile.user_id, role: profile.role });
    if (profile.status !== 'submitted') throw conflict(`KYC profile is ${profile.status}`);
    const to = input.decision === 'approve' ? 'approved' : 'rejected';
    const customerMessage = input.customerMessage ?? null;
    const updated = await kycRepo.recordKycDecision(client, profile.user_id, to, reviewer.id, input.note, customerMessage);
    if (!updated) throw conflict('KYC profile was decided concurrently');
    // Templates defined by the kyc module. Payloads carry no decision text: the customer reads
    // the customer-facing message after signing in; the internal note never leaves the back office.
    const template = to === 'approved' ? 'kyc.approved' : 'kyc.rejected';
    await notify(profile.user_id, template, {}, 'inapp', client);
    await notify(profile.user_id, template, {}, 'email', client);
    await auditAdmin(
      req,
      {
        action: `kyc.${input.decision}`,
        targetType: 'user',
        targetId: profile.user_id,
        metadata: { fromStatus: profile.status, toStatus: to, customerMessage: customerMessage !== null },
      },
      client,
    );
    return {
      userId: profile.user_id,
      status: to,
      reviewedBy: reviewer.id,
      reviewedAt: new Date(updated.reviewed_at).toISOString(),
      reviewNote: input.note,
      customerMessage,
    };
  });
}
