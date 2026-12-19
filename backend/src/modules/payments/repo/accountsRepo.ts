/**
 * Read access to core `accounts` and `users` tables needed by payments.
 *
 * Every lookup that serves a customer request is owner-scoped in SQL. Lookups that resolve
 * a *counterparty* (P2P recipient) return only what is needed to route the money and are
 * never surfaced to the caller verbatim.
 */
import { queryOne, query, type Queryable } from '../../../core/db.js';
import type { AccountRow } from '../types.js';

const ACCOUNT_COLUMNS = `a.id, a.owner_id, a.type, a.status, a.currency, a.account_number,
  a.balance_minor, a.overdraft_limit_minor`;

/**
 * Fetch a customer account owned by `ownerId`. Returns undefined for accounts that do not
 * exist, belong to someone else, or are internal bank accounts, so callers can 404 uniformly.
 * When `forUpdate` is set the row is locked (FOR UPDATE) for the rest of the transaction.
 */
export async function findOwnedAccount(
  client: Queryable,
  accountId: string,
  ownerId: string,
  opts: { forUpdate?: boolean } = {},
): Promise<AccountRow | undefined> {
  return queryOne<AccountRow>(
    `SELECT ${ACCOUNT_COLUMNS}
       FROM accounts a
      WHERE a.id = $1 AND a.owner_id = $2 AND a.type IN ('checking', 'savings')
      ${opts.forUpdate ? 'FOR UPDATE' : ''}`,
    [accountId, ownerId],
    client,
  );
}

/** Status/role of a user, used to re-validate actors and counterparties. */
export interface UserState {
  id: string;
  status: string;
  role: string;
  full_name: string;
}

export async function findUserState(client: Queryable, userId: string): Promise<UserState | undefined> {
  return queryOne<UserState>('SELECT id, status, role, full_name FROM users WHERE id = $1', [userId], client);
}

/** A resolved P2P destination. */
export interface RecipientAccount {
  account_id: string;
  owner_id: string;
  currency: string;
  account_number: string;
  full_name: string;
}

/**
 * Resolve a P2P recipient by email: the recipient must be an active, verified customer, and
 * the destination is their oldest active checking (then savings) account in `currency`.
 * Returns undefined for any ineligibility so the caller can respond uniformly.
 */
export async function findRecipientByEmail(
  client: Queryable,
  email: string,
  currency: string,
): Promise<RecipientAccount | undefined> {
  return queryOne<RecipientAccount>(
    `SELECT a.id AS account_id, u.id AS owner_id, a.currency, a.account_number, u.full_name
       FROM users u
       JOIN accounts a ON a.owner_id = u.id
      WHERE u.email = $1
        AND u.status = 'active'
        AND u.role = 'customer'
        AND u.email_verified_at IS NOT NULL
        AND a.status = 'active'
        AND a.type IN ('checking', 'savings')
        AND a.currency = $2
      ORDER BY (a.type = 'checking') DESC, a.created_at ASC, a.id ASC
      LIMIT 1`,
    [email, currency],
    client,
  );
}

/**
 * Resolve a P2P recipient by SecureBank account number. Same eligibility rules as by email.
 */
export async function findRecipientByAccountNumber(
  client: Queryable,
  accountNumber: string,
  currency: string,
): Promise<RecipientAccount | undefined> {
  return queryOne<RecipientAccount>(
    `SELECT a.id AS account_id, u.id AS owner_id, a.currency, a.account_number, u.full_name
       FROM accounts a
       JOIN users u ON u.id = a.owner_id
      WHERE a.account_number = $1
        AND u.status = 'active'
        AND u.role = 'customer'
        AND u.email_verified_at IS NOT NULL
        AND a.status = 'active'
        AND a.type IN ('checking', 'savings')
        AND a.currency = $2
      LIMIT 1`,
    [accountNumber, currency],
    client,
  );
}

/**
 * Re-validate a previously resolved P2P destination (used by the scheduler at execution
 * time): the account must still be active, still owned by the same active customer.
 */
export async function findRecipientAccountById(
  client: Queryable,
  accountId: string,
  expectedOwnerId: string,
  currency: string,
): Promise<RecipientAccount | undefined> {
  return queryOne<RecipientAccount>(
    `SELECT a.id AS account_id, u.id AS owner_id, a.currency, a.account_number, u.full_name
       FROM accounts a
       JOIN users u ON u.id = a.owner_id
      WHERE a.id = $1
        AND a.owner_id = $2
        AND u.status = 'active'
        AND u.role = 'customer'
        AND u.email_verified_at IS NOT NULL
        AND a.status = 'active'
        AND a.type IN ('checking', 'savings')
        AND a.currency = $3`,
    [accountId, expectedOwnerId, currency],
    client,
  );
}

/** All customer accounts of an owner (used to validate list filters). */
export async function listOwnedAccountIds(client: Queryable, ownerId: string): Promise<string[]> {
  const rows = await query<{ id: string }>(
    `SELECT id FROM accounts WHERE owner_id = $1 AND type IN ('checking', 'savings')`,
    [ownerId],
    client,
  );
  return rows.map((r) => r.id);
}

/**
 * Serialise all limit-relevant work for one customer within the current transaction.
 * Combined with SERIALIZABLE isolation this makes velocity checks race-free even when the
 * customer fires many transfers in parallel from different accounts.
 */
export async function lockCustomerForPayments(client: Queryable, userId: string): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('payments:customer:' || $1::text, 0))`, [userId]);
}
