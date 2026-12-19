import { audit } from '../../../core/audit.js';
import { notFound } from '../../../core/errors.js';
import type { Actor } from '../shared/actor.js';
import { decodeSerialCursor, pageOf } from '../shared/cursor.js';
import * as repo from './repo.js';
import { sanitizeInboxPayload, type InboxPayload } from './templates.js';

/** In-app notification inbox for the authenticated user. */

export interface NotificationView {
  id: string;
  template: string;
  data: InboxPayload;
  createdAt: string;
  readAt: string | null;
  read: boolean;
}

export function toView(row: repo.InboxRow): NotificationView {
  return {
    id: row.id,
    template: row.template,
    data: sanitizeInboxPayload(row.payload),
    createdAt: new Date(row.created_at).toISOString(),
    readAt: row.read_at ? new Date(row.read_at).toISOString() : null,
    read: row.read_at !== null,
  };
}

export async function list(
  userId: string,
  q: { unread?: 'true' | 'false' | undefined; limit: number; cursor?: string | undefined },
): Promise<{ items: NotificationView[]; nextCursor: string | null; unreadCount: number }> {
  const beforeId = decodeSerialCursor(q.cursor);
  const [rows, unreadCount] = await Promise.all([
    repo.listInbox(userId, { unreadOnly: q.unread === 'true', limit: q.limit, ...(beforeId ? { beforeId } : {}) }),
    repo.countUnread(userId),
  ]);
  return { ...pageOf(rows, q.limit, toView, (r) => r.id), unreadCount };
}

export async function unreadCount(userId: string): Promise<{ unreadCount: number }> {
  return { unreadCount: await repo.countUnread(userId) };
}

export async function markRead(userId: string, id: string): Promise<NotificationView> {
  const row = await repo.markRead(userId, id);
  // Not found and not owned are indistinguishable by design.
  if (!row) throw notFound('Notification not found');
  return toView(row);
}

export async function markAllRead(actor: Actor): Promise<{ updated: number }> {
  const updated = await repo.markAllRead(actor.userId);
  if (updated > 0) {
    await audit({
      actorId: actor.userId,
      actorRole: actor.role,
      ip: actor.ip,
      action: 'notifications.read_all',
      targetType: 'user',
      targetId: actor.userId,
      metadata: { updated },
    });
  }
  return { updated };
}
