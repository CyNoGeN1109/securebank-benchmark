/**
 * Payments module policy constants.
 *
 * All monetary values are integer minor units (bigint). Limits are expressed per currency;
 * every supported currency currently shares the same nominal schedule, but the structure
 * allows them to diverge without code changes elsewhere.
 *
 * These values are the single source of truth for limit enforcement (services/limits.ts),
 * the public limits endpoint and fee calculation. They are intentionally not configurable
 * through environment variables: changing a risk limit is a reviewed code change.
 */
import type { Currency } from '../../core/money.js';

/** Kinds of transfer supported by the module. */
export const TRANSFER_KINDS = ['internal', 'p2p', 'external'] as const;
export type TransferKind = (typeof TRANSFER_KINDS)[number];

/** Transfer kinds that move money out of the customer's control and count toward velocity limits. */
export const OUTBOUND_KINDS: ReadonlySet<TransferKind> = new Set<TransferKind>(['p2p', 'external']);

/** Customer-facing account types that may originate or receive transfers. */
export const CUSTOMER_ACCOUNT_TYPES: ReadonlySet<string> = new Set(['checking', 'savings']);

export interface LimitSchedule {
  /** Maximum single internal (own-account) transfer. */
  perTransferInternal: bigint;
  /** Maximum single P2P transfer. */
  perTransferP2p: bigint;
  /** Maximum single external (ACH) transfer to a payee outside cooling-off. */
  perTransferExternal: bigint;
  /** Maximum single and cumulative amount to a payee still inside its cooling-off window. */
  coolingOffPayee: bigint;
  /** Rolling calendar-day (UTC) cap across all outbound (p2p + external) transfers. */
  daily: bigint;
  /** Calendar-month (UTC) cap across all outbound (p2p + external) transfers. */
  monthly: bigint;
  /** Outbound transfers strictly above this amount require a fresh step-up. */
  stepUpThreshold: bigint;
}

const STANDARD_LIMITS: LimitSchedule = {
  perTransferInternal: 1_000_000_000n, // 10,000,000.00 (global MAX_AMOUNT_MINOR)
  perTransferP2p: 250_000n, // 2,500.00
  perTransferExternal: 1_000_000n, // 10,000.00
  coolingOffPayee: 50_000n, // 500.00
  daily: 1_500_000n, // 15,000.00
  monthly: 5_000_000n, // 50,000.00
  stepUpThreshold: 100_000n, // 1,000.00
};

export const LIMITS: Readonly<Record<Currency, LimitSchedule>> = Object.freeze({
  USD: STANDARD_LIMITS,
  EUR: STANDARD_LIMITS,
  GBP: STANDARD_LIMITS,
});

/** Flat fee charged on external (ACH) transfers, posted to FEES_<CCY>. */
export const EXTERNAL_TRANSFER_FEE: Readonly<Record<Currency, bigint>> = Object.freeze({
  USD: 150n, // 1.50
  EUR: 150n,
  GBP: 150n,
});

/** Cooling-off window applied to newly added payees. */
export const PAYEE_COOLING_OFF_HOURS = 24;

/** Maximum number of active payees per customer. */
export const MAX_ACTIVE_PAYEES = 50;

/** Maximum number of active or paused scheduled transfers per customer. */
export const MAX_ACTIVE_SCHEDULES = 25;

/** Scheduled transfers are marked failed after this many consecutive failed occurrences. */
export const MAX_SCHEDULE_CONSECUTIVE_FAILURES = 3;

/** How far in the future a schedule may start. */
export const MAX_SCHEDULE_HORIZON_DAYS = 366;

/**
 * External transfers remain cancellable for at least this long before the submitter job
 * hands them to the clearing network.
 */
export const EXTERNAL_SUBMISSION_HOLD_SECONDS = 60;

/** Maximum batch sizes for background jobs, so one tick cannot monopolise the pool. */
export const SCHEDULER_BATCH_SIZE = 50;
export const SUBMITTER_BATCH_SIZE = 100;

/** Background job intervals. */
export const SCHEDULER_INTERVAL_MS = 60_000;
export const SUBMITTER_INTERVAL_MS = 30_000;

/** Webhook replay window (seconds) for the X-SB-Timestamp header. */
export const WEBHOOK_TOLERANCE_SECONDS = 300;

/** Rate limits (requests per window). */
export const RATE_LIMITS = {
  transfersPerMinute: { limit: 20, windowSec: 60 },
  transfersPerHour: { limit: 200, windowSec: 3600 },
  payeeCreatePerHour: { limit: 10, windowSec: 3600 },
  recipientLookupFailuresPerHour: { limit: 10, windowSec: 3600 },
  scheduleCreatePerHour: { limit: 20, windowSec: 3600 },
  webhookPerMinute: { limit: 600, windowSec: 60 },
} as const;

/** Audit action names emitted by this module. */
export const AUDIT = {
  payeeCreated: 'payments.payee.created',
  payeeDeleted: 'payments.payee.deleted',
  payeeDuplicate: 'payments.payee.duplicate_rejected',
  transferCreated: 'payments.transfer.created',
  transferSettled: 'payments.transfer.settled',
  transferSubmitted: 'payments.transfer.submitted',
  transferReturned: 'payments.transfer.returned',
  transferCancelled: 'payments.transfer.cancelled',
  transferRejected: 'payments.transfer.rejected',
  limitExceeded: 'payments.limit.exceeded',
  recipientLookupFailed: 'payments.p2p.recipient_lookup_failed',
  scheduleCreated: 'payments.schedule.created',
  scheduleCancelled: 'payments.schedule.cancelled',
  schedulePaused: 'payments.schedule.paused',
  scheduleResumed: 'payments.schedule.resumed',
  scheduleExecuted: 'payments.schedule.executed',
  scheduleFailed: 'payments.schedule.occurrence_failed',
  webhookAccepted: 'payments.webhook.accepted',
  webhookRejected: 'payments.webhook.rejected',
  webhookDuplicate: 'payments.webhook.duplicate',
} as const;

/** Notification templates emitted by this module. */
export const TEMPLATES = {
  payeeAdded: 'payments.payee_added',
  payeeRemoved: 'payments.payee_removed',
  transferSent: 'payments.transfer_sent',
  transferReceived: 'payments.transfer_received',
  transferInitiated: 'payments.external_transfer_initiated',
  transferSubmitted: 'payments.external_transfer_submitted',
  transferSettled: 'payments.external_transfer_settled',
  transferReturned: 'payments.external_transfer_returned',
  transferCancelled: 'payments.transfer_cancelled',
  scheduleCreated: 'payments.schedule_created',
  scheduleExecuted: 'payments.schedule_executed',
  scheduleOccurrenceFailed: 'payments.schedule_occurrence_failed',
  scheduleFailed: 'payments.schedule_failed',
  scheduleCancelled: 'payments.schedule_cancelled',
} as const;

/** Ledger transaction kinds written by this module. */
export const LEDGER_KIND: Readonly<Record<TransferKind, string>> = Object.freeze({
  internal: 'internal_transfer',
  p2p: 'p2p_transfer',
  external: 'external_transfer',
});

/** Reference type stored on ledger transactions created by this module. */
export const LEDGER_REFERENCE_TYPE = 'transfer';
