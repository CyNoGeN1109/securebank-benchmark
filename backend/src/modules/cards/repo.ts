/**
 * Data access for the cards module.
 *
 * Rules enforced here:
 *  - Parameterized SQL only. No identifier, ORDER BY or LIMIT is ever interpolated.
 *  - Every customer-facing read is scoped by owner (`AND owner_id = $n`) so a card that
 *    belongs to someone else is indistinguishable from one that does not exist.
 *  - Mutations that depend on current state take row locks (`FOR UPDATE`) and use guarded
 *    `UPDATE ... WHERE status = ...` so concurrent requests cannot double-apply.
 *  - Functions that must run inside the caller's transaction take a `pg.PoolClient`.
 */

import type pg from 'pg';
import { query, queryOne, type Queryable } from '../../core/db.js';
import type { BlockReason, CardKind } from './constants.js';
import type {
  AdjustmentKind,
  AdjustmentRow,
  AuthorizationRow,
  AuthorizationStatus,
  CardChannel,
  CardRow,
  CardWithAccountRow,
  ProcessorEventRow,
} from './types.js';
import type { Currency } from '../../core/money.js';

/** Explicit column list for cards; keeps SELECT * out of the codebase. */
const CARD_COLUMNS = `c.id, c.owner_id, c.account_id, c.kind, c.status, c.cardholder_name, c.pan_enc, c.cvv_enc,
  c.pan_fingerprint, c.bin, c.last4, c.exp_month, c.exp_year, c.home_country, c.daily_spend_limit_minor,
  c.atm_daily_limit_minor, c.ecommerce_enabled, c.international_enabled, c.pin_hash, c.pin_set_at,
  c.pin_failed_attempts, c.pin_locked_at, c.replaces_card_id, c.replaced_by_card_id, c.block_reason,
  c.frozen_at, c.blocked_at, c.version, c.created_at, c.updated_at`;

const AUTH_COLUMNS = `a.id, a.card_id, a.account_id, a.processor_auth_id, a.status, a.decline_reason, a.amount_minor,
  a.cleared_minor, a.refunded_minor, a.currency, a.channel, a.merchant_name, a.merchant_mcc, a.merchant_country,
  a.merchant_city, a.hold_tx_id, a.reversal_tx_id, a.processor_event_id, a.created_at, a.updated_at,
  a.reversed_at, a.cleared_at`;

/** Exact (microsecond) UTC timestamp rendering for keyset cursors. */
const CURSOR_TS = `to_char(%COL% AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const cursorTs = (col: string) => CURSOR_TS.replace('%COL%', col);

// =============================================================================================
// Accounts (core table, read-only here except row locks)
// =============================================================================================

export interface FundingAccountRow {
  id: string;
  owner_id: string;
  type: 'checking' | 'savings' | 'internal';
  status: 'active' | 'frozen' | 'closed';
  currency: Currency;
}

/**
 * Lock a customer's own account for card issuance. Returns undefined if the account does not
 * exist OR belongs to someone else (callers turn both into a 404).
 */
export async function lockOwnedAccount(
  client: pg.PoolClient,
  accountId: string,
  ownerId: string,
): Promise<FundingAccountRow | undefined> {
  return queryOne<FundingAccountRow>(
    `SELECT id, owner_id, type, status, currency FROM accounts
     WHERE id = $1 AND owner_id = $2 AND type <> 'internal'
     FOR UPDATE`,
    [accountId, ownerId],
    client,
  );
}

/** Available funds (balance + overdraft) of an account, locked for the rest of the tx. */
export async function lockAccountFunds(
  client: pg.PoolClient,
  accountId: string,
): Promise<{ id: string; status: string; currency: Currency; available_minor: string } | undefined> {
  return queryOne(
    `SELECT id, status, currency, (balance_minor + overdraft_limit_minor)::text AS available_minor
     FROM accounts WHERE id = $1 FOR UPDATE`,
    [accountId],
    client,
  );
}

// =============================================================================================
// Cards
// =============================================================================================

export interface NewCard {
  id: string;
  ownerId: string;
  accountId: string;
  kind: CardKind;
  cardholderName: string;
  panEnc: string;
  cvvEnc: string;
  fingerprint: string;
  bin: string;
  last4: string;
  expMonth: number;
  expYear: number;
  homeCountry: string;
  dailySpendLimitMinor: bigint;
  atmDailyLimitMinor: bigint;
  ecommerceEnabled: boolean;
  internationalEnabled: boolean;
  replacesCardId: string | null;
}

/**
 * Insert a card. Returns undefined when the PAN fingerprint collides with an existing card
 * (the caller regenerates the PAN); every other constraint violation propagates.
 */
export async function insertCard(client: pg.PoolClient, c: NewCard): Promise<CardRow | undefined> {
  await client.query('SAVEPOINT card_insert');
  try {
    const row = await queryOne<CardRow>(
      `INSERT INTO cards AS c (id, owner_id, account_id, kind, cardholder_name, pan_enc, cvv_enc, pan_fingerprint, bin,
         last4, exp_month, exp_year, home_country, daily_spend_limit_minor, atm_daily_limit_minor, ecommerce_enabled,
         international_enabled, replaces_card_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       RETURNING ${CARD_COLUMNS}`,
      [c.id, c.ownerId, c.accountId, c.kind, c.cardholderName, c.panEnc, c.cvvEnc, c.fingerprint, c.bin, c.last4,
        c.expMonth, c.expYear, c.homeCountry, c.dailySpendLimitMinor.toString(), c.atmDailyLimitMinor.toString(),
        c.ecommerceEnabled, c.internationalEnabled, c.replacesCardId],
      client,
    );
    await client.query('RELEASE SAVEPOINT card_insert');
    return row;
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT card_insert');
    const e = err as { code?: string; constraint?: string };
    if (e.code === '23505' && e.constraint === 'cards_pan_fingerprint_key') return undefined;
    throw err;
  }
}

export async function countLiveCardsForAccount(client: Queryable, accountId: string): Promise<number> {
  const r = await queryOne<{ n: string }>(
    `SELECT count(*)::text AS n FROM cards WHERE account_id = $1 AND status IN ('active','frozen')`,
    [accountId],
    client,
  );
  return Number(r?.n ?? 0);
}

export async function countLiveCardsForUser(client: Queryable, ownerId: string): Promise<number> {
  const r = await queryOne<{ n: string }>(
    `SELECT count(*)::text AS n FROM cards WHERE owner_id = $1 AND status IN ('active','frozen')`,
    [ownerId],
    client,
  );
  return Number(r?.n ?? 0);
}

/** Owner-scoped card read. Undefined for missing or not-owned cards. */
export async function findOwnedCard(
  id: string,
  ownerId: string,
  client: Queryable | undefined = undefined,
): Promise<CardWithAccountRow | undefined> {
  return queryOne<CardWithAccountRow>(
    `SELECT ${CARD_COLUMNS}, acc.currency AS account_currency, acc.status AS account_status,
            acc.owner_id AS account_owner_id
     FROM cards c JOIN accounts acc ON acc.id = c.account_id
     WHERE c.id = $1 AND c.owner_id = $2`,
    [id, ownerId],
    client,
  );
}

/** Owner-scoped card read with a row lock on the card (not the account). */
export async function lockOwnedCard(
  client: pg.PoolClient,
  id: string,
  ownerId: string,
): Promise<CardWithAccountRow | undefined> {
  return queryOne<CardWithAccountRow>(
    `SELECT ${CARD_COLUMNS}, acc.currency AS account_currency, acc.status AS account_status,
            acc.owner_id AS account_owner_id
     FROM cards c JOIN accounts acc ON acc.id = c.account_id
     WHERE c.id = $1 AND c.owner_id = $2
     FOR UPDATE OF c`,
    [id, ownerId],
    client,
  );
}

/** Processor lookup by keyed PAN fingerprint, locking the card row. */
export async function lockCardByFingerprint(
  client: pg.PoolClient,
  fingerprint: string,
): Promise<CardWithAccountRow | undefined> {
  return queryOne<CardWithAccountRow>(
    `SELECT ${CARD_COLUMNS}, acc.currency AS account_currency, acc.status AS account_status,
            acc.owner_id AS account_owner_id
     FROM cards c JOIN accounts acc ON acc.id = c.account_id
     WHERE c.pan_fingerprint = $1
     FOR UPDATE OF c`,
    [fingerprint],
    client,
  );
}

/** Lock a card by id for processor follow-up events (reversal/clearing/refund). */
export async function lockCardById(client: pg.PoolClient, id: string): Promise<CardWithAccountRow | undefined> {
  return queryOne<CardWithAccountRow>(
    `SELECT ${CARD_COLUMNS}, acc.currency AS account_currency, acc.status AS account_status,
            acc.owner_id AS account_owner_id
     FROM cards c JOIN accounts acc ON acc.id = c.account_id
     WHERE c.id = $1
     FOR UPDATE OF c`,
    [id],
    client,
  );
}

export interface CardListCursor {
  createdAt: string;
  id: string;
}

/** Keyset-paginated list of a user's cards, newest first. */
export async function listOwnedCards(
  ownerId: string,
  limit: number,
  cursor: CardListCursor | undefined,
  filter: { accountId?: string; status?: string },
): Promise<Array<CardWithAccountRow & { cursor_ts: string }>> {
  return query<CardWithAccountRow & { cursor_ts: string }>(
    `SELECT ${CARD_COLUMNS}, acc.currency AS account_currency, acc.status AS account_status,
            acc.owner_id AS account_owner_id, ${cursorTs('c.created_at')} AS cursor_ts
     FROM cards c JOIN accounts acc ON acc.id = c.account_id
     WHERE c.owner_id = $1
       AND ($2::uuid IS NULL OR c.account_id = $2::uuid)
       AND ($3::card_status IS NULL OR c.status = $3::card_status)
       AND ($4::timestamptz IS NULL OR (c.created_at, c.id) < ($4::timestamptz, $5::uuid))
     ORDER BY c.created_at DESC, c.id DESC
     LIMIT $6`,
    [ownerId, filter.accountId ?? null, filter.status ?? null, cursor?.createdAt ?? null, cursor?.id ?? null, limit],
  );
}

/** Transition active -> frozen. Returns false if the card was not `active`. */
export async function freezeCard(client: pg.PoolClient, id: string): Promise<boolean> {
  const r = await client.query(
    `UPDATE cards SET status = 'frozen', frozen_at = now(), updated_at = now(), version = version + 1
     WHERE id = $1 AND status = 'active'`,
    [id],
  );
  return r.rowCount === 1;
}

/** Transition frozen -> active. */
export async function unfreezeCard(client: pg.PoolClient, id: string): Promise<boolean> {
  const r = await client.query(
    `UPDATE cards SET status = 'active', frozen_at = NULL, updated_at = now(), version = version + 1
     WHERE id = $1 AND status = 'frozen'`,
    [id],
  );
  return r.rowCount === 1;
}

/** Permanently block a live card (terminal state). */
export async function blockCard(client: pg.PoolClient, id: string, reason: BlockReason): Promise<boolean> {
  const r = await client.query(
    `UPDATE cards SET status = 'blocked', block_reason = $2, blocked_at = now(), updated_at = now(),
            version = version + 1
     WHERE id = $1 AND status IN ('active','frozen')`,
    [id, reason],
  );
  return r.rowCount === 1;
}

export async function linkReplacement(client: pg.PoolClient, oldId: string, newId: string): Promise<void> {
  await client.query(
    `UPDATE cards SET replaced_by_card_id = $2, updated_at = now(), version = version + 1
     WHERE id = $1 AND replaced_by_card_id IS NULL`,
    [oldId, newId],
  );
}

export interface LimitsUpdate {
  dailySpendLimitMinor: bigint;
  atmDailyLimitMinor: bigint;
  ecommerceEnabled: boolean;
  internationalEnabled: boolean;
}

export async function updateLimits(client: pg.PoolClient, id: string, l: LimitsUpdate): Promise<void> {
  await client.query(
    `UPDATE cards SET daily_spend_limit_minor = $2, atm_daily_limit_minor = $3, ecommerce_enabled = $4,
            international_enabled = $5, updated_at = now(), version = version + 1
     WHERE id = $1 AND status IN ('active','frozen')`,
    [id, l.dailySpendLimitMinor.toString(), l.atmDailyLimitMinor.toString(), l.ecommerceEnabled,
      l.internationalEnabled],
  );
}

/** Store a new PIN hash and clear any lock / failure counter. */
export async function setPin(client: pg.PoolClient, id: string, pinHash: string): Promise<boolean> {
  const r = await client.query(
    `UPDATE cards SET pin_hash = $2, pin_set_at = now(), pin_failed_attempts = 0, pin_locked_at = NULL,
            updated_at = now(), version = version + 1
     WHERE id = $1 AND status IN ('active','frozen')`,
    [id, pinHash],
  );
  return r.rowCount === 1;
}

export async function resetPinAttempts(client: pg.PoolClient, id: string): Promise<void> {
  await client.query(`UPDATE cards SET pin_failed_attempts = 0, updated_at = now() WHERE id = $1`, [id]);
}

/** Atomically increment the failure counter and lock at `maxAttempts`. */
export async function recordPinFailure(
  client: pg.PoolClient,
  id: string,
  maxAttempts: number,
): Promise<{ attempts: number; locked: boolean }> {
  const r = await queryOne<{ pin_failed_attempts: number; locked: boolean }>(
    `UPDATE cards
     SET pin_failed_attempts = pin_failed_attempts + 1,
         pin_locked_at = CASE WHEN pin_failed_attempts + 1 >= $2 THEN COALESCE(pin_locked_at, now()) ELSE pin_locked_at END,
         updated_at = now()
     WHERE id = $1
     RETURNING pin_failed_attempts, (pin_locked_at IS NOT NULL) AS locked`,
    [id, maxAttempts],
    client,
  );
  return { attempts: r?.pin_failed_attempts ?? maxAttempts, locked: r?.locked ?? true };
}

// =============================================================================================
// Authorizations
// =============================================================================================

export interface NewAuthorization {
  cardId: string;
  accountId: string;
  processorAuthId: string;
  status: Extract<AuthorizationStatus, 'approved' | 'declined'>;
  declineReason: string | null;
  amountMinor: bigint;
  currency: Currency;
  channel: CardChannel;
  merchantName: string;
  merchantMcc: string;
  merchantCountry: string;
  merchantCity: string | null;
  holdTxId: string | null;
  processorEventId: string;
}

export async function insertAuthorization(client: pg.PoolClient, a: NewAuthorization): Promise<AuthorizationRow> {
  const row = await queryOne<AuthorizationRow>(
    `INSERT INTO card_authorizations AS a (card_id, account_id, processor_auth_id, status, decline_reason, amount_minor,
       currency, channel, merchant_name, merchant_mcc, merchant_country, merchant_city, hold_tx_id, processor_event_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     RETURNING ${AUTH_COLUMNS}`,
    [a.cardId, a.accountId, a.processorAuthId, a.status, a.declineReason, a.amountMinor.toString(), a.currency,
      a.channel, a.merchantName, a.merchantMcc, a.merchantCountry, a.merchantCity, a.holdTxId, a.processorEventId],
    client,
  );
  return row!;
}

export async function findAuthorizationByProcessorId(
  client: Queryable,
  processorAuthId: string,
): Promise<AuthorizationRow | undefined> {
  return queryOne<AuthorizationRow>(
    `SELECT ${AUTH_COLUMNS} FROM card_authorizations a WHERE a.processor_auth_id = $1`,
    [processorAuthId],
    client,
  );
}

export async function lockAuthorization(client: pg.PoolClient, id: string): Promise<AuthorizationRow | undefined> {
  return queryOne<AuthorizationRow>(
    `SELECT ${AUTH_COLUMNS} FROM card_authorizations a WHERE a.id = $1 FOR UPDATE`,
    [id],
    client,
  );
}

/** approved -> reversed. Guarded so a hold can only ever be released once. */
export async function markReversed(client: pg.PoolClient, id: string, reversalTxId: string): Promise<boolean> {
  const r = await client.query(
    `UPDATE card_authorizations SET status = 'reversed', reversal_tx_id = $2, reversed_at = now(), updated_at = now()
     WHERE id = $1 AND status = 'approved' AND reversal_tx_id IS NULL`,
    [id, reversalTxId],
  );
  return r.rowCount === 1;
}

/** approved -> cleared. Guarded so clearing is applied once. */
export async function markCleared(client: pg.PoolClient, id: string, clearedMinor: bigint): Promise<boolean> {
  const r = await client.query(
    `UPDATE card_authorizations SET status = 'cleared', cleared_minor = $2, cleared_at = now(), updated_at = now()
     WHERE id = $1 AND status = 'approved' AND cleared_minor IS NULL`,
    [id, clearedMinor.toString()],
  );
  return r.rowCount === 1;
}

/** Add to the refunded total, refusing to exceed the cleared amount. */
export async function addRefunded(client: pg.PoolClient, id: string, amountMinor: bigint): Promise<boolean> {
  const r = await client.query(
    `UPDATE card_authorizations SET refunded_minor = refunded_minor + $2, updated_at = now()
     WHERE id = $1 AND status = 'cleared' AND refunded_minor + $2 <= cleared_minor`,
    [id, amountMinor.toString()],
  );
  return r.rowCount === 1;
}

/**
 * Sum of spend counted against limits for a card since `since`. Holds that are still open and
 * cleared transactions both count (cleared at their final amount). Reversed and declined do not.
 */
export async function sumSpendSince(
  client: Queryable | undefined,
  cardId: string,
  since: Date,
  channel?: CardChannel,
): Promise<bigint> {
  const r = await queryOne<{ total: string }>(
    `SELECT COALESCE(SUM(COALESCE(cleared_minor, amount_minor)), 0)::text AS total
     FROM card_authorizations
     WHERE card_id = $1 AND status IN ('approved','cleared') AND created_at >= $2
       AND ($3::card_channel IS NULL OR channel = $3::card_channel)`,
    [cardId, since, channel ?? null],
    client,
  );
  return BigInt(r?.total ?? '0');
}

export async function countApprovedSince(client: Queryable, cardId: string, since: Date): Promise<number> {
  const r = await queryOne<{ n: string }>(
    `SELECT count(*)::text AS n FROM card_authorizations
     WHERE card_id = $1 AND status IN ('approved','cleared','reversed') AND created_at >= $2`,
    [cardId, since],
    client,
  );
  return Number(r?.n ?? 0);
}

/** Declines caused by a wrong CVV or expiry on a card since `since` (brute-force counter). */
export async function countCardDataFailuresSince(client: Queryable, cardId: string, since: Date): Promise<number> {
  const r = await queryOne<{ n: string }>(
    `SELECT count(*)::text AS n FROM card_authorizations
     WHERE card_id = $1 AND status = 'declined' AND decline_reason IN ('cvv_mismatch','expiry_mismatch')
       AND created_at >= $2`,
    [cardId, since],
    client,
  );
  return Number(r?.n ?? 0);
}

export interface AuthListCursor {
  createdAt: string;
  id: string;
}

/** Keyset-paginated authorization history for a card. Callers MUST have verified ownership. */
export async function listAuthorizations(
  cardId: string,
  ownerId: string,
  limit: number,
  cursor: AuthListCursor | undefined,
  status: AuthorizationStatus | undefined,
): Promise<Array<AuthorizationRow & { cursor_ts: string }>> {
  // The join on cards.owner_id is defence in depth on top of the service-level ownership check.
  return query<AuthorizationRow & { cursor_ts: string }>(
    `SELECT ${AUTH_COLUMNS}, ${cursorTs('a.created_at')} AS cursor_ts
     FROM card_authorizations a JOIN cards c ON c.id = a.card_id
     WHERE a.card_id = $1 AND c.owner_id = $2
       AND ($3::card_auth_status IS NULL OR a.status = $3::card_auth_status)
       AND ($4::timestamptz IS NULL OR (a.created_at, a.id) < ($4::timestamptz, $5::uuid))
     ORDER BY a.created_at DESC, a.id DESC
     LIMIT $6`,
    [cardId, ownerId, status ?? null, cursor?.createdAt ?? null, cursor?.id ?? null, limit],
  );
}

export async function findOwnedAuthorization(
  cardId: string,
  authId: string,
  ownerId: string,
): Promise<AuthorizationRow | undefined> {
  return queryOne<AuthorizationRow>(
    `SELECT ${AUTH_COLUMNS}
     FROM card_authorizations a JOIN cards c ON c.id = a.card_id
     WHERE a.id = $1 AND a.card_id = $2 AND c.owner_id = $3`,
    [authId, cardId, ownerId],
  );
}

// =============================================================================================
// Adjustments (clearing deltas and refunds)
// =============================================================================================

export interface NewAdjustment {
  authorizationId: string;
  kind: AdjustmentKind;
  processorRef: string;
  amountMinor: bigint;
  currency: Currency;
  ledgerTxId: string | null;
  processorEventId: string;
}

export async function findAdjustmentByRef(client: Queryable, ref: string): Promise<AdjustmentRow | undefined> {
  return queryOne<AdjustmentRow>(
    `SELECT id, authorization_id, kind, processor_ref, amount_minor, currency, ledger_tx_id, processor_event_id,
            created_at
     FROM card_auth_adjustments WHERE processor_ref = $1`,
    [ref],
    client,
  );
}

export async function insertAdjustment(client: pg.PoolClient, a: NewAdjustment): Promise<void> {
  await client.query(
    `INSERT INTO card_auth_adjustments (authorization_id, kind, processor_ref, amount_minor, currency, ledger_tx_id,
       processor_event_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [a.authorizationId, a.kind, a.processorRef, a.amountMinor.toString(), a.currency, a.ledgerTxId,
      a.processorEventId],
  );
}

// =============================================================================================
// Processor events (replay protection)
// =============================================================================================

/**
 * Claim a processor event id. Returns true if this transaction inserted it (first delivery),
 * false if it already existed. Concurrent deliveries of the same id block on the unique index
 * until the first transaction commits or rolls back.
 */
export async function claimEvent(
  client: pg.PoolClient,
  eventId: string,
  eventType: string,
  payloadSha256: string,
  signedAt: Date,
): Promise<boolean> {
  const r = await client.query(
    `INSERT INTO card_processor_events (event_id, event_type, payload_sha256, signed_at)
     VALUES ($1,$2,$3,$4) ON CONFLICT (event_id) DO NOTHING`,
    [eventId, eventType, payloadSha256, signedAt],
  );
  return r.rowCount === 1;
}

export async function getEvent(client: Queryable, eventId: string): Promise<ProcessorEventRow | undefined> {
  return queryOne<ProcessorEventRow>(
    `SELECT event_id, event_type, payload_sha256, signed_at, response, received_at, processed_at
     FROM card_processor_events WHERE event_id = $1`,
    [eventId],
    client,
  );
}

export async function completeEvent(client: pg.PoolClient, eventId: string, response: unknown): Promise<void> {
  await client.query(
    `UPDATE card_processor_events SET response = $2, processed_at = now()
     WHERE event_id = $1 AND processed_at IS NULL`,
    [eventId, JSON.stringify(response)],
  );
}
