/**
 * Magic-byte content sniffing and structural validation for uploaded identity documents.
 *
 * The declared Content-Type is never trusted on its own: the bytes must positively identify
 * as one of the allowed formats AND agree with the declaration. Beyond the signature we run
 * cheap structural checks that defeat the common polyglot tricks (HTML/SVG/script payloads
 * prefixed with a fake signature, PDFs carrying active content, including inside compressed
 * object streams).
 */
import zlib from 'node:zlib';

export const ALLOWED_MIME_TYPES = ['image/png', 'image/jpeg', 'application/pdf'] as const;
export type AllowedMime = (typeof ALLOWED_MIME_TYPES)[number];

export function isAllowedMime(v: string): v is AllowedMime {
  return (ALLOWED_MIME_TYPES as readonly string[]).includes(v);
}

export const EXTENSION_FOR: Record<AllowedMime, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'application/pdf': 'pdf',
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PDF_SIGNATURE = Buffer.from('%PDF-', 'latin1');

/** Identify the format purely from leading bytes. Returns null for anything unrecognized. */
export function detectMime(buf: Buffer): AllowedMime | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 5 && buf.subarray(0, 5).equals(PDF_SIGNATURE)) return 'application/pdf';
  return null;
}

export type StructureProblem =
  | 'png_missing_ihdr'
  | 'png_bad_dimensions'
  | 'png_missing_iend'
  | 'jpeg_bad_marker'
  | 'jpeg_missing_eoi'
  | 'pdf_bad_version'
  | 'pdf_missing_eof'
  | 'pdf_active_content'
  | 'embedded_markup';

/** Maximum image dimension we accept (decompression-bomb guard for downstream viewers). */
const MAX_DIMENSION = 12_000;

function validatePng(buf: Buffer): StructureProblem | null {
  // Signature(8) + length(4) + "IHDR"(4) + width(4) + height(4) ...
  if (buf.length < 33 || buf.readUInt32BE(8) !== 13 || buf.toString('latin1', 12, 16) !== 'IHDR') return 'png_missing_ihdr';
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width === 0 || height === 0 || width > MAX_DIMENSION || height > MAX_DIMENSION) return 'png_bad_dimensions';
  // IEND chunk: length 0, type IEND, fixed CRC AE 42 60 82. Allow nothing after it.
  const tail = buf.subarray(buf.length - 12);
  if (tail.readUInt32BE(0) !== 0 || tail.toString('latin1', 4, 8) !== 'IEND') return 'png_missing_iend';
  return null;
}

function validateJpeg(buf: Buffer): StructureProblem | null {
  // Fourth byte must be a valid marker (APPn, DQT, SOF, COM, ...), not arbitrary data.
  const marker = buf[3];
  if (marker === undefined || marker < 0xc0 || marker === 0xff) return 'jpeg_bad_marker';
  // EOI marker must terminate the image; tolerate a few bytes of padding some encoders add.
  const tail = buf.subarray(Math.max(0, buf.length - 32));
  let eoi = false;
  for (let i = tail.length - 2; i >= 0; i--) {
    if (tail[i] === 0xff && tail[i + 1] === 0xd9) {
      eoi = tail.subarray(i + 2).every((b) => b === 0x00 || b === 0x0a || b === 0x0d || b === 0x20);
      break;
    }
  }
  return eoi ? null : 'jpeg_missing_eoi';
}

/** Expand PDF name escapes (#xx) so "/J#61vaScript" cannot slip past the keyword scan. */
function decodePdfNameEscapes(text: string): string {
  return text.replace(/#([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** Keys that make a PDF execute code, launch programs, or smuggle files. */
const PDF_ACTIVE_CONTENT = /\/(JavaScript|Launch|EmbeddedFiles?|RichMedia|XFA|AA|OpenAction|SubmitForm|ImportData|GoToR|GoToE)\b/;

/** Upper bound on bytes inflated while scanning object streams (decompression-bomb guard). */
const MAX_INFLATED_TOTAL = 32 * 1024 * 1024;
// Any `stream` token (lenient like real readers); a decoy token only ever makes the scan fail closed.
const STREAM_KEYWORD = /(?<![A-Za-z])stream(?![A-Za-z])[ \t\f\0]*(?:\r\n|\r|\n)?/g;

/**
 * PDF 1.5+ can store dictionaries inside compressed object streams (/Type /ObjStm), where a
 * plain byte scan cannot see keys such as /OpenAction or /JavaScript. Every stream whose
 * preceding text (everything since the end of the previous stream, so a crafted string cannot
 * hide the /ObjStm key from the check) declares an object stream is inflated (FlateDecode only,
 * complete deflate data required, total output bounded) and scanned with the same rules.
 * Anything that cannot be decoded is rejected: content we cannot inspect is not accepted.
 */
function objectStreamsProblem(buf: Buffer, text: string): StructureProblem | null {
  let budget = MAX_INFLATED_TOTAL;
  let cursor = 0;
  STREAM_KEYWORD.lastIndex = 0;
  for (let m = STREAM_KEYWORD.exec(text); m !== null; m = STREAM_KEYWORD.exec(text)) {
    const dict = decodePdfNameEscapes(text.slice(cursor, m.index));
    const isObjStm = /\/ObjStm\b/.test(dict);
    const dataStart = m.index + m[0].length;
    const dataEnd = text.indexOf('endstream', dataStart);
    if (dataEnd < 0) return isObjStm ? 'pdf_active_content' : null;
    cursor = dataEnd + 'endstream'.length;
    STREAM_KEYWORD.lastIndex = cursor;
    // Every byte is either in a "dictionary" window or in a skipped data region. An object stream
    // marker inside a skipped region means our view of the file is out of step with a reader's.
    if (/\/ObjStm\b/.test(decodePdfNameEscapes(text.slice(dataStart, dataEnd)))) return 'pdf_active_content';
    if (!isObjStm) continue;
    const filters = dict.match(/\/[A-Za-z0-9]+Decode\b/g) ?? [];
    if (filters.some((f) => f !== '/FlateDecode')) return 'pdf_active_content';
    let decoded: Buffer;
    try {
      const raw = buf.subarray(dataStart, dataEnd);
      decoded = filters.length === 0 ? raw : zlib.inflateSync(raw, { maxOutputLength: Math.max(1, budget) });
    } catch {
      return 'pdf_active_content';
    }
    budget -= decoded.length;
    if (budget <= 0) return 'pdf_active_content';
    if (PDF_ACTIVE_CONTENT.test(decodePdfNameEscapes(decoded.toString('latin1')))) return 'pdf_active_content';
  }
  return null;
}

function validatePdf(buf: Buffer): StructureProblem | null {
  if (!/^%PDF-[12]\.\d/.test(buf.toString('latin1', 0, 8))) return 'pdf_bad_version';
  const tail = buf.toString('latin1', Math.max(0, buf.length - 1024));
  if (!tail.includes('%%EOF')) return 'pdf_missing_eof';
  const raw = buf.toString('latin1');
  const body = decodePdfNameEscapes(raw);
  if (PDF_ACTIVE_CONTENT.test(body)) return 'pdf_active_content';
  if (/\/ObjStm\b/.test(body)) return objectStreamsProblem(buf, raw);
  return null;
}

/**
 * Markup that browsers or viewers might interpret if the file were ever rendered inline.
 * Images are binary; legitimate ones essentially never contain these sequences near the start.
 */
const MARKUP_RE = /<(?:!doctype|html|head|body|script|svg|iframe|object|embed|meta|xml|\?xml)|javascript:/i;

function containsMarkup(buf: Buffer): boolean {
  const head = buf.toString('latin1', 0, Math.min(buf.length, 4096));
  return MARKUP_RE.test(head);
}

/** Structural validation for a buffer already identified as `mime`. */
export function validateStructure(buf: Buffer, mime: AllowedMime): StructureProblem | null {
  if (containsMarkup(buf)) return 'embedded_markup';
  switch (mime) {
    case 'image/png':
      return validatePng(buf);
    case 'image/jpeg':
      return validateJpeg(buf);
    case 'application/pdf':
      return validatePdf(buf);
  }
}

export type SniffResult =
  | { ok: true; mime: AllowedMime }
  | { ok: false; reason: 'unrecognized' | 'mismatch' | StructureProblem };

/** Full check: recognized format, matches declaration, structurally sound. */
export function sniff(buf: Buffer, declared: AllowedMime): SniffResult {
  const detected = detectMime(buf);
  if (!detected) return { ok: false, reason: 'unrecognized' };
  if (detected !== declared) return { ok: false, reason: 'mismatch' };
  const problem = validateStructure(buf, detected);
  if (problem) return { ok: false, reason: problem };
  return { ok: true, mime: detected };
}
