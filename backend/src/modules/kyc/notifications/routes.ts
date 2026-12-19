import { Router } from 'express';
import { authOf, requireAuth } from '../../../core/auth.js';
import { params, queryParams } from '../../../core/validate.js';
import { actorOf } from '../shared/actor.js';
import { listNotificationsQuerySchema, notificationIdParamsSchema } from './schemas.js';
import * as service from './service.js';

/**
 * In-app notification inbox, mounted at /api/notifications.
 *
 *   GET  /                ?unread=true|false&limit&cursor
 *   GET  /unread-count
 *   POST /read-all
 *   POST /:id/read
 */
export function notificationsRouter(): Router {
  const r = Router();

  r.get('/', requireAuth, async (req, res) => {
    const q = queryParams(req, listNotificationsQuerySchema);
    res.json(await service.list(authOf(req).userId, q));
  });

  r.get('/unread-count', requireAuth, async (req, res) => {
    res.json(await service.unreadCount(authOf(req).userId));
  });

  // Registered before '/:id/read' for clarity; the id pattern would reject it anyway.
  r.post('/read-all', requireAuth, async (req, res) => {
    res.json(await service.markAllRead(actorOf(req)));
  });

  r.post('/:id/read', requireAuth, async (req, res) => {
    const { id } = params(req, notificationIdParamsSchema);
    res.json(await service.markRead(authOf(req).userId, id));
  });

  return r;
}
