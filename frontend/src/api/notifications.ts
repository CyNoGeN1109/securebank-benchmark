/** /api/notifications (backend modules/kyc/notifications/routes.ts). */
import { api, seg } from './client';
import type { Notification, NotificationPage, PageQuery } from './types';

export const notificationsApi = {
  list: (q: PageQuery & { unread?: boolean } = {}, signal?: AbortSignal) =>
    api.get<NotificationPage>('/api/notifications', {
      signal,
      query: { limit: q.limit, cursor: q.cursor, unread: q.unread ? 'true' : undefined },
    }),
  unreadCount: (signal?: AbortSignal) => api.get<{ unreadCount: number }>('/api/notifications/unread-count', { signal }),
  markRead: (id: string) => api.post<Notification>(`/api/notifications/${seg(id)}/read`, {}),
  markAllRead: () => api.post<{ updated: number }>('/api/notifications/read-all', {}),
};
