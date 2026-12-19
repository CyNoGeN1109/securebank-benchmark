/**
 * /api/payees
 *
 *   GET    /           list active payees (masked)
 *   POST   /           add a payee                       [step-up, rate limited]
 *   GET    /:id        get one payee (owner only, 404 otherwise)
 *   DELETE /:id        soft-delete a payee (owner only)
 */
import { Router } from 'express';
import { requireAuth, requireStepUp, requireRole } from '../../../core/auth.js';
import { rateLimit } from '../../../core/rateLimit.js';
import { body, idParam, params, queryParams } from '../../../core/validate.js';
import { RATE_LIMITS } from '../constants.js';
import { actorOf, userKey } from '../context.js';
import { createPayeeSchema, listPayeesQuery } from '../schemas.js';
import { createPayee, deletePayee, getPayee, listPayees } from '../services/payees.js';

export function payeesRouter(): Router {
  const r = Router();
  r.use(requireAuth, requireRole('customer'));

  r.get('/', async (req, res) => {
    const q = queryParams(req, listPayeesQuery);
    res.json(await listPayees(actorOf(req), q.limit, q.cursor));
  });

  r.post(
    '/',
    requireStepUp,
    rateLimit('payments-payee-create', RATE_LIMITS.payeeCreatePerHour.limit, RATE_LIMITS.payeeCreatePerHour.windowSec, userKey),
    async (req, res) => {
      const input = body(req, createPayeeSchema);
      res.status(201).json(await createPayee(actorOf(req), input));
    },
  );

  r.get('/:id', async (req, res) => {
    const { id } = params(req, idParam);
    res.json(await getPayee(actorOf(req), id));
  });

  r.delete('/:id', async (req, res) => {
    const { id } = params(req, idParam);
    await deletePayee(actorOf(req), id);
    res.status(204).end();
  });

  return r;
}
