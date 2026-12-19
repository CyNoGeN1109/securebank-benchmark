/**
 * Card processor webhook endpoint: POST /api/webhooks/cards
 *
 * Authentication of the processor:
 *   X-SB-Timestamp: <unix seconds>
 *   X-SB-Signature: hex(HMAC-SHA256(WEBHOOK_SIGNING_SECRET, `${timestamp}.${rawBody}`))
 *
 *  - The MAC is computed over the exact raw bytes received (app.ts mounts express.raw for
 *    /api/webhooks), never over re-serialized JSON.
 *  - Comparison is constant time over fixed-length decoded digests.
 *  - Deliveries whose signed timestamp is more than WEBHOOK_TOLERANCE_SEC away from server time
 *    are rejected, bounding the replay window; inside the window, replays are caught by the
 *    card_processor_events table (one row per event id).
 *  - All authentication failures produce the same 401 body so the endpoint is not an oracle
 *    for which check failed.
 *
 * Processing:
 *  - The event id is claimed and the event handled inside ONE serializable transaction. A
 *    retried delivery of an already-processed event gets the stored response replayed and has
 *    no side effects. Reusing an event id with a different payload is a 409.
 */

import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { config } from '../../core/config.js';
import { hmacHex, sha256Hex } from '../../core/crypto.js';
import { withTransaction } from '../../core/db.js';
import { AppError, badRequest, conflict } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { rateLimit } from '../../core/rateLimit.js';
import {
  AUDIT,
  RL_WEBHOOK_PER_IP,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  WEBHOOK_TOLERANCE_SEC,
  WEBHOOK_TX_RETRIES,
} from './constants.js';
import { auditProcessor } from './events.js';
import { dispatch, type ProcessorResponse } from './processor.js';
import * as repo from './repo.js';
import { processorEventSchema, type ProcessorEvent } from './schemas.js';

const TIMESTAMP_RE = /^\d{1,12}$/;
const SIGNATURE_RE = /^[0-9a-f]{64}$/;

export const invalidSignature = () => new AppError(401, 'INVALID_SIGNATURE', 'Invalid webhook signature');

/** Compute the expected signature for a delivery. Exported for tests and processor tooling. */
export function signPayload(secretB64: string, timestamp: string, rawBody: Buffer): string {
  return hmacHex(secretB64, Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), rawBody]));
}

export type SignatureFailure = 'missing_headers' | 'malformed_headers' | 'stale_timestamp' | 'bad_signature';

/**
 * Verify the delivery's signature and freshness. Returns the signed timestamp (seconds) on
 * success, or the failure kind (for server-side logging only; never sent to the client).
 */
export function verifySignature(
  rawBody: Buffer,
  timestampHeader: string | undefined,
  signatureHeader: string | undefined,
  secretB64: string,
  nowMs: number = Date.now(),
): { ok: true; timestamp: number } | { ok: false; failure: SignatureFailure } {
  if (timestampHeader === undefined || signatureHeader === undefined) return { ok: false, failure: 'missing_headers' };
  const sig = signatureHeader.trim().toLowerCase();
  const ts = timestampHeader.trim();
  if (!TIMESTAMP_RE.test(ts) || !SIGNATURE_RE.test(sig)) return { ok: false, failure: 'malformed_headers' };

  // Always compute and compare the MAC, even if the timestamp will be rejected, so timing does
  // not reveal which check failed.
  const expected = Buffer.from(signPayload(secretB64, ts, rawBody), 'hex');
  const presented = Buffer.from(sig, 'hex');
  const macOk = expected.length === presented.length && crypto.timingSafeEqual(expected, presented);

  const timestamp = Number(ts);
  const fresh = Math.abs(nowMs / 1000 - timestamp) <= WEBHOOK_TOLERANCE_SEC;

  if (!macOk) return { ok: false, failure: 'bad_signature' };
  if (!fresh) return { ok: false, failure: 'stale_timestamp' };
  return { ok: true, timestamp };
}

/** Parse and validate the event body; never echoes raw input back. */
function parseEvent(raw: Buffer): ProcessorEvent {
  let json: unknown;
  try {
    json = JSON.parse(raw.toString('utf8'));
  } catch {
    throw badRequest('Malformed request body');
  }
  const r = processorEventSchema.safeParse(json);
  if (!r.success) {
    throw badRequest(
      'Invalid event',
      r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    );
  }
  return r.data;
}

interface HandledEvent {
  response: ProcessorResponse;
  replayed: boolean;
}

type DeliveryResult = HandledEvent | { reused: true };

/** Claim the event id and process it exactly once; replay stored responses for retries. */
export async function processDelivery(
  raw: Buffer,
  event: ProcessorEvent,
  signedAtSec: number,
  ip: string | null,
): Promise<HandledEvent> {
  const payloadSha = sha256Hex(raw);
  const result = await withTransaction<DeliveryResult>(
    async (client) => {
      const claimed = await repo.claimEvent(client, event.id, event.type, payloadSha, new Date(signedAtSec * 1000));
      if (!claimed) {
        const existing = await repo.getEvent(client, event.id);
        if (!existing) throw conflict('Event is being processed');
        if (existing.payload_sha256 !== payloadSha || existing.event_type !== event.type) {
          await auditProcessor(AUDIT.WEBHOOK_REJECTED, 'card_processor_event', event.id, {
            reason: 'event_id_reused',
          }, client, ip);
          // Commit the audit record, then report the conflict outside the transaction.
          return { reused: true };
        }
        if (existing.processed_at === null || existing.response === null) throw conflict('Event is being processed');
        return { response: existing.response as ProcessorResponse, replayed: true };
      }
      const response = await dispatch(client, event, { ip });
      await repo.completeEvent(client, event.id, response);
      return { response, replayed: false };
    },
    { retries: WEBHOOK_TX_RETRIES },
  );
  if ('reused' in result) throw conflict('Event id reused with a different payload');
  return result;
}

async function handleWebhook(req: Request, res: Response): Promise<void> {
  const raw = req.body;
  if (!Buffer.isBuffer(raw)) {
    throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json');
  }

  const verdict = verifySignature(
    raw,
    req.get(WEBHOOK_TIMESTAMP_HEADER),
    req.get(WEBHOOK_SIGNATURE_HEADER),
    config().WEBHOOK_SIGNING_SECRET,
  );
  if (!verdict.ok) {
    logger.warn({ failure: verdict.failure, ip: req.ip }, 'card webhook rejected');
    throw invalidSignature();
  }

  const event = parseEvent(raw);
  const { response, replayed } = await processDelivery(raw, event, verdict.timestamp, req.ip ?? null);
  res.setHeader('X-SB-Replayed', replayed ? 'true' : 'false');
  res.status(200).json(response);
}

/** Router mounted at /api/webhooks/cards. Not session-authenticated: HMAC is the credential. */
export function webhookRouter(): Router {
  const router = Router();
  router.post('/', rateLimit(RL_WEBHOOK_PER_IP.name, RL_WEBHOOK_PER_IP.limit, RL_WEBHOOK_PER_IP.windowSec), handleWebhook);
  return router;
}
