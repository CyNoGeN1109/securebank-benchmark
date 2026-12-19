/**
 * /api/payees, /api/transfers, /api/scheduled-transfers (backend modules/payments/routes/*).
 * Every money-moving transfer POST (including cancel) carries an Idempotency-Key.
 */
import { api, seg } from './client';
import type {
  Page,
  PageQuery,
  Payee,
  ScheduleFrequency,
  ScheduleStatus,
  ScheduledTransfer,
  Transfer,
  TransferKind,
  TransferLimits,
  TransferStatus,
} from './types';
import type { Currency } from '../lib/money';

export interface NewPayeeInput {
  name: string;
  accountNumber: string;
  routingNumber: string;
  nickname?: string;
}

interface BaseTransferInput {
  fromAccountId: string;
  amount: string;
  currency: Currency;
  memo?: string;
}
export interface InternalTransferInput extends BaseTransferInput {
  toAccountId: string;
}
export type P2pTransferInput = BaseTransferInput &
  ({ recipientEmail: string; recipientAccountNumber?: never } | { recipientAccountNumber: string; recipientEmail?: never });
export interface ExternalTransferInput extends BaseTransferInput {
  payeeId: string;
}

interface ScheduleCommon {
  fromAccountId: string;
  amount: string;
  currency: Currency;
  memo?: string;
  frequency: ScheduleFrequency;
  startDate: string;
  endDate?: string;
  maxOccurrences?: number;
}
/** Discriminated on `kind`, exactly like the server's createScheduleSchema. */
export type NewScheduledTransferInput =
  | (ScheduleCommon & { kind: 'internal'; toAccountId: string })
  | (ScheduleCommon & { kind: 'p2p'; recipientEmail: string })
  | (ScheduleCommon & { kind: 'p2p'; recipientAccountNumber: string })
  | (ScheduleCommon & { kind: 'external'; payeeId: string });

export interface TransferListQuery extends PageQuery {
  status?: TransferStatus;
  kind?: TransferKind;
  accountId?: string;
}

export const payeesApi = {
  list: (q: PageQuery = {}, signal?: AbortSignal) =>
    api.get<Page<Payee>>('/api/payees', { signal, query: { limit: q.limit, cursor: q.cursor } }),
  get: (id: string, signal?: AbortSignal) => api.get<Payee>(`/api/payees/${seg(id)}`, { signal }),
  /** Step-up protected. */
  create: (input: NewPayeeInput) => api.post<Payee>('/api/payees', input),
  /** 204 No Content. */
  remove: (id: string) => api.del<void>(`/api/payees/${seg(id)}`),
};

export const transfersApi = {
  internal: (input: InternalTransferInput, idempotencyKey: string) =>
    api.post<Transfer>('/api/transfers/internal', input, { idempotencyKey }),
  p2p: (input: P2pTransferInput, idempotencyKey: string) =>
    api.post<Transfer>('/api/transfers/p2p', input, { idempotencyKey }),
  external: (input: ExternalTransferInput, idempotencyKey: string) =>
    api.post<Transfer>('/api/transfers/external', input, { idempotencyKey }),

  list: (q: TransferListQuery = {}, signal?: AbortSignal) =>
    api.get<Page<Transfer>>('/api/transfers', {
      signal,
      query: { limit: q.limit, cursor: q.cursor, status: q.status, kind: q.kind, accountId: q.accountId },
    }),
  get: (id: string, signal?: AbortSignal) => api.get<Transfer>(`/api/transfers/${seg(id)}`, { signal }),
  /** Only for transfers with `cancellable: true`. Requires an Idempotency-Key. */
  cancel: (id: string, idempotencyKey: string, reason?: string) =>
    api.post<Transfer>(`/api/transfers/${seg(id)}/cancel`, reason ? { reason } : {}, { idempotencyKey }),
  /** Limits and current usage for one currency (server default USD). */
  limits: (currency: Currency, signal?: AbortSignal) =>
    api.get<TransferLimits>('/api/transfers/limits', { signal, query: { currency } }),
};

export const scheduledApi = {
  list: (q: PageQuery & { status?: ScheduleStatus } = {}, signal?: AbortSignal) =>
    api.get<Page<ScheduledTransfer>>('/api/scheduled-transfers', {
      signal,
      query: { limit: q.limit, cursor: q.cursor, status: q.status },
    }),
  get: (id: string, signal?: AbortSignal) => api.get<ScheduledTransfer>(`/api/scheduled-transfers/${seg(id)}`, { signal }),
  /**
   * P2P/external schedules require step-up. Requires an Idempotency-Key (one per user submission,
   * reused across retries; the server answers 409 if the key is reused with a different body).
   */
  create: (input: NewScheduledTransferInput, idempotencyKey: string) =>
    api.post<ScheduledTransfer>('/api/scheduled-transfers', input, { idempotencyKey }),
  /** DELETE cancels the schedule and returns its final state. */
  cancel: (id: string) => api.del<ScheduledTransfer>(`/api/scheduled-transfers/${seg(id)}`),
  pause: (id: string) => api.post<ScheduledTransfer>(`/api/scheduled-transfers/${seg(id)}/pause`, {}),
  /** P2P/external schedules require step-up to resume. */
  resume: (id: string) => api.post<ScheduledTransfer>(`/api/scheduled-transfers/${seg(id)}/resume`, {}),
};

/** Per-transfer cap for a kind; payees in their cooling-off window get the reduced cap. */
export function perTransferLimit(l: TransferLimits, kind: TransferKind, newPayee = false): string {
  if (kind === 'external' && newPayee) return l.perTransfer.newPayee;
  return l.perTransfer[kind];
}
