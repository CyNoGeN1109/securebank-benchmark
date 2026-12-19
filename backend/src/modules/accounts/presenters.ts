/**
 * Mapping from database rows to public API views.
 *
 * Presenters are the only place where rows become JSON. They decide exactly which fields leave
 * the server: full account numbers, owner ids and internal account ids are never emitted here
 * (the full number is only emitted by the step-up protected details view).
 *
 * @module accounts/presenters
 */
import { formatMinor } from '../../core/money.js';
import { maskAccountNumber } from './accountNumber.js';
import { toBigInt } from './money.js';
import type {
  AccountRow,
  AccountSummaryView,
  AccountView,
  CounterpartyView,
  StatementRow,
  StatementView,
  TransactionRow,
  TransactionView,
} from './types.js';
import type { CounterpartyRow } from './repo.js';

/**
 * Available balance = ledger balance + arranged overdraft (checking only) - active holds.
 * Frozen and closed accounts have nothing available to spend.
 */
export function availableMinor(row: AccountRow): bigint {
  if (row.status !== 'active') return 0n;
  const balance = toBigInt(row.balance_minor);
  const overdraft = row.type === 'checking' ? toBigInt(row.overdraft_limit_minor) : 0n;
  const held = toBigInt(row.held_minor);
  const available = balance + overdraft - held;
  return available > 0n ? available : 0n;
}

/** List item view. */
export function toAccountSummary(row: AccountRow): AccountSummaryView {
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    currency: row.currency,
    nickname: row.nickname,
    accountNumberMasked: maskAccountNumber(row.account_number),
    balance: formatMinor(toBigInt(row.balance_minor)),
    available: formatMinor(availableMinor(row)),
    createdAt: new Date(row.created_at).toISOString(),
  };
}

/** Single-account view. */
export function toAccountView(row: AccountRow): AccountView {
  return {
    ...toAccountSummary(row),
    overdraftLimit: formatMinor(row.type === 'checking' ? toBigInt(row.overdraft_limit_minor) : 0n),
    held: formatMinor(toBigInt(row.held_minor)),
    closedAt: row.closed_at ? new Date(row.closed_at).toISOString() : null,
  };
}

/** Transaction history item view. */
export function toTransactionView(row: TransactionRow): TransactionView {
  const amount = toBigInt(row.amount_minor);
  return {
    id: row.transaction_id,
    entryId: row.entry_id,
    kind: row.kind,
    description: row.description,
    direction: amount < 0n ? 'debit' : 'credit',
    amount: formatMinor(amount < 0n ? -amount : amount),
    balanceAfter: formatMinor(toBigInt(row.balance_after_minor)),
    currency: row.currency,
    createdAt: row.created_key,
    reversed: row.reversed_by !== null,
  };
}

/**
 * Classify a counterparty leg. The caller's own accounts are identified (masked); system
 * accounts are shown as "bank"; any other customer's account is anonymized entirely so that
 * transaction detail can never be used to discover another customer's account id or number.
 */
export function toCounterpartyView(row: CounterpartyRow, viewerId: string): CounterpartyView {
  const amount = toBigInt(row.amount_minor);
  const display = formatMinor(amount < 0n ? -amount : amount);
  if (row.account_type === 'internal') return { kind: 'bank', amount: display };
  if (row.owner_id === viewerId) {
    return {
      kind: 'own_account',
      accountId: row.account_id,
      accountNumberMasked: maskAccountNumber(row.account_number),
      amount: display,
    };
  }
  return { kind: 'customer', amount: display };
}

/** Statement metadata view. */
export function toStatementView(row: StatementRow): StatementView {
  const endInclusive = new Date(Date.parse(`${row.period_end}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  return {
    id: row.id,
    accountId: row.account_id,
    period: row.period_start.slice(0, 7),
    periodStart: row.period_start,
    periodEnd: endInclusive,
    currency: row.currency,
    openingBalance: formatMinor(toBigInt(row.opening_balance_minor)),
    closingBalance: formatMinor(toBigInt(row.closing_balance_minor)),
    totalCredits: formatMinor(toBigInt(row.total_credits_minor)),
    totalDebits: formatMinor(toBigInt(row.total_debits_minor)),
    entryCount: row.entry_count,
    generatedAt: new Date(row.generated_at).toISOString(),
    formats: ['csv', 'pdf'] as const,
  };
}
