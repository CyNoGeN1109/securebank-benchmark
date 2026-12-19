import { z } from 'zod';

/** GET /api/notifications query. `unread` is a literal flag; anything else is a 400. */
export const listNotificationsQuerySchema = z
  .object({
    unread: z.enum(['true', 'false']).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().max(20).optional(),
  })
  .strict();

/** Outbox ids are bigserial; accepted as canonical positive decimal strings only. */
export const notificationIdParamsSchema = z
  .object({ id: z.string().regex(/^[1-9]\d{0,17}$/, 'Invalid notification id') })
  .strict();
