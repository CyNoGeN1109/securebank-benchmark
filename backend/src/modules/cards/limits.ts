/**
 * Card spending controls.
 *
 * Two concerns live here:
 *  1. Customer-facing limit configuration (bounds, defaults, and which changes are
 *     "risk-raising" and therefore need a step-up).
 *  2. The authorization-time policy evaluation used by the processor: given a locked card row,
 *     an incoming authorization and current usage, decide approve vs. a specific decline code.
 *
 * Usage windows are UTC calendar days. Limits are evaluated with the card row locked
 * FOR UPDATE, so concurrent authorizations on the same card are serialized and cannot jointly
 * exceed a limit.
 */

import type pg from 'pg';
import { formatMinor, type Currency } from '../../core/money.js';
import {
  ATM_MCC,
  BLOCKED_MCCS,
  DEFAULT_ATM_DAILY_LIMIT_MINOR,
  DEFAULT_DAILY_SPEND_LIMIT_MINOR,
  DEFAULT_ECOMMERCE_ENABLED,
  DEFAULT_INTERNATIONAL_ENABLED,
  MAX_ATM_DAILY_LIMIT_MINOR,
  MAX_AUTHORIZATIONS_PER_HOUR,
  MAX_DAILY_SPEND_LIMIT_MINOR,
} from './constants.js';
import { isExpired } from './pan.js';
import * as repo from './repo.js';
import type { CardChannel, CardLimitsDto, CardRow, CardWithAccountRow, LimitsUsageDto } from './types.js';
import type { LimitsUpdate } from './repo.js';

// ---------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------

export const DEFAULT_LIMITS: Readonly<LimitsUpdate> = Object.freeze({
  dailySpendLimitMinor: DEFAULT_DAILY_SPEND_LIMIT_MINOR,
  atmDailyLimitMinor: DEFAULT_ATM_DAILY_LIMIT_MINOR,
  ecommerceEnabled: DEFAULT_ECOMMERCE_ENABLED,
  internationalEnabled: DEFAULT_INTERNATIONAL_ENABLED,
});

/** Current limits of a card row in internal (bigint) form. */
export function limitsOf(card: Pick<CardRow,
  'daily_spend_limit_minor' | 'atm_daily_limit_minor' | 'ecommerce_enabled' | 'international_enabled'>): LimitsUpdate {
  return {
    dailySpendLimitMinor: BigInt(card.daily_spend_limit_minor),
    atmDailyLimitMinor: BigInt(card.atm_daily_limit_minor),
    ecommerceEnabled: card.ecommerce_enabled,
    internationalEnabled: card.international_enabled,
  };
}

export function limitsDto(l: LimitsUpdate, currency: Currency): CardLimitsDto {
  return {
    dailySpend: formatMinor(l.dailySpendLimitMinor),
    atmDaily: formatMinor(l.atmDailyLimitMinor),
    ecommerceEnabled: l.ecommerceEnabled,
    internationalEnabled: l.internationalEnabled,
    currency,
  };
}

/** Partial change requested by the customer (already parsed to bigint by the schema). */
export interface LimitsPatch {
  dailySpend?: bigint;
  atmDaily?: bigint;
  ecommerceEnabled?: boolean;
  internationalEnabled?: boolean;
}

export type LimitsViolation = 'daily_above_max' | 'atm_above_max' | 'atm_above_daily';

/** Merge a patch over the current limits. Does not validate; see {@link validateLimits}. */
export function mergeLimits(current: LimitsUpdate, patch: LimitsPatch): LimitsUpdate {
  return {
    dailySpendLimitMinor: patch.dailySpend ?? current.dailySpendLimitMinor,
    atmDailyLimitMinor: patch.atmDaily ?? current.atmDailyLimitMinor,
    ecommerceEnabled: patch.ecommerceEnabled ?? current.ecommerceEnabled,
    internationalEnabled: patch.internationalEnabled ?? current.internationalEnabled,
  };
}

/** Check product bounds on a resulting limit set. Schema already guarantees non-negative values. */
export function validateLimits(l: LimitsUpdate): LimitsViolation | undefined {
  if (l.dailySpendLimitMinor < 0n || l.dailySpendLimitMinor > MAX_DAILY_SPEND_LIMIT_MINOR) return 'daily_above_max';
  if (l.atmDailyLimitMinor < 0n || l.atmDailyLimitMinor > MAX_ATM_DAILY_LIMIT_MINOR) return 'atm_above_max';
  if (l.atmDailyLimitMinor > l.dailySpendLimitMinor) return 'atm_above_daily';
  return undefined;
}

/**
 * A change is risk-raising if it increases any monetary limit or enables a previously disabled
 * channel. Risk-raising changes require a recent step-up; risk-reducing ones never do, so a
 * customer can always lock things down quickly.
 */
export function isRiskRaising(current: LimitsUpdate, next: LimitsUpdate): boolean {
  return (
    next.dailySpendLimitMinor > current.dailySpendLimitMinor ||
    next.atmDailyLimitMinor > current.atmDailyLimitMinor ||
    (next.ecommerceEnabled && !current.ecommerceEnabled) ||
    (next.internationalEnabled && !current.internationalEnabled)
  );
}

/** Start of the current UTC day, the window for daily limits. */
export function startOfUtcDay(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** Clamp at zero for "remaining" figures. */
const nonNegative = (v: bigint): bigint => (v < 0n ? 0n : v);

/** Limits plus today's usage, for the GET limits endpoint. */
export async function usageFor(
  client: pg.PoolClient | undefined,
  card: CardWithAccountRow,
  now: Date = new Date(),
): Promise<LimitsUsageDto> {
  const since = startOfUtcDay(now);
  const l = limitsOf(card);
  const used = await repo.sumSpendSince(client, card.id, since);
  const atmUsed = await repo.sumSpendSince(client, card.id, since, 'atm');
  return {
    ...limitsDto(l, card.account_currency),
    usedToday: formatMinor(used),
    atmUsedToday: formatMinor(atmUsed),
    remainingToday: formatMinor(nonNegative(l.dailySpendLimitMinor - used)),
    atmRemainingToday: formatMinor(nonNegative(l.atmDailyLimitMinor - atmUsed)),
    windowStartsAt: since.toISOString(),
  };
}

// ---------------------------------------------------------------------------------------------
// Authorization-time policy
// ---------------------------------------------------------------------------------------------

/** Stable decline codes returned to the processor and stored on the authorization row. */
export type DeclineReason =
  | 'invalid_card'
  | 'card_frozen'
  | 'card_blocked'
  | 'card_expired'
  | 'expiry_mismatch'
  | 'cvv_mismatch'
  | 'card_data_required'
  | 'card_data_attempts_exceeded'
  | 'account_unavailable'
  | 'currency_mismatch'
  | 'channel_disabled_ecommerce'
  | 'channel_disabled_international'
  | 'merchant_blocked'
  | 'daily_limit_exceeded'
  | 'atm_limit_exceeded'
  | 'velocity_exceeded'
  | 'pin_required'
  | 'pin_not_set'
  | 'pin_locked'
  | 'incorrect_pin'
  | 'insufficient_funds'
  | 'duplicate_authorization';

export interface AuthorizationAttempt {
  amountMinor: bigint;
  currency: Currency;
  channel: CardChannel;
  merchantMcc: string;
  merchantCountry: string;
}

/**
 * Static card-state checks that need no database access. Order matters: the most specific,
 * least information-revealing reasons come first.
 */
export function evaluateCardState(
  card: CardWithAccountRow,
  attempt: AuthorizationAttempt,
  now: Date = new Date(),
): DeclineReason | undefined {
  if (card.status === 'blocked' || card.status === 'closed') return 'card_blocked';
  if (card.status === 'frozen') return 'card_frozen';
  if (card.status !== 'active') return 'card_blocked';
  if (isExpired({ month: card.exp_month, year: card.exp_year }, now)) return 'card_expired';
  if (card.account_status !== 'active') return 'account_unavailable';
  if (card.account_owner_id !== card.owner_id) return 'account_unavailable';
  if (attempt.currency !== card.account_currency) return 'currency_mismatch';
  if (BLOCKED_MCCS.has(attempt.merchantMcc)) return 'merchant_blocked';
  if ((attempt.channel === 'ecommerce' || attempt.channel === 'moto') && !card.ecommerce_enabled) {
    return 'channel_disabled_ecommerce';
  }
  if (attempt.merchantCountry !== card.home_country && !card.international_enabled) {
    return 'channel_disabled_international';
  }
  return undefined;
}

/** True for cash withdrawals, by channel or by the ATM MCC. */
export function isAtm(attempt: Pick<AuthorizationAttempt, 'channel' | 'merchantMcc'>): boolean {
  return attempt.channel === 'atm' || attempt.merchantMcc === ATM_MCC;
}

/**
 * Usage-based checks (daily spend, ATM daily, velocity). The card row MUST be locked by the
 * caller so that the usage read and the subsequent hold insert are atomic w.r.t. other
 * authorizations on the same card.
 */
export async function evaluateUsage(
  client: pg.PoolClient,
  card: CardWithAccountRow,
  attempt: AuthorizationAttempt,
  now: Date = new Date(),
): Promise<DeclineReason | undefined> {
  const l = limitsOf(card);
  const since = startOfUtcDay(now);

  const used = await repo.sumSpendSince(client, card.id, since);
  if (used + attempt.amountMinor > l.dailySpendLimitMinor) return 'daily_limit_exceeded';

  if (isAtm(attempt)) {
    const atmUsed = await repo.sumSpendSince(client, card.id, since, 'atm');
    if (atmUsed + attempt.amountMinor > l.atmDailyLimitMinor) return 'atm_limit_exceeded';
  }

  const hourAgo = new Date(now.getTime() - 3_600_000);
  const recent = await repo.countApprovedSince(client, card.id, hourAgo);
  if (recent >= MAX_AUTHORIZATIONS_PER_HOUR) return 'velocity_exceeded';

  return undefined;
}
