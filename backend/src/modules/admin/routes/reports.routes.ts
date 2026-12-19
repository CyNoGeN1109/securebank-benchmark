import { Router } from 'express';
import { queryParams } from '../../../core/validate.js';
import { emptyQuery } from '../schemas.js';
import { integrityReportForRequest } from '../services/ledgerIntegrity.service.js';
import { expensive } from './guards.js';

/**
 * /api/admin/reports
 *
 *   GET /reports/ledger-integrity   reports:ledger   (rate limited; full-table aggregates)
 */
export function reportsRouter(): Router {
  const r = Router();

  r.get('/reports/ledger-integrity', ...expensive('reports:ledger'), async (req, res) => {
    queryParams(req, emptyQuery);
    res.json(await integrityReportForRequest(req));
  });

  return r;
}
