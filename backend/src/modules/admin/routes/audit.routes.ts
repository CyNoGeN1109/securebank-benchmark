import { Router } from 'express';
import { queryParams } from '../../../core/validate.js';
import { auditQuery, auditVerifyQuery } from '../schemas.js';
import { searchAudit } from '../services/auditQuery.service.js';
import { verifyAuditChainForRequest } from '../services/auditVerify.service.js';
import { expensive, guard } from './guards.js';

/**
 * /api/admin/audit
 *
 *   GET /audit          audit:read:customer (scoped) | audit:read:all
 *   GET /audit/verify   audit:verify   recompute the hash chain (rate limited)
 */
export function auditRouter(): Router {
  const r = Router();

  r.get('/audit/verify', ...expensive('audit:verify'), async (req, res) => {
    const q = queryParams(req, auditVerifyQuery);
    res.json(await verifyAuditChainForRequest(req, { fromSeq: q.fromSeq, maxRows: q.maxRows }));
  });

  r.get('/audit', ...guard('audit:read:customer'), async (req, res) => {
    const q = queryParams(req, auditQuery);
    res.json(await searchAudit(req, q));
  });

  return r;
}
