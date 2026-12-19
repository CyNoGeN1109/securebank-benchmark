/** /api/accounts and /api/statements (backend modules/accounts/routes.ts). */
import { api, requestBlob, seg } from './client';
import type {
  Account,
  AccountCloseReason,
  AccountDetails,
  AccountType,
  AccountView,
  Page,
  PageQuery,
  Statement,
  Transaction,
  TransactionDetail,
  TransactionQuery,
} from './types';
import type { Currency } from '../lib/money';

export const accountsApi = {
  list: (signal?: AbortSignal, opts: { includeClosed?: boolean } = {}) =>
    api.get<{ items: Account[] }>('/api/accounts', {
      signal,
      query: { includeClosed: opts.includeClosed ? 'true' : undefined },
    }),

  get: (id: string, signal?: AbortSignal) => api.get<AccountView>(`/api/accounts/${seg(id)}`, { signal }),

  /** Customers only. 201 (or replayed 201) with the new account. */
  open: (input: { type: AccountType; currency: Currency; nickname?: string }, idempotencyKey: string) =>
    api.post<AccountView>('/api/accounts', input, { idempotencyKey }),

  /** `null` clears the nickname. */
  rename: (id: string, nickname: string | null) => api.patch<AccountView>(`/api/accounts/${seg(id)}`, { nickname }),

  /** Step-up protected. The explicit `confirm: true` is required by the server. */
  close: (id: string, reason?: AccountCloseReason) =>
    api.post<AccountView>(`/api/accounts/${seg(id)}/close`, reason ? { confirm: true, reason } : { confirm: true }),

  /** Full account + routing number. Requires step-up; never cached by the UI beyond the view. */
  details: (id: string) => api.get<AccountDetails>(`/api/accounts/${seg(id)}/details`),

  transactions: (id: string, q: TransactionQuery = {}, signal?: AbortSignal) =>
    api.get<Page<Transaction>>(`/api/accounts/${seg(id)}/transactions`, {
      signal,
      query: {
        limit: q.limit,
        cursor: q.cursor,
        from: q.from,
        to: q.to,
        minAmount: q.minAmount,
        maxAmount: q.maxAmount,
        q: q.q,
        sort: q.sort,
        direction: q.direction,
        kind: q.kind,
      },
    }),

  transaction: (id: string, txId: string, signal?: AbortSignal) =>
    api.get<TransactionDetail>(`/api/accounts/${seg(id)}/transactions/${seg(txId)}`, { signal }),

  statements: (id: string, q: PageQuery & { year?: number } = {}, signal?: AbortSignal) =>
    api.get<Page<Statement>>(`/api/accounts/${seg(id)}/statements`, {
      signal,
      query: { limit: q.limit, cursor: q.cursor, year: q.year },
    }),
};

export const statementsApi = {
  get: (statementId: string, signal?: AbortSignal) => api.get<Statement>(`/api/statements/${seg(statementId)}`, { signal }),
  download: (statementId: string, format: 'csv' | 'pdf') =>
    requestBlob(`/api/statements/${seg(statementId)}/download`, { query: { format } }),
};
