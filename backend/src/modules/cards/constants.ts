/**
 * Cards module policy constants.
 *
 * Every tunable that influences risk (limits, rate limits, PIN policy, clearing tolerance)
 * lives here so it can be reviewed in one place. Values are deliberately conservative; a
 * change to any of them should go through security review.
 */

import type { Currency } from '../../core/money.js';

/** Card products and the issuer BIN (first six PAN digits) each is issued under. */
export const CARD_KINDS = ['debit', 'virtual'] as const;
export type CardKind = (typeof CARD_KINDS)[number];

export const BIN_BY_KIND: Readonly<Record<CardKind, string>> = Object.freeze({
  debit: '423456',
  virtual: '423457',
});

/** Total PAN length including the Luhn check digit. */
export const PAN_LENGTH = 16;

/** Card lifecycle states. `blocked` and `closed` are terminal. */
export const CARD_STATUSES = ['active', 'frozen', 'blocked', 'closed'] as const;
export type CardStatus = (typeof CARD_STATUSES)[number];

/** Statuses that count towards the per-account / per-user card caps. */
export const LIVE_CARD_STATUSES: readonly CardStatus[] = ['active', 'frozen'];

export const BLOCK_REASONS = ['lost', 'stolen', 'pin_compromised', 'closed_by_customer'] as const;
export type BlockReason = (typeof BLOCK_REASONS)[number];

/** Issuance caps. */
export const MAX_LIVE_CARDS_PER_ACCOUNT = 5;
export const MAX_LIVE_CARDS_PER_USER = 10;

/** Card validity: cards expire at the end of the month this many years after issuance. */
export const CARD_VALIDITY_YEARS = 4;

/** Country the issuer is domiciled in; merchant countries other than this are "international". */
export const ISSUER_HOME_COUNTRY = 'US';

/** Maximum cardholder name length that fits on a physical card (ISO/IEC 7813 track 1). */
export const MAX_EMBOSSED_NAME_LENGTH = 26;

// ---------------------------------------------------------------------------------------------
// Spending limits (minor units)
// ---------------------------------------------------------------------------------------------

export const DEFAULT_DAILY_SPEND_LIMIT_MINOR = 250_000n; // 2,500.00
export const DEFAULT_ATM_DAILY_LIMIT_MINOR = 50_000n; // 500.00
export const MAX_DAILY_SPEND_LIMIT_MINOR = 2_500_000n; // 25,000.00
export const MAX_ATM_DAILY_LIMIT_MINOR = 200_000n; // 2,000.00
export const DEFAULT_ECOMMERCE_ENABLED = true;
export const DEFAULT_INTERNATIONAL_ENABLED = false;

/** Hard cap on approved authorizations per card per rolling hour (velocity control). */
export const MAX_AUTHORIZATIONS_PER_HOUR = 30;

/** Merchant category codes declined by policy regardless of card settings. */
export const BLOCKED_MCCS: ReadonlySet<string> = new Set([
  '7995', // betting, lottery tickets, casino chips
  '7801', // government-licensed online casinos
  '7802', // government-licensed horse/dog racing
  '6051', // quasi-cash: crypto, money orders
  '4829', // wire transfers / money orders
]);

/**
 * Card-data verification failures (CVV / expiry mismatches) tolerated per card in the rolling
 * window before every further request that presents card data is declined unchecked. Without
 * this, the 1,000-value CVV space is enumerable through the processor with distinct auth ids.
 */
export const MAX_CARD_DATA_FAILURES = 5;
export const CARD_DATA_FAILURE_WINDOW_SEC = 86_400;

/** MCC used by ATM networks for cash disbursements. */
export const ATM_MCC = '6011';

// ---------------------------------------------------------------------------------------------
// Clearing and refunds
// ---------------------------------------------------------------------------------------------

/**
 * A clearing record may exceed the authorized amount (tips, fuel pre-auths) by at most this
 * percentage of the authorized amount AND at most CLEARING_MAX_OVER_ABSOLUTE_MINOR.
 */
export const CLEARING_MAX_OVER_PERCENT = 20n;
export const CLEARING_MAX_OVER_ABSOLUTE_MINOR = 50_000n; // 500.00

// ---------------------------------------------------------------------------------------------
// PIN policy
// ---------------------------------------------------------------------------------------------

export const PIN_MIN_LENGTH = 4;
export const PIN_MAX_LENGTH = 6;
/** Consecutive wrong PIN entries at a terminal before the PIN is locked. */
export const PIN_MAX_FAILED_ATTEMPTS = 3;

// ---------------------------------------------------------------------------------------------
// Rate limits (bucket name, limit, window seconds)
// ---------------------------------------------------------------------------------------------

export interface RateLimitPolicy {
  readonly name: string;
  readonly limit: number;
  readonly windowSec: number;
}

export const RL_REVEAL_PER_CARD: RateLimitPolicy = { name: 'cards.reveal.card', limit: 3, windowSec: 3600 };
export const RL_REVEAL_PER_USER: RateLimitPolicy = { name: 'cards.reveal.user', limit: 5, windowSec: 3600 };
export const RL_PIN_SET_PER_CARD: RateLimitPolicy = { name: 'cards.pin.card', limit: 3, windowSec: 3600 };
export const RL_PIN_SET_PER_USER: RateLimitPolicy = { name: 'cards.pin.user', limit: 6, windowSec: 3600 };
export const RL_ISSUE_PER_USER: RateLimitPolicy = { name: 'cards.issue.user', limit: 10, windowSec: 86400 };
export const RL_MUTATE_PER_USER: RateLimitPolicy = { name: 'cards.mutate.user', limit: 60, windowSec: 3600 };
/**
 * Protective actions (freeze, report-lost) use their own generous bucket so that a hijacked
 * session cannot exhaust the shared mutation budget and prevent the owner from locking a card.
 */
export const RL_PROTECT_PER_USER: RateLimitPolicy = { name: 'cards.protect.user', limit: 300, windowSec: 3600 };
export const RL_WEBHOOK_PER_IP: RateLimitPolicy = { name: 'cards.webhook.ip', limit: 3000, windowSec: 60 };

// ---------------------------------------------------------------------------------------------
// Webhook
// ---------------------------------------------------------------------------------------------

export const WEBHOOK_TIMESTAMP_HEADER = 'x-sb-timestamp';
export const WEBHOOK_SIGNATURE_HEADER = 'x-sb-signature';
/** Maximum allowed skew between the signed timestamp and server time, in seconds. */
export const WEBHOOK_TOLERANCE_SEC = 300;
/** Serialization retries for processor event transactions (they contend on hot card rows). */
export const WEBHOOK_TX_RETRIES = 10;

/** Settlement system account for a currency. */
export const settlementAccountCode = (currency: Currency): string => `CARD_SETTLEMENT_${currency}`;

// ---------------------------------------------------------------------------------------------
// Audit actions and notification templates
// ---------------------------------------------------------------------------------------------

export const AUDIT = Object.freeze({
  ISSUED: 'card.issued',
  REVEALED: 'card.pan_revealed',
  REVEAL_DENIED: 'card.pan_reveal_denied',
  FROZEN: 'card.frozen',
  UNFROZEN: 'card.unfrozen',
  REPORTED_LOST: 'card.reported_lost',
  REPLACED: 'card.replacement_issued',
  LIMITS_UPDATED: 'card.limits_updated',
  PIN_SET: 'card.pin_set',
  PIN_REJECTED: 'card.pin_rejected',
  PIN_VERIFY_FAILED: 'card.pin_verify_failed',
  PIN_LOCKED: 'card.pin_locked',
  AUTH_APPROVED: 'card.authorization_approved',
  AUTH_DECLINED: 'card.authorization_declined',
  AUTH_REVERSED: 'card.authorization_reversed',
  CLEARED: 'card.authorization_cleared',
  CLEARING_REJECTED: 'card.clearing_rejected',
  REFUNDED: 'card.refund_applied',
  REFUND_REJECTED: 'card.refund_rejected',
  WEBHOOK_REJECTED: 'card.webhook_rejected',
  EVENT_REPLAYED: 'card.webhook_replayed',
});

export const TEMPLATES = Object.freeze({
  ISSUED: 'card_issued',
  REVEALED: 'card_details_viewed',
  FROZEN: 'card_frozen',
  UNFROZEN: 'card_unfrozen',
  REPORTED_LOST: 'card_reported_lost',
  REPLACED: 'card_replacement_issued',
  LIMITS_UPDATED: 'card_limits_updated',
  PIN_SET: 'card_pin_changed',
  PIN_LOCKED: 'card_pin_locked',
  AUTH_APPROVED: 'card_purchase_approved',
  AUTH_DECLINED: 'card_purchase_declined',
  AUTH_REVERSED: 'card_purchase_reversed',
  CLEARED: 'card_purchase_posted',
  REFUNDED: 'card_refund_posted',
});
