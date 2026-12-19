/**
 * HTTP routes for /api/cards.
 *
 * Every route requires a fully authenticated session (`requireAuth`). The user id always comes
 * from the session; request bodies never carry an owner. Inputs are validated with strict
 * schemas before reaching the service layer. Step-up is required for:
 *   - POST /:id/reveal   (hands out PAN/CVV)
 *   - POST /:id/pin      (replaces the PIN)
 *   - POST /:id/unfreeze (restores spending power)
 * and, inside the service, for risk-raising PATCH /:id/limits changes.
 */

import { Router, type Request, type Response } from 'express';
import { authOf, requireAuth, requireStepUp } from '../../core/auth.js';
import { badRequest } from '../../core/errors.js';
import { body, params, parse, queryParams } from '../../core/validate.js';
import {
  authorizationParams,
  cardIdParams,
  emptyBody,
  issueCardBody,
  limitsPatchBody,
  listAuthorizationsQuery,
  listCardsQuery,
  reportLostBody,
  setPinBody,
} from './schemas.js';
import * as service from './service.js';
import type { LimitsPatch } from './limits.js';

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;

/** Optional Idempotency-Key: validated when present. */
function optionalIdempotencyKey(req: Request): string | undefined {
  const key = req.get('idempotency-key');
  if (key === undefined) return undefined;
  if (!IDEMPOTENCY_KEY_RE.test(key)) throw badRequest('A valid Idempotency-Key header is required');
  return key;
}

/** Bodies of parameterless actions must be absent or exactly `{}`. */
function requireEmptyBody(req: Request): void {
  parse(emptyBody, req.body ?? {});
}

/** Responses carrying card secrets must never be cached anywhere. */
function noStore(res: Response): void {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
}

export function cardsRouter(): Router {
  const r = Router();
  r.use(requireAuth);

  r.get('/', async (req, res) => {
    const q = queryParams(req, listCardsQuery);
    res.json(await service.listCards(authOf(req).userId, q));
  });

  r.post('/', async (req, res) => {
    const input = body(req, issueCardBody);
    const key = optionalIdempotencyKey(req);
    const result = await service.issueCard(req, authOf(req).userId, input, key);
    if (result.replayed) res.setHeader('Idempotent-Replayed', 'true');
    res.status(result.status).json(result.body);
  });

  r.get('/:id', async (req, res) => {
    const { id } = params(req, cardIdParams);
    res.json(await service.getCard(authOf(req).userId, id));
  });

  r.post('/:id/reveal', requireStepUp, async (req, res) => {
    const { id } = params(req, cardIdParams);
    requireEmptyBody(req);
    const revealed = await service.revealCard(req, authOf(req), id);
    noStore(res);
    res.json(revealed);
  });

  r.post('/:id/freeze', async (req, res) => {
    const { id } = params(req, cardIdParams);
    requireEmptyBody(req);
    res.json(await service.freezeCard(req, authOf(req).userId, id));
  });

  r.post('/:id/unfreeze', requireStepUp, async (req, res) => {
    const { id } = params(req, cardIdParams);
    requireEmptyBody(req);
    res.json(await service.unfreezeCard(req, authOf(req).userId, id));
  });

  r.post('/:id/report-lost', async (req, res) => {
    const { id } = params(req, cardIdParams);
    const { reason } = parse(reportLostBody, req.body ?? {});
    res.json(await service.reportLost(req, authOf(req).userId, id, reason));
  });

  r.get('/:id/limits', async (req, res) => {
    const { id } = params(req, cardIdParams);
    res.json(await service.getLimits(authOf(req).userId, id));
  });

  r.patch('/:id/limits', async (req, res) => {
    const { id } = params(req, cardIdParams);
    const input = body(req, limitsPatchBody);
    const patch: LimitsPatch = {};
    if (input.dailySpend !== undefined) patch.dailySpend = input.dailySpend;
    if (input.atmDaily !== undefined) patch.atmDaily = input.atmDaily;
    if (input.ecommerceEnabled !== undefined) patch.ecommerceEnabled = input.ecommerceEnabled;
    if (input.internationalEnabled !== undefined) patch.internationalEnabled = input.internationalEnabled;
    res.json(await service.updateLimits(req, authOf(req), id, patch));
  });

  r.post('/:id/pin', requireStepUp, async (req, res) => {
    const { id } = params(req, cardIdParams);
    const { pin } = body(req, setPinBody);
    res.json(await service.setPin(req, authOf(req), id, pin));
  });

  r.get('/:id/authorizations', async (req, res) => {
    const { id } = params(req, cardIdParams);
    const q = queryParams(req, listAuthorizationsQuery);
    res.json(await service.listAuthorizations(authOf(req).userId, id, q));
  });

  r.get('/:id/authorizations/:authId', async (req, res) => {
    const { id, authId } = params(req, authorizationParams);
    res.json(await service.getAuthorization(authOf(req).userId, id, authId));
  });

  return r;
}
