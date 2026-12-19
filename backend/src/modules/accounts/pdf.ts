/**
 * Dependency-free PDF 1.4 writer for text-only documents, plus the statement layout built on it.
 *
 * Why hand-rolled: statement rendering runs on customer data and must not pull a large
 * third-party PDF/HTML rendering stack (with its own parser, font and script attack surface)
 * into the API process. The subset used here is tiny and fully under our control:
 *
 * - Only the 14 standard fonts (Helvetica, Helvetica-Bold) with WinAnsiEncoding; no embedded
 *   fonts, images, annotations, links, forms, JavaScript, OpenAction or launch actions.
 * - All text is reduced to printable ASCII before it is written into a string literal, and
 *   `\`, `(` and `)` are escaped, so untrusted text can never terminate a string, inject
 *   operators into the content stream or forge PDF objects.
 * - Content streams are uncompressed and lengths are computed from the encoded bytes; the xref
 *   table is generated from real byte offsets.
 *
 * @module accounts/pdf
 */
import { formatMinor } from '../../core/money.js';
import type { StatementModel } from './types.js';

/** US Letter in PDF points (1/72 inch). */
export const PAGE_WIDTH = 612;
export const PAGE_HEIGHT = 792;

/** Fonts available to the layout. Keys are resource names in the page dictionary. */
export type FontKey = 'F1' | 'F2';
const FONTS: Readonly<Record<FontKey, string>> = Object.freeze({ F1: 'Helvetica', F2: 'Helvetica-Bold' });

/** One positioned run of text. */
export interface TextRun {
  x: number;
  y: number;
  size: number;
  font: FontKey;
  text: string;
}

/** One horizontal rule. */
export interface Rule {
  x1: number;
  x2: number;
  y: number;
  width: number;
}

/** A page of positioned content. */
export interface PdfPage {
  runs: TextRun[];
  rules: Rule[];
}

/** Document metadata written to the Info dictionary. */
export interface PdfInfo {
  title: string;
  creationDate: Date;
}

/**
 * Reduce arbitrary text to printable ASCII. Common typographic characters are transliterated;
 * anything else (including all control characters) becomes `?`.
 */
export function toPdfSafeAscii(input: string): string {
  const translit: Record<string, string> = {
    '\u2018': "'", '\u2019': "'", '\u201c': '"', '\u201d': '"', '\u2013': '-', '\u2014': '-',
    '\u2026': '...', '\u00a0': ' ', '\u20ac': 'EUR', '\u00a3': 'GBP',
  };
  let out = '';
  for (const ch of input.normalize('NFKD')) {
    const code = ch.codePointAt(0)!;
    if (code >= 0x20 && code <= 0x7e) out += ch;
    else if (code >= 0x300 && code <= 0x36f) continue; // combining marks left over from NFKD
    else if (translit[ch] !== undefined) out += translit[ch];
    else out += '?';
  }
  return out;
}

/** Escape a printable-ASCII string for use inside a PDF literal string `( ... )`. */
export function escapePdfString(ascii: string): string {
  return ascii.replace(/[\\()]/g, (c) => `\\${c}`);
}

/** Format a number for a content stream (max 2 decimals, no exponent). */
function num(n: number): string {
  if (!Number.isFinite(n)) throw new RangeError('Non-finite coordinate');
  return (Math.round(n * 100) / 100).toString();
}

/** PDF date string `D:YYYYMMDDHHmmSSZ`. */
function pdfDate(d: Date): string {
  const iso = d.toISOString();
  return `D:${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
}

/** Build the content stream for one page. */
function contentStream(page: PdfPage): string {
  const ops: string[] = [];
  for (const r of page.rules) {
    ops.push(`${num(r.width)} w ${num(r.x1)} ${num(r.y)} m ${num(r.x2)} ${num(r.y)} l S`);
  }
  for (const run of page.runs) {
    const text = escapePdfString(toPdfSafeAscii(run.text));
    ops.push(`BT /${run.font} ${num(run.size)} Tf ${num(run.x)} ${num(run.y)} Td (${text}) Tj ET`);
  }
  return ops.join('\n');
}

/**
 * Serialize pages into a complete PDF 1.4 file.
 *
 * Object layout: 1 Catalog, 2 Pages, 3 Info, 4..(3+F) fonts, then a (Page, Contents) pair per page.
 */
export function buildPdf(pages: readonly PdfPage[], info: PdfInfo): Buffer {
  if (pages.length === 0) throw new Error('PDF must have at least one page');
  const fontKeys = Object.keys(FONTS) as FontKey[];
  const firstFontObj = 4;
  const firstPageObj = firstFontObj + fontKeys.length;
  const pageObjNums = pages.map((_, i) => firstPageObj + i * 2);
  const totalObjects = firstPageObj + pages.length * 2 - 1;

  const objects: string[] = new Array(totalObjects + 1);
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objects[3] =
    `<< /Title (${escapePdfString(toPdfSafeAscii(info.title))}) /Producer (SecureBank Statements) ` +
    `/CreationDate (${pdfDate(info.creationDate)}) >>`;
  const fontRefs: string[] = [];
  fontKeys.forEach((k, i) => {
    const objNum = firstFontObj + i;
    objects[objNum] = `<< /Type /Font /Subtype /Type1 /BaseFont /${FONTS[k]} /Encoding /WinAnsiEncoding >>`;
    fontRefs.push(`/${k} ${objNum} 0 R`);
  });
  pages.forEach((page, i) => {
    const pageObj = pageObjNums[i]!;
    const contentObj = pageObj + 1;
    objects[pageObj] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] ` +
      `/Resources << /Font << ${fontRefs.join(' ')} >> >> /Contents ${contentObj} 0 R >>`;
    const stream = contentStream(page);
    objects[contentObj] = `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`;
  });

  // Header with a binary comment line so transfer tools treat the file as binary.
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let offset = chunks[0]!.length;
  const offsets: number[] = [0];
  for (let i = 1; i <= totalObjects; i++) {
    offsets[i] = offset;
    const buf = Buffer.from(`${i} 0 obj\n${objects[i]}\nendobj\n`, 'latin1');
    chunks.push(buf);
    offset += buf.length;
  }
  const xrefStart = offset;
  let xref = `xref\n0 ${totalObjects + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= totalObjects; i++) xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  xref += `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(chunks);
}

// ---------------------------------------------------------------------------------------------
// Statement layout
// ---------------------------------------------------------------------------------------------

const MARGIN_X = 48;
const TOP_Y = PAGE_HEIGHT - 56;
const BOTTOM_Y = 64;
const ROW_HEIGHT = 13;
const BODY_SIZE = 8.5;

/** Table columns: x position and maximum characters. */
const COLUMNS = {
  date: { x: MARGIN_X, max: 10 },
  description: { x: MARGIN_X + 62, max: 52 },
  kind: { x: MARGIN_X + 300, max: 18 },
  amount: { x: MARGIN_X + 400, max: 16 },
  balance: { x: MARGIN_X + 470, max: 16 },
} as const;

/** Truncate to `max` visible characters with an ellipsis. */
function clip(s: string, max: number): string {
  const a = toPdfSafeAscii(s);
  return a.length <= max ? a : `${a.slice(0, Math.max(0, max - 3))}...`;
}

/**
 * Approximate right alignment for Helvetica digits (all digits are 0.556 em wide; we treat the
 * whole string as digits, which is exact for our numeric columns).
 */
function rightAlignX(rightEdge: number, text: string, size: number): number {
  return rightEdge - text.length * size * 0.556;
}

/** Lay out a statement model into pages. */
export function layoutStatement(model: StatementModel): PdfPage[] {
  const pages: PdfPage[] = [];
  let page: PdfPage = { runs: [], rules: [] };
  let y = TOP_Y;

  const text = (x: number, size: number, font: FontKey, t: string) => page.runs.push({ x, y, size, font, text: t });
  const money = (minor: bigint) => `${formatMinor(minor)}`;

  const header = (first: boolean) => {
    y = TOP_Y;
    text(MARGIN_X, 16, 'F2', 'SecureBank');
    text(MARGIN_X + 300, 10, 'F1', `Account statement - ${model.periodLabel}`);
    y -= 22;
    page.rules.push({ x1: MARGIN_X, x2: PAGE_WIDTH - MARGIN_X, y: y + 8, width: 0.8 });
    if (first) {
      const meta: Array<[string, string]> = [
        ['Account holder', clip(model.accountHolderName, 60)],
        ['Account', `${model.accountType === 'savings' ? 'Savings' : 'Checking'} ${model.accountNumberMasked}`],
        ['Currency', model.currency],
        ['Period', `${model.periodStart} to ${model.periodEndInclusive}`],
        ['Opening balance', money(model.openingBalanceMinor)],
        ['Total credits', money(model.totalCreditsMinor)],
        ['Total debits', money(model.totalDebitsMinor)],
        ['Closing balance', money(model.closingBalanceMinor)],
      ];
      for (const [k, v] of meta) {
        text(MARGIN_X, 9.5, 'F2', k);
        text(MARGIN_X + 110, 9.5, 'F1', v);
        y -= 14;
      }
      y -= 8;
    }
    text(COLUMNS.date.x, 9, 'F2', 'Date');
    text(COLUMNS.description.x, 9, 'F2', 'Description');
    text(COLUMNS.kind.x, 9, 'F2', 'Type');
    text(COLUMNS.amount.x, 9, 'F2', 'Amount');
    text(COLUMNS.balance.x, 9, 'F2', 'Balance');
    y -= 4;
    page.rules.push({ x1: MARGIN_X, x2: PAGE_WIDTH - MARGIN_X, y, width: 0.5 });
    y -= ROW_HEIGHT;
  };

  const newPage = () => {
    pages.push(page);
    page = { runs: [], rules: [] };
    header(false);
  };

  header(true);
  if (model.lines.length === 0) {
    text(COLUMNS.description.x, BODY_SIZE, 'F1', 'No transactions in this period.');
    y -= ROW_HEIGHT;
  }
  for (const line of model.lines) {
    if (y < BOTTOM_Y) newPage();
    const amount = money(line.amountMinor);
    const balance = money(line.balanceAfterMinor);
    text(COLUMNS.date.x, BODY_SIZE, 'F1', line.postedAt.slice(0, 10));
    text(COLUMNS.description.x, BODY_SIZE, 'F1', clip(line.description, COLUMNS.description.max));
    text(COLUMNS.kind.x, BODY_SIZE, 'F1', clip(line.kind.replace(/_/g, ' '), COLUMNS.kind.max));
    page.runs.push({ x: rightAlignX(COLUMNS.amount.x + 60, amount, BODY_SIZE), y, size: BODY_SIZE, font: 'F1', text: amount });
    page.runs.push({ x: rightAlignX(COLUMNS.balance.x + 66, balance, BODY_SIZE), y, size: BODY_SIZE, font: 'F1', text: balance });
    y -= ROW_HEIGHT;
  }
  if (y < BOTTOM_Y + 2 * ROW_HEIGHT) newPage();
  page.rules.push({ x1: MARGIN_X, x2: PAGE_WIDTH - MARGIN_X, y: y + ROW_HEIGHT - 4, width: 0.5 });
  text(COLUMNS.description.x, 9, 'F2', 'Closing balance');
  const closing = money(model.closingBalanceMinor);
  page.runs.push({ x: rightAlignX(COLUMNS.balance.x + 66, closing, 9), y, size: 9, font: 'F2', text: closing });
  pages.push(page);

  // Footer with page numbers on every page.
  pages.forEach((p, i) => {
    p.runs.push({
      x: MARGIN_X,
      y: 36,
      size: 7.5,
      font: 'F1',
      text: `Statement ${model.statementId} - generated ${model.generatedAt.slice(0, 10)} - page ${i + 1} of ${pages.length}`,
    });
  });
  return pages;
}

/** Render a statement model to a PDF file. */
export function renderStatementPdf(model: StatementModel): Buffer {
  return buildPdf(layoutStatement(model), {
    title: `SecureBank statement ${model.accountNumberMasked} ${model.periodLabel}`,
    creationDate: new Date(model.generatedAt),
  });
}
