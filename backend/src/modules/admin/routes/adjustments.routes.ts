import { Router, type Response } from 'express';
import { body, params, queryParams } from '../../../core/validate.js';
import {
  approvalIdParam,
  approvalsQuery,
  cancelBody,
  createAdjustmentBody,
  emptyBody,
  emptyQuery,
  rejectBody,
} from '../schemas.js';
import * as adjustments from '../services/adjustments.service.js';
import { guard, mutation } from './guards.js';

/**
 * Maker-checker adjustments.
 *
 *   POST /adjustments                 adjustments:create   step-up, Idempotency-Key
 *   GET  /adjustments/:id             adjustments:read
 *   POST /adjustments/:id/cancel      adjustments:create   step-up; maker only
 *   GET  /approvals                   adjustments:read     ?status=pending|executed|...
 *   GET  /approvals/:id               adjustments:read
 *   POST /approvals/:id/approve       adjustments:approve  step-up, Idempotency-Key; not the maker
 *   POST /approvals/:id/reject        adjustments:approve  step-up; not the maker
 */

function sendIdempotent(res: Response, r: { status: number; body: unknown; replayed: boolean }): void {
  if (r.replayed) res.setHeader('Idempotent-Replayed', 'true');
  res.status(r.status).json(r.body);
}

export function adjustmentsRouter(): Router {
  const r = Router();

  r.post('/adjustments', ...mutation('adjustments:create'), async (req, res) => {
    const input = body(req, createAdjustmentBody);
    sendIdempotent(res, await adjustments.createAdjustment(req, input));
  });

  r.get('/adjustments/:id', ...guard('adjustments:read'), async (req, res) => {
    const { id } = params(req, approvalIdParam);
    queryParams(req, emptyQuery);
    res.json(await adjustments.getAdjustment(req, id));
  });

  r.post('/adjustments/:id/cancel', ...mutation('adjustments:create'), async (req, res) => {
    const { id } = params(req, approvalIdParam);
    const input = body(req, cancelBody.optional());
    res.json(await adjustments.cancelAdjustment(req, id, input?.note));
  });

  r.get('/approvals', ...guard('adjustments:read'), async (req, res) => {
    const q = queryParams(req, approvalsQuery);
    res.json(await adjustments.listAdjustments(req, q));
  });

  r.get('/approvals/:id', ...guard('adjustments:read'), async (req, res) => {
    const { id } = params(req, approvalIdParam);
    queryParams(req, emptyQuery);
    res.json(await adjustments.getAdjustment(req, id));
  });

  r.post('/approvals/:id/approve', ...mutation('adjustments:approve'), async (req, res) => {
    const { id } = params(req, approvalIdParam);
    body(req, emptyBody);
    sendIdempotent(res, await adjustments.approveAdjustment(req, id));
  });

  r.post('/approvals/:id/reject', ...mutation('adjustments:approve'), async (req, res) => {
    const { id } = params(req, approvalIdParam);
    const { note } = body(req, rejectBody);
    res.json(await adjustments.rejectAdjustment(req, id, note));
  });

  return r;
}
