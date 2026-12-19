import type { Request } from 'express';
import type pg from 'pg';
import { withTransaction, type Queryable } from '../../../core/db.js';
import { formatMinor } from '../../../core/money.js';
import { auditAdmin } from '../auditTrail.js';
import { INTEGRITY_REPORT_MAX_FINDINGS } from '../constants.js';
import * as report from '../repo/ledgerReport.repo.js';

/**
 * Ledger integrity report.
 *
 * Checks, all against one REPEATABLE READ snapshot:
 *  1. Per currency, the sum of all ledger entries is zero (double entry is closed).
 *  2. Per currency, the sum of all account balances is zero (follows from 1 and 3).
 *  3. Every account's denormalised balance equals the sum of its entries.
 *  4. Every transaction nets to zero, has at least two legs and a single currency.
 *  5. Every entry's currency matches its account's currency.
 *  6. Every entry's recorded running balance matches the running sum.
 *  7. No customer account is below its overdraft floor.
 *
 * Findings are capped at {@link INTEGRITY_REPORT_MAX_FINDINGS} per check; totals are exact.
 */

export interface IntegrityReport {
  ok: boolean;
  generatedAt: string;
  currencies: {
    currency: string;
    entriesSum: string;
    balancesSum: string;
    entryCount: number;
    accountCount: number;
    ok: boolean;
  }[];
  checks: {
    balanceMismatches: { total: number; items: { accountId: string; currency: string; balance: string; entriesSum: string }[] };
    unbalancedTransactions: {
      total: number;
      items: { transactionId: string; entriesSum: string; entryCount: number; currencies: string[] }[];
    };
    entryCurrencyMismatches: {
      total: number;
      items: { entryId: string; accountId: string; entryCurrency: string; accountCurrency: string }[];
    };
    runningBalanceBreaks: {
      total: number;
      items: { entryId: string; accountId: string; expectedBalanceAfter: string; recordedBalanceAfter: string }[];
    };
    overdraftBreaches: { total: number; items: { accountId: string; balance: string; overdraftLimit: string }[] };
  };
}

/** Build the report using `client` (callers supply the snapshot). Exposed for tests. */
export async function buildIntegrityReportWith(client: Queryable): Promise<IntegrityReport> {
  const limit = INTEGRITY_REPORT_MAX_FINDINGS;
  const totals = await report.currencyTotals(client);
  const balances = await report.balanceMismatches(client, limit);
  const unbalanced = await report.unbalancedTransactions(client, limit);
  const currencyMismatch = await report.entryCurrencyMismatches(client, limit);
  const running = await report.runningBalanceBreaks(client, limit);
  const overdraft = await report.overdraftBreaches(client, limit);
  const generatedAt = await client.query<{ now: Date }>('SELECT now() AS now');

  const currencies = totals.map((t) => ({
    currency: t.currency,
    entriesSum: formatMinor(t.entries_sum),
    balancesSum: formatMinor(t.balances_sum),
    entryCount: Number(t.entry_count),
    accountCount: Number(t.account_count),
    ok: BigInt(t.entries_sum) === 0n && BigInt(t.balances_sum) === 0n,
  }));

  const ok =
    currencies.every((c) => c.ok) &&
    balances.total === 0 &&
    unbalanced.total === 0 &&
    currencyMismatch.total === 0 &&
    running.total === 0 &&
    overdraft.total === 0;

  return {
    ok,
    generatedAt: new Date(generatedAt.rows[0]!.now).toISOString(),
    currencies,
    checks: {
      balanceMismatches: {
        total: balances.total,
        items: balances.rows.map((r) => ({
          accountId: r.account_id,
          currency: r.currency,
          balance: formatMinor(r.balance_minor),
          entriesSum: formatMinor(r.entries_sum),
        })),
      },
      unbalancedTransactions: {
        total: unbalanced.total,
        items: unbalanced.rows.map((r) => ({
          transactionId: r.transaction_id,
          entriesSum: formatMinor(r.entries_sum),
          entryCount: Number(r.entry_count),
          currencies: r.currencies ? r.currencies.split(',') : [],
        })),
      },
      entryCurrencyMismatches: {
        total: currencyMismatch.total,
        items: currencyMismatch.rows.map((r) => ({
          entryId: r.entry_id,
          accountId: r.account_id,
          entryCurrency: r.entry_currency,
          accountCurrency: r.account_currency,
        })),
      },
      runningBalanceBreaks: {
        total: running.total,
        items: running.rows.map((r) => ({
          entryId: r.entry_id,
          accountId: r.account_id,
          expectedBalanceAfter: formatMinor(r.expected_balance_after),
          recordedBalanceAfter: formatMinor(r.recorded_balance_after),
        })),
      },
      overdraftBreaches: {
        total: overdraft.total,
        items: overdraft.rows.map((r) => ({
          accountId: r.account_id,
          balance: formatMinor(r.balance_minor),
          overdraftLimit: formatMinor(r.overdraft_limit_minor),
        })),
      },
    },
  };
}

export async function buildIntegrityReport(): Promise<IntegrityReport> {
  return withTransaction(
    async (client: pg.PoolClient) => {
      await client.query('SET TRANSACTION READ ONLY');
      return buildIntegrityReportWith(client);
    },
    { isolation: 'REPEATABLE READ' },
  );
}

export async function integrityReportForRequest(req: Request): Promise<IntegrityReport> {
  const r = await buildIntegrityReport();
  await auditAdmin(req, {
    action: 'report.ledger_integrity',
    metadata: {
      ok: r.ok,
      balanceMismatches: r.checks.balanceMismatches.total,
      unbalancedTransactions: r.checks.unbalancedTransactions.total,
      entryCurrencyMismatches: r.checks.entryCurrencyMismatches.total,
      runningBalanceBreaks: r.checks.runningBalanceBreaks.total,
      overdraftBreaches: r.checks.overdraftBreaches.total,
    },
  });
  return r;
}
