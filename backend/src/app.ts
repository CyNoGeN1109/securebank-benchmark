import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { pinoHttp } from 'pino-http';
import { config } from './core/config.js';
import { AppError, forbidden, notFound } from './core/errors.js';
import { logger } from './core/logger.js';
import { csrfProtect, loadSession } from './core/auth.js';
import { moduleDefs } from './modules/index.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function createApp() {
  const app = express();
  const cfg = config();

  app.disable('x-powered-by');
  app.set('trust proxy', cfg.TRUST_PROXY_HOPS);
  app.set('query parser', 'simple'); // no nested objects/arrays from query strings

  app.use(
    pinoHttp({
      logger,
      customProps: (req) => ({ userId: (req as Request).auth?.userId }),
      serializers: { req: (r) => ({ method: r.method, url: r.url?.split('?')[0] }) },
    }),
  );
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          'default-src': ["'none'"],
          'frame-ancestors': ["'none'"],
          'base-uri': ["'none'"],
          'form-action': ["'none'"],
        },
      },
      strictTransportSecurity: { maxAge: 63072000, includeSubDomains: true, preload: true },
      referrerPolicy: { policy: 'no-referrer' },
      crossOriginResourcePolicy: { policy: 'same-origin' },
    }),
  );
  app.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    next();
  });

  // Webhooks need the raw body for signature verification; they are mounted with their own parser.
  app.use('/api/webhooks', express.raw({ type: 'application/json', limit: '256kb' }));
  app.use(express.json({ limit: '100kb', strict: true, type: 'application/json' }));
  app.use(cookieParser());

  // Origin check for state-changing requests coming from browsers.
  app.use((req, _res, next) => {
    if (SAFE_METHODS.has(req.method) || req.path.startsWith('/api/webhooks')) return next();
    const origin = req.get('origin');
    if (origin && origin !== cfg.PUBLIC_ORIGIN) return next(forbidden('Cross-origin request rejected'));
    next();
  });

  app.use(loadSession);
  app.use(csrfProtect);

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  for (const m of moduleDefs) for (const mount of m.mounts) app.use(mount.basePath, mount.router);

  app.use((_req, _res, next) => next(notFound()));

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
      return;
    }
    const e = err as { type?: string; status?: number };
    if (e?.type === 'entity.parse.failed' || e?.type === 'entity.too.large') {
      res.status(e.status ?? 400).json({ error: { code: 'BAD_REQUEST', message: 'Malformed request body' } });
      return;
    }
    req.log?.error({ err }, 'unhandled error');
    res.status(500).json({ error: { code: 'INTERNAL', message: 'Internal server error' } });
  });

  return app;
}
