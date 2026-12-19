import { Router } from 'express';
import { body, params, queryParams } from '../../../core/validate.js';
import { kycDecisionBody, kycQueueQuery, kycUserParam } from '../schemas.js';
import * as kyc from '../services/kyc.service.js';
import { guard, mutation } from './guards.js';

/**
 *   GET  /kyc-queue                 kyc:read     FIFO queue (default status=submitted)
 *   POST /kyc/:userId/decision      kyc:decide   step-up; {decision: approve|reject, note}
 */
export function kycRouter(): Router {
  const r = Router();

  r.get('/kyc-queue', ...guard('kyc:read'), async (req, res) => {
    const q = queryParams(req, kycQueueQuery);
    res.json(await kyc.listQueue(req, q));
  });

  r.post('/kyc/:userId/decision', ...mutation('kyc:decide'), async (req, res) => {
    const { userId } = params(req, kycUserParam);
    const input = body(req, kycDecisionBody);
    res.json(await kyc.decide(req, userId, input));
  });

  return r;
}
