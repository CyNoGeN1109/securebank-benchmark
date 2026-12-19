/**
 * P2P recipient resolution with enumeration resistance.
 *
 * Every reason a recipient cannot receive money (unknown email, unverified or locked user,
 * staff account, no active account in the currency, frozen/closed account, sender's own
 * account) maps to the same 422 RECIPIENT_UNAVAILABLE response.
 *
 * Lookup budget: every lookup atomically reserves one unit of the sender's hourly budget
 * BEFORE touching the users table (so parallel probes cannot overshoot it), and the unit is
 * only released when the request ends in a completed transfer. Any other outcome - an
 * unknown recipient, but also a known recipient followed by a different rejection such as
 * NOT_FOUND (bogus source account), INSUFFICIENT_FUNDS or LIMIT_EXCEEDED - keeps the unit
 * consumed. Otherwise "known recipient => some other error, unknown => 422" would be a free,
 * unbudgeted existence oracle.
 */
import { AppError, tooManyRequests } from '../../../core/errors.js';
import { getPool, queryOne, type Queryable } from '../../../core/db.js';
import { hit } from '../../../core/rateLimit.js';
import { sha256Hex } from '../../../core/crypto.js';
import { AUDIT, RATE_LIMITS } from '../constants.js';
import {
  findRecipientAccountById,
  findRecipientByAccountNumber,
  findRecipientByEmail,
  type RecipientAccount,
} from '../repo/accountsRepo.js';
import { auditDetached } from '../events.js';
import type { Actor } from '../types.js';

export const recipientUnavailable = () =>
  new AppError(422, 'RECIPIENT_UNAVAILABLE', 'The recipient cannot receive this transfer');

const missBucket = (userId: string) => `payments-p2p-miss:${userId}`;

/**
 * Atomically reserve one lookup from the sender's hourly budget. Throws 429 once the budget is
 * spent. Must be called before resolving a recipient; pair with `releaseLookup` on success.
 */
export async function reserveLookup(actor: Actor): Promise<void> {
  if (actor.channel !== 'customer') return;
  const { limit, windowSec } = RATE_LIMITS.recipientLookupFailuresPerHour;
  if (!(await hit(missBucket(actor.userId), limit, windowSec))) {
    throw tooManyRequests('Too many unsuccessful recipient lookups. Try again later.');
  }
}

/** Return a reserved lookup unit after the request completed a transfer successfully. */
export async function releaseLookup(actor: Actor): Promise<void> {
  if (actor.channel !== 'customer') return;
  const { windowSec } = RATE_LIMITS.recipientLookupFailuresPerHour;
  await queryOne(
    `UPDATE rate_limits SET hits = GREATEST(hits - 1, 0)
      WHERE bucket = $1 AND window_start = to_timestamp(floor(extract(epoch from now()) / $2) * $2)`,
    [missBucket(actor.userId), windowSec],
    getPool(),
  );
}

/**
 * Audit a failed lookup (outside the caller's transaction, so it survives rollback) with a
 * hash of the identifier rather than the identifier itself. The budget unit was already
 * consumed by `reserveLookup`.
 */
export async function recordLookupMiss(actor: Actor, identifier: string): Promise<void> {
  if (actor.channel !== 'customer') return;
  await auditDetached(actor, {
    action: AUDIT.recipientLookupFailed,
    targetType: 'user',
    metadata: { identifierSha256: sha256Hex(identifier.toLowerCase()).slice(0, 16) },
  });
}

export interface RecipientQuery {
  email?: string;
  accountNumber?: string;
}

/**
 * Resolve the destination account for a P2P transfer. Returns undefined for every
 * ineligible case; callers must translate that into `recipientUnavailable()`.
 */
export async function resolveRecipient(
  client: Queryable,
  senderId: string,
  q: RecipientQuery,
  currency: string,
): Promise<RecipientAccount | undefined> {
  let r: RecipientAccount | undefined;
  if (q.email !== undefined) r = await findRecipientByEmail(client, q.email, currency);
  else if (q.accountNumber !== undefined) r = await findRecipientByAccountNumber(client, q.accountNumber, currency);
  if (!r) return undefined;
  if (r.owner_id === senderId) return undefined;
  return r;
}

/** Re-validate a stored P2P destination at execution time. */
export async function revalidateRecipient(
  client: Queryable,
  senderId: string,
  accountId: string,
  recipientUserId: string,
  currency: string,
): Promise<RecipientAccount | undefined> {
  if (recipientUserId === senderId) return undefined;
  return findRecipientAccountById(client, accountId, recipientUserId, currency);
}
