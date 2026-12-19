/**
 * Audit + notification emission for payments.
 *
 * Every money movement writes an audit record and enqueues a notification inside the same
 * database transaction as the ledger posting, so they commit or roll back together.
 * Payloads contain only non-secret, display-safe values: masked account numbers, amounts,
 * ids of the recipient's own objects.
 */
import type pg from 'pg';
import { audit, type AuditEvent } from '../../core/audit.js';
import { notify } from '../../core/notify.js';
import { formatMinor } from '../../core/money.js';
import { logger } from '../../core/logger.js';
import type { Actor } from './types.js';

/** Audit from an actor, within the given transaction. */
export async function auditActor(
  client: pg.PoolClient | undefined,
  actor: Actor,
  ev: Omit<AuditEvent, 'actorId' | 'actorRole' | 'ip'>,
): Promise<void> {
  await audit(
    {
      ...ev,
      actorId: actor.channel === 'system' ? null : actor.userId,
      actorRole: actor.channel === 'system' ? null : actor.role,
      ip: actor.ip,
      metadata: { ...(ev.metadata ?? {}), channel: actor.channel, onBehalfOf: actor.userId },
    },
    client,
  );
}

/** Audit a system/network originated event (no human actor). */
export async function auditSystem(
  client: pg.PoolClient | undefined,
  ev: Omit<AuditEvent, 'actorId' | 'actorRole'>,
): Promise<void> {
  await audit({ ...ev, actorId: null, actorRole: null }, client);
}

/**
 * Best-effort audit outside of a transaction, used to record rejected attempts after the
 * main transaction rolled back. Failures are logged, never thrown, so they cannot mask the
 * original error returned to the client.
 */
export async function auditDetached(actor: Actor, ev: Omit<AuditEvent, 'actorId' | 'actorRole' | 'ip'>): Promise<void> {
  try {
    await auditActor(undefined, actor, ev);
  } catch (err) {
    logger.error({ err, action: ev.action }, 'failed to write detached audit record');
  }
}

export async function notifyUser(
  client: pg.PoolClient,
  userId: string,
  template: string,
  payload: Record<string, unknown>,
  channel: 'email' | 'sms' | 'push' | 'inapp' = 'inapp',
): Promise<void> {
  await notify(userId, template, payload, channel, client);
}

/** Display amount payload fragment. */
export function money(amountMinor: bigint | string, currency: string): { amount: string; currency: string } {
  return { amount: formatMinor(typeof amountMinor === 'string' ? BigInt(amountMinor) : amountMinor), currency };
}
