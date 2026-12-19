/**
 * Clearing-network webhook processing.
 *
 * Authenticity: `X-SB-Signature` must be the hex HMAC-SHA256, under WEBHOOK_SIGNING_SECRET,
 * of `${X-SB-Timestamp}.${rawBody}`. The raw bytes are verified before any parsing. The
 * comparison is constant-time over fixed-length digests.
 *
 * Freshness: the timestamp must be within ±WEBHOOK_TOLERANCE_SECONDS of server time.
 *
 * Replay / duplicate delivery: every event id is recorded in `payment_webhook_events` in the
 * same transaction as the state change. A redelivery with an identical payload is
 * acknowledged without effect; reuse of an event id with a different payload is rejected.
 *
 * Integrity of the instruction: the event must reference an external transfer whose network
 * reference, amount and currency all match what we submitted.
 *
 * State changes are idempotent: settling an already-settled transfer, or returning an
 * already-returned one, is a recorded no-op.
 */
import crypto from 'node:crypto';
import { AppError, conflict, notFound } from '../../../core/errors.js';
import { config } from '../../../core/config.js';
import { withPaymentsTransaction } from '../txn.js';
import { safeEqual, sha256Hex } from '../../../core/crypto.js';
import { reverse } from '../../../core/ledger.js';
import { formatMinor } from '../../../core/money.js';
import { AUDIT, TEMPLATES, WEBHOOK_TOLERANCE_SECONDS } from '../constants.js';
import { auditSystem, money, notifyUser } from '../events.js';
import { findTransferForUpdate, insertTransferEvent, transitionStatus } from '../repo/transfersRepo.js';
import { findEvent, recordEventOnce } from '../repo/webhookEventsRepo.js';
import { canTransition, type TransferStatus } from '../stateMachine.js';
import type { PaymentWebhookEvent } from '../schemas.js';
import type { TransferRow } from '../types.js';

export const TIMESTAMP_HEADER = 'x-sb-timestamp';
export const SIGNATURE_HEADER = 'x-sb-signature';

export type SignatureFailure = 'MISSING' | 'MALFORMED' | 'STALE' | 'MISMATCH';

export class WebhookAuthError extends AppError {
  constructor(public readonly reason: SignatureFailure) {
    // The reason is recorded in the audit log but not disclosed to the caller.
    super(401, 'INVALID_SIGNATURE', 'Invalid webhook signature');
  }
}

/** Compute the expected signature for a timestamp + raw body. Exposed for tests/tools. */
export function signWebhook(secretB64: string, timestamp: string, rawBody: Buffer): string {
  return crypto
    .createHmac('sha256', Buffer.from(secretB64, 'base64'))
    .update(Buffer.from(`${timestamp}.`, 'utf8'))
    .update(rawBody)
    .digest('hex');
}

/**
 * Verify the signature headers over the raw body. Returns the signed timestamp on success.
 */
export function verifyWebhookSignature(
  timestampHeader: string | undefined,
  signatureHeader: string | undefined,
  rawBody: Buffer,
  nowMs: number = Date.now(),
): Date {
  if (!timestampHeader || !signatureHeader) throw new WebhookAuthError('MISSING');
  if (!/^[0-9]{1,12}$/.test(timestampHeader)) throw new WebhookAuthError('MALFORMED');
  if (!/^[0-9a-fA-F]{64}$/.test(signatureHeader)) throw new WebhookAuthError('MALFORMED');

  const ts = Number.parseInt(timestampHeader, 10);
  const skew = Math.abs(Math.floor(nowMs / 1000) - ts);
  if (!Number.isSafeInteger(ts) || skew > WEBHOOK_TOLERANCE_SECONDS) throw new WebhookAuthError('STALE');

  const expected = Buffer.from(signWebhook(config().WEBHOOK_SIGNING_SECRET, timestampHeader, rawBody), 'hex');
  const provided = Buffer.from(signatureHeader, 'hex');
  if (expected.length !== provided.length || !crypto.timingSafeEqual(expected, provided)) {
    throw new WebhookAuthError('MISMATCH');
  }
  return new Date(ts * 1000);
}

export interface WebhookResult {
  received: true;
  duplicate: boolean;
  outcome: 'applied' | 'noop';
  transferStatus: TransferStatus;
}

function assertMatchesTransfer(t: TransferRow, ev: PaymentWebhookEvent): void {
  if (!t.network_reference || !safeEqual(t.network_reference, ev.data.networkReference)) {
    throw new AppError(422, 'REFERENCE_MISMATCH', 'Event does not match the transfer');
  }
  if (formatMinor(BigInt(t.amount_minor)) !== ev.data.amount || t.currency !== ev.data.currency) {
    throw new AppError(422, 'AMOUNT_MISMATCH', 'Event does not match the transfer');
  }
}

/** Decide what an event does to a transfer in its current state. */
function plan(t: TransferRow, ev: PaymentWebhookEvent): { target: TransferStatus; outcome: 'applied' | 'noop' } {
  if (ev.type === 'transfer.settled') {
    if (t.status === 'settled' || t.status === 'returned') return { target: t.status, outcome: 'noop' };
    if (!canTransition(t.kind, t.status, 'settled')) throw conflict(`Transfer in status ${t.status} cannot settle`);
    return { target: 'settled', outcome: 'applied' };
  }
  if (t.status === 'returned') return { target: 'returned', outcome: 'noop' };
  if (!canTransition(t.kind, t.status, 'returned')) throw conflict(`Transfer in status ${t.status} cannot be returned`);
  return { target: 'returned', outcome: 'applied' };
}

/**
 * Apply a verified, schema-valid event. Runs in a single SERIALIZABLE transaction.
 */
export async function processWebhookEvent(
  ev: PaymentWebhookEvent,
  rawBody: Buffer,
  signedAt: Date,
  sourceIp: string | null,
): Promise<WebhookResult> {
  const payloadSha256 = sha256Hex(rawBody);
  return withPaymentsTransaction(async (client) => {
    const prior = await findEvent(client, ev.id);
    if (prior) {
      if (prior.payload_sha256 !== payloadSha256) throw conflict('Event id was already used with a different payload');
      const t = await findTransferForUpdate(client, ev.data.transferId);
      return { received: true, duplicate: true, outcome: 'noop', transferStatus: t?.status ?? 'pending' } as WebhookResult;
    }

    const t = await findTransferForUpdate(client, ev.data.transferId);
    if (!t || t.kind !== 'external') throw notFound('Transfer not found');
    assertMatchesTransfer(t, ev);
    const { target, outcome } = plan(t, ev);

    const recorded = await recordEventOnce(client, {
      eventId: ev.id,
      eventType: ev.type,
      transferId: t.id,
      payloadSha256,
      outcome,
      signedAt,
    });
    if (!recorded) return { received: true, duplicate: true, outcome: 'noop', transferStatus: t.status } as WebhookResult;

    if (outcome === 'noop') {
      await auditSystem(client, {
        action: AUDIT.webhookDuplicate,
        targetType: 'transfer',
        targetId: t.id,
        ip: sourceIp,
        metadata: { eventId: ev.id, type: ev.type, status: t.status },
      });
      return { received: true, duplicate: false, outcome, transferStatus: t.status };
    }

    if (target === 'settled') {
      const updated = await transitionStatus(client, t.id, t.status, 'settled');
      if (!updated) throw conflict('Transfer changed concurrently');
      await insertTransferEvent(client, {
        transferId: t.id,
        from: t.status,
        to: 'settled',
        actorType: 'network',
        actorId: null,
        reason: `event ${ev.id}`,
      });
      await auditSystem(client, {
        action: AUDIT.transferSettled,
        targetType: 'transfer',
        targetId: t.id,
        ip: sourceIp,
        metadata: { eventId: ev.id, networkReference: t.network_reference, ownerId: t.owner_id },
      });
      await notifyUser(client, t.owner_id, TEMPLATES.transferSettled, {
        transferId: t.id,
        ...money(t.amount_minor, t.currency),
      });
    } else {
      if (ev.type !== 'transfer.returned') throw new Error('unreachable');
      if (!t.ledger_tx_id) throw new Error(`transfer ${t.id} has no ledger transaction`);
      // Return the principal and the fee to the customer.
      const { transactionId: reversalTxId } = await reverse(
        client,
        t.ledger_tx_id,
        null,
        `External transfer returned (${ev.data.returnCode})`,
      );
      const updated = await transitionStatus(client, t.id, t.status, 'returned', {
        reversalTxId,
        returnCode: ev.data.returnCode,
        failureReason: ev.data.reason,
      });
      if (!updated) throw conflict('Transfer changed concurrently');
      await insertTransferEvent(client, {
        transferId: t.id,
        from: t.status,
        to: 'returned',
        actorType: 'network',
        actorId: null,
        reason: `return ${ev.data.returnCode} (event ${ev.id})`,
      });
      await auditSystem(client, {
        action: AUDIT.transferReturned,
        targetType: 'transfer',
        targetId: t.id,
        ip: sourceIp,
        metadata: {
          eventId: ev.id,
          returnCode: ev.data.returnCode,
          reversalTxId,
          ownerId: t.owner_id,
          previousStatus: t.status,
        },
      });
      await notifyUser(
        client,
        t.owner_id,
        TEMPLATES.transferReturned,
        { transferId: t.id, returnCode: ev.data.returnCode, ...money(BigInt(t.amount_minor) + BigInt(t.fee_minor), t.currency) },
        'email',
      );
    }

    await auditSystem(client, {
      action: AUDIT.webhookAccepted,
      targetType: 'transfer',
      targetId: t.id,
      ip: sourceIp,
      metadata: { eventId: ev.id, type: ev.type },
    });
    return { received: true, duplicate: false, outcome, transferStatus: target };
  });
}
