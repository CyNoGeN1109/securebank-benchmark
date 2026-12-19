import { Router } from 'express';
import { authOf, requireAuth, requireRole } from '../../../core/auth.js';
import { body, params, queryParams } from '../../../core/validate.js';
import { actorOf, STAFF_ROLES, userRateLimit } from '../shared/actor.js';
import { LIMITS } from '../shared/limits.js';
import {
  createTicketSchema,
  customerMessageSchema,
  listTicketsQuerySchema,
  staffMessageSchema,
  staffQueueQuerySchema,
  staffStatusSchema,
  ticketIdParamsSchema,
} from './schemas.js';
import * as service from './service.js';

/**
 * Customer support ticket endpoints, mounted at /api/support-tickets.
 *
 *   GET  /                    own tickets (?status&limit&cursor)
 *   POST /                    open a ticket {subject, category, body}
 *   GET  /:id                 own ticket + public messages
 *   POST /:id/messages        reply {body}
 *   POST /:id/close           close own ticket
 */
export function supportRouter(): Router {
  const r = Router();

  r.get('/', requireAuth, async (req, res) => {
    const q = queryParams(req, listTicketsQuerySchema);
    res.json(await service.listCustomerTickets(authOf(req).userId, q));
  });

  r.post(
    '/',
    requireAuth,
    userRateLimit('support.create', LIMITS.support.createRateLimit, LIMITS.support.createRateWindowSec),
    async (req, res) => {
      const input = body(req, createTicketSchema);
      res.status(201).json(await service.createTicket(actorOf(req), input));
    },
  );

  r.get('/:id', requireAuth, async (req, res) => {
    const { id } = params(req, ticketIdParamsSchema);
    res.json(await service.getCustomerTicket(authOf(req).userId, id));
  });

  r.post(
    '/:id/messages',
    requireAuth,
    userRateLimit('support.message', LIMITS.support.messageRateLimit, LIMITS.support.messageRateWindowSec),
    async (req, res) => {
      const { id } = params(req, ticketIdParamsSchema);
      const input = body(req, customerMessageSchema);
      res.status(201).json(await service.addCustomerMessage(actorOf(req), id, input.body));
    },
  );

  r.post('/:id/close', requireAuth, async (req, res) => {
    const { id } = params(req, ticketIdParamsSchema);
    res.json(await service.closeCustomerTicket(actorOf(req), id));
  });

  return r;
}

/**
 * Staff support console endpoints, mounted at /api/support-tickets/staff (support, compliance,
 * admin). Every handler re-asserts that staff are not acting on their own tickets.
 *
 *   GET  /queue               ?status&category&assigned=me|unassigned|any&limit&cursor
 *   GET  /:id                 ticket + ALL messages including internal notes (audited)
 *   POST /:id/messages        {body, internal?}
 *   POST /:id/status          {status}
 *   POST /:id/assign          assign to self
 */
export function supportStaffRouter(): Router {
  const r = Router();
  r.use(requireRole(...STAFF_ROLES));

  r.get('/queue', async (req, res) => {
    const q = queryParams(req, staffQueueQuerySchema);
    res.json(await service.staffQueue(actorOf(req), q));
  });

  r.get('/:id', async (req, res) => {
    const { id } = params(req, ticketIdParamsSchema);
    res.json(await service.staffGetTicket(actorOf(req), id));
  });

  r.post(
    '/:id/messages',
    userRateLimit('support.staff.message', 300, 3600),
    async (req, res) => {
      const { id } = params(req, ticketIdParamsSchema);
      const input = body(req, staffMessageSchema);
      res.status(201).json(await service.staffAddMessage(actorOf(req), id, input));
    },
  );

  r.post('/:id/status', async (req, res) => {
    const { id } = params(req, ticketIdParamsSchema);
    const input = body(req, staffStatusSchema);
    res.json(await service.staffSetStatus(actorOf(req), id, input.status));
  });

  r.post('/:id/assign', async (req, res) => {
    const { id } = params(req, ticketIdParamsSchema);
    res.json(await service.staffAssignSelf(actorOf(req), id));
  });

  return r;
}
