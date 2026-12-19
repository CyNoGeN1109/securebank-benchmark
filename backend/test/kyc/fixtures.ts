import crypto from 'node:crypto';
import { as, type TestUser } from '../helpers.js';

/** Minimal structurally valid PNG (signature, IHDR, random IDAT payload, IEND). Unique per call. */
export function pngBytes(extra = 64): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(640, 0);
  ihdr.writeUInt32BE(480, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const iend = Buffer.concat([Buffer.alloc(4), Buffer.from('IEND', 'latin1'), Buffer.from([0xae, 0x42, 0x60, 0x82])]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', safeRandom(extra)),
    iend,
  ]);
}

/** Minimal JPEG: SOI, APP0/JFIF, random scan data, EOI. */
export function jpegBytes(extra = 128): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, safeRandom(extra), Buffer.from([0xff, 0xd9])]);
}

/** Minimal PDF with a unique comment and a proper trailer. */
export function pdfBytes(body = ''): Buffer {
  return Buffer.from(
    `%PDF-1.4\n%${crypto.randomBytes(16).toString('hex')}\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n` +
      `2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n${body}\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`,
    'latin1',
  );
}

/** Random bytes without '<' so random data can never accidentally look like markup. */
function safeRandom(n: number): Buffer {
  const b = crypto.randomBytes(n);
  for (let i = 0; i < b.length; i++) if (b[i] === 0x3c || b[i] === 0xff) b[i] = 0x41;
  return b;
}

export function upload(user: TestUser, bytes: Buffer, contentType = 'image/png', documentType = 'passport') {
  return as(user).post('/api/documents').set('Content-Type', contentType).set('X-Document-Type', documentType).send(bytes);
}

/** Upload the identity + proof-of-address pair required for submission. */
export async function uploadRequiredDocuments(user: TestUser): Promise<string[]> {
  const a = await upload(user, pngBytes(), 'image/png', 'passport');
  const b = await upload(user, pdfBytes(), 'application/pdf', 'proof_of_address');
  if (a.status !== 201 || b.status !== 201) throw new Error(`fixture upload failed: ${a.status} ${b.status}`);
  return [a.body.id as string, b.body.id as string];
}

/** An ISO date `years` years (and `days` days) before today (UTC). */
export function yearsAgo(years: number, days = 0): string {
  const now = new Date();
  const d = new Date(Date.UTC(now.getUTCFullYear() - years, now.getUTCMonth(), now.getUTCDate() - days));
  return d.toISOString().slice(0, 10);
}

/** A US SSN that passes validation and is unique enough per test run. */
export function randomSsn(): string {
  const area = 100 + crypto.randomInt(500); // 100..599 (never 000/666/9xx)
  const group = 10 + crypto.randomInt(89);
  const serial = 1000 + crypto.randomInt(8999);
  return `${area}-${group}-${serial}`;
}

export function validKyc(overrides: Record<string, unknown> = {}) {
  return {
    dateOfBirth: '1988-04-12',
    nationality: 'US',
    taxId: randomSsn(),
    address: {
      line1: '742 Evergreen Terrace',
      city: 'Springfield',
      region: 'IL',
      postalCode: '62704',
      country: 'US',
    },
    ...overrides,
  };
}
