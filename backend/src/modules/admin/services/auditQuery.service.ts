import type { Request } from 'express';
import { forbidden } from '../../../core/errors.js';
import { auditAdmin } from '../auditTrail.js';
import { decodeCursor, page, seqCursor } from '../cursor.js';
import { presentAuditRow } from '../presenters.js';
import { actorOf, hasPermission } from '../rbac.js';
import * as auditRepo from '../repo/auditLog.repo.js';
import * as usersRepo from '../repo/users.repo.js';
import type { AuditQuery } from '../schemas.js';

/**
 * Audit log search.
 *
 * Scoping:
 *  - `audit:read:all` (compliance, admin): any filter combination.
 *  - `audit:read:customer` (support): must name a `userId` that belongs to a customer, and only
 *    records where that customer is the actor (while acting as a customer) or the target are
 *    returned, with IP addresses masked to their network. Support therefore cannot browse
 *    staff activity (including a demoted former staff member's) or other customers' history.
 *
 * Results are newest first with keyset pagination on `seq`. The query itself is audited.
 */
export async function searchAudit(req: Request, q: AuditQuery) {
  const actor = actorOf(req);
  const canReadAll = hasPermission(actor.role, 'audit:read:all');
  if (!canReadAll) {
    if (!hasPermission(actor.role, 'audit:read:customer') || q.userId === undefined) {
      throw forbidden('A customer userId filter is required');
    }
    const subject = await usersRepo.findUserById(q.userId);
    if (!subject || subject.role !== 'customer') throw forbidden('You may only view audit records of customers');
  }

  const after = decodeCursor(q.cursor, seqCursor);
  const rows = await auditRepo.queryAuditLog({
    actorId: q.actorId,
    targetType: q.targetType,
    targetId: q.targetId,
    action: q.action,
    actionPrefix: q.actionPrefix,
    from: q.from,
    to: q.to,
    subjectUserId: q.userId,
    subjectAsCustomerOnly: !canReadAll,
    beforeSeq: after?.[0],
    fetch: q.limit + 1,
  });
  const result = page(rows, q.limit, (r) => presentAuditRow(r, { maskIp: !canReadAll }), (r) => [r.seq]);

  await auditAdmin(req, {
    action: 'audit.query',
    ...(q.userId ? { targetType: 'user', targetId: q.userId } : {}),
    metadata: {
      filters: {
        action: q.action ?? null,
        actionPrefix: q.actionPrefix ?? null,
        actorId: q.actorId ?? null,
        from: q.from ?? null,
        targetId: q.targetId ?? null,
        targetType: q.targetType ?? null,
        to: q.to ?? null,
        userId: q.userId ?? null,
      },
      resultCount: result.items.length,
      scope: canReadAll ? 'all' : 'customer',
    },
  });
  return result;
}
