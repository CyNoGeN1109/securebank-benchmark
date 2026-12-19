/**
 * /api/webhooks/payments
 *
 * Unauthenticated by session; authenticated by HMAC signature instead. app.ts mounts
 * express.raw() for /api/webhooks so req.body is the exact Buffer that was signed.
 * Nothing in the body is trusted, parsed or logged before the signature verifies.
 */
import { Router } from 'express';
import { AppError, badRequest } from '../../../core/errors.js';
import { rateLimit } from '../../../core/rateLimit.js';
import { parse } from '../../../core/validate.js';
import { AUDIT, RATE_LIMITS } from '../constants.js';
import { auditSystem } from '../events.js';
import { paymentWebhookEventSchema } from '../schemas.js';
import {
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  WebhookAuthError,
  processWebhookEvent,
  verifyWebhookSignature,
} from '../services/webhooks.js';

export function webhooksRouter(): Router {
  const r = Router();

  r.post(
    '/',
    rateLimit('payments-webhook', RATE_LIMITS.webhookPerMinute.limit, RATE_LIMITS.webhookPerMinute.windowSec),
    async (req, res) => {
      const raw: unknown = req.body;
      if (!Buffer.isBuffer(raw) || raw.length === 0) throw badRequest('Expected an application/json body');

      let signedAt: Date;
      try {
        signedAt = verifyWebhookSignature(req.get(TIMESTAMP_HEADER), req.get(SIGNATURE_HEADER), raw);
      } catch (err) {
        if (err instanceof WebhookAuthError) {
          await auditSystem(undefined, {
            action: AUDIT.webhookRejected,
            targetType: 'webhook',
            targetId: 'payments',
            ip: req.ip ?? null,
            metadata: { reason: err.reason, bytes: raw.length },
          });
        }
        throw err;
      }

      let json: unknown;
      try {
        json = JSON.parse(raw.toString('utf8'));
      } catch {
        throw badRequest('Malformed JSON');
      }
      const event = parse(paymentWebhookEventSchema, json);

      try {
        res.json(await processWebhookEvent(event, raw, signedAt, req.ip ?? null));
      } catch (err) {
        if (err instanceof AppError && err.status !== 409) {
          await auditSystem(undefined, {
            action: AUDIT.webhookRejected,
            targetType: 'webhook',
            targetId: 'payments',
            ip: req.ip ?? null,
            metadata: { reason: err.code, eventId: event.id, type: event.type },
          });
        }
        throw err;
      }
    },
  );

  return r;
}
