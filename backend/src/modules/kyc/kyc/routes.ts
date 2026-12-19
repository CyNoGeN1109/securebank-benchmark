import { Router } from 'express';
import { requireAuth } from '../../../core/auth.js';
import { body } from '../../../core/validate.js';
import { actorOf, userRateLimit } from '../shared/actor.js';
import { LIMITS } from '../shared/limits.js';
import { submitKycSchema } from './schemas.js';
import * as service from './service.js';
import { listSubmissionHistory } from './repo.js';
import { authOf } from '../../../core/auth.js';

/**
 * Customer-facing KYC endpoints, mounted at /api/kyc.
 *
 *   GET  /status      current state + document requirements
 *   GET  /profile     own decrypted profile (tax ID masked)
 *   GET  /history     own submission history (no PII)
 *   POST /submit      submit / resubmit after rejection
 */
export function kycRouter(): Router {
  const r = Router();

  r.get('/status', requireAuth, async (req, res) => {
    res.json(await service.getStatus(authOf(req).userId));
  });

  r.get('/profile', requireAuth, async (req, res) => {
    res.json(await service.getOwnProfile(authOf(req).userId));
  });

  r.get('/history', requireAuth, async (req, res) => {
    const rows = await listSubmissionHistory(authOf(req).userId);
    res.json({
      items: rows.map((h) => ({
        sequence: h.sequence_no,
        submittedAt: new Date(h.submitted_at).toISOString(),
        documentCount: h.document_count,
        resubmission: h.previous_status === 'rejected',
      })),
    });
  });

  r.post(
    '/submit',
    requireAuth,
    userRateLimit('kyc.submit', LIMITS.kyc.submitRateLimit, LIMITS.kyc.submitRateWindowSec),
    async (req, res) => {
      const input = body(req, submitKycSchema);
      const status = await service.submit(actorOf(req), input);
      res.status(202).json(status);
    },
  );

  return r;
}
