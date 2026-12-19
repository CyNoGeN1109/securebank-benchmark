import type { Role } from '../../../core/auth.js';
import { getPool, query, queryOne, type Queryable } from '../../../core/db.js';

/**
 * Read/write access to the core `accounts` table and the admin-owned
 * `admin_account_status_events` history. Balances are NEVER written here: only
 * core/ledger.post() changes balances.
 */

export type AccountStatus = 'active' | 'frozen' | 'closed';

export interface AccountRow {
  id: string;
  owner_id: string | null;
  type: 'checking' | 'savings' | 'internal';
  status: AccountStatus;
  currency: 'USD' | 'EUR' | 'GBP';
  nickname: string | null;
  account_number: string;
  balance_minor: string;
  overdraft_limit_minor: string;
  system_code: string | null;
  created_at: Date;
  closed_at: Date | null;
}

export interface AccountWithOwnerRow extends AccountRow {
  owner_role: Role | null;
  owner_status: string | null;
}

const ACCOUNT_COLUMNS = `a.id, a.owner_id, a.type, a.status, a.currency, a.nickname, a.account_number,
  a.balance_minor, a.overdraft_limit_minor, a.system_code, a.created_at, a.closed_at`;

/** All accounts of a user, oldest first. Bounded: the accounts module caps accounts per user. */
export async function listAccountsByOwner(ownerId: string): Promise<AccountRow[]> {
  return query<AccountRow>(
    `SELECT ${ACCOUNT_COLUMNS} FROM accounts a WHERE a.owner_id = $1 ORDER BY a.created_at ASC, a.id ASC LIMIT 100`,
    [ownerId],
  );
}

export async function findAccountWithOwner(
  id: string,
  client: Queryable = getPool(),
): Promise<AccountWithOwnerRow | undefined> {
  return queryOne<AccountWithOwnerRow>(
    `SELECT ${ACCOUNT_COLUMNS}, u.role AS owner_role, u.status AS owner_status
       FROM accounts a LEFT JOIN users u ON u.id = a.owner_id
      WHERE a.id = $1`,
    [id],
    client,
  );
}

/**
 * Lock an account row (and read its owner's role) for the rest of the transaction.
 * The lock is taken on the account only; the owner's role is read in the same statement.
 */
export async function lockAccountWithOwner(client: Queryable, id: string): Promise<AccountWithOwnerRow | undefined> {
  return queryOne<AccountWithOwnerRow>(
    `SELECT ${ACCOUNT_COLUMNS}, u.role AS owner_role, u.status AS owner_status
       FROM accounts a LEFT JOIN users u ON u.id = a.owner_id
      WHERE a.id = $1
      FOR UPDATE OF a`,
    [id],
    client,
  );
}

/** Compare-and-set status transition. Returns false if the status changed concurrently. */
export async function updateAccountStatus(
  client: Queryable,
  id: string,
  from: AccountStatus,
  to: AccountStatus,
): Promise<boolean> {
  const rows = await query<{ id: string }>(
    `UPDATE accounts SET status = $3::account_status, version = version + 1
      WHERE id = $1 AND status = $2::account_status AND type <> 'internal'
      RETURNING id`,
    [id, from, to],
    client,
  );
  return rows.length === 1;
}

export interface StatusEventRow {
  id: string;
  account_id: string;
  action: 'freeze' | 'unfreeze';
  from_status: AccountStatus;
  to_status: AccountStatus;
  actor_id: string;
  actor_role: Role;
  reason: string;
  created_at: Date;
}

export async function insertStatusEvent(
  client: Queryable,
  ev: Omit<StatusEventRow, 'id' | 'created_at'>,
): Promise<StatusEventRow> {
  const row = await queryOne<StatusEventRow>(
    `INSERT INTO admin_account_status_events (account_id, action, from_status, to_status, actor_id, actor_role, reason)
     VALUES ($1, $2, $3::account_status, $4::account_status, $5, $6::user_role, $7)
     RETURNING id, account_id, action, from_status, to_status, actor_id, actor_role, reason, created_at`,
    [ev.account_id, ev.action, ev.from_status, ev.to_status, ev.actor_id, ev.actor_role, ev.reason],
    client,
  );
  return row!;
}

export async function listStatusEvents(accountId: string, limit = 50): Promise<StatusEventRow[]> {
  return query<StatusEventRow>(
    `SELECT id, account_id, action, from_status, to_status, actor_id, actor_role, reason, created_at
       FROM admin_account_status_events
      WHERE account_id = $1
      ORDER BY id DESC
      LIMIT $2`,
    [accountId, limit],
  );
}

export interface EntryRow {
  id: string;
  transaction_id: string;
  amount_minor: string;
  currency: string;
  balance_after_minor: string;
  created_at: Date;
  kind: string;
  description: string;
}

/** Most recent ledger entries of an account, newest first. */
export async function recentEntries(accountId: string, limit = 20): Promise<EntryRow[]> {
  return query<EntryRow>(
    `SELECT e.id, e.transaction_id, e.amount_minor, e.currency, e.balance_after_minor, e.created_at,
            t.kind, t.description
       FROM ledger_entries e JOIN ledger_transactions t ON t.id = e.transaction_id
      WHERE e.account_id = $1
      ORDER BY e.id DESC
      LIMIT $2`,
    [accountId, limit],
  );
}
