/**
 * Transaction history service: filtered, keyset-paginated listing and single-transaction detail,
 * both strictly scoped to an account owned by the caller.
 *
 * @module accounts/transactions
 */
import { notFound } from '../../core/errors.js';
import { cursorBinding, decodeCursor, encodeCursor, keyValidators } from './cursor.js';
import { toCounterpartyView, toTransactionView } from './presenters.js';
import * as repo from './repo.js';
import { filterInstant, type TransactionsQuery, type TxSort } from './schemas.js';
import { requireOwnedAccount, type Actor } from './service.js';
import type { Page, TransactionDetailView, TransactionRow, TransactionView } from './types.js';
import { formatMinor } from '../../core/money.js';
import { toBigInt } from './money.js';

/** Cursor namespace for transaction history. */
const TX_CURSOR_NS = 'tx';

/** Validators for the two keyset columns of each sort. */
const KEY_VALIDATORS: Readonly<Record<TxSort, ReadonlyArray<(v: string) => boolean>>> = Object.freeze({
  date_desc: [keyValidators.utcMicros, keyValidators.bigintId],
  date_asc: [keyValidators.utcMicros, keyValidators.bigintId],
  amount_desc: [keyValidators.signedMinor, keyValidators.bigintId],
  amount_asc: [keyValidators.signedMinor, keyValidators.bigintId],
});

/** Extract the keyset values from the last row of a page, matching the sort. */
function keysOf(row: TransactionRow, sort: TxSort): [string, string] {
  return sort.startsWith('date') ? [row.created_key, row.entry_id] : [row.amount_minor, row.entry_id];
}

/**
 * Translate validated query parameters into repository filters. Kept separate from the cursor
 * binding so the binding uses the canonical, normalized values (not the raw strings).
 */
function resolveFilters(q: TransactionsQuery): repo.TransactionFilters {
  return {
    from: q.from ? filterInstant(q.from, 'start') : undefined,
    toExclusive: q.to ? filterInstant(q.to, 'end') : undefined,
    minAbsMinor: q.minAmount,
    maxAbsMinor: q.maxAmount,
    search: q.q,
    direction: q.direction,
    kind: q.kind,
  };
}

/**
 * List an account's transactions.
 *
 * Ownership is verified first; a not-owned account is a 404 before any ledger row is read. The
 * cursor is bound to (user, account, sort, filters): reusing it with a different account or
 * different filters, or modifying it in any way, yields `400 Invalid cursor`.
 */
export async function listAccountTransactions(
  actor: Actor,
  accountId: string,
  q: TransactionsQuery,
): Promise<Page<TransactionView>> {
  await requireOwnedAccount(actor, accountId);

  const filters = resolveFilters(q);
  const binding = cursorBinding([
    actor.userId,
    accountId,
    filters.from?.toISOString() ?? null,
    filters.toExclusive?.toISOString() ?? null,
    filters.minAbsMinor ?? null,
    filters.maxAbsMinor ?? null,
    filters.search ?? null,
    filters.direction ?? null,
    filters.kind ?? null,
  ]);

  let after: [string, string] | undefined;
  if (q.cursor) {
    const keys = decodeCursor(q.cursor, { namespace: TX_CURSOR_NS, sort: q.sort, binding }, KEY_VALIDATORS[q.sort]);
    after = [keys[0]!, keys[1]!];
  }

  const rows = await repo.listTransactions(accountId, filters, q.sort, after, q.limit + 1);
  const hasMore = rows.length > q.limit;
  const page = hasMore ? rows.slice(0, q.limit) : rows;
  const last = page[page.length - 1];
  return {
    items: page.map(toTransactionView),
    nextCursor: hasMore && last ? encodeCursor(TX_CURSOR_NS, q.sort, keysOf(last, q.sort), binding) : null,
  };
}

/**
 * Fetch one transaction as seen from one of the caller's accounts. Both the account (owner
 * check) and the transaction (must have a leg on that account) are scoped; failing either is a
 * uniform 404, so the endpoint cannot be used to probe for transaction ids.
 */
export async function getAccountTransaction(
  actor: Actor,
  accountId: string,
  transactionId: string,
): Promise<TransactionDetailView> {
  await requireOwnedAccount(actor, accountId);
  const tx = await repo.findTransactionForAccount(accountId, transactionId);
  if (!tx) throw notFound('Transaction not found');
  const legs = await repo.counterpartyLegs(transactionId, accountId);
  const amount = toBigInt(tx.amount_minor);
  return {
    id: tx.transaction_id,
    accountId,
    kind: tx.kind,
    description: tx.description,
    direction: amount < 0n ? 'debit' : 'credit',
    amount: formatMinor(amount < 0n ? -amount : amount),
    balanceAfter: formatMinor(toBigInt(tx.balance_after_minor)),
    currency: tx.currency,
    createdAt: tx.created_key,
    reverses: tx.reverses,
    reversedBy: tx.reversed_by,
    counterparties: legs.map((l) => toCounterpartyView(l, actor.userId)),
  };
}
