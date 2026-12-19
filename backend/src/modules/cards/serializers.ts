/**
 * Row -> DTO mapping. This is the single choke point through which card data leaves the API,
 * so it is deliberately allow-list based: each DTO field is copied explicitly and no row is
 * ever spread into a response. Ciphertext, fingerprints, PIN hashes and internal ledger ids
 * have no path out of this file.
 */

import { formatMinor } from '../../core/money.js';
import { limitsDto, limitsOf } from './limits.js';
import { isExpired, maskPan } from './pan.js';
import type { AuthorizationDto, AuthorizationRow, CardDto, CardWithAccountRow } from './types.js';

const iso = (d: Date | null): string | null => (d ? new Date(d).toISOString() : null);

export function toCardDto(row: CardWithAccountRow, now: Date = new Date()): CardDto {
  return {
    id: row.id,
    accountId: row.account_id,
    kind: row.kind,
    status: row.status,
    cardholderName: row.cardholder_name,
    panMasked: maskPan(row.last4),
    last4: row.last4,
    expMonth: row.exp_month,
    expYear: row.exp_year,
    expired: isExpired({ month: row.exp_month, year: row.exp_year }, now),
    limits: limitsDto(limitsOf(row), row.account_currency),
    pinSet: row.pin_hash !== null,
    pinLocked: row.pin_locked_at !== null,
    blockReason: row.block_reason,
    replacesCardId: row.replaces_card_id,
    replacedByCardId: row.replaced_by_card_id,
    frozenAt: iso(row.frozen_at),
    blockedAt: iso(row.blocked_at),
    createdAt: new Date(row.created_at).toISOString(),
  };
}

export function toAuthorizationDto(row: AuthorizationRow): AuthorizationDto {
  return {
    id: row.id,
    cardId: row.card_id,
    status: row.status,
    declineReason: row.decline_reason,
    amount: formatMinor(row.amount_minor),
    clearedAmount: row.cleared_minor === null ? null : formatMinor(row.cleared_minor),
    refundedAmount: formatMinor(row.refunded_minor),
    currency: row.currency,
    channel: row.channel,
    merchant: {
      name: row.merchant_name,
      mcc: row.merchant_mcc,
      country: row.merchant_country,
      city: row.merchant_city,
    },
    createdAt: new Date(row.created_at).toISOString(),
    clearedAt: iso(row.cleared_at),
    reversedAt: iso(row.reversed_at),
  };
}
