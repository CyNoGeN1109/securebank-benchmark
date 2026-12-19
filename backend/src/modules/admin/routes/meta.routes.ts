import { Router } from 'express';
import { queryParams } from '../../../core/validate.js';
import { actorOf, permissionsOf } from '../rbac.js';
import { emptyQuery } from '../schemas.js';
import { guard } from './guards.js';

/**
 *   GET /me   staff:self   the caller's staff role and effective permissions (for the console UI)
 */
export function metaRouter(): Router {
  const r = Router();

  r.get('/me', ...guard('staff:self'), (req, res) => {
    queryParams(req, emptyQuery);
    const actor = actorOf(req);
    res.json({ id: actor.id, role: actor.role, permissions: permissionsOf(actor.role) });
  });

  return r;
}
