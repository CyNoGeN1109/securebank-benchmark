import { query, queryOne, type Queryable } from '../../../core/db.js';

/**
 * Aggregate queries used by the ledger integrity report. All take an explicit client so the
 * report can run every check against one consistent REPEATABLE READ snapshot.
 *
 * Every query that can return offending rows is bounded by `limit`; totals are reported
 * separately so a report never hides the scale of a problem.
 */

export interface CurrencyTotalRow {
  currency: string;
  entries_sum: string;
  entry_count: string;
  balances_sum: string;
  account_count: string;
}

/** Per currency: sum of all entries and sum of all account balances (both must be zero). */
export async function currencyTotals(client: Queryable): Promise<CurrencyTotalRow[]> {
  return query<CurrencyTotalRow>(
    `WITH e AS (
       SELECT currency, COALESCE(sum(amount_minor), 0)::text AS entries_sum, count(*)::text AS entry_count
         FROM ledger_entries GROUP BY currency
     ), a AS (
       SELECT currency, COALESCE(sum(balance_minor), 0)::text AS balances_sum, count(*)::text AS account_count
         FROM accounts GROUP BY currency
     )
     SELECT COALESCE(e.currency, a.currency)::text AS currency,
            COALESCE(e.entries_sum, '0') AS entries_sum,
            COALESCE(e.entry_count, '0') AS entry_count,
            COALESCE(a.balances_sum, '0') AS balances_sum,
            COALESCE(a.account_count, '0') AS account_count
       FROM e FULL OUTER JOIN a ON a.currency = e.currency
      ORDER BY 1`,
    [],
    client,
  );
}

export interface BalanceMismatchRow {
  account_id: string;
  currency: string;
  balance_minor: string;
  entries_sum: string;
}

/** Accounts whose denormalised balance differs from the sum of their entries. */
export async function balanceMismatches(
  client: Queryable,
  limit: number,
): Promise<{ rows: BalanceMismatchRow[]; total: number }> {
  const base = `
    SELECT a.id AS account_id, a.currency::text AS currency, a.balance_minor::text AS balance_minor,
           COALESCE(s.total, 0)::text AS entries_sum
      FROM accounts a
      LEFT JOIN (SELECT account_id, sum(amount_minor) AS total FROM ledger_entries GROUP BY account_id) s
        ON s.account_id = a.id
     WHERE a.balance_minor <> COALESCE(s.total, 0)`;
  const rows = await query<BalanceMismatchRow>(`${base} ORDER BY a.id LIMIT $1`, [limit], client);
  const total = await queryOne<{ n: string }>(`SELECT count(*)::text AS n FROM (${base}) x`, [], client);
  return { rows, total: Number(total?.n ?? 0) };
}

export interface UnbalancedTxRow {
  transaction_id: string;
  entries_sum: string;
  entry_count: string;
  currencies: string;
}

/**
 * Transactions that do not net to zero, mix currencies, or have fewer than two legs. Also
 * reports transactions with no entries at all.
 */
export async function unbalancedTransactions(
  client: Queryable,
  limit: number,
): Promise<{ rows: UnbalancedTxRow[]; total: number }> {
  const base = `
    SELECT t.id AS transaction_id,
           COALESCE(sum(e.amount_minor), 0)::text AS entries_sum,
           count(e.id)::text AS entry_count,
           COALESCE(string_agg(DISTINCT e.currency::text, ','), '') AS currencies
      FROM ledger_transactions t
      LEFT JOIN ledger_entries e ON e.transaction_id = t.id
     GROUP BY t.id
    HAVING COALESCE(sum(e.amount_minor), 0) <> 0
        OR count(e.id) < 2
        OR count(DISTINCT e.currency) > 1`;
  const rows = await query<UnbalancedTxRow>(`${base} ORDER BY t.id LIMIT $1`, [limit], client);
  const total = await queryOne<{ n: string }>(`SELECT count(*)::text AS n FROM (${base}) x`, [], client);
  return { rows, total: Number(total?.n ?? 0) };
}

export interface CurrencyMismatchRow {
  entry_id: string;
  account_id: string;
  entry_currency: string;
  account_currency: string;
}

/** Entries booked in a currency different from their account's currency. */
export async function entryCurrencyMismatches(
  client: Queryable,
  limit: number,
): Promise<{ rows: CurrencyMismatchRow[]; total: number }> {
  const base = `
    SELECT e.id::text AS entry_id, e.account_id, e.currency::text AS entry_currency, a.currency::text AS account_currency
      FROM ledger_entries e JOIN accounts a ON a.id = e.account_id
     WHERE e.currency <> a.currency`;
  const rows = await query<CurrencyMismatchRow>(`${base} ORDER BY e.id LIMIT $1`, [limit], client);
  const total = await queryOne<{ n: string }>(`SELECT count(*)::text AS n FROM (${base}) x`, [], client);
  return { rows, total: Number(total?.n ?? 0) };
}

export interface OverdraftBreachRow {
  account_id: string;
  balance_minor: string;
  overdraft_limit_minor: string;
}

/** Customer accounts below their overdraft floor (should be impossible; the CHECK also forbids it). */
export async function overdraftBreaches(
  client: Queryable,
  limit: number,
): Promise<{ rows: OverdraftBreachRow[]; total: number }> {
  const base = `
    SELECT id AS account_id, balance_minor::text AS balance_minor, overdraft_limit_minor::text AS overdraft_limit_minor
      FROM accounts
     WHERE type <> 'internal' AND balance_minor < -overdraft_limit_minor`;
  const rows = await query<OverdraftBreachRow>(`${base} ORDER BY id LIMIT $1`, [limit], client);
  const total = await queryOne<{ n: string }>(`SELECT count(*)::text AS n FROM (${base}) x`, [], client);
  return { rows, total: Number(total?.n ?? 0) };
}

export interface RunningBalanceBreakRow {
  entry_id: string;
  account_id: string;
  expected_balance_after: string;
  recorded_balance_after: string;
}

/**
 * Entries whose recorded `balance_after_minor` differs from the running sum of the account's
 * entries up to and including that entry (in entry id order, which is posting order).
 */
export async function runningBalanceBreaks(
  client: Queryable,
  limit: number,
): Promise<{ rows: RunningBalanceBreakRow[]; total: number }> {
  const base = `
    SELECT x.entry_id, x.account_id, x.expected::text AS expected_balance_after,
           x.balance_after_minor::text AS recorded_balance_after
      FROM (
        SELECT e.id::text AS entry_id, e.account_id, e.balance_after_minor,
               sum(e.amount_minor) OVER (PARTITION BY e.account_id ORDER BY e.id
                                         ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS expected
          FROM ledger_entries e
      ) x
     WHERE x.expected <> x.balance_after_minor`;
  const rows = await query<RunningBalanceBreakRow>(`${base} ORDER BY x.account_id, x.entry_id LIMIT $1`, [limit], client);
  const total = await queryOne<{ n: string }>(`SELECT count(*)::text AS n FROM (${base}) x`, [], client);
  return { rows, total: Number(total?.n ?? 0) };
}
