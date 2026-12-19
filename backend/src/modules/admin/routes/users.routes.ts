import { Router } from 'express';
import { body, params, queryParams } from '../../../core/validate.js';
import { emptyBody, emptyQuery, roleChangeBody, userIdParam, userSearchQuery } from '../schemas.js';
import * as users from '../services/users.service.js';
import { guard, mutation } from './guards.js';

/**
 * /api/admin/users
 *
 *   GET  /users                       users:read      search (masked)
 *   GET  /users/:id                   users:read      detail with accounts (masked)
 *   POST /users/:id/lock              users:lock      step-up; revokes sessions
 *   POST /users/:id/unlock            users:lock      step-up
 *   POST /users/:id/sessions/revoke   users:sessions:revoke  step-up
 *   POST /users/:id/role              users:role      step-up; admin only
 */
export function usersRouter(): Router {
  const r = Router();

  r.get('/users', ...guard('users:read'), async (req, res) => {
    const q = queryParams(req, userSearchQuery);
    res.json(await users.searchUsers(req, q));
  });

  r.get('/users/:id', ...guard('users:read'), async (req, res) => {
    const { id } = params(req, userIdParam);
    queryParams(req, emptyQuery);
    res.json(await users.getUserDetail(req, id));
  });

  r.post('/users/:id/lock', ...mutation('users:lock'), async (req, res) => {
    const { id } = params(req, userIdParam);
    body(req, emptyBody);
    res.json(await users.lockUser(req, id));
  });

  r.post('/users/:id/unlock', ...mutation('users:lock'), async (req, res) => {
    const { id } = params(req, userIdParam);
    body(req, emptyBody);
    res.json(await users.unlockUser(req, id));
  });

  r.post('/users/:id/sessions/revoke', ...mutation('users:sessions:revoke'), async (req, res) => {
    const { id } = params(req, userIdParam);
    body(req, emptyBody);
    res.json(await users.revokeSessions(req, id));
  });

  r.post('/users/:id/role', ...mutation('users:role'), async (req, res) => {
    const { id } = params(req, userIdParam);
    const { role } = body(req, roleChangeBody);
    res.json(await users.changeRole(req, id, role));
  });

  return r;
}
