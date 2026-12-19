/**
 * Payee management.
 *
 * Adding a beneficiary is one of the highest-risk actions in online banking (account
 * takeover -> add mule payee -> drain). Controls applied here:
 *   - route requires a fresh step-up and is rate limited per customer;
 *   - routing number checksum + account number format validation (schemas.ts);
 *   - duplicate detection via an owner-scoped keyed fingerprint, without decryption;
 *   - a cap on active payees per customer;
 *   - a 24h cooling-off window during which transfers to the payee are capped
 *     (see services/limits.ts);
 *   - the account number is encrypted at rest with a row-bound AAD and never returned;
 *   - the customer is notified out-of-band (email) and the action is audited.
 */
import crypto from 'node:crypto';
import { AppError, conflict, notFound, unprocessable } from '../../../core/errors.js';
import { getPool } from '../../../core/db.js';
import { withPaymentsTransaction } from '../txn.js';
import { AUDIT, MAX_ACTIVE_PAYEES, PAYEE_COOLING_OFF_HOURS, TEMPLATES } from '../constants.js';
import { decodeCursor, paginate } from '../cursor.js';
import { payeeDto, type PayeeDto } from '../dto.js';
import { auditActor, auditDetached, notifyUser } from '../events.js';
import { encryptPayeeAccountNumber, payeeFingerprint } from '../payeeCrypto.js';
import { maskAccountNumber } from '../routing.js';
import { lockCustomerForPayments } from '../repo/accountsRepo.js';
import {
  countActivePayees,
  findActiveByFingerprint,
  findActivePayee,
  insertPayee,
  listActivePayees,
  softDeletePayee,
} from '../repo/payeesRepo.js';
import { cancelSchedulesForPayee } from '../repo/scheduledRepo.js';
import type { CreatePayeeInput } from '../schemas.js';
import type { Actor } from '../types.js';

export async function createPayee(actor: Actor, input: CreatePayeeInput): Promise<PayeeDto> {
  const fingerprint = payeeFingerprint(actor.userId, input.routingNumber, input.accountNumber);
  try {
    return await withPaymentsTransaction(async (client) => {
      await lockCustomerForPayments(client, actor.userId);

      const dup = await findActiveByFingerprint(client, actor.userId, fingerprint);
      if (dup) throw conflict('A payee with these account details already exists');

      if ((await countActivePayees(client, actor.userId)) >= MAX_ACTIVE_PAYEES) {
        throw unprocessable(`You can have at most ${MAX_ACTIVE_PAYEES} payees`, 'PAYEE_LIMIT');
      }

      const id = crypto.randomUUID();
      const row = await insertPayee(client, {
        id,
        ownerId: actor.userId,
        name: input.name,
        nickname: input.nickname ?? null,
        accountNumberEnc: encryptPayeeAccountNumber(id, input.accountNumber),
        last4: input.accountNumber.slice(-4),
        fingerprint,
        routingNumber: input.routingNumber,
        coolingOffHours: PAYEE_COOLING_OFF_HOURS,
      });

      await auditActor(client, actor, {
        action: AUDIT.payeeCreated,
        targetType: 'payee',
        targetId: id,
        metadata: {
          routingNumber: input.routingNumber,
          accountLast4: row.account_number_last4,
          coolingOffUntil: new Date(row.cooling_off_until).toISOString(),
        },
      });
      // Out-of-band alert so a customer whose session was hijacked learns about it.
      await notifyUser(
        client,
        actor.userId,
        TEMPLATES.payeeAdded,
        { payeeId: id, name: row.name, account: maskAccountNumber(row.account_number_last4) },
        'email',
      );
      return payeeDto(row);
    });
  } catch (err) {
    // Unique index race (two concurrent identical creates) surfaces as the same 409.
    const isDuplicate =
      (err instanceof AppError && err.code === 'CONFLICT') || (err as { code?: string } | null)?.code === '23505';
    if (isDuplicate) {
      await auditDetached(actor, { action: AUDIT.payeeDuplicate, targetType: 'payee' });
      throw conflict('A payee with these account details already exists');
    }
    throw err;
  }
}

export async function listPayees(
  actor: Actor,
  limit: number,
  rawCursor: string | undefined,
): Promise<{ items: PayeeDto[]; nextCursor: string | null }> {
  const rows = await listActivePayees(getPool(), actor.userId, limit, decodeCursor(rawCursor));
  const { page, nextCursor } = paginate(rows, limit);
  const now = new Date();
  return { items: page.map((p) => payeeDto(p, now)), nextCursor };
}

export async function getPayee(actor: Actor, payeeId: string): Promise<PayeeDto> {
  const row = await findActivePayee(getPool(), payeeId, actor.userId);
  if (!row) throw notFound('Payee not found');
  return payeeDto(row);
}

/**
 * Soft-delete a payee. Pending transfers already in flight are unaffected (they can still be
 * cancelled individually); live schedules targeting the payee are cancelled.
 */
export async function deletePayee(actor: Actor, payeeId: string): Promise<void> {
  await withPaymentsTransaction(async (client) => {
    const row = await softDeletePayee(client, payeeId, actor.userId);
    if (!row) throw notFound('Payee not found');
    const cancelled = await cancelSchedulesForPayee(client, payeeId, actor.userId);
    await auditActor(client, actor, {
      action: AUDIT.payeeDeleted,
      targetType: 'payee',
      targetId: payeeId,
      metadata: { cancelledSchedules: cancelled },
    });
    await notifyUser(client, actor.userId, TEMPLATES.payeeRemoved, {
      payeeId,
      name: row.name,
      account: maskAccountNumber(row.account_number_last4),
      cancelledSchedules: cancelled.length,
    });
  });
}
