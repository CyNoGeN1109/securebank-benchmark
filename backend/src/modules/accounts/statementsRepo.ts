/**
 * Data access for monthly statements.
 *
 * Statement ownership is always established through the `accounts` row
 * (`JOIN accounts a ON a.id = s.account_id AND a.owner_id = $owner`); the statements table
 * intentionally has no owner column of its own that could drift out of sync.
 *
 * @module accounts/statementsRepo
 */
import { query, queryOne, type Queryable } from '../../core/db.js';
import { SqlParams, utcMicrosExpr } from './sql.js';
import type { StatementRow } from './types.js';

/** Statement columns; `s` must alias `account_statements`. Dates are rendered as text. */
const STATEMENT_COLUMNS = `
  s.id, s.account_id, s.period_start::text AS period_start, s.period_end::text AS period_end, s.currency,
  s.opening_balance_minor, s.closing_balance_minor, s.total_credits_minor, s.total_debits_minor,
  s.entry_count, s.last_entry_id, s.content_sha256, s.generated_at`;

/** Owned statement plus the account context needed to render it. */
export interface OwnedStatementRow extends StatementRow {
  account_type: 'checking' | 'savings';
  account_number: string;
  owner_id: string;
}

/**
 * List statements of an account, newest first. Caller must have verified account ownership.
 *
 * @param beforePeriod keyset: only periods strictly before this `YYYY-MM-DD`
 */
export async function listStatements(
  accountId: string,
  opts: { year?: number; beforePeriod?: string; limit: number },
  client?: Queryable,
): Promise<StatementRow[]> {
  const p = new SqlParams([accountId]);
  const where = ['s.account_id = $1'];
  if (opts.year !== undefined) {
    where.push(`s.period_start >= make_date(${p.add(opts.year)}::int, 1, 1)`);
    where.push(`s.period_start < make_date(${p.add(opts.year + 1)}::int, 1, 1)`);
  }
  if (opts.beforePeriod) where.push(`s.period_start < ${p.add(opts.beforePeriod)}::date`);
  const limit = p.add(opts.limit);
  return query<StatementRow>(
    `SELECT ${STATEMENT_COLUMNS} FROM account_statements s
     WHERE ${where.join(' AND ')}
     ORDER BY s.period_start DESC
     LIMIT ${limit}`,
    p.list,
    client,
  );
}

/** Fetch a statement only if its account belongs to `ownerId`. */
export async function findStatementForOwner(
  statementId: string,
  ownerId: string,
  client?: Queryable,
): Promise<OwnedStatementRow | undefined> {
  return queryOne<OwnedStatementRow>(
    `SELECT ${STATEMENT_COLUMNS}, a.type AS account_type, a.account_number, a.owner_id
     FROM account_statements s
     JOIN accounts a ON a.id = s.account_id
     WHERE s.id = $1 AND a.owner_id = $2 AND a.type <> 'internal'`,
    [statementId, ownerId],
    client,
  );
}

/**
 * Sum of an account's ledger entries strictly before an instant (the balance at that instant),
 * restricted to entries at or below the ledger high-water mark `maxEntryId`.
 */
export async function balanceBefore(
  client: Queryable,
  accountId: string,
  instantIso: string,
  maxEntryId: string,
): Promise<bigint> {
  const r = await queryOne<{ s: string }>(
    `SELECT COALESCE(SUM(amount_minor), 0)::bigint AS s FROM ledger_entries
     WHERE account_id = $1 AND created_at < $2::timestamptz AND id <= $3::bigint`,
    [accountId, instantIso, maxEntryId],
    client,
  );
  return BigInt(r?.s ?? '0');
}

/**
 * Ledger high-water mark for an account and period: the highest entry id dated before the end
 * of the period, or `'0'` if there is none. Recorded on the statement so that the exact same
 * content can be re-derived later regardless of entries committed afterwards.
 */
export async function ledgerHighWater(client: Queryable, accountId: string, endIso: string): Promise<string> {
  const r = await queryOne<{ m: string | null }>(
    `SELECT MAX(id)::text AS m FROM ledger_entries WHERE account_id = $1 AND created_at < $2::timestamptz`,
    [accountId, endIso],
    client,
  );
  return r?.m ?? '0';
}

/** A ledger entry in a statement period. */
export interface PeriodEntryRow {
  entry_id: string;
  transaction_id: string;
  amount_minor: string;
  created_key: string;
  kind: string;
  description: string;
}

/**
 * Ledger entries of an account within `[startIso, endIso)`, in ledger order (entry id), which is
 * the order balances were actually applied.
 *
 * @param maxEntryId ledger high-water mark: only entries up to and including this id
 */
export async function periodEntries(
  client: Queryable,
  accountId: string,
  startIso: string,
  endIso: string,
  limit: number,
  maxEntryId: string,
): Promise<PeriodEntryRow[]> {
  return query<PeriodEntryRow>(
    `SELECT e.id::text AS entry_id, e.transaction_id, e.amount_minor, ${utcMicrosExpr('e.created_at')} AS created_key,
            t.kind, t.description
     FROM ledger_entries e
     JOIN ledger_transactions t ON t.id = e.transaction_id
     WHERE e.account_id = $1 AND e.created_at >= $2::timestamptz AND e.created_at < $3::timestamptz
       AND e.id <= $4::bigint
     ORDER BY e.id ASC
     LIMIT $5`,
    [accountId, startIso, endIso, maxEntryId, limit],
    client,
  );
}

/** Values for a new statement row. */
export interface NewStatement {
  accountId: string;
  periodStart: string;
  periodEnd: string;
  currency: string;
  openingMinor: bigint;
  closingMinor: bigint;
  creditsMinor: bigint;
  debitsMinor: bigint;
  entryCount: number;
  /** Ledger high-water mark the statement was computed against. */
  lastEntryId: string;
  contentSha256: string;
}

/** Insert a statement; returns its id, or undefined if one already exists for that period. */
export async function insertStatement(client: Queryable, s: NewStatement): Promise<string | undefined> {
  const r = await queryOne<{ id: string }>(
    `INSERT INTO account_statements
       (account_id, period_start, period_end, currency, opening_balance_minor, closing_balance_minor,
        total_credits_minor, total_debits_minor, entry_count, last_entry_id, content_sha256)
     VALUES ($1, $2::date, $3::date, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (account_id, period_start) DO NOTHING
     RETURNING id`,
    [
      s.accountId, s.periodStart, s.periodEnd, s.currency, s.openingMinor.toString(), s.closingMinor.toString(),
      s.creditsMinor.toString(), s.debitsMinor.toString(), s.entryCount, s.lastEntryId, s.contentSha256,
    ],
    client,
  );
  return r?.id;
}

/** Account needing statement generation. */
export interface StatementCandidateRow {
  id: string;
  owner_id: string;
  currency: string;
  created_at: Date;
  closed_at: Date | null;
  last_period: string | null;
}

/**
 * Customer accounts that are missing at least their most recent due statement.
 *
 * The most recent due period is the month before `cutoffMonth`, or the month of closure for a
 * closed account if that is earlier.
 */
export async function statementCandidates(
  cutoffMonthIso: string,
  afterId: string | null,
  limit: number,
  client?: Queryable,
): Promise<StatementCandidateRow[]> {
  return query<StatementCandidateRow>(
    `SELECT a.id, a.owner_id, a.currency, a.created_at, a.closed_at,
            (SELECT MAX(s.period_start)::text FROM account_statements s WHERE s.account_id = a.id) AS last_period
     FROM accounts a
     WHERE a.type <> 'internal'
       AND a.owner_id IS NOT NULL
       AND a.created_at < $1::date
       AND ($2::uuid IS NULL OR a.id > $2::uuid)
       AND NOT EXISTS (
         SELECT 1 FROM account_statements s
         WHERE s.account_id = a.id
           AND s.period_start = LEAST(
             ($1::date - interval '1 month')::date,
             COALESCE(date_trunc('month', a.closed_at AT TIME ZONE 'UTC')::date, ($1::date - interval '1 month')::date)
           )
       )
     ORDER BY a.id
     LIMIT $3`,
    [cutoffMonthIso, afterId, limit],
    client,
  );
}
