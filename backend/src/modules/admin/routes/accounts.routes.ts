import { Router } from 'express';
import { body, params, queryParams } from '../../../core/validate.js';
import { accountIdParam, emptyBody, emptyQuery } from '../schemas.js';
import * as accounts from '../services/accounts.service.js';
import { guard, mutation } from './guards.js';

/**
 * /api/admin/accounts
 *
 *   GET  /accounts/:id            accounts:read     detail, recent entries, freeze history
 *   POST /accounts/:id/freeze     accounts:freeze   step-up; notifies owner
 *   POST /accounts/:id/unfreeze   accounts:freeze   step-up; notifies owner
 */
export function accountsRouter(): Router {
  const r = Router();

  r.get('/accounts/:id', ...guard('accounts:read'), async (req, res) => {
    const { id } = params(req, accountIdParam);
    queryParams(req, emptyQuery);
    res.json(await accounts.getAccount(req, id));
  });

  r.post('/accounts/:id/freeze', ...mutation('accounts:freeze'), async (req, res) => {
    const { id } = params(req, accountIdParam);
    body(req, emptyBody);
    res.json(await accounts.freezeAccount(req, id));
  });

  r.post('/accounts/:id/unfreeze', ...mutation('accounts:freeze'), async (req, res) => {
    const { id } = params(req, accountIdParam);
    body(req, emptyBody);
    res.json(await accounts.unfreezeAccount(req, id));
  });

  return r;
}
