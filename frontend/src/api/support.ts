/** /api/support-tickets and the staff console /api/support-tickets/staff (backend modules/kyc/support). */
import { api, seg } from './client';
import type {
  Page,
  PageQuery,
  StaffTicket,
  StaffTicketDetail,
  StaffTicketMessage,
  SupportTicket,
  SupportTicketDetail,
  TicketCategory,
  TicketMessage,
  TicketStatus,
} from './types';

export const supportApi = {
  list: (q: PageQuery & { status?: TicketStatus } = {}, signal?: AbortSignal) =>
    api.get<Page<SupportTicket>>('/api/support-tickets', {
      signal,
      query: { limit: q.limit, cursor: q.cursor, status: q.status },
    }),
  create: (input: { subject: string; category: TicketCategory; body: string }) =>
    api.post<SupportTicketDetail>('/api/support-tickets', input),
  get: (id: string, signal?: AbortSignal) => api.get<SupportTicketDetail>(`/api/support-tickets/${seg(id)}`, { signal }),
  reply: (id: string, body: string) => api.post<TicketMessage>(`/api/support-tickets/${seg(id)}/messages`, { body }),
  close: (id: string) => api.post<SupportTicket>(`/api/support-tickets/${seg(id)}/close`, {}),
};

export type StaffQueueAssigned = 'me' | 'unassigned' | 'any';

export const staffSupportApi = {
  queue: (
    q: PageQuery & { status?: TicketStatus; category?: TicketCategory; assigned?: StaffQueueAssigned } = {},
    signal?: AbortSignal,
  ) =>
    api.get<Page<StaffTicket>>('/api/support-tickets/staff/queue', {
      signal,
      query: { limit: q.limit, cursor: q.cursor, status: q.status, category: q.category, assigned: q.assigned },
    }),
  get: (id: string, signal?: AbortSignal) =>
    api.get<StaffTicketDetail>(`/api/support-tickets/staff/${seg(id)}`, { signal }),
  reply: (id: string, body: string, internal = false) =>
    api.post<StaffTicketMessage>(`/api/support-tickets/staff/${seg(id)}/messages`, { body, internal }),
  setStatus: (id: string, status: TicketStatus) =>
    api.post<StaffTicket>(`/api/support-tickets/staff/${seg(id)}/status`, { status }),
  assignSelf: (id: string) => api.post<StaffTicket>(`/api/support-tickets/staff/${seg(id)}/assign`, {}),
};
