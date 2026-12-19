/**
 * Replay protection for clearing-network webhooks: every event id is recorded exactly once,
 * inside the same transaction as the state change it causes.
 */
import { queryOne, type Queryable } from '../../../core/db.js';

export interface RecordEvent {
  eventId: string;
  eventType: string;
  transferId: string;
  payloadSha256: string;
  outcome: 'applied' | 'noop';
  signedAt: Date;
}

/** Insert the event id. Returns false if it was already recorded (duplicate delivery). */
export async function recordEventOnce(client: Queryable, e: RecordEvent): Promise<boolean> {
  const r = await queryOne<{ event_id: string }>(
    `INSERT INTO payment_webhook_events (event_id, event_type, transfer_id, payload_sha256, outcome, signed_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (event_id) DO NOTHING
     RETURNING event_id`,
    [e.eventId, e.eventType, e.transferId, e.payloadSha256, e.outcome, e.signedAt],
    client,
  );
  return r !== undefined;
}

export async function findEvent(
  client: Queryable,
  eventId: string,
): Promise<{ event_id: string; payload_sha256: string; outcome: string } | undefined> {
  return queryOne(
    `SELECT event_id, payload_sha256, outcome FROM payment_webhook_events WHERE event_id = $1`,
    [eventId],
    client,
  );
}
