/**
 * /api/transfers
 *
 *   GET  /limits            per-transfer, daily and monthly limits with current usage
 *   GET  /                  list own transfers (keyset pagination, status/kind/account filters)
 *   GET  /:id               one transfer with status history (owner only)
 *   POST /internal          between own accounts                    [Idempotency-Key]
 *   POST /p2p               to another SecureBank customer          [Idempotency-Key]
 *   POST /external          to an ACH payee (pending until settled) [Idempotency-Key]
 *   POST /:id/cancel        cancel a pending external transfer      [Idempotency-Key]
 *
 * Step-up for large outbound transfers is enforced in the service layer because the
 * requirement depends on the amount and transfer kind.
 */
import { Router, type Response } from 'express';
import { requireAuth, requireRole } from '../../../core/auth.js';
import { idempotencyKeyOf, type IdempotentResult } from '../../../core/idempotency.js';
import { rateLimit } from '../../../core/rateLimit.js';
import { body, idParam, params, queryParams } from '../../../core/validate.js';
import { RATE_LIMITS } from '../constants.js';
import { actorOf, userKey } from '../context.js';
import {
  cancelTransferSchema,
  externalTransferSchema,
  internalTransferSchema,
  limitsQuery,
  listTransfersQuery,
  p2pTransferSchema,
} from '../schemas.js';
import {
  cancelTransfer,
  createExternalTransfer,
  createInternalTransfer,
  createP2pTransfer,
  getLimits,
  getTransfer,
  listTransfers,
} from '../services/transfers.js';

function sendIdempotent<T>(res: Response, r: IdempotentResult<T>): void {
  if (r.replayed) res.setHeader('Idempotent-Replayed', 'true');
  res.status(r.status).json(r.body);
}

export function transfersRouter(): Router {
  const r = Router();
  r.use(requireAuth, requireRole('customer'));

  const moneyLimiters = [
    rateLimit('payments-transfer-min', RATE_LIMITS.transfersPerMinute.limit, RATE_LIMITS.transfersPerMinute.windowSec, userKey),
    rateLimit('payments-transfer-hour', RATE_LIMITS.transfersPerHour.limit, RATE_LIMITS.transfersPerHour.windowSec, userKey),
  ];

  r.get('/limits', async (req, res) => {
    const q = queryParams(req, limitsQuery);
    res.json(await getLimits(actorOf(req), q.currency));
  });

  r.get('/', async (req, res) => {
    const q = queryParams(req, listTransfersQuery);
    res.json(await listTransfers(actorOf(req), q));
  });

  r.get('/:id', async (req, res) => {
    const { id } = params(req, idParam);
    res.json(await getTransfer(actorOf(req), id.toLowerCase()));
  });

  r.post('/internal', ...moneyLimiters, async (req, res) => {
    const key = idempotencyKeyOf(req);
    const input = body(req, internalTransferSchema);
    sendIdempotent(res, await createInternalTransfer(actorOf(req), key, input));
  });

  r.post('/p2p', ...moneyLimiters, async (req, res) => {
    const key = idempotencyKeyOf(req);
    const input = body(req, p2pTransferSchema);
    sendIdempotent(res, await createP2pTransfer(actorOf(req), key, input));
  });

  r.post('/external', ...moneyLimiters, async (req, res) => {
    const key = idempotencyKeyOf(req);
    const input = body(req, externalTransferSchema);
    sendIdempotent(res, await createExternalTransfer(actorOf(req), key, input));
  });

  r.post('/:id/cancel', ...moneyLimiters, async (req, res) => {
    const { id } = params(req, idParam);
    const key = idempotencyKeyOf(req);
    const input = body(req, cancelTransferSchema.optional().transform((v) => v ?? {}));
    sendIdempotent(res, await cancelTransfer(actorOf(req), key, id.toLowerCase(), input.reason ?? null));
  });

  return r;
}
