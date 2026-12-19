/**
 * Client-side content sniffing for KYC uploads. The browser-reported File.type is derived
 * from the extension and is not trusted: we read the magic bytes and only send the
 * Content-Type that matches the actual content. The server repeats this check.
 */
import type { DocumentMime } from '../api/types';

/** Server cap (modules/kyc/shared/limits.ts documents.maxBytes). */
export const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

export function sniffMime(header: Uint8Array): DocumentMime | null {
  const b = header;
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) {
    return 'image/png';
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 5 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d) return 'application/pdf';
  return null;
}

export async function readHeader(file: Blob, n = 16): Promise<Uint8Array> {
  const buf = await file.slice(0, n).arrayBuffer();
  return new Uint8Array(buf);
}

export type FileCheck = { ok: true; mime: DocumentMime } | { ok: false; error: string };

export async function checkUpload(file: File): Promise<FileCheck> {
  if (file.size === 0) return { ok: false, error: 'The file is empty.' };
  if (file.size > MAX_UPLOAD_BYTES) return { ok: false, error: 'Files must be 10 MB or smaller.' };
  const mime = sniffMime(await readHeader(file));
  if (!mime) return { ok: false, error: 'Only PNG, JPEG and PDF files are accepted.' };
  return { ok: true, mime };
}
