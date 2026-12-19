/**
 * Row and DTO types for the cards module.
 *
 * Row types mirror the database exactly (BIGINT columns arrive as strings because core/db
 * installs a string type parser). DTO types are what leave the API; they NEVER contain PAN,
 * CVV, PIN hash or fingerprint material — the only exception is {@link RevealedCardDto},
 * which is produced solely by the step-up protected reveal endpoint.
 */

import type { BlockReason, CardKind, CardStatus } from './constants.js';
import type { Currency } from '../../core/money.js';

export type AuthorizationStatus = 'approved' | 'declined' | 'reversed' | 'cleared';
export type CardChannel = 'pos' | 'contactless' | 'ecommerce' | 'atm' | 'moto';
export type AdjustmentKind = 'clearing_increase' | 'clearing_decrease' | 'refund';

/** Full `cards` row. Contains ciphertext and hashes; never serialize directly. */
export interface CardRow {
  id: string;
  owner_id: string;
  account_id: string;
  kind: CardKind;
  status: CardStatus;
  cardholder_name: string;
  pan_enc: string;
  cvv_enc: string;
  pan_fingerprint: string;
  bin: string;
  last4: string;
  exp_month: number;
  exp_year: number;
  home_country: string;
  daily_spend_limit_minor: string;
  atm_daily_limit_minor: string;
  ecommerce_enabled: boolean;
  international_enabled: boolean;
  pin_hash: string | null;
  pin_set_at: Date | null;
  pin_failed_attempts: number;
  pin_locked_at: Date | null;
  replaces_card_id: string | null;
  replaced_by_card_id: string | null;
  block_reason: BlockReason | null;
  frozen_at: Date | null;
  blocked_at: Date | null;
  version: string;
  created_at: Date;
  updated_at: Date;
}

/** Card row joined with the funding account's currency and status. */
export interface CardWithAccountRow extends CardRow {
  account_currency: Currency;
  account_status: 'active' | 'frozen' | 'closed';
  account_owner_id: string | null;
}

export interface AuthorizationRow {
  id: string;
  card_id: string;
  account_id: string;
  processor_auth_id: string;
  status: AuthorizationStatus;
  decline_reason: string | null;
  amount_minor: string;
  cleared_minor: string | null;
  refunded_minor: string;
  currency: Currency;
  channel: CardChannel;
  merchant_name: string;
  merchant_mcc: string;
  merchant_country: string;
  merchant_city: string | null;
  hold_tx_id: string | null;
  reversal_tx_id: string | null;
  processor_event_id: string;
  created_at: Date;
  updated_at: Date;
  reversed_at: Date | null;
  cleared_at: Date | null;
}

export interface AdjustmentRow {
  id: string;
  authorization_id: string;
  kind: AdjustmentKind;
  processor_ref: string;
  amount_minor: string;
  currency: Currency;
  ledger_tx_id: string | null;
  processor_event_id: string;
  created_at: Date;
}

export interface ProcessorEventRow {
  event_id: string;
  event_type: string;
  payload_sha256: string;
  signed_at: Date;
  response: unknown;
  received_at: Date;
  processed_at: Date | null;
}

/** Card spending controls in API form. */
export interface CardLimitsDto {
  dailySpend: string;
  atmDaily: string;
  ecommerceEnabled: boolean;
  internationalEnabled: boolean;
  currency: Currency;
}

/** Masked card representation used by every read endpoint. */
export interface CardDto {
  id: string;
  accountId: string;
  kind: CardKind;
  status: CardStatus;
  cardholderName: string;
  panMasked: string;
  last4: string;
  expMonth: number;
  expYear: number;
  expired: boolean;
  limits: CardLimitsDto;
  pinSet: boolean;
  pinLocked: boolean;
  blockReason: BlockReason | null;
  replacesCardId: string | null;
  replacedByCardId: string | null;
  frozenAt: string | null;
  blockedAt: string | null;
  createdAt: string;
}

/** The ONLY DTO that carries full card data. Produced by the reveal endpoint. */
export interface RevealedCardDto {
  id: string;
  pan: string;
  cvv: string;
  expMonth: number;
  expYear: number;
  cardholderName: string;
}

export interface AuthorizationDto {
  id: string;
  cardId: string;
  status: AuthorizationStatus;
  declineReason: string | null;
  amount: string;
  clearedAmount: string | null;
  refundedAmount: string;
  currency: Currency;
  channel: CardChannel;
  merchant: { name: string; mcc: string; country: string; city: string | null };
  createdAt: string;
  clearedAt: string | null;
  reversedAt: string | null;
}

export interface LimitsUsageDto extends CardLimitsDto {
  usedToday: string;
  atmUsedToday: string;
  remainingToday: string;
  atmRemainingToday: string;
  windowStartsAt: string;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}
