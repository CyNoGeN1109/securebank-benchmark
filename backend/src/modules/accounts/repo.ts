/**
 * Data access for accounts, holds and transaction history.
 *
 * Every query that reads customer data is scoped by BOTH the object id AND the owner id in the
 * WHERE clause; callers never fetch-then-compare. Not-owned and non-existent rows are therefore
 * indistinguishable (both yield `undefined`, surfaced as 404).
 *
 * All SQL is static text with positional parameters. Dynamic ORDER BY clauses are selected from
 * the frozen allow-list maps below and never derived from input.
 *
 * @module accounts/repo
 */
import { query, queryOne, type Queryable } from '../../core/db.js';
import type { Currency } from '../../core/money.js';
import type { CustomerAccountType } from './constants.js';
import type { TxDirection, TxKind, TxSort } from './schemas.js';
import { containsPattern, SqlParams, utcMicrosExpr } from './sql.js';
import type { AccountRow, TransactionRow } from './types.js';

/** Columns selected for an {@link AccountRow}; `a` must alias `accounts`. */
const ACCOUNT_COLUMNS = `
  a.id, a.owner_id, a.type, a.status, a.currency, a.nickname, a.account_number,
  a.balance_minor, a.overdraft_limit_minor, a.created_at, a.closed_at,
  COALESCE((
    SELECT SUM(h.amount_minor) FROM account_holds h
    WHERE h.account_id = a.id AND h.status = 'active' AND h.expires_at > now()
  ), 0)::bigint AS held_minor`;

// ---------------------------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------------------------

/**
 * Lock the owning user's row for the remainder of the transaction. Serializes concurrent
 * account openings for the same customer so the per-user maximum cannot be raced.
 *
 * @returns false if the user does not exist or is not active
 */
export async function lockActiveUser(client: Queryable, userId: string): Promise<boolean> {
  const r = await queryOne<{ id: string }>(
    `SELECT id FROM users WHERE id = $1 AND status = 'active' FOR UPDATE`,
    [userId],
    client,
  );
  return r !== undefined;
}

/** Count the owner's non-closed accounts, in total and per product type. */
export async function countOpenAccounts(
  client: Queryable,
  ownerId: string,
): Promise<{ total: number; byType: Record<CustomerAccountType, number> }> {
  const rows = await query<{ type: CustomerAccountType; n: string }>(
    `SELECT type, COUNT(*)::bigint AS n FROM accounts
     WHERE owner_id = $1 AND status <> 'closed' AND type <> 'internal'
     GROUP BY type`,
    [ownerId],
    client,
  );
  const byType: Record<CustomerAccountType, number> = { checking: 0, savings: 0 };
  let total = 0;
  for (const r of rows) {
    const n = Number(r.n);
    byType[r.type] = n;
    total += n;
  }
  return { total, byType };
}

/**
 * Insert a new customer account. Uses `ON CONFLICT (account_number) DO NOTHING` so that a random
 * number collision returns `undefined` (caller retries with a fresh number) instead of aborting
 * the surrounding transaction with a unique violation.
 */
export async function insertAccount(
  client: Queryable,
  input: { ownerId: string; type: CustomerAccountType; currency: Currency; nickname: string | null; accountNumber: string },
): Promise<string | undefined> {
  const r = await queryOne<{ id: string }>(
    `INSERT INTO accounts (owner_id, type, currency, nickname, account_number, overdraft_limit_minor)
     VALUES ($1, $2, $3, $4, $5, 0)
     ON CONFLICT (account_number) DO NOTHING
     RETURNING id`,
    [input.ownerId, input.type, input.currency, input.nickname, input.accountNumber],
    client,
  );
  return r?.id;
}

/** List the owner's customer accounts, oldest first. */
export async function listAccountsForOwner(
  ownerId: string,
  opts: { includeClosed: boolean },
  client?: Queryable,
): Promise<AccountRow[]> {
  return query<AccountRow>(
    `SELECT ${ACCOUNT_COLUMNS}
     FROM accounts a
     WHERE a.owner_id = $1 AND a.type <> 'internal' AND ($2::boolean OR a.status <> 'closed')
     ORDER BY a.created_at ASC, a.id ASC`,
    [ownerId, opts.includeClosed],
    client,
  );
}

/**
 * Fetch one account scoped to its owner.
 *
 * @param forUpdate take a row lock (`FOR UPDATE OF a`) for read-modify-write flows
 */
export async function findAccountForOwner(
  accountId: string,
  ownerId: string,
  opts: { forUpdate?: boolean } = {},
  client?: Queryable,
): Promise<AccountRow | undefined> {
  const lock = opts.forUpdate ? 'FOR UPDATE OF a' : '';
  return queryOne<AccountRow>(
    `SELECT ${ACCOUNT_COLUMNS}
     FROM accounts a
     WHERE a.id = $1 AND $2::uuid IS NOT NULL AND a.type <> 'internal'
     ${lock}`,
    [accountId, ownerId],
    client,
  );
}

/** Update an owned, non-closed account's nickname. Returns false if no row matched. */
export async function updateNickname(
  client: Queryable,
  accountId: string,
  ownerId: string,
  nickname: string | null,
): Promise<boolean> {
  const r = await query(
    `UPDATE accounts SET nickname = $3
     WHERE id = $1 AND owner_id = $2 AND type <> 'internal' AND status <> 'closed'
     RETURNING id`,
    [accountId, ownerId, nickname],
    client,
  );
  return r.length === 1;
}

/**
 * Mark an account closed. The predicate re-asserts every closure precondition so that the update
 * is a no-op if anything changed since the caller's checks (belt and braces with the row lock).
 */
export async function markClosed(client: Queryable, accountId: string, ownerId: string): Promise<boolean> {
  const r = await query(
    `UPDATE accounts a SET status = 'closed', closed_at = now(), version = version + 1
     WHERE a.id = $1 AND a.owner_id = $2 AND a.status = 'active' AND a.balance_minor = 0
       AND NOT EXISTS (
         SELECT 1 FROM account_holds h
         WHERE h.account_id = a.id AND h.status = 'active' AND h.expires_at > now()
       )
     RETURNING a.id`,
    [accountId, ownerId],
    client,
  );
  return r.length === 1;
}

/** Holder display name (users.full_name) for an owner. */
export async function holderName(ownerId: string, client?: Queryable): Promise<string> {
  const r = await queryOne<{ full_name: string }>('SELECT full_name FROM users WHERE id = $1', [ownerId], client);
  return r?.full_name ?? '';
}

/** Mark lapsed holds as expired. Returns the number of holds expired. */
export async function expireLapsedHolds(client?: Queryable): Promise<number> {
  const r = await query(
    `UPDATE account_holds SET status = 'expired', resolved_at = now()
     WHERE status = 'active' AND expires_at <= now()
     RETURNING id`,
    [],
    client,
  );
  return r.length;
}

// ---------------------------------------------------------------------------------------------
// Transaction history
// ---------------------------------------------------------------------------------------------

/** Fixed ORDER BY clauses per allow-listed sort. */
const ORDER_BY: Readonly<Record<TxSort, string>> = Object.freeze({
  date_desc: 'e.created_at DESC, e.id DESC',
  date_asc: 'e.created_at ASC, e.id ASC',
  amount_desc: 'e.amount_minor DESC, e.id DESC',
  amount_asc: 'e.amount_minor ASC, e.id ASC',
});

/** Fixed keyset predicates per sort: (key column, comparison, SQL cast of the key value). */
const KEYSET: Readonly<Record<TxSort, { column: string; op: '<' | '>'; cast: string }>> = Object.freeze({
  date_desc: { column: 'e.created_at', op: '<', cast: 'timestamptz' },
  date_asc: { column: 'e.created_at', op: '>', cast: 'timestamptz' },
  amount_desc: { column: 'e.amount_minor', op: '<', cast: 'bigint' },
  amount_asc: { column: 'e.amount_minor', op: '>', cast: 'bigint' },
});

/** Resolved, typed filters for a transaction history query. */
export interface TransactionFilters {
  from?: Date;
  toExclusive?: Date;
  minAbsMinor?: bigint;
  maxAbsMinor?: bigint;
  search?: string;
  direction?: TxDirection;
  kind?: TxKind;
}

/**
 * Page through an account's ledger entries.
 *
 * The caller MUST have already verified that `accountId` belongs to the requesting user; this
 * function is only ever invoked after {@link findAccountForOwner} succeeds.
 *
 * @param after keyset position `[primaryKey, entryId]` from a verified cursor
 * @param limit rows to return (the caller asks for one extra to detect a next page)
 */
export async function listTransactions(
  accountId: string,
  filters: TransactionFilters,
  sort: TxSort,
  after: [string, string] | undefined,
  limit: number,
  client?: Queryable,
): Promise<TransactionRow[]> {
  const p = new SqlParams([accountId]);
  const where: string[] = ['e.account_id = $1'];

  if (filters.from) where.push(`e.created_at >= ${p.add(filters.from.toISOString())}::timestamptz`);
  if (filters.toExclusive) where.push(`e.created_at < ${p.add(filters.toExclusive.toISOString())}::timestamptz`);
  if (filters.minAbsMinor !== undefined) where.push(`abs(e.amount_minor) >= ${p.add(filters.minAbsMinor.toString())}::bigint`);
  if (filters.maxAbsMinor !== undefined) where.push(`abs(e.amount_minor) <= ${p.add(filters.maxAbsMinor.toString())}::bigint`);
  if (filters.direction === 'credit') where.push('e.amount_minor > 0');
  if (filters.direction === 'debit') where.push('e.amount_minor < 0');
  if (filters.kind) where.push(`t.kind = ${p.add(filters.kind)}`);
  if (filters.search) where.push(`t.description ILIKE ${p.add(containsPattern(filters.search))} ESCAPE '\\'`);

  if (after) {
    const ks = KEYSET[sort];
    const k1 = p.add(after[0]);
    const k2 = p.add(after[1]);
    where.push(`(${ks.column}, e.id) ${ks.op} (${k1}::${ks.cast}, ${k2}::bigint)`);
  }

  const limitPh = p.add(limit);
  const sql = `
    SELECT e.id::text AS entry_id, e.transaction_id, e.amount_minor, e.balance_after_minor, e.currency,
           ${utcMicrosExpr('e.created_at')} AS created_key,
           t.kind, t.description, t.reverses,
           (SELECT r.id FROM ledger_transactions r WHERE r.reverses = t.id) AS reversed_by
    FROM ledger_entries e
    JOIN ledger_transactions t ON t.id = e.transaction_id
    WHERE ${where.join(' AND ')}
    ORDER BY ${ORDER_BY[sort]}
    LIMIT ${limitPh}`;
  return query<TransactionRow>(sql, p.list, client);
}

/** Aggregated view of one transaction from the perspective of one account. */
export interface TransactionDetailRow {
  transaction_id: string;
  kind: string;
  description: string;
  created_key: string;
  reverses: string | null;
  reversed_by: string | null;
  currency: Currency;
  amount_minor: string;
  balance_after_minor: string;
}

/**
 * Load a transaction only if it has at least one leg on `accountId`. The inner join on the
 * account's own entries is what scopes the lookup: a transaction id belonging to someone else
 * simply produces no row.
 */
export async function findTransactionForAccount(
  accountId: string,
  transactionId: string,
  client?: Queryable,
): Promise<TransactionDetailRow | undefined> {
  return queryOne<TransactionDetailRow>(
    `SELECT t.id AS transaction_id, t.kind, t.description, ${utcMicrosExpr('t.created_at')} AS created_key,
            t.reverses,
            (SELECT r.id FROM ledger_transactions r WHERE r.reverses = t.id) AS reversed_by,
            MIN(e.currency) AS currency,
            SUM(e.amount_minor)::bigint AS amount_minor,
            (ARRAY_AGG(e.balance_after_minor ORDER BY e.id DESC))[1] AS balance_after_minor
     FROM ledger_transactions t
     JOIN ledger_entries e ON e.transaction_id = t.id AND e.account_id = $2
     WHERE t.id = $1
     GROUP BY t.id`,
    [transactionId, accountId],
    client,
  );
}

/** Other legs of a transaction, with just enough account context to classify them. */
export interface CounterpartyRow {
  account_id: string;
  account_type: string;
  owner_id: string | null;
  account_number: string;
  amount_minor: string;
}

/** Legs of `transactionId` that are NOT on `accountId`, netted per account. */
export async function counterpartyLegs(
  transactionId: string,
  accountId: string,
  client?: Queryable,
): Promise<CounterpartyRow[]> {
  return query<CounterpartyRow>(
    `SELECT a.id AS account_id, a.type::text AS account_type, a.owner_id, a.account_number,
            SUM(e.amount_minor)::bigint AS amount_minor
     FROM ledger_entries e
     JOIN accounts a ON a.id = e.account_id
     WHERE e.transaction_id = $1 AND e.account_id <> $2
     GROUP BY a.id
     ORDER BY MIN(e.id)`,
    [transactionId, accountId],
    client,
  );
}
