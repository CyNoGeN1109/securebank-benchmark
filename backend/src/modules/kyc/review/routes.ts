import { Router } from 'express';
import { requireRole } from '../../../core/auth.js';
import { params } from '../../../core/validate.js';
import { actorOf, REVIEW_ROLES, userRateLimit } from '../shared/actor.js';
import { LIMITS } from '../shared/limits.js';
import { sendDocument } from '../documents/routes.js';
import { reviewDocumentParamsSchema, reviewParamsSchema } from '../kyc/schemas.js';
import { accessReasonOf } from './accessReason.js';
import * as service from './service.js';

/**
 * Compliance review endpoints, mounted at /api/kyc/review (compliance, admin only). Every
 * request must carry an X-Access-Reason justification, and the subject must rank below the
 * reviewer.
 *
 *   GET /:userId                                   review case (decrypted PII, audited)
 *   GET /:userId/documents/:documentId/download    evidence download (audited)
 *
 * Decisions themselves are recorded by the admin module (POST /api/admin/kyc/:userId/decision).
 */
export function reviewRouter(): Router {
  const r = Router();
  r.use(requireRole(...REVIEW_ROLES));
  r.use(userRateLimit('kyc.review', LIMITS.review.viewRateLimit, LIMITS.review.viewRateWindowSec));

  r.get('/:userId', async (req, res) => {
    const { userId } = params(req, reviewParamsSchema);
    res.json(await service.getCase(actorOf(req), userId, accessReasonOf(req)));
  });

  r.get('/:userId/documents/:documentId/download', async (req, res) => {
    const { userId, documentId } = params(req, reviewDocumentParamsSchema);
    sendDocument(res, await service.downloadDocument(actorOf(req), userId, documentId, accessReasonOf(req)));
  });

  return r;
}
