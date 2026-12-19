/**
 * Audit and notification helpers for the cards module.
 *
 * Both are written through the caller's transaction client so that the audit record and the
 * customer notification commit atomically with the state change they describe — there is no
 * window where money moved but the audit chain does not show it.
 *
 * Payloads carry only non-sensitive identifiers: card id, last4, amounts, merchant name.
 * They NEVER contain the PAN, CVV, PIN, fingerprint or ciphertext.
 */

import type { Request } from 'express';
import { audit, auditReq } from '../../core/audit.js';
import type { Queryable } from '../../core/db.js';
import { notify } from '../../core/notify.js';

export type AuditMetadata = Record<string, string | number | boolean | null>;

/** Audit a customer-initiated card action (actor, role and IP come from the request). */
export async function auditCustomer(
  req: Request,
  action: string,
  cardId: string,
  metadata: AuditMetadata,
  client?: Queryable,
): Promise<void> {
  await auditReq(req, { action, targetType: 'card', targetId: cardId, metadata }, client);
}

/** Audit a processor-initiated event (no user actor). */
export async function auditProcessor(
  action: string,
  targetType: 'card' | 'card_authorization' | 'card_processor_event',
  targetId: string,
  metadata: AuditMetadata,
  client: Queryable,
  ip?: string | null,
): Promise<void> {
  await audit({ actorId: null, actorRole: null, action, targetType, targetId, ip: ip ?? null, metadata }, client);
}

/** In-app notification to the card owner, plus a push for security-relevant events. */
export async function notifyOwner(
  ownerId: string,
  template: string,
  payload: AuditMetadata,
  client: Queryable,
  opts: { push?: boolean } = {},
): Promise<void> {
  await notify(ownerId, template, payload, 'inapp', client);
  if (opts.push) await notify(ownerId, template, payload, 'push', client);
}
