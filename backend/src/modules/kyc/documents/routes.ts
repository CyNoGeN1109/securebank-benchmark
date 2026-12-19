import { Router, type Response } from 'express';
import { authOf, requireAuth } from '../../../core/auth.js';
import { badRequest } from '../../../core/errors.js';
import { params, queryParams } from '../../../core/validate.js';
import { actorOf, userRateLimit } from '../shared/actor.js';
import { LIMITS } from '../shared/limits.js';
import { documentIdParamsSchema, documentTypeHeaderSchema, listDocumentsQuerySchema } from './schemas.js';
import * as service from './service.js';
import { uploadBodyPipeline, uploadedBytes } from './upload.js';

/**
 * Write a stored document as a download. Content-Type comes from the server-side sniffed type,
 * the filename is generated, and the response is locked down so a browser can never render it
 * in the API origin (attachment + nosniff + sandbox CSP + no caching).
 */
export function sendDocument(res: Response, doc: service.DocumentContent): void {
  res.status(200);
  res.setHeader('Content-Type', doc.contentType);
  res.setHeader('Content-Length', String(doc.bytes.length));
  res.setHeader('Content-Disposition', `attachment; filename="${doc.filename}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-Download-Options', 'noopen');
  res.setHeader('Digest', `sha-256=${Buffer.from(doc.sha256, 'hex').toString('base64')}`);
  res.end(doc.bytes);
}

/**
 * Customer document endpoints, mounted at /api/documents.
 *
 *   POST   /                 raw-body upload (Content-Type + X-Document-Type headers)
 *   GET    /                 list own documents (keyset pagination)
 *   GET    /:id              metadata of one own document
 *   GET    /:id/download     download own document
 *   DELETE /:id              soft delete + remove bytes
 */
export function documentsRouter(): Router {
  const r = Router();

  r.post(
    '/',
    requireAuth,
    // Rate limit before buffering so rejected attempts also consume budget.
    userRateLimit('kyc.documents.upload', LIMITS.documents.uploadRateLimit, LIMITS.documents.uploadRateWindowSec),
    ...uploadBodyPipeline,
    async (req, res) => {
      const typeParsed = documentTypeHeaderSchema.safeParse(req.get('x-document-type'));
      if (!typeParsed.success) throw badRequest('X-Document-Type must be one of passport, drivers_license, proof_of_address');
      const declared = req.declaredUploadType;
      if (!declared) throw badRequest('Missing upload content type');
      const bytes = uploadedBytes(req);
      const doc = await service.upload(actorOf(req), typeParsed.data, declared, bytes);
      res.status(201).json(doc);
    },
  );

  r.get('/', requireAuth, async (req, res) => {
    const q = queryParams(req, listDocumentsQuerySchema);
    res.json(await service.list(authOf(req).userId, q));
  });

  r.get('/:id', requireAuth, async (req, res) => {
    const { id } = params(req, documentIdParamsSchema);
    res.json(await service.get(authOf(req).userId, id));
  });

  r.get(
    '/:id/download',
    requireAuth,
    userRateLimit('kyc.documents.download', LIMITS.documents.downloadRateLimit, LIMITS.documents.downloadRateWindowSec),
    async (req, res) => {
      const { id } = params(req, documentIdParamsSchema);
      sendDocument(res, await service.download(actorOf(req), id));
    },
  );

  r.delete('/:id', requireAuth, async (req, res) => {
    const { id } = params(req, documentIdParamsSchema);
    await service.remove(actorOf(req), id);
    res.status(204).end();
  });

  return r;
}
