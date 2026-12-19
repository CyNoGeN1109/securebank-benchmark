import { query, type Queryable } from './db.js';

/**
 * Enqueue a notification in the outbox. Payload must not contain secrets (tokens are fine only
 * for templates that deliver them to the verified channel of the same user, e.g. password reset email).
 */
export async function notify(
  userId: string,
  template: string,
  payload: Record<string, unknown> = {},
  channel: 'email' | 'sms' | 'push' | 'inapp' = 'inapp',
  client?: Queryable,
): Promise<void> {
  await query(
    'INSERT INTO notification_outbox (user_id, channel, template, payload) VALUES ($1,$2,$3,$4)',
    [userId, channel, template, payload],
    client,
  );
}
