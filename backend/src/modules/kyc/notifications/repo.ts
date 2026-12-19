import { query, queryOne, type Queryable } from '../../../core/db.js';

/**
 * In-app inbox over the core notification_outbox table. Every statement is scoped to
 * `user_id = <caller>` AND `channel = 'inapp'`: email/SMS rows (which may carry delivery
 * tokens for the verified channel) are never readable through the inbox.
 */
export interface InboxRow {
  id: string;
  template: string;
  payload: unknown;
  created_at: Date;
  read_at: Date | null;
}

export async function listInbox(
  userId: string,
  opts: { unreadOnly: boolean; beforeId?: string; limit: number },
): Promise<InboxRow[]> {
  return query<InboxRow>(
    `SELECT id::text AS id, template, payload, created_at, read_at
     FROM notification_outbox
     WHERE user_id = $1 AND channel = 'inapp'
       AND ($2::boolean IS FALSE OR read_at IS NULL)
       AND ($3::bigint IS NULL OR id < $3::bigint)
     ORDER BY id DESC
     LIMIT $4`,
    [userId, opts.unreadOnly, opts.beforeId ?? null, opts.limit + 1],
  );
}

export async function countUnread(userId: string): Promise<number> {
  const r = await queryOne<{ n: number }>(
    `SELECT count(*)::int AS n FROM notification_outbox WHERE user_id = $1 AND channel = 'inapp' AND read_at IS NULL`,
    [userId],
  );
  return r?.n ?? 0;
}

/** Mark one notification read; idempotent (keeps the first read time). Undefined if not owned. */
export async function markRead(userId: string, id: string, client?: Queryable): Promise<InboxRow | undefined> {
  return queryOne<InboxRow>(
    `UPDATE notification_outbox SET read_at = COALESCE(read_at, now())
     WHERE id = $1::bigint AND user_id = $2 AND channel = 'inapp'
     RETURNING id::text AS id, template, payload, created_at, read_at`,
    [id, userId],
    client,
  );
}

export async function markAllRead(userId: string, client?: Queryable): Promise<number> {
  const rows = await query<{ id: string }>(
    `UPDATE notification_outbox SET read_at = now()
     WHERE user_id = $1 AND channel = 'inapp' AND read_at IS NULL
     RETURNING id::text AS id`,
    [userId],
    client,
  );
  return rows.length;
}

// ---------------------------------------------------------------------------
// Outbox draining (email/sms)
// ---------------------------------------------------------------------------

export interface PendingDelivery {
  id: string;
  user_id: string;
  channel: 'email' | 'sms';
  template: string;
  payload: unknown;
  attempts: number;
  email: string;
  phone: string | null;
  user_status: string;
}

/**
 * Claim a batch of due email/sms rows. FOR UPDATE SKIP LOCKED lets several workers drain in
 * parallel without double sends; rows in exponential backoff after a failure are skipped.
 */
export async function claimPending(
  client: Queryable,
  opts: { batchSize: number; maxAttempts: number; maxAgeHours: number },
): Promise<PendingDelivery[]> {
  return query<PendingDelivery>(
    `SELECT o.id::text AS id, o.user_id, o.channel, o.template, o.payload, o.attempts,
            u.email::text AS email, u.phone, u.status::text AS user_status
     FROM notification_outbox o
     JOIN users u ON u.id = o.user_id
     WHERE o.sent_at IS NULL
       AND o.channel IN ('email', 'sms')
       AND o.attempts < $2
       AND o.created_at > now() - make_interval(hours => $3)
       AND NOT EXISTS (
         SELECT 1 FROM notification_deliveries d
         WHERE d.outbox_id = o.id
           AND d.attempted_at > now() - make_interval(secs => 30 * power(2, o.attempts)::int)
       )
     ORDER BY o.id
     LIMIT $1
     FOR UPDATE OF o SKIP LOCKED`,
    [opts.batchSize, opts.maxAttempts, opts.maxAgeHours],
    client,
  );
}

export type DeliveryOutcome = 'sent' | 'retryable_failure' | 'permanent_failure' | 'suppressed';

export async function recordAttempt(
  client: Queryable,
  row: { id: string; channel: 'email' | 'sms' },
  provider: string,
  outcome: DeliveryOutcome,
  detail: { providerMessageId?: string | null; errorCode?: string | null; maxAttempts: number },
): Promise<void> {
  await query(
    `INSERT INTO notification_deliveries (outbox_id, channel, provider, outcome, provider_message_id, error_code)
     VALUES ($1::bigint, $2, $3, $4, $5, $6)`,
    [row.id, row.channel, provider.slice(0, 40), outcome, detail.providerMessageId?.slice(0, 128) ?? null, detail.errorCode ?? null],
    client,
  );
  if (outcome === 'sent') {
    await query('UPDATE notification_outbox SET sent_at = now(), attempts = attempts + 1 WHERE id = $1::bigint', [row.id], client);
  } else if (outcome === 'retryable_failure') {
    await query('UPDATE notification_outbox SET attempts = attempts + 1 WHERE id = $1::bigint', [row.id], client);
  } else {
    // Permanent failure / suppression: exhaust attempts so the row is never picked up again.
    await query('UPDATE notification_outbox SET attempts = GREATEST(attempts + 1, $2) WHERE id = $1::bigint', [row.id, detail.maxAttempts], client);
  }
}
