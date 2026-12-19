/**
 * Account lifecycle service: open, list, read, rename, close and reveal full details.
 *
 * Every function takes an explicit {@link Actor} (derived from the authenticated session by the
 * route layer) and scopes every lookup to `actor.userId`. Services never trust ids or ownership
 * claims from the request body.
 *
 * @module accounts/service
 */
import type pg from 'pg';
import { audit, type AuditEvent } from '../../core/audit.js';
import { withTransaction, type Queryable } from '../../core/db.js';
import { AppError, conflict, notFound, unprocessable } from '../../core/errors.js';
import { runIdempotent } from '../../core/idempotency.js';
import { logger } from '../../core/logger.js';
import { notify } from '../../core/notify.js';
import type { Role } from '../../core/auth.js';
import {
  formatAccountNumberGrouped,
  generateAccountNumber,
  lastFour,
  pseudoIban,
  type RandomIntFn,
} from './accountNumber.js';
import {
  ACCOUNT_NUMBER_MAX_ATTEMPTS,
  AUDIT,
  BANK_ROUTING,
  MAX_OPEN_ACCOUNTS_PER_TYPE,
  MAX_OPEN_ACCOUNTS_PER_USER,
  NOTIFY,
} from './constants.js';
import { toBigInt } from './money.js';
import { toAccountSummary, toAccountView } from './presenters.js';
import * as repo from './repo.js';
import type { CloseAccountInput, OpenAccountInput, PatchAccountInput } from './schemas.js';
import type { AccountDetailsView, AccountSummaryView, AccountView } from './types.js';

/** The authenticated caller, as resolved by the route layer from the session. */
export interface Actor {
  userId: string;
  role: Role;
  ip: string | null;
}

/** Build an audit event attributed to the actor. */
function auditEvent(actor: Actor, ev: Omit<AuditEvent, 'actorId' | 'actorRole' | 'ip'>): AuditEvent {
  return { ...ev, actorId: actor.userId, actorRole: actor.role, ip: actor.ip };
}

/** Test seam: lets tests force account-number collisions. Production always uses the CSPRNG. */
let randomIntOverride: RandomIntFn | undefined;

/** @internal For tests only. Pass `undefined` to restore the CSPRNG. */
export function __setAccountNumberRandomForTests(fn: RandomIntFn | undefined): void {
  if (process.env.NODE_ENV === 'production') throw new Error('Not available in production');
  randomIntOverride = fn;
}

// ---------------------------------------------------------------------------------------------
// Open
// ---------------------------------------------------------------------------------------------

/** Result of opening an account, including whether an idempotent replay occurred. */
export interface OpenAccountResult {
  status: number;
  body: AccountView;
  replayed: boolean;
}

/**
 * Open a new checking or savings account for the actor.
 *
 * - Concurrency: the user's row is locked so concurrent opens serialize and the per-user and
 *   per-type maximums cannot be exceeded by racing requests.
 * - Account number: CSPRNG + Luhn, retried on collision via `ON CONFLICT DO NOTHING`.
 * - No opening bonus or initial funding: the account starts at zero and only `ledger.post` may
 *   change its balance thereafter. Overdraft is always 0 on opening (credit decisions belong to
 *   a separate, staff-controlled process).
 * - Optional `Idempotency-Key`: a retried submission returns the original account instead of
 *   opening a duplicate.
 */
export async function openAccount(
  actor: Actor,
  input: OpenAccountInput,
  idempotencyKey: string | undefined,
): Promise<OpenAccountResult> {
  const result = await withTransaction(async (client) => {
    const exec = async () => ({ status: 201, body: await openWithinTx(client, actor, input) });
    if (!idempotencyKey) return { ...(await exec()), replayed: false };
    return runIdempotent<AccountView>(client, actor.userId, idempotencyKey, { op: 'accounts.open', input }, exec);
  }).catch(async (err: unknown) => {
    if (err instanceof AppError && err.code === 'ACCOUNT_LIMIT_REACHED') {
      await audit(
        auditEvent(actor, {
          action: AUDIT.openRejected,
          targetType: 'user',
          targetId: actor.userId,
          metadata: { reason: 'limit', type: input.type, currency: input.currency },
        }),
      ).catch((e) => logger.warn({ err: e }, 'audit of rejected account opening failed'));
    }
    throw err;
  });
  return result;
}

async function openWithinTx(client: pg.PoolClient, actor: Actor, input: OpenAccountInput): Promise<AccountView> {
  if (!(await repo.lockActiveUser(client, actor.userId))) throw notFound();

  const counts = await repo.countOpenAccounts(client, actor.userId);
  if (counts.total >= MAX_OPEN_ACCOUNTS_PER_USER) {
    throw unprocessable(`You can hold at most ${MAX_OPEN_ACCOUNTS_PER_USER} open accounts`, 'ACCOUNT_LIMIT_REACHED');
  }
  if (counts.byType[input.type] >= MAX_OPEN_ACCOUNTS_PER_TYPE) {
    throw unprocessable(
      `You can hold at most ${MAX_OPEN_ACCOUNTS_PER_TYPE} open ${input.type} accounts`,
      'ACCOUNT_LIMIT_REACHED',
    );
  }

  let accountId: string | undefined;
  let accountNumber = '';
  for (let attempt = 1; attempt <= ACCOUNT_NUMBER_MAX_ATTEMPTS && !accountId; attempt++) {
    accountNumber = generateAccountNumber(randomIntOverride);
    accountId = await repo.insertAccount(client, {
      ownerId: actor.userId,
      type: input.type,
      currency: input.currency,
      nickname: input.nickname ?? null,
      accountNumber,
    });
    if (!accountId) logger.warn({ attempt }, 'account number collision, retrying');
  }
  if (!accountId) {
    // Astronomically unlikely with a healthy RNG; surfaces as a generic 500 and an alert.
    throw new Error('Unable to allocate a unique account number');
  }

  await audit(
    auditEvent(actor, {
      action: AUDIT.opened,
      targetType: 'account',
      targetId: accountId,
      metadata: { type: input.type, currency: input.currency, last4: lastFour(accountNumber) },
    }),
    client,
  );
  await notify(
    actor.userId,
    NOTIFY.opened,
    { accountId, type: input.type, currency: input.currency, last4: lastFour(accountNumber) },
    'email',
    client,
  );

  const row = await repo.findAccountForOwner(accountId, actor.userId, {}, client);
  if (!row) throw new Error('Newly opened account not readable');
  return toAccountView(row);
}

// ---------------------------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------------------------

/** List the actor's accounts (closed accounts only on request). */
export async function listAccounts(actor: Actor, opts: { includeClosed: boolean }): Promise<AccountSummaryView[]> {
  const rows = await repo.listAccountsForOwner(actor.userId, opts);
  return rows.map(toAccountSummary);
}

/** Fetch one of the actor's accounts or throw 404. */
export async function getAccount(actor: Actor, accountId: string): Promise<AccountView> {
  const row = await repo.findAccountForOwner(accountId, actor.userId);
  if (!row) throw notFound('Account not found');
  return toAccountView(row);
}

/**
 * Resolve an owned account or throw 404. Used by other services in this module (transactions,
 * statements) as the single ownership gate before touching ledger data.
 */
export async function requireOwnedAccount(actor: Actor, accountId: string, client?: Queryable) {
  const row = await repo.findAccountForOwner(accountId, actor.userId, {}, client);
  if (!row) throw notFound('Account not found');
  return row;
}

// ---------------------------------------------------------------------------------------------
// Update
// ---------------------------------------------------------------------------------------------

/** Rename (or clear the nickname of) one of the actor's open accounts. */
export async function renameAccount(actor: Actor, accountId: string, input: PatchAccountInput): Promise<AccountView> {
  return withTransaction(async (client) => {
    const row = await repo.findAccountForOwner(accountId, actor.userId, { forUpdate: true }, client);
    if (!row) throw notFound('Account not found');
    if (row.status === 'closed') throw conflict('Closed accounts cannot be modified');
    if (row.nickname === input.nickname) return toAccountView(row);

    if (!(await repo.updateNickname(client, accountId, actor.userId, input.nickname))) {
      throw conflict('Account could not be updated');
    }
    await audit(
      auditEvent(actor, {
        action: AUDIT.renamed,
        targetType: 'account',
        targetId: accountId,
        metadata: { cleared: input.nickname === null },
      }),
      client,
    );
    const updated = await repo.findAccountForOwner(accountId, actor.userId, {}, client);
    return toAccountView(updated!);
  });
}

// ---------------------------------------------------------------------------------------------
// Close
// ---------------------------------------------------------------------------------------------

type CloseOutcome = { ok: true; view: AccountView } | { ok: false; error: AppError; reason: string };

/**
 * Close one of the actor's accounts. Route requires step-up authentication.
 *
 * Preconditions (checked under a row lock, then re-asserted in the UPDATE predicate):
 * - the account is active (frozen accounts can only be closed by staff after review),
 * - the ledger balance is exactly zero (no negative balance can be walked away from and no
 *   positive balance can be stranded),
 * - there are no active holds.
 *
 * Unposted savings interest for the current month is forfeited on closure, per product terms.
 * Rejected attempts are audited too, since repeated failures can indicate account takeover.
 */
export async function closeAccount(actor: Actor, accountId: string, input: CloseAccountInput): Promise<AccountView> {
  const outcome = await withTransaction<CloseOutcome>(async (client) => {
    const row = await repo.findAccountForOwner(accountId, actor.userId, { forUpdate: true }, client);
    if (!row) throw notFound('Account not found');

    if (row.status === 'closed') {
      return { ok: false, error: conflict('Account is already closed'), reason: 'already_closed' };
    }
    if (row.status === 'frozen') {
      return {
        ok: false,
        error: unprocessable('Frozen accounts cannot be closed online; please contact support', 'ACCOUNT_FROZEN'),
        reason: 'frozen',
      };
    }
    if (toBigInt(row.balance_minor) !== 0n) {
      return {
        ok: false,
        error: unprocessable('Account balance must be zero before closing', 'BALANCE_NOT_ZERO'),
        reason: 'balance_not_zero',
      };
    }
    if (toBigInt(row.held_minor) !== 0n) {
      return {
        ok: false,
        error: unprocessable('Account has pending holds and cannot be closed yet', 'PENDING_HOLDS'),
        reason: 'pending_holds',
      };
    }

    if (!(await repo.markClosed(client, accountId, actor.userId))) {
      return { ok: false, error: conflict('Account changed during closure; please retry'), reason: 'race' };
    }
    await audit(
      auditEvent(actor, {
        action: AUDIT.closed,
        targetType: 'account',
        targetId: accountId,
        metadata: { reason: input.reason ?? 'unspecified', last4: lastFour(row.account_number) },
      }),
      client,
    );
    await notify(actor.userId, NOTIFY.closed, { accountId, last4: lastFour(row.account_number) }, 'email', client);
    const closed = await repo.findAccountForOwner(accountId, actor.userId, {}, client);
    return { ok: true, view: toAccountView(closed!) };
  });

  if (!outcome.ok) {
    await audit(
      auditEvent(actor, {
        action: AUDIT.closeRejected,
        targetType: 'account',
        targetId: accountId,
        metadata: { reason: outcome.reason },
      }),
    ).catch((e) => logger.warn({ err: e }, 'audit of rejected account closure failed'));
    throw outcome.error;
  }
  return outcome.view;
}

// ---------------------------------------------------------------------------------------------
// Full details (step-up)
// ---------------------------------------------------------------------------------------------

/**
 * Reveal the full account number and routing information. Route requires step-up and is rate
 * limited; every successful reveal is audited before the response is produced, so a reveal can
 * never happen without a matching audit record.
 */
export async function getAccountDetails(actor: Actor, accountId: string): Promise<AccountDetailsView> {
  return withTransaction(
    async (client) => {
      const row = await repo.findAccountForOwner(accountId, actor.userId, {}, client);
      if (!row) throw notFound('Account not found');
      const name = await repo.holderName(actor.userId, client);
      await audit(
        auditEvent(actor, {
          action: AUDIT.detailsViewed,
          targetType: 'account',
          targetId: accountId,
          metadata: { last4: lastFour(row.account_number) },
        }),
        client,
      );
      return {
        id: row.id,
        type: row.type,
        status: row.status,
        currency: row.currency,
        accountHolderName: name,
        accountNumber: row.account_number,
        accountNumberFormatted: formatAccountNumberGrouped(row.account_number),
        routingNumber: BANK_ROUTING.routingNumber,
        swiftBic: BANK_ROUTING.swiftBic,
        iban: row.currency === 'USD' ? null : pseudoIban(row.account_number, BANK_ROUTING.routingNumber),
        bankName: BANK_ROUTING.bankName,
        bankAddress: BANK_ROUTING.bankAddress,
      };
    },
    { isolation: 'READ COMMITTED' },
  );
}
