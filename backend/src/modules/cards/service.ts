/**
 * Customer-facing card operations.
 *
 * Every operation:
 *  - receives the authenticated user id from the session (never from the request body),
 *  - resolves the card with an owner-scoped query and answers 404 for cards the caller does not
 *    own (no existence oracle),
 *  - performs state transitions under a row lock inside `withTransaction`,
 *  - writes an audit record and a customer notification in the same transaction.
 *
 * High-risk operations (PAN reveal, PIN set, unfreeze, risk-raising limit changes) require a
 * recent step-up. The route layer enforces this with `requireStepUp`; reveal and PIN set also
 * re-check here as defence in depth, because they hand out or replace card secrets.
 */

import crypto from 'node:crypto';
import type { Request } from 'express';
import type pg from 'pg';
import type { AuthContext } from '../../core/auth.js';
import { queryOne, withTransaction } from '../../core/db.js';
import { AppError, badRequest, conflict, notFound, stepUpRequired, unprocessable } from '../../core/errors.js';
import { runIdempotent } from '../../core/idempotency.js';
import { enforce } from '../../core/rateLimit.js';
import {
  AUDIT,
  ISSUER_HOME_COUNTRY,
  MAX_EMBOSSED_NAME_LENGTH,
  MAX_LIVE_CARDS_PER_ACCOUNT,
  MAX_LIVE_CARDS_PER_USER,
  RL_ISSUE_PER_USER,
  RL_MUTATE_PER_USER,
  RL_PROTECT_PER_USER,
  RL_PIN_SET_PER_CARD,
  RL_PIN_SET_PER_USER,
  RL_REVEAL_PER_CARD,
  RL_REVEAL_PER_USER,
  TEMPLATES,
  type BlockReason,
  type CardKind,
  type RateLimitPolicy,
} from './constants.js';
import { auditCustomer, notifyOwner } from './events.js';
import {
  DEFAULT_LIMITS,
  isRiskRaising,
  limitsDto,
  limitsOf,
  mergeLimits,
  usageFor,
  validateLimits,
  type LimitsPatch,
} from './limits.js';
import { expiryFor, generateCvv, generatePan, openCvv, openPan, sealCardSecrets } from './pan.js';
import { hashPin, pinWeakness } from './pin.js';
import * as repo from './repo.js';
import {
  decodeCursor,
  encodeCursor,
  type IssueCardBody,
  type ListAuthorizationsQuery,
  type ListCardsQuery,
} from './schemas.js';
import { toAuthorizationDto, toCardDto } from './serializers.js';
import type {
  AuthorizationDto,
  CardDto,
  CardRow,
  CardWithAccountRow,
  LimitsUsageDto,
  Page,
  RevealedCardDto,
} from './types.js';

/** Max attempts to find an unused PAN before giving up (collisions are astronomically rare). */
const PAN_GENERATION_ATTEMPTS = 5;

// =============================================================================================
// Helpers
// =============================================================================================

const cardNotFound = () => notFound('Card not found');

/** True while the session's step-up window is open. */
export function stepUpActive(auth: Pick<AuthContext, 'stepUpUntil'>, now: Date = new Date()): boolean {
  return auth.stepUpUntil !== null && new Date(auth.stepUpUntil).getTime() > now.getTime();
}

function assertStepUp(auth: Pick<AuthContext, 'stepUpUntil'>): void {
  if (!stepUpActive(auth)) throw stepUpRequired();
}

async function enforcePolicy(policy: RateLimitPolicy, key: string): Promise<void> {
  await enforce(`${policy.name}:${key}`, policy.limit, policy.windowSec);
}

/** Terminal states: nothing but reads and processor follow-ups apply. */
function isTerminal(card: Pick<CardRow, 'status'>): boolean {
  return card.status === 'blocked' || card.status === 'closed';
}

/**
 * Normalize a legal name into what can be embossed: ASCII upper-case letters, space, period,
 * apostrophe and hyphen, collapsed whitespace, at most 26 characters.
 */
export function embossedName(fullName: string): string {
  const ascii = fullName.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  const cleaned = ascii
    .toUpperCase()
    .replace(/[^A-Z .'-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_EMBOSSED_NAME_LENGTH)
    .trim();
  return cleaned.length > 0 ? cleaned : 'CARDHOLDER';
}

/** Re-read a card (with account join) inside a transaction after a mutation. */
async function reload(client: pg.PoolClient, cardId: string, ownerId: string): Promise<CardWithAccountRow> {
  const row = await repo.findOwnedCard(cardId, ownerId, client);
  if (!row) throw cardNotFound();
  return row;
}

interface CreateCardInput {
  ownerId: string;
  accountId: string;
  kind: CardKind;
  cardholderName: string;
  limits: repo.LimitsUpdate;
  replacesCardId: string | null;
}

/**
 * Generate PAN/CVV/expiry, encrypt them bound to a freshly generated card id, and insert the
 * row. Clear PAN/CVV exist only in this stack frame and are never returned or logged.
 */
async function createCardRow(client: pg.PoolClient, input: CreateCardInput): Promise<CardRow> {
  const exp = expiryFor();
  for (let attempt = 0; attempt < PAN_GENERATION_ATTEMPTS; attempt++) {
    const id = crypto.randomUUID();
    const sealed = sealCardSecrets(id, generatePan(input.kind), generateCvv());
    const row = await repo.insertCard(client, {
      id,
      ownerId: input.ownerId,
      accountId: input.accountId,
      kind: input.kind,
      cardholderName: input.cardholderName,
      panEnc: sealed.panEnc,
      cvvEnc: sealed.cvvEnc,
      fingerprint: sealed.fingerprint,
      bin: sealed.bin,
      last4: sealed.last4,
      expMonth: exp.month,
      expYear: exp.year,
      homeCountry: ISSUER_HOME_COUNTRY,
      dailySpendLimitMinor: input.limits.dailySpendLimitMinor,
      atmDailyLimitMinor: input.limits.atmDailyLimitMinor,
      ecommerceEnabled: input.limits.ecommerceEnabled,
      internationalEnabled: input.limits.internationalEnabled,
      replacesCardId: input.replacesCardId,
    });
    if (row) return row;
  }
  throw new Error('Unable to allocate a unique PAN');
}

// =============================================================================================
// Reads
// =============================================================================================

/** List the caller's cards (masked), newest first, keyset paginated. */
export async function listCards(ownerId: string, q: ListCardsQuery): Promise<Page<CardDto>> {
  const cursor = q.cursor === undefined ? undefined : decodeCursor(q.cursor);
  if (q.cursor !== undefined && !cursor) throw badRequest('Invalid cursor');
  const filter: { accountId?: string; status?: string } = {};
  if (q.accountId) filter.accountId = q.accountId;
  if (q.status) filter.status = q.status;
  const rows = await repo.listOwnedCards(ownerId, q.limit + 1, cursor, filter);
  const page = rows.slice(0, q.limit);
  const last = page[page.length - 1];
  return {
    items: page.map((r) => toCardDto(r)),
    nextCursor: rows.length > q.limit && last ? encodeCursor(last.cursor_ts, last.id) : null,
  };
}

/** A single card (masked). */
export async function getCard(ownerId: string, cardId: string): Promise<CardDto> {
  const row = await repo.findOwnedCard(cardId, ownerId);
  if (!row) throw cardNotFound();
  return toCardDto(row);
}

/** Current limits plus today's usage. */
export async function getLimits(ownerId: string, cardId: string): Promise<LimitsUsageDto> {
  const row = await repo.findOwnedCard(cardId, ownerId);
  if (!row) throw cardNotFound();
  return usageFor(undefined, row);
}

/** Authorization history of one of the caller's cards. */
export async function listAuthorizations(
  ownerId: string,
  cardId: string,
  q: ListAuthorizationsQuery,
): Promise<Page<AuthorizationDto>> {
  const card = await repo.findOwnedCard(cardId, ownerId);
  if (!card) throw cardNotFound();
  const cursor = q.cursor === undefined ? undefined : decodeCursor(q.cursor);
  if (q.cursor !== undefined && !cursor) throw badRequest('Invalid cursor');
  const rows = await repo.listAuthorizations(card.id, ownerId, q.limit + 1, cursor, q.status);
  const page = rows.slice(0, q.limit);
  const last = page[page.length - 1];
  return {
    items: page.map(toAuthorizationDto),
    nextCursor: rows.length > q.limit && last ? encodeCursor(last.cursor_ts, last.id) : null,
  };
}

export async function getAuthorization(ownerId: string, cardId: string, authId: string): Promise<AuthorizationDto> {
  const row = await repo.findOwnedAuthorization(cardId, authId, ownerId);
  if (!row) throw notFound('Authorization not found');
  return toAuthorizationDto(row);
}

// =============================================================================================
// Issuance
// =============================================================================================

export interface IssueResult {
  status: number;
  body: CardDto;
  replayed: boolean;
}

/**
 * Issue a new card on one of the caller's own active accounts. If an Idempotency-Key is
 * supplied the issuance is executed at most once for that key.
 */
export async function issueCard(
  req: Request,
  ownerId: string,
  input: IssueCardBody,
  idempotencyKey: string | undefined,
): Promise<IssueResult> {
  await enforcePolicy(RL_ISSUE_PER_USER, ownerId);
  return withTransaction(async (client) => {
    const work = async (): Promise<{ status: number; body: CardDto }> => {
      const account = await repo.lockOwnedAccount(client, input.accountId, ownerId);
      if (!account) throw notFound('Account not found');
      if (account.status !== 'active') throw unprocessable('Account is not active', 'ACCOUNT_NOT_ACTIVE');

      if ((await repo.countLiveCardsForAccount(client, account.id)) >= MAX_LIVE_CARDS_PER_ACCOUNT) {
        throw unprocessable('Maximum number of cards for this account reached', 'CARD_LIMIT_REACHED');
      }
      if ((await repo.countLiveCardsForUser(client, ownerId)) >= MAX_LIVE_CARDS_PER_USER) {
        throw unprocessable('Maximum number of cards reached', 'CARD_LIMIT_REACHED');
      }

      const user = await queryOne<{ full_name: string }>(
        `SELECT full_name FROM users WHERE id = $1 AND status = 'active'`,
        [ownerId],
        client,
      );
      if (!user) throw notFound('Account not found');

      const card = await createCardRow(client, {
        ownerId,
        accountId: account.id,
        kind: input.kind,
        cardholderName: embossedName(user.full_name),
        limits: { ...DEFAULT_LIMITS },
        replacesCardId: null,
      });

      await auditCustomer(req, AUDIT.ISSUED, card.id, {
        accountId: account.id,
        kind: card.kind,
        last4: card.last4,
      }, client);
      await notifyOwner(ownerId, TEMPLATES.ISSUED, { cardId: card.id, last4: card.last4, kind: card.kind }, client, {
        push: true,
      });
      return { status: 201, body: toCardDto(await reload(client, card.id, ownerId)) };
    };

    if (!idempotencyKey) return { ...(await work()), replayed: false };
    return runIdempotent(client, ownerId, idempotencyKey, { op: 'cards.issue', ...input }, work);
  });
}

// =============================================================================================
// Reveal
// =============================================================================================

/**
 * Return the full PAN, CVV and expiry of one of the caller's cards. Requires step-up, is rate
 * limited per card and per user, and is audited and notified on every success and every
 * throttled attempt.
 */
export async function revealCard(req: Request, auth: AuthContext, cardId: string): Promise<RevealedCardDto> {
  assertStepUp(auth);
  const card = await repo.findOwnedCard(cardId, auth.userId);
  if (!card) throw cardNotFound();
  if (isTerminal(card)) throw unprocessable('Card details are not available for this card', 'CARD_NOT_ACTIVE');

  try {
    await enforcePolicy(RL_REVEAL_PER_USER, auth.userId);
    await enforcePolicy(RL_REVEAL_PER_CARD, card.id);
  } catch (e) {
    if (e instanceof AppError && e.status === 429) {
      await auditCustomer(req, AUDIT.REVEAL_DENIED, card.id, { reason: 'rate_limited' });
    }
    throw e;
  }

  const pan = openPan(card.id, card.pan_enc);
  const cvv = openCvv(card.id, card.cvv_enc);

  await withTransaction(async (client) => {
    await auditCustomer(req, AUDIT.REVEALED, card.id, { last4: card.last4 }, client);
    await notifyOwner(auth.userId, TEMPLATES.REVEALED, { cardId: card.id, last4: card.last4 }, client, { push: true });
  });

  return {
    id: card.id,
    pan,
    cvv,
    expMonth: card.exp_month,
    expYear: card.exp_year,
    cardholderName: card.cardholder_name,
  };
}

// =============================================================================================
// Lifecycle: freeze / unfreeze / report lost
// =============================================================================================

/** Temporarily block a card. Idempotent: freezing a frozen card is a no-op. */
export async function freezeCard(req: Request, ownerId: string, cardId: string): Promise<CardDto> {
  await enforcePolicy(RL_PROTECT_PER_USER, ownerId);
  return withTransaction(async (client) => {
    const card = await repo.lockOwnedCard(client, cardId, ownerId);
    if (!card) throw cardNotFound();
    if (isTerminal(card)) throw conflict('Card is permanently blocked');
    if (card.status === 'frozen') return toCardDto(card);
    if (!(await repo.freezeCard(client, card.id))) throw conflict('Card state changed, retry');
    await auditCustomer(req, AUDIT.FROZEN, card.id, { last4: card.last4 }, client);
    await notifyOwner(ownerId, TEMPLATES.FROZEN, { cardId: card.id, last4: card.last4 }, client);
    return toCardDto(await reload(client, card.id, ownerId));
  });
}

/**
 * Re-enable a frozen card. Unfreezing restores spending power, so the route requires step-up
 * (a stolen session alone cannot undo a freeze). Idempotent on already-active cards.
 */
export async function unfreezeCard(req: Request, ownerId: string, cardId: string): Promise<CardDto> {
  await enforcePolicy(RL_MUTATE_PER_USER, ownerId);
  return withTransaction(async (client) => {
    const card = await repo.lockOwnedCard(client, cardId, ownerId);
    if (!card) throw cardNotFound();
    if (isTerminal(card)) throw conflict('Card is permanently blocked');
    if (card.status === 'active') return toCardDto(card);
    if (!(await repo.unfreezeCard(client, card.id))) throw conflict('Card state changed, retry');
    await auditCustomer(req, AUDIT.UNFROZEN, card.id, { last4: card.last4 }, client);
    await notifyOwner(ownerId, TEMPLATES.UNFROZEN, { cardId: card.id, last4: card.last4 }, client, { push: true });
    return toCardDto(await reload(client, card.id, ownerId));
  });
}

export interface ReportLostResult {
  card: CardDto;
  replacement: CardDto | null;
}

/**
 * Permanently block a card reported lost or stolen and issue a replacement with a new PAN on
 * the same account (when that account can still carry cards). Limits carry over; the PIN does
 * not, since a lost card's PIN must be assumed compromised.
 */
export async function reportLost(
  req: Request,
  ownerId: string,
  cardId: string,
  reason: Extract<BlockReason, 'lost' | 'stolen'>,
): Promise<ReportLostResult> {
  await enforcePolicy(RL_MUTATE_PER_USER, ownerId);
  return withTransaction(async (client) => {
    const card = await repo.lockOwnedCard(client, cardId, ownerId);
    if (!card) throw cardNotFound();
    if (isTerminal(card)) throw conflict('Card is already blocked');
    if (!(await repo.blockCard(client, card.id, reason))) throw conflict('Card state changed, retry');

    await auditCustomer(req, AUDIT.REPORTED_LOST, card.id, { last4: card.last4, reason }, client);
    await notifyOwner(ownerId, TEMPLATES.REPORTED_LOST, { cardId: card.id, last4: card.last4, reason }, client, {
      push: true,
    });

    const account = await repo.lockOwnedAccount(client, card.account_id, ownerId);
    let replacement: CardDto | null = null;
    if (account && account.status === 'active') {
      const next = await createCardRow(client, {
        ownerId,
        accountId: account.id,
        kind: card.kind,
        cardholderName: card.cardholder_name,
        limits: limitsOf(card),
        replacesCardId: card.id,
      });
      await repo.linkReplacement(client, card.id, next.id);
      await auditCustomer(req, AUDIT.REPLACED, next.id, {
        replacesCardId: card.id,
        last4: next.last4,
      }, client);
      await notifyOwner(ownerId, TEMPLATES.REPLACED, {
        cardId: next.id,
        last4: next.last4,
        replacesLast4: card.last4,
      }, client);
      replacement = toCardDto(await reload(client, next.id, ownerId));
    }
    return { card: toCardDto(await reload(client, card.id, ownerId)), replacement };
  });
}

// =============================================================================================
// Limits
// =============================================================================================

const LIMIT_VIOLATION_MESSAGES = {
  daily_above_max: 'Daily spend limit exceeds the maximum allowed',
  atm_above_max: 'ATM daily limit exceeds the maximum allowed',
  atm_above_daily: 'ATM daily limit cannot exceed the daily spend limit',
} as const;

/**
 * Update spending controls. Lowering limits or disabling channels is always allowed; raising a
 * limit or enabling a channel requires an active step-up.
 */
export async function updateLimits(
  req: Request,
  auth: AuthContext,
  cardId: string,
  patch: LimitsPatch,
): Promise<CardDto> {
  await enforcePolicy(RL_MUTATE_PER_USER, auth.userId);
  return withTransaction(async (client) => {
    const card = await repo.lockOwnedCard(client, cardId, auth.userId);
    if (!card) throw cardNotFound();
    if (isTerminal(card)) throw conflict('Card is permanently blocked');

    const current = limitsOf(card);
    const next = mergeLimits(current, patch);
    const violation = validateLimits(next);
    if (violation) throw unprocessable(LIMIT_VIOLATION_MESSAGES[violation], 'LIMIT_OUT_OF_RANGE');
    if (isRiskRaising(current, next) && !stepUpActive(auth)) throw stepUpRequired();

    await repo.updateLimits(client, card.id, next);
    const before = limitsDto(current, card.account_currency);
    const after = limitsDto(next, card.account_currency);
    await auditCustomer(req, AUDIT.LIMITS_UPDATED, card.id, {
      dailySpendBefore: before.dailySpend,
      dailySpendAfter: after.dailySpend,
      atmDailyBefore: before.atmDaily,
      atmDailyAfter: after.atmDaily,
      ecommerceBefore: before.ecommerceEnabled,
      ecommerceAfter: after.ecommerceEnabled,
      internationalBefore: before.internationalEnabled,
      internationalAfter: after.internationalEnabled,
    }, client);
    await notifyOwner(auth.userId, TEMPLATES.LIMITS_UPDATED, {
      cardId: card.id,
      last4: card.last4,
      dailySpend: after.dailySpend,
      atmDaily: after.atmDaily,
      currency: card.account_currency,
    }, client, { push: isRiskRaising(current, next) });
    return toCardDto(await reload(client, card.id, auth.userId));
  });
}

// =============================================================================================
// PIN
// =============================================================================================

/**
 * Set or change the card PIN. Requires step-up, is rate limited, rejects weak PINs, stores an
 * argon2id hash only, and clears any terminal lockout.
 */
export async function setPin(
  req: Request,
  auth: AuthContext,
  cardId: string,
  pin: string,
): Promise<{ pinSet: true; pinSetAt: string }> {
  assertStepUp(auth);
  const card = await repo.findOwnedCard(cardId, auth.userId);
  if (!card) throw cardNotFound();
  if (isTerminal(card)) throw conflict('Card is permanently blocked');

  await enforcePolicy(RL_PIN_SET_PER_USER, auth.userId);
  await enforcePolicy(RL_PIN_SET_PER_CARD, card.id);

  const weakness = pinWeakness(pin, { last4: card.last4, expMonth: card.exp_month, expYear: card.exp_year });
  if (weakness) {
    await auditCustomer(req, AUDIT.PIN_REJECTED, card.id, { reason: weakness });
    throw new AppError(422, 'WEAK_PIN', 'PIN is too easy to guess', { reason: weakness });
  }

  // Hash outside the transaction: argon2 is deliberately slow and must not hold row locks.
  const pinHash = await hashPin(pin);

  return withTransaction(async (client) => {
    const locked = await repo.lockOwnedCard(client, card.id, auth.userId);
    if (!locked) throw cardNotFound();
    if (isTerminal(locked)) throw conflict('Card is permanently blocked');
    if (!(await repo.setPin(client, locked.id, pinHash))) throw conflict('Card state changed, retry');
    const wasLocked = locked.pin_locked_at !== null;
    await auditCustomer(req, AUDIT.PIN_SET, locked.id, { last4: locked.last4, unlocked: wasLocked }, client);
    await notifyOwner(auth.userId, TEMPLATES.PIN_SET, { cardId: locked.id, last4: locked.last4 }, client, {
      push: true,
    });
    const after = await reload(client, locked.id, auth.userId);
    return { pinSet: true as const, pinSetAt: new Date(after.pin_set_at ?? Date.now()).toISOString() };
  });
}
