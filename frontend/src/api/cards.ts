/** /api/cards (backend modules/cards/routes.ts). */
import { api, seg } from './client';
import type {
  Card,
  CardAuthorization,
  CardAuthorizationStatus,
  CardKind,
  CardLimitsPatch,
  CardLimitsUsage,
  CardStatus,
  Page,
  PageQuery,
  ReportLostResult,
  RevealedCard,
} from './types';

export const cardsApi = {
  list: (q: PageQuery & { accountId?: string; status?: CardStatus } = {}, signal?: AbortSignal) =>
    api.get<Page<Card>>('/api/cards', {
      signal,
      query: { limit: q.limit, cursor: q.cursor, accountId: q.accountId, status: q.status },
    }),
  get: (id: string, signal?: AbortSignal) => api.get<Card>(`/api/cards/${seg(id)}`, { signal }),
  issue: (accountId: string, kind: CardKind, idempotencyKey: string) =>
    api.post<Card>('/api/cards', { accountId, kind }, { idempotencyKey }),

  /** Step-up protected. The result must only live in component state and be wiped on timer/unmount. */
  reveal: (id: string) => api.post<RevealedCard>(`/api/cards/${seg(id)}/reveal`, {}),

  freeze: (id: string) => api.post<Card>(`/api/cards/${seg(id)}/freeze`, {}),
  /** Step-up protected. */
  unfreeze: (id: string) => api.post<Card>(`/api/cards/${seg(id)}/unfreeze`, {}),
  reportLost: (id: string, reason: 'lost' | 'stolen' = 'lost') =>
    api.post<ReportLostResult>(`/api/cards/${seg(id)}/report-lost`, { reason }),
  limits: (id: string, signal?: AbortSignal) => api.get<CardLimitsUsage>(`/api/cards/${seg(id)}/limits`, { signal }),
  /** Risk-raising changes require step-up (enforced by the server). */
  updateLimits: (id: string, patch: CardLimitsPatch) => api.patch<Card>(`/api/cards/${seg(id)}/limits`, patch),
  /** Step-up protected. */
  setPin: (id: string, pin: string) => api.post<{ pinSet: true; pinSetAt: string }>(`/api/cards/${seg(id)}/pin`, { pin }),

  authorizations: (id: string, q: PageQuery & { status?: CardAuthorizationStatus } = {}, signal?: AbortSignal) =>
    api.get<Page<CardAuthorization>>(`/api/cards/${seg(id)}/authorizations`, {
      signal,
      query: { limit: q.limit, cursor: q.cursor, status: q.status },
    }),
  authorization: (id: string, authId: string, signal?: AbortSignal) =>
    api.get<CardAuthorization>(`/api/cards/${seg(id)}/authorizations/${seg(authId)}`, { signal }),
};
