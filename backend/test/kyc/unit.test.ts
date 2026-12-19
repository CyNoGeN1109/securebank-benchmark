import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { ageInYears, checkDateOfBirth, isValidPostalCode, parseCalendarDate, parseTaxId } from '../../src/modules/kyc/kyc/validators.js';
import { detectMime, sniff } from '../../src/modules/kyc/documents/sniff.js';
import { DocumentStorage, resolveInside, StoragePathError } from '../../src/modules/kyc/documents/storage.js';
import { parseDeclaredType } from '../../src/modules/kyc/documents/upload.js';
import { nextStatus, staffEventFor } from '../../src/modules/kyc/support/stateMachine.js';
import { render, sanitizeInboxPayload } from '../../src/modules/kyc/notifications/templates.js';
import { decodeTimeCursor, encodeTimeCursor } from '../../src/modules/kyc/shared/cursor.js';
import { generateReference } from '../../src/modules/kyc/support/service.js';
import { jpegBytes, pdfBytes, pngBytes } from './fixtures.js';

describe('validators', () => {
  it('parses only real calendar dates', () => {
    expect(parseCalendarDate('2024-02-29')).toEqual({ year: 2024, month: 2, day: 29 });
    expect(parseCalendarDate('2023-02-29')).toBeNull();
    expect(parseCalendarDate('2023-13-01')).toBeNull();
    expect(parseCalendarDate('2023-1-01')).toBeNull();
  });

  it('computes age on calendar boundaries', () => {
    expect(ageInYears({ year: 2000, month: 6, day: 15 }, { year: 2018, month: 6, day: 14 })).toBe(17);
    expect(ageInYears({ year: 2000, month: 6, day: 15 }, { year: 2018, month: 6, day: 15 })).toBe(18);
    const now = new Date(Date.UTC(2026, 0, 10));
    expect(checkDateOfBirth('2008-01-10', 18, 125, now)).toBeNull();
    expect(checkDateOfBirth('2008-01-11', 18, 125, now)).toBe('too_young');
    expect(checkDateOfBirth('2027-01-01', 18, 125, now)).toBe('future');
  });

  it('validates US tax ids', () => {
    expect(parseTaxId('212-34-5678', 'US', 'US')).toMatchObject({ scheme: 'US_SSN', value: '212345678', last4: '5678' });
    expect(parseTaxId('912-70-1234', 'US', 'US')).toMatchObject({ scheme: 'US_ITIN' });
    expect(parseTaxId('912-40-1234', 'US', 'US')).toBeNull();
    expect(parseTaxId('078-05-1120', 'US', 'US')).toBeNull();
    expect(parseTaxId('111-11-1111', 'US', 'US')).toBeNull();
    expect(parseTaxId('212 34 5678', 'US', 'US')).toBeNull();
  });

  it('validates GB and generic tax ids', () => {
    expect(parseTaxId('AB123456C', 'GB', 'GB')?.scheme).toBe('GB_NINO');
    expect(parseTaxId('1234567890', 'GB', 'GB')?.scheme).toBe('GB_UTR');
    expect(parseTaxId('BG123456C', 'GB', 'GB')).toBeNull();
    expect(parseTaxId('ABCDEFG', 'FR', 'FR')).toBeNull();
    expect(parseTaxId('11111111', 'FR', 'FR')).toBeNull();
    expect(parseTaxId('FR-1234-5678', 'FR', 'FR')?.value).toBe('FR12345678');
  });

  it('validates postal codes per country', () => {
    expect(isValidPostalCode('94105-1234', 'US')).toBe(true);
    expect(isValidPostalCode('9410', 'US')).toBe(false);
    expect(isValidPostalCode('EC1A 1BB', 'GB')).toBe(true);
    expect(isValidPostalCode('K1A 0B1', 'CA')).toBe(true);
    expect(isValidPostalCode('10115', 'DE')).toBe(true);
    expect(isValidPostalCode('<x>', 'DE')).toBe(false);
  });
});

describe('sniff', () => {
  it('detects formats by magic bytes', () => {
    expect(detectMime(pngBytes())).toBe('image/png');
    expect(detectMime(jpegBytes())).toBe('image/jpeg');
    expect(detectMime(pdfBytes())).toBe('application/pdf');
    expect(detectMime(Buffer.from('GIF89a........'))).toBeNull();
    expect(detectMime(Buffer.from('<svg/>'))).toBeNull();
  });

  it('requires agreement and structure', () => {
    expect(sniff(pngBytes(), 'image/png')).toEqual({ ok: true, mime: 'image/png' });
    expect(sniff(pngBytes(), 'image/jpeg')).toEqual({ ok: false, reason: 'mismatch' });
    expect(sniff(Buffer.from('%PDF-1.7\n<</OpenAction 1 0 R>>\n%%EOF'), 'application/pdf')).toEqual({ ok: false, reason: 'pdf_active_content' });
    expect(sniff(Buffer.from('%PDF-1.7\nno trailer'), 'application/pdf')).toEqual({ ok: false, reason: 'pdf_missing_eof' });
    const huge = pngBytes();
    huge.writeUInt32BE(100_000, 16);
    expect(sniff(huge, 'image/png')).toEqual({ ok: false, reason: 'png_bad_dimensions' });
  });

  it('scans compressed object streams for active content', () => {
    const objStm = (objects: string, dictExtra = '', compress = true) => {
      const payload = Buffer.from(`10 0 ${objects}`, 'latin1');
      const data = compress ? zlib.deflateSync(payload) : payload;
      return Buffer.concat([
        Buffer.from(
          `%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n` +
            `5 0 obj\n<< /Type /ObjStm /N 1 /First 5 ${compress ? '/Filter /FlateDecode ' : ''}${dictExtra}/Length ${data.length} >>\nstream\n`,
          'latin1',
        ),
        data,
        Buffer.from('\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1'),
      ]);
    };
    const benign = objStm('<< /Type /Pages /Kids [] /Count 0 >>');
    expect(sniff(benign, 'application/pdf')).toEqual({ ok: true, mime: 'application/pdf' });
    expect(sniff(objStm('<< /Type /Pages /Kids [] /Count 0 >>', '', false), 'application/pdf')).toEqual({ ok: true, mime: 'application/pdf' });
    const evil = '<< /Type /Catalog /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >>';
    expect(sniff(objStm(evil), 'application/pdf')).toEqual({ ok: false, reason: 'pdf_active_content' });
    expect(sniff(objStm('<< /S /J#61vaScript >>'), 'application/pdf')).toEqual({ ok: false, reason: 'pdf_active_content' });
    expect(sniff(objStm(evil, '', false), 'application/pdf')).toEqual({ ok: false, reason: 'pdf_active_content' });
    // Name-escaped marker, decoy strings that try to desynchronise the scan, unknown filters and
    // truncated deflate data are all rejected rather than skipped.
    expect(sniff(Buffer.from(objStm(evil).toString('latin1').replace('/ObjStm', '/Obj#53tm'), 'latin1'), 'application/pdf'))
      .toEqual({ ok: false, reason: 'pdf_active_content' });
    expect(sniff(objStm(evil, '/Foo ( obj endobj endstream stream ) '), 'application/pdf')).toEqual({ ok: false, reason: 'pdf_active_content' });
    expect(sniff(objStm(evil, '/DecodeParms << /Filter /ASCIIHexDecode >> '), 'application/pdf')).toEqual({ ok: false, reason: 'pdf_active_content' });
    const truncated = objStm(evil);
    const cut = truncated.indexOf('endstream');
    const broken = Buffer.concat([truncated.subarray(0, cut - 8), truncated.subarray(cut)]);
    expect(sniff(broken, 'application/pdf')).toEqual({ ok: false, reason: 'pdf_active_content' });
  });

  it('parses declared content types strictly', () => {
    expect(parseDeclaredType('IMAGE/PNG')).toBe('image/png');
    expect(parseDeclaredType('image/png; x=y')).toBeNull();
    expect(parseDeclaredType('image/png,text/html')).toBeNull();
    expect(parseDeclaredType(undefined)).toBeNull();
  });
});

describe('storage', () => {
  it('resolveInside refuses traversal and the root itself', () => {
    const root = '/srv/uploads';
    expect(resolveInside(root, 'a', 'b.bin')).toBe('/srv/uploads/a/b.bin');
    expect(() => resolveInside(root, '..', 'etc', 'passwd')).toThrow(StoragePathError);
    expect(() => resolveInside(root, '/etc/passwd')).toThrow(StoragePathError);
    expect(() => resolveInside(root, '.')).toThrow(StoragePathError);
    expect(() => resolveInside(root, 'a/../../x')).toThrow(StoragePathError);
  });

  it('rejects non-uuid owners and storage names', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kyc-store-'));
    const s = new DocumentStorage(dir);
    await expect(s.put('../../etc', Buffer.from('x'))).rejects.toThrow(StoragePathError);
    await expect(s.read('00000000-0000-4000-8000-000000000000', '../../etc/passwd')).rejects.toThrow(StoragePathError);
    const id = '11111111-1111-4111-8111-111111111111';
    const name = await s.put(id, Buffer.from('hello'));
    expect((await s.read(id, name)).toString()).toBe('hello');
    await s.remove(id, name);
    await s.remove(id, name);
  });

  it('refuses a symlinked owner directory', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kyc-store-'));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'kyc-outside-'));
    const id = '22222222-2222-4222-8222-222222222222';
    await fs.symlink(outside, path.join(dir, id));
    const s = new DocumentStorage(dir);
    await expect(s.put(id, Buffer.from('x'))).rejects.toThrow(StoragePathError);
    expect(await fs.readdir(outside)).toHaveLength(0);
  });
});

describe('support state machine', () => {
  it('allows only defined transitions', () => {
    expect(nextStatus('open', 'customer_message')).toBe('awaiting_support');
    expect(nextStatus('awaiting_customer', 'customer_message')).toBe('awaiting_support');
    expect(nextStatus('awaiting_support', 'staff_reply')).toBe('awaiting_customer');
    expect(nextStatus('closed', 'customer_message')).toBeNull();
    expect(nextStatus('closed', 'staff_reply')).toBeNull();
    expect(nextStatus('closed', 'internal_note')).toBe('closed');
    expect(nextStatus('closed', 'customer_close')).toBeNull();
    expect(staffEventFor('open', 'awaiting_support')).toBeNull();
    expect(staffEventFor('open', 'closed')).toBe('staff_reopen');
  });

  it('generates references in the expected alphabet', () => {
    for (let i = 0; i < 50; i++) expect(generateReference()).toMatch(/^SB-[A-HJ-NP-Z2-9]{8}$/);
  });
});

describe('templates and cursors', () => {
  it('sanitizes payloads', () => {
    expect(sanitizeInboxPayload(null)).toEqual({});
    expect(sanitizeInboxPayload([1, 2])).toEqual({});
    expect(sanitizeInboxPayload({ ok: 'x', resetToken: 'y', 'bad key': 1, n: Infinity })).toEqual({ ok: 'x' });
  });

  it('renders known templates with scalar interpolation only', () => {
    const r = render('support.reply', { reference: 'SB-AAAA2222\r\nBcc: x@evil' }, 'email');
    expect(r.subject).not.toMatch(/[\r\n]/);
    expect(r.known).toBe(true);
    expect(render('x', {}, 'sms').text.startsWith('SecureBank: ')).toBe(true);
  });

  it('round-trips cursors and rejects garbage', () => {
    const c = encodeTimeCursor('2026-01-01T00:00:00.123456Z', '11111111-1111-4111-8111-111111111111');
    expect(decodeTimeCursor(c)).toEqual({ ts: '2026-01-01T00:00:00.123456Z', id: '11111111-1111-4111-8111-111111111111' });
    expect(() => decodeTimeCursor('!!')).toThrow();
    expect(() => decodeTimeCursor(Buffer.from('{"a":1}').toString('base64url'))).toThrow();
    expect(decodeTimeCursor(undefined)).toBeUndefined();
  });
});
