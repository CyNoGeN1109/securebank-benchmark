import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { AppError, badRequest } from '../../../core/errors.js';
import { LIMITS } from '../shared/limits.js';
import { isAllowedMime, type AllowedMime } from './sniff.js';

/**
 * Body handling for raw document uploads (`POST /api/documents`).
 *
 * The global JSON parser ignores non-JSON bodies, so this route installs its own raw parser
 * with a strict byte limit, no transparent decompression (a gzip bomb would otherwise be
 * inflated before the limit applies), and a Content-Type allow-list that is enforced BEFORE
 * a single body byte is buffered.
 */

export const unsupportedMediaType = (message = 'Unsupported media type') =>
  new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', message);
export const payloadTooLarge = () =>
  new AppError(413, 'PAYLOAD_TOO_LARGE', `Document exceeds the ${LIMITS.documents.maxBytes / (1024 * 1024)} MB limit`);

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Declared, allow-listed upload media type (set by uploadPreflight). */
      declaredUploadType?: AllowedMime;
    }
  }
}

/**
 * Parse the Content-Type header strictly: a bare `type/subtype`, case-insensitive, with no
 * parameters. Parameters are rejected rather than ignored so that the stored type is exactly
 * what was declared and sniffed.
 */
export function parseDeclaredType(header: string | undefined): AllowedMime | null {
  if (!header || header.length > 100) return null;
  const v = header.trim().toLowerCase();
  if (v.includes(';') || v.includes(',')) return null;
  return isAllowedMime(v) ? v : null;
}

/** Cheap checks that run before buffering: media type, encoding and declared length. */
export function uploadPreflight(req: Request, _res: Response, next: NextFunction): void {
  const declared = parseDeclaredType(req.get('content-type'));
  if (!declared) {
    next(unsupportedMediaType('Content-Type must be one of image/png, image/jpeg, application/pdf'));
    return;
  }
  const encoding = req.get('content-encoding');
  if (encoding !== undefined && encoding.trim().toLowerCase() !== 'identity') {
    next(unsupportedMediaType('Content-Encoding is not supported for uploads'));
    return;
  }
  const lengthHeader = req.get('content-length');
  if (lengthHeader !== undefined) {
    if (!/^\d{1,12}$/.test(lengthHeader)) {
      next(badRequest('Invalid Content-Length'));
      return;
    }
    if (Number(lengthHeader) > LIMITS.documents.maxBytes) {
      next(payloadTooLarge());
      return;
    }
  }
  req.declaredUploadType = declared;
  next();
}

const rawParser = express.raw({
  type: () => true, // type already allow-listed by uploadPreflight
  limit: LIMITS.documents.maxBytes,
  inflate: false,
});

/** Raw parser with body-parser errors translated into stable API errors. */
export function rawDocumentBody(req: Request, res: Response, next: NextFunction): void {
  rawParser(req, res, (err?: unknown) => {
    if (!err) {
      next();
      return;
    }
    const e = err as { type?: string };
    if (e.type === 'entity.too.large') next(payloadTooLarge());
    else if (e.type === 'encoding.unsupported') next(unsupportedMediaType('Content-Encoding is not supported for uploads'));
    else next(badRequest('Malformed upload body'));
  });
}

/** The uploaded bytes, or a 400 when the body is absent/empty. */
export function uploadedBytes(req: Request): Buffer {
  const b: unknown = req.body;
  if (!Buffer.isBuffer(b) || b.length === 0) throw badRequest('Upload body is empty');
  return b;
}

export const uploadBodyPipeline: RequestHandler[] = [uploadPreflight, rawDocumentBody];
