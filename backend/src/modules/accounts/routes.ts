/**
 * HTTP routes for `/api/accounts` and `/api/statements`.
 *
 * Route handlers are thin: authenticate, validate (strict zod), derive the {@link Actor} from the
 * server-side session (never from the request body), call the service, shape the response.
 * Global middleware in app.ts already provides session loading, CSRF and Origin checks, JSON
 * body limits, security headers and `Cache-Control: no-store`.
 *
 * @module accounts/routes
 */
import { Router, type Request, type Response } from 'express';
import { authOf, requireAuth, requireRole, requireStepUp } from '../../core/auth.js';
import { idempotencyKeyOf } from '../../core/idempotency.js';
import { rateLimit } from '../../core/rateLimit.js';
import { body, params, queryParams } from '../../core/validate.js';
import { RATE_LIMITS } from './constants.js';
import {
  accountIdParams,
  closeAccountBody,
  listAccountsQuery,
  openAccountBody,
  patchAccountBody,
  statementDownloadQuery,
  statementIdParams,
  statementsQuery,
  transactionParams,
  transactionsQuery,
} from './schemas.js';
import * as service from './service.js';
import type { Actor } from './service.js';
import * as statements from './statements.js';
import * as transactions from './transactions.js';

/** Derive the actor from the authenticated session. */
export function actorOf(req: Request): Actor {
  const auth = authOf(req);
  return { userId: auth.userId, role: auth.role, ip: req.ip ?? null };
}

/** Rate-limit key: the authenticated user (falls back to IP, which cannot happen behind requireAuth). */
const byUser = (req: Request) => req.auth?.userId ?? `ip:${req.ip ?? 'unknown'}`;

/**
 * Build the `/api/accounts` router.
 *
 * | Method | Path                         | Guard                     |
 * |--------|------------------------------|---------------------------|
 * | GET    | /                            | auth                      |
 * | POST   | /                            | customer, rate limited    |
 * | GET    | /:id                         | auth (owner)              |
 * | PATCH  | /:id                         | auth (owner)              |
 * | POST   | /:id/close                   | step-up, rate limited     |
 * | GET    | /:id/details                 | step-up, rate limited     |
 * | GET    | /:id/transactions            | auth (owner), rate limited|
 * | GET    | /:id/transactions/:txId      | auth (owner)              |
 * | GET    | /:id/statements              | auth (owner)              |
 */
export function accountsRouter(): Router {
  const r = Router();
  r.use(requireAuth);

  r.get('/', async (req: Request, res: Response) => {
    const q = queryParams(req, listAccountsQuery);
    const items = await service.listAccounts(actorOf(req), { includeClosed: q.includeClosed ?? false });
    res.json({ items });
  });

  r.post(
    '/',
    requireRole('customer'),
    rateLimit('accounts.open', RATE_LIMITS.open.limit, RATE_LIMITS.open.windowSec, byUser),
    async (req: Request, res: Response) => {
      const input = body(req, openAccountBody);
      const key = req.get('idempotency-key') !== undefined ? idempotencyKeyOf(req) : undefined;
      const result = await service.openAccount(actorOf(req), input, key);
      if (result.replayed) res.setHeader('Idempotent-Replayed', 'true');
      res.setHeader('Location', `/api/accounts/${result.body.id}`);
      res.status(result.status).json(result.body);
    },
  );

  r.get('/:id', async (req: Request, res: Response) => {
    const { id } = params(req, accountIdParams);
    res.json(await service.getAccount(actorOf(req), id));
  });

  r.patch('/:id', async (req: Request, res: Response) => {
    const { id } = params(req, accountIdParams);
    const input = body(req, patchAccountBody);
    res.json(await service.renameAccount(actorOf(req), id, input));
  });

  r.post(
    '/:id/close',
    requireStepUp,
    rateLimit('accounts.close', RATE_LIMITS.close.limit, RATE_LIMITS.close.windowSec, byUser),
    async (req: Request, res: Response) => {
      const { id } = params(req, accountIdParams);
      const input = body(req, closeAccountBody);
      res.json(await service.closeAccount(actorOf(req), id, input));
    },
  );

  r.get(
    '/:id/details',
    requireStepUp,
    rateLimit('accounts.details', RATE_LIMITS.details.limit, RATE_LIMITS.details.windowSec, byUser),
    async (req: Request, res: Response) => {
      const { id } = params(req, accountIdParams);
      res.json(await service.getAccountDetails(actorOf(req), id));
    },
  );

  r.get(
    '/:id/transactions',
    rateLimit('accounts.tx', RATE_LIMITS.search.limit, RATE_LIMITS.search.windowSec, byUser),
    async (req: Request, res: Response) => {
      const { id } = params(req, accountIdParams);
      const q = queryParams(req, transactionsQuery);
      res.json(await transactions.listAccountTransactions(actorOf(req), id, q));
    },
  );

  r.get('/:id/transactions/:txId', async (req: Request, res: Response) => {
    const { id, txId } = params(req, transactionParams);
    res.json(await transactions.getAccountTransaction(actorOf(req), id, txId));
  });

  r.get('/:id/statements', async (req: Request, res: Response) => {
    const { id } = params(req, accountIdParams);
    const q = queryParams(req, statementsQuery);
    res.json(await statements.listAccountStatements(actorOf(req), id, q));
  });

  return r;
}

/**
 * Build the `/api/statements` router.
 *
 * | Method | Path             | Guard                       |
 * |--------|------------------|-----------------------------|
 * | GET    | /:id             | auth (owner via account)    |
 * | GET    | /:id/download    | auth (owner), rate limited  |
 */
export function statementsRouter(): Router {
  const r = Router();
  r.use(requireAuth);

  r.get('/:id', async (req: Request, res: Response) => {
    const { id } = params(req, statementIdParams);
    res.json(await statements.getStatement(actorOf(req), id));
  });

  r.get(
    '/:id/download',
    rateLimit('statements.download', RATE_LIMITS.statementDownload.limit, RATE_LIMITS.statementDownload.windowSec, byUser),
    async (req: Request, res: Response) => {
      const { id } = params(req, statementIdParams);
      const { format } = queryParams(req, statementDownloadQuery);
      const file = await statements.downloadStatement(actorOf(req), id, format);
      res.status(200);
      res.setHeader('Content-Type', file.contentType);
      // Filename is built only from server-side values ([a-z0-9-.]), so no quoting issues arise.
      res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      res.setHeader('Content-Length', String(file.body.length));
      res.end(file.body);
    },
  );

  return r;
}
