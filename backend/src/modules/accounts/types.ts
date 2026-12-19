/**
 * Row and view types for the accounts module.
 *
 * Row types mirror SQL result shapes exactly (BIGINT columns arrive as strings because of the
 * core pg type parser). View types are the public JSON shapes returned by the API; money is
 * always a decimal string plus a currency, never a JS number.
 *
 * @module accounts/types
 */
import type { Currency } from '../../core/money.js';
import type { AccountStatus, CustomerAccountType } from './constants.js';

/** An account row joined with its active-hold total, as read by the repository. */
export interface AccountRow {
  id: string;
  owner_id: string;
  type: CustomerAccountType;
  status: AccountStatus;
  currency: Currency;
  nickname: string | null;
  account_number: string;
  balance_minor: string;
  overdraft_limit_minor: string;
  held_minor: string;
  created_at: Date;
  closed_at: Date | null;
}

/** Item returned by `GET /api/accounts`. */
export interface AccountSummaryView {
  id: string;
  type: CustomerAccountType;
  status: AccountStatus;
  currency: Currency;
  nickname: string | null;
  accountNumberMasked: string;
  balance: string;
  available: string;
  createdAt: string;
}

/** Body returned by `GET /api/accounts/:id` and mutations on a single account. */
export interface AccountView extends AccountSummaryView {
  overdraftLimit: string;
  held: string;
  closedAt: string | null;
}

/** Body returned by the step-up protected `GET /api/accounts/:id/details`. */
export interface AccountDetailsView {
  id: string;
  type: CustomerAccountType;
  status: AccountStatus;
  currency: Currency;
  accountHolderName: string;
  accountNumber: string;
  accountNumberFormatted: string;
  routingNumber: string;
  swiftBic: string;
  iban: string | null;
  bankName: string;
  bankAddress: string;
}

/** A ledger entry joined with its transaction, as read for history listings. */
export interface TransactionRow {
  entry_id: string;
  transaction_id: string;
  amount_minor: string;
  balance_after_minor: string;
  currency: Currency;
  created_key: string;
  kind: string;
  description: string;
  reverses: string | null;
  reversed_by: string | null;
}

/** Item returned by `GET /api/accounts/:id/transactions`. */
export interface TransactionView {
  id: string;
  entryId: string;
  kind: string;
  description: string;
  direction: 'credit' | 'debit';
  amount: string;
  balanceAfter: string;
  currency: Currency;
  createdAt: string;
  reversed: boolean;
}

/** A counterparty leg of a transaction, disclosed only to the extent the caller may see it. */
export type CounterpartyView =
  | { kind: 'own_account'; accountId: string; accountNumberMasked: string; amount: string }
  | { kind: 'bank'; amount: string }
  | { kind: 'customer'; amount: string };

/** Body returned by `GET /api/accounts/:id/transactions/:txId`. */
export interface TransactionDetailView {
  id: string;
  accountId: string;
  kind: string;
  description: string;
  direction: 'credit' | 'debit';
  amount: string;
  balanceAfter: string;
  currency: Currency;
  createdAt: string;
  reverses: string | null;
  reversedBy: string | null;
  counterparties: CounterpartyView[];
}

/** Paginated list envelope used across the API. */
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/** Statement row as stored. */
export interface StatementRow {
  id: string;
  account_id: string;
  period_start: string;
  period_end: string;
  currency: Currency;
  opening_balance_minor: string;
  closing_balance_minor: string;
  total_credits_minor: string;
  total_debits_minor: string;
  entry_count: number;
  last_entry_id: string;
  content_sha256: string;
  generated_at: Date;
}

/** Statement metadata returned by list/get endpoints. */
export interface StatementView {
  id: string;
  accountId: string;
  period: string;
  periodStart: string;
  periodEnd: string;
  currency: Currency;
  openingBalance: string;
  closingBalance: string;
  totalCredits: string;
  totalDebits: string;
  entryCount: number;
  generatedAt: string;
  formats: readonly ['csv', 'pdf'];
}

/** One rendered statement line. */
export interface StatementLine {
  entryId: string;
  transactionId: string;
  postedAt: string;
  kind: string;
  description: string;
  amountMinor: bigint;
  balanceAfterMinor: bigint;
}

/** Fully materialized statement, the single input to the CSV and PDF renderers. */
export interface StatementModel {
  statementId: string;
  accountId: string;
  accountType: CustomerAccountType;
  accountNumberMasked: string;
  accountHolderName: string;
  currency: Currency;
  periodStart: string;
  periodEndInclusive: string;
  periodLabel: string;
  openingBalanceMinor: bigint;
  closingBalanceMinor: bigint;
  totalCreditsMinor: bigint;
  totalDebitsMinor: bigint;
  generatedAt: string;
  lines: StatementLine[];
}
