/**
 * Card processor event handling: authorizations, reversals, clearing, refunds and terminal PIN
 * verification.
 *
 * Money model
 * -----------
 *  - authorization.request (approved): a HOLD is posted immediately as a real ledger debit from
 *    the card's account to CARD_SETTLEMENT_<CCY>. Available balance therefore drops at
 *    authorization time and two concurrent authorizations can never jointly overdraw.
 *  - authorization.reversal: the hold transaction is reversed with ledger.reverse (which the
 *    ledger guarantees can happen at most once per transaction) and the row moves to `reversed`.
 *  - clearing: the hold becomes final. If the cleared amount differs from the authorized amount
 *    the difference is posted (debit for an increase within tolerance, credit for a decrease).
 *  - refund: a credit from CARD_SETTLEMENT_<CCY> back to the account, bounded so the total
 *    refunded never exceeds the cleared amount.
 *
 * Concurrency and idempotency
 * ---------------------------
 *  - Every handler runs inside the webhook's SERIALIZABLE transaction, after the processor event
 *    id has been claimed in card_processor_events (exactly-once per event id).
 *  - Card rows are locked FOR UPDATE before limits are evaluated; authorization rows are locked
 *    before follow-up events mutate them; status transitions are guarded UPDATEs.
 *  - Processor references (authorization id, clearing id, refund id) are UNIQUE in the database,
 *    so the same business operation cannot be applied twice under different event ids.
 *
 * Declines are business outcomes, not errors: they are recorded, audited and returned with a
 * 200 so the processor does not retry them. Ledger rejections are isolated with a SAVEPOINT so
 * the transaction stays usable and the decline can be committed.
 */

import type pg from 'pg';
import { AppError } from '../../core/errors.js';
import { post, reverse, systemAccountId, type PostInput } from '../../core/ledger.js';
import { formatMinor, type Currency } from '../../core/money.js';
import {
  ATM_MCC,
  AUDIT,
  CARD_DATA_FAILURE_WINDOW_SEC,
  CLEARING_MAX_OVER_ABSOLUTE_MINOR,
  CLEARING_MAX_OVER_PERCENT,
  MAX_CARD_DATA_FAILURES,
  TEMPLATES,
  settlementAccountCode,
} from './constants.js';
import { auditProcessor, notifyOwner } from './events.js';
import { evaluateCardState, evaluateUsage, isAtm, type AuthorizationAttempt, type DeclineReason } from './limits.js';
import { digitsEqual, openCvv, panFingerprint, parseProcessorExpiry, sameExpiry } from './pan.js';
import { verifyTerminalPin } from './pin.js';
import * as repo from './repo.js';
import type {
  AuthorizationRequestEvent,
  AuthorizationReversalEvent,
  ClearingEvent,
  PinVerificationEvent,
  ProcessorEvent,
  RefundEvent,
} from './schemas.js';
import type { AuthorizationRow, CardChannel, CardWithAccountRow } from './types.js';

// =============================================================================================
// Response shapes
// =============================================================================================

export interface AuthorizationDecision {
  eventId: string;
  type: 'authorization.request';
  decision: 'approve' | 'decline';
  reason: DeclineReason | null;
  authorizationId: string;
  approvedAmount: string | null;
  currency: Currency;
}

export interface EventOutcome {
  eventId: string;
  type: Exclude<ProcessorEvent['type'], 'authorization.request'>;
  status: 'accepted' | 'rejected';
  reason: string | null;
  authorizationId?: string;
}

export type ProcessorResponse = AuthorizationDecision | EventOutcome;

export interface ProcessorContext {
  /** Source IP of the webhook delivery, for the audit trail. */
  ip: string | null;
}

// =============================================================================================
// Ledger helpers
// =============================================================================================

type PostAttempt = { ok: true; transactionId: string } | { ok: false; code: string };

/**
 * Post to the ledger inside a savepoint. Business rejections raised by ledger.post (frozen or
 * closed account, insufficient funds, currency mismatch) roll back to the savepoint and are
 * returned as a code; anything else is a genuine failure and propagates.
 */
async function tryPost(client: pg.PoolClient, input: PostInput): Promise<PostAttempt> {
  await client.query('SAVEPOINT card_ledger_post');
  try {
    const { transactionId } = await post(client, input);
    await client.query('RELEASE SAVEPOINT card_ledger_post');
    return { ok: true, transactionId };
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT card_ledger_post');
    if (err instanceof AppError && err.status === 422) return { ok: false, code: err.code };
    throw err;
  }
}

/** Map a ledger rejection code onto a processor decline reason. */
function declineFromLedger(code: string): DeclineReason {
  return code === 'INSUFFICIENT_FUNDS' ? 'insufficient_funds' : 'account_unavailable';
}

/** Ledger narrative for a card movement. Merchant text is schema-validated (no control chars). */
function narrative(prefix: string, card: Pick<CardWithAccountRow, 'last4'>, merchant: string): string {
  return `${prefix} card ${card.last4} ${merchant}`.slice(0, 140);
}

/** Upper bound for a clearing amount given the authorized amount. */
export function clearingCeiling(authorizedMinor: bigint): bigint {
  const pct = (authorizedMinor * CLEARING_MAX_OVER_PERCENT) / 100n;
  const over = pct < CLEARING_MAX_OVER_ABSOLUTE_MINOR ? pct : CLEARING_MAX_OVER_ABSOLUTE_MINOR;
  return authorizedMinor + over;
}

/** Normalize the channel: anything at the ATM MCC is a cash withdrawal. */
function normalizeChannel(channel: CardChannel, mcc: string): CardChannel {
  return mcc === ATM_MCC ? 'atm' : channel;
}

// =============================================================================================
// authorization.request
// =============================================================================================

async function recordDecline(
  client: pg.PoolClient,
  ev: AuthorizationRequestEvent,
  card: CardWithAccountRow,
  channel: CardChannel,
  reason: DeclineReason,
  ctx: ProcessorContext,
): Promise<AuthorizationDecision> {
  const d = ev.data;
  const row = await repo.insertAuthorization(client, {
    cardId: card.id,
    accountId: card.account_id,
    processorAuthId: d.authorizationId,
    status: 'declined',
    declineReason: reason,
    amountMinor: d.amount,
    currency: d.currency,
    channel,
    merchantName: d.merchant.name,
    merchantMcc: d.merchant.mcc,
    merchantCountry: d.merchant.country,
    merchantCity: d.merchant.city ?? null,
    holdTxId: null,
    processorEventId: ev.id,
  });
  await auditProcessor(AUDIT.AUTH_DECLINED, 'card_authorization', row.id, {
    cardId: card.id,
    eventId: ev.id,
    reason,
    amount: formatMinor(d.amount),
    currency: d.currency,
  }, client, ctx.ip);
  await notifyOwner(card.owner_id, TEMPLATES.AUTH_DECLINED, {
    cardId: card.id,
    last4: card.last4,
    amount: formatMinor(d.amount),
    currency: d.currency,
    merchant: d.merchant.name,
    reason,
  }, client, { push: true });
  return {
    eventId: ev.id,
    type: 'authorization.request',
    decision: 'decline',
    reason,
    authorizationId: d.authorizationId,
    approvedAmount: null,
    currency: d.currency,
  };
}

/** Decline that cannot be attributed to a card we issued (unknown PAN, replayed auth id). */
async function anonymousDecline(
  client: pg.PoolClient,
  ev: AuthorizationRequestEvent,
  reason: DeclineReason,
  ctx: ProcessorContext,
): Promise<AuthorizationDecision> {
  await auditProcessor(AUDIT.AUTH_DECLINED, 'card_processor_event', ev.id, {
    reason,
    authorizationId: ev.data.authorizationId,
  }, client, ctx.ip);
  return {
    eventId: ev.id,
    type: 'authorization.request',
    decision: 'decline',
    reason,
    authorizationId: ev.data.authorizationId,
    approvedAmount: null,
    currency: ev.data.currency,
  };
}

/** Handle a PIN failure side effect: on lock, audit and alert the owner. */
async function onPinFailure(
  client: pg.PoolClient,
  card: CardWithAccountRow,
  outcome: { reason: string; locked: boolean; attempts: number },
  eventId: string,
  ctx: ProcessorContext,
): Promise<void> {
  await auditProcessor(AUDIT.PIN_VERIFY_FAILED, 'card', card.id, {
    eventId,
    reason: outcome.reason,
    attempts: outcome.attempts,
  }, client, ctx.ip);
  if (outcome.locked && card.pin_locked_at === null) {
    await auditProcessor(AUDIT.PIN_LOCKED, 'card', card.id, { eventId, attempts: outcome.attempts }, client, ctx.ip);
    await notifyOwner(card.owner_id, TEMPLATES.PIN_LOCKED, { cardId: card.id, last4: card.last4 }, client, {
      push: true,
    });
  }
}

export async function handleAuthorizationRequest(
  client: pg.PoolClient,
  ev: AuthorizationRequestEvent,
  ctx: ProcessorContext,
): Promise<AuthorizationDecision> {
  const d = ev.data;
  const card = await repo.lockCardByFingerprint(client, panFingerprint(d.pan));
  if (!card) return anonymousDecline(client, ev, 'invalid_card', ctx);

  // A processor authorization id is single-use; a second request with it is never approved.
  if (await repo.findAuthorizationByProcessorId(client, d.authorizationId)) {
    return anonymousDecline(client, ev, 'duplicate_authorization', ctx);
  }

  const channel = normalizeChannel(d.channel, d.merchant.mcc);
  const attempt: AuthorizationAttempt = {
    amountMinor: d.amount,
    currency: d.currency,
    channel,
    merchantMcc: d.merchant.mcc,
    merchantCountry: d.merchant.country,
  };

  const stateDecline = evaluateCardState(card, attempt);
  if (stateDecline) return recordDecline(client, ev, card, channel, stateDecline, ctx);

  if (d.expiry !== undefined || d.cvv !== undefined) {
    // Stop CVV/expiry enumeration: once too many mismatches have been seen, decline without
    // evaluating the presented values so the response is no longer an oracle.
    const since = new Date(Date.now() - CARD_DATA_FAILURE_WINDOW_SEC * 1000);
    if ((await repo.countCardDataFailuresSince(client, card.id, since)) >= MAX_CARD_DATA_FAILURES) {
      return recordDecline(client, ev, card, channel, 'card_data_attempts_exceeded', ctx);
    }
  }
  if (d.expiry !== undefined) {
    const presented = parseProcessorExpiry(d.expiry);
    if (!presented || !sameExpiry(presented, { month: card.exp_month, year: card.exp_year })) {
      return recordDecline(client, ev, card, channel, 'expiry_mismatch', ctx);
    }
  }
  if (d.cvv !== undefined && !digitsEqual(d.cvv, openCvv(card.id, card.cvv_enc))) {
    return recordDecline(client, ev, card, channel, 'cvv_mismatch', ctx);
  }
  // Card-not-present: the PAN alone must never be enough to spend; CVV and expiry are mandatory.
  if ((channel === 'ecommerce' || channel === 'moto') && (d.cvv === undefined || d.expiry === undefined)) {
    return recordDecline(client, ev, card, channel, 'card_data_required', ctx);
  }

  if (isAtm(attempt) && d.pin === undefined) return recordDecline(client, ev, card, channel, 'pin_required', ctx);
  if (d.pin !== undefined) {
    const pin = await verifyTerminalPin(client, card, d.pin);
    if (!pin.ok) {
      await onPinFailure(client, card, pin, ev.id, ctx);
      return recordDecline(client, ev, card, channel, pin.reason, ctx);
    }
  }

  const usageDecline = await evaluateUsage(client, card, attempt);
  if (usageDecline) return recordDecline(client, ev, card, channel, usageDecline, ctx);

  const funds = await repo.lockAccountFunds(client, card.account_id);
  if (!funds || funds.status !== 'active') return recordDecline(client, ev, card, channel, 'account_unavailable', ctx);
  if (funds.currency !== d.currency) return recordDecline(client, ev, card, channel, 'currency_mismatch', ctx);
  if (BigInt(funds.available_minor) < d.amount) {
    return recordDecline(client, ev, card, channel, 'insufficient_funds', ctx);
  }

  const settlement = await systemAccountId(client, settlementAccountCode(d.currency));
  const hold = await tryPost(client, {
    kind: 'card_auth',
    description: narrative('Card hold', card, d.merchant.name),
    legs: [
      { accountId: card.account_id, amountMinor: -d.amount },
      { accountId: settlement, amountMinor: d.amount },
    ],
    referenceType: 'card_authorization',
    referenceId: d.authorizationId,
  });
  if (!hold.ok) return recordDecline(client, ev, card, channel, declineFromLedger(hold.code), ctx);

  const row = await repo.insertAuthorization(client, {
    cardId: card.id,
    accountId: card.account_id,
    processorAuthId: d.authorizationId,
    status: 'approved',
    declineReason: null,
    amountMinor: d.amount,
    currency: d.currency,
    channel,
    merchantName: d.merchant.name,
    merchantMcc: d.merchant.mcc,
    merchantCountry: d.merchant.country,
    merchantCity: d.merchant.city ?? null,
    holdTxId: hold.transactionId,
    processorEventId: ev.id,
  });

  await auditProcessor(AUDIT.AUTH_APPROVED, 'card_authorization', row.id, {
    cardId: card.id,
    eventId: ev.id,
    amount: formatMinor(d.amount),
    currency: d.currency,
    channel,
    mcc: d.merchant.mcc,
  }, client, ctx.ip);
  await notifyOwner(card.owner_id, TEMPLATES.AUTH_APPROVED, {
    cardId: card.id,
    last4: card.last4,
    amount: formatMinor(d.amount),
    currency: d.currency,
    merchant: d.merchant.name,
  }, client);

  return {
    eventId: ev.id,
    type: 'authorization.request',
    decision: 'approve',
    reason: null,
    authorizationId: d.authorizationId,
    approvedAmount: formatMinor(d.amount),
    currency: d.currency,
  };
}

// =============================================================================================
// Follow-up events share a locking prologue
// =============================================================================================

interface LockedAuthorization {
  card: CardWithAccountRow;
  auth: AuthorizationRow;
}

/**
 * Resolve a processor authorization id to our row and lock card then authorization (same lock
 * order as authorization.request, so follow-ups cannot deadlock against new authorizations).
 */
async function lockForFollowUp(client: pg.PoolClient, processorAuthId: string): Promise<LockedAuthorization | undefined> {
  const found = await repo.findAuthorizationByProcessorId(client, processorAuthId);
  if (!found) return undefined;
  const card = await repo.lockCardById(client, found.card_id);
  if (!card) return undefined;
  const auth = await repo.lockAuthorization(client, found.id);
  if (!auth) return undefined;
  return { card, auth };
}

function outcome(
  ev: Exclude<ProcessorEvent, AuthorizationRequestEvent>,
  status: 'accepted' | 'rejected',
  reason: string | null,
  authorizationId?: string,
): EventOutcome {
  const o: EventOutcome = { eventId: ev.id, type: ev.type, status, reason };
  if (authorizationId !== undefined) o.authorizationId = authorizationId;
  return o;
}

// =============================================================================================
// authorization.reversal
// =============================================================================================

export async function handleReversal(
  client: pg.PoolClient,
  ev: AuthorizationReversalEvent,
  ctx: ProcessorContext,
): Promise<EventOutcome> {
  const locked = await lockForFollowUp(client, ev.data.authorizationId);
  if (!locked) return outcome(ev, 'rejected', 'unknown_authorization', ev.data.authorizationId);
  const { card, auth } = locked;

  if (auth.status !== 'approved' || !auth.hold_tx_id) {
    const reason = auth.status === 'reversed' ? 'already_reversed'
      : auth.status === 'cleared' ? 'already_cleared' : 'not_reversible';
    await auditProcessor(AUDIT.AUTH_REVERSED, 'card_authorization', auth.id, {
      eventId: ev.id,
      rejected: true,
      reason,
    }, client, ctx.ip);
    return outcome(ev, 'rejected', reason, auth.processor_auth_id);
  }

  const { transactionId } = await reverse(client, auth.hold_tx_id, null,
    narrative('Card hold released', card, auth.merchant_name));
  if (!(await repo.markReversed(client, auth.id, transactionId))) {
    throw new Error('Authorization changed while locked');
  }

  await auditProcessor(AUDIT.AUTH_REVERSED, 'card_authorization', auth.id, {
    cardId: card.id,
    eventId: ev.id,
    amount: formatMinor(auth.amount_minor),
    currency: auth.currency,
    reason: ev.data.reason ?? null,
  }, client, ctx.ip);
  await notifyOwner(card.owner_id, TEMPLATES.AUTH_REVERSED, {
    cardId: card.id,
    last4: card.last4,
    amount: formatMinor(auth.amount_minor),
    currency: auth.currency,
    merchant: auth.merchant_name,
  }, client);
  return outcome(ev, 'accepted', null, auth.processor_auth_id);
}

// =============================================================================================
// clearing
// =============================================================================================

export async function handleClearing(
  client: pg.PoolClient,
  ev: ClearingEvent,
  ctx: ProcessorContext,
): Promise<EventOutcome> {
  const d = ev.data;
  const locked = await lockForFollowUp(client, d.authorizationId);
  if (!locked) return outcome(ev, 'rejected', 'unknown_authorization', d.authorizationId);
  const { card, auth } = locked;

  const reject = async (reason: string): Promise<EventOutcome> => {
    await auditProcessor(AUDIT.CLEARING_REJECTED, 'card_authorization', auth.id, {
      cardId: card.id,
      eventId: ev.id,
      reason,
      amount: formatMinor(d.amount),
      currency: d.currency,
    }, client, ctx.ip);
    return outcome(ev, 'rejected', reason, auth.processor_auth_id);
  };

  if (d.currency !== auth.currency) return reject('currency_mismatch');
  if (await repo.findAdjustmentByRef(client, d.clearingId)) return reject('duplicate_clearing');
  if (auth.status !== 'approved' || !auth.hold_tx_id) return reject('not_clearable');

  const authorized = BigInt(auth.amount_minor);
  // Cash disbursements have no tip/fuel adjustment: an ATM clearing may never exceed the hold,
  // otherwise the ATM daily limit (checked at authorization time) could be overrun.
  const ceiling = auth.channel === 'atm' ? authorized : clearingCeiling(authorized);
  if (d.amount > ceiling) return reject('exceeds_tolerance');

  const delta = d.amount - authorized;
  let adjustmentTx: string | null = null;
  if (delta !== 0n) {
    const settlement = await systemAccountId(client, settlementAccountCode(auth.currency));
    if (delta > 0n) {
      const funds = await repo.lockAccountFunds(client, auth.account_id);
      if (!funds || BigInt(funds.available_minor) < delta) return reject('insufficient_funds');
    }
    const posted = await tryPost(client, {
      kind: 'card_clearing',
      description: narrative(delta > 0n ? 'Card final amount' : 'Card final amount credit', card, auth.merchant_name),
      legs: [
        { accountId: auth.account_id, amountMinor: -delta },
        { accountId: settlement, amountMinor: delta },
      ],
      referenceType: 'card_authorization',
      referenceId: auth.processor_auth_id,
    });
    if (!posted.ok) return reject(declineFromLedger(posted.code));
    adjustmentTx = posted.transactionId;
    await repo.insertAdjustment(client, {
      authorizationId: auth.id,
      kind: delta > 0n ? 'clearing_increase' : 'clearing_decrease',
      processorRef: d.clearingId,
      amountMinor: delta > 0n ? delta : -delta,
      currency: auth.currency,
      ledgerTxId: adjustmentTx,
      processorEventId: ev.id,
    });
  }

  if (!(await repo.markCleared(client, auth.id, d.amount))) throw new Error('Authorization changed while locked');

  await auditProcessor(AUDIT.CLEARED, 'card_authorization', auth.id, {
    cardId: card.id,
    eventId: ev.id,
    authorized: formatMinor(authorized),
    cleared: formatMinor(d.amount),
    currency: auth.currency,
  }, client, ctx.ip);
  await notifyOwner(card.owner_id, TEMPLATES.CLEARED, {
    cardId: card.id,
    last4: card.last4,
    amount: formatMinor(d.amount),
    currency: auth.currency,
    merchant: auth.merchant_name,
  }, client);
  return outcome(ev, 'accepted', null, auth.processor_auth_id);
}

// =============================================================================================
// refund
// =============================================================================================

export async function handleRefund(
  client: pg.PoolClient,
  ev: RefundEvent,
  ctx: ProcessorContext,
): Promise<EventOutcome> {
  const d = ev.data;
  const locked = await lockForFollowUp(client, d.authorizationId);
  if (!locked) return outcome(ev, 'rejected', 'unknown_authorization', d.authorizationId);
  const { card, auth } = locked;

  const reject = async (reason: string): Promise<EventOutcome> => {
    await auditProcessor(AUDIT.REFUND_REJECTED, 'card_authorization', auth.id, {
      cardId: card.id,
      eventId: ev.id,
      reason,
      amount: formatMinor(d.amount),
      currency: d.currency,
    }, client, ctx.ip);
    return outcome(ev, 'rejected', reason, auth.processor_auth_id);
  };

  if (d.currency !== auth.currency) return reject('currency_mismatch');
  if (await repo.findAdjustmentByRef(client, d.refundId)) return reject('duplicate_refund');
  if (auth.status !== 'cleared' || auth.cleared_minor === null) return reject('not_refundable');

  const cleared = BigInt(auth.cleared_minor);
  const alreadyRefunded = BigInt(auth.refunded_minor);
  if (alreadyRefunded + d.amount > cleared) return reject('exceeds_cleared_amount');

  const settlement = await systemAccountId(client, settlementAccountCode(auth.currency));
  const posted = await tryPost(client, {
    kind: 'card_refund',
    description: narrative('Card refund', card, auth.merchant_name),
    legs: [
      { accountId: settlement, amountMinor: -d.amount },
      { accountId: auth.account_id, amountMinor: d.amount },
    ],
    referenceType: 'card_authorization',
    referenceId: auth.processor_auth_id,
  });
  if (!posted.ok) return reject(declineFromLedger(posted.code));

  if (!(await repo.addRefunded(client, auth.id, d.amount))) throw new Error('Refund bound violated while locked');
  await repo.insertAdjustment(client, {
    authorizationId: auth.id,
    kind: 'refund',
    processorRef: d.refundId,
    amountMinor: d.amount,
    currency: auth.currency,
    ledgerTxId: posted.transactionId,
    processorEventId: ev.id,
  });

  await auditProcessor(AUDIT.REFUNDED, 'card_authorization', auth.id, {
    cardId: card.id,
    eventId: ev.id,
    amount: formatMinor(d.amount),
    refundedTotal: formatMinor(alreadyRefunded + d.amount),
    currency: auth.currency,
  }, client, ctx.ip);
  await notifyOwner(card.owner_id, TEMPLATES.REFUNDED, {
    cardId: card.id,
    last4: card.last4,
    amount: formatMinor(d.amount),
    currency: auth.currency,
    merchant: auth.merchant_name,
  }, client);
  return outcome(ev, 'accepted', null, auth.processor_auth_id);
}

// =============================================================================================
// pin.verification
// =============================================================================================

export async function handlePinVerification(
  client: pg.PoolClient,
  ev: PinVerificationEvent,
  ctx: ProcessorContext,
): Promise<EventOutcome> {
  const card = await repo.lockCardByFingerprint(client, panFingerprint(ev.data.pan));
  if (!card) return outcome(ev, 'rejected', 'invalid_card');
  if (card.status === 'blocked' || card.status === 'closed') return outcome(ev, 'rejected', 'card_blocked');
  if (card.status === 'frozen') return outcome(ev, 'rejected', 'card_frozen');

  const result = await verifyTerminalPin(client, card, ev.data.pin);
  if (!result.ok) {
    await onPinFailure(client, card, result, ev.id, ctx);
    return outcome(ev, 'rejected', result.reason);
  }
  return outcome(ev, 'accepted', null);
}

// =============================================================================================
// Dispatch
// =============================================================================================

/** Route a verified, schema-validated processor event to its handler. */
export async function dispatch(
  client: pg.PoolClient,
  ev: ProcessorEvent,
  ctx: ProcessorContext,
): Promise<ProcessorResponse> {
  switch (ev.type) {
    case 'authorization.request':
      return handleAuthorizationRequest(client, ev, ctx);
    case 'authorization.reversal':
      return handleReversal(client, ev, ctx);
    case 'clearing':
      return handleClearing(client, ev, ctx);
    case 'refund':
      return handleRefund(client, ev, ctx);
    case 'pin.verification':
      return handlePinVerification(client, ev, ctx);
  }
}
