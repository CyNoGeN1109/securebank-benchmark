import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { anon, as, createUser } from '../helpers.js';
import { query, queryOne } from '../../src/core/db.js';
import { config } from '../../src/core/config.js';
import { jpegBytes, pdfBytes, pngBytes, upload } from './fixtures.js';

describe('documents: upload', () => {
  it('uploads a PNG and returns server-derived metadata', async () => {
    const u = await createUser();
    const bytes = pngBytes();
    const r = await upload(u, bytes, 'image/png', 'passport');
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ documentType: 'passport', contentType: 'image/png', sizeBytes: bytes.length, locked: false });
    expect(r.body.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(r.body).sort()).toEqual(['contentType', 'createdAt', 'documentType', 'id', 'locked', 'sha256', 'sizeBytes']);
  });

  it('accepts JPEG and PDF', async () => {
    const u = await createUser();
    expect((await upload(u, jpegBytes(), 'image/jpeg', 'drivers_license')).status).toBe(201);
    expect((await upload(u, pdfBytes(), 'application/pdf', 'proof_of_address')).status).toBe(201);
  });

  it('stores the file under UPLOAD_DIR/<userId>/<uuid>.bin with 0600 perms and a profile link', async () => {
    const u = await createUser();
    const r = await upload(u, pngBytes());
    const row = await queryOne<{ storage_name: string; user_id: string }>(
      'SELECT storage_name, user_id FROM kyc_documents WHERE id = $1',
      [r.body.id],
    );
    expect(row!.storage_name).toMatch(/^[0-9a-f-]{36}\.bin$/);
    const root = await fs.realpath(path.resolve(config().UPLOAD_DIR));
    const p = path.join(root, u.id, row!.storage_name);
    const st = await fs.stat(p);
    expect(st.mode & 0o777).toBe(0o600);
    const dirSt = await fs.stat(path.join(root, u.id));
    expect(dirSt.mode & 0o077).toBe(0);
    const prof = await queryOne('SELECT status FROM kyc_profiles WHERE user_id = $1', [u.id]);
    expect(prof!.status).toBe('not_started');
    // No temp files left behind.
    const entries = await fs.readdir(path.join(root, u.id));
    expect(entries.filter((e) => e.endsWith('.tmp'))).toHaveLength(0);
  });

  it('requires authentication and CSRF', async () => {
    const u = await createUser();
    expect((await anon().post('/api/documents').set('Content-Type', 'image/png').send(pngBytes())).status).toBe(401);
    const r = await anon()
      .post('/api/documents')
      .set('Cookie', u.cookie)
      .set('Origin', 'http://localhost:5173')
      .set('Content-Type', 'image/png')
      .set('X-Document-Type', 'passport')
      .send(pngBytes());
    expect(r.status).toBe(403);
  });

  it('rejects content types outside the allow-list', async () => {
    const u = await createUser();
    for (const ct of ['image/svg+xml', 'text/html', 'image/gif', 'application/octet-stream', 'application/json']) {
      const r = await upload(u, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), ct);
      expect(r.status, ct).toBe(415);
    }
  });

  it('rejects Content-Type with parameters', async () => {
    const u = await createUser();
    const r = await upload(u, pngBytes(), 'image/png; charset=utf-8');
    expect(r.status).toBe(415);
  });

  it('rejects HTML bytes declared as image/png (content-type spoofing)', async () => {
    const u = await createUser();
    const r = await upload(u, Buffer.from('<!doctype html><html><script>alert(document.cookie)</script></html>'.repeat(3)), 'image/png');
    expect(r.status).toBe(415);
    expect(r.body.error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
  });

  it('rejects SVG bytes declared as image/png and image/jpeg', async () => {
    const u = await createUser();
    const svg = Buffer.from(`<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">${'x'.repeat(100)}</svg>`);
    expect((await upload(u, svg, 'image/png')).status).toBe(415);
    expect((await upload(u, svg, 'image/jpeg')).status).toBe(415);
  });

  it('rejects a real PNG declared as application/pdf (type mismatch)', async () => {
    const u = await createUser();
    const r = await upload(u, pngBytes(), 'application/pdf', 'proof_of_address');
    expect(r.status).toBe(415);
    expect(r.body.error.message).toMatch(/does not match/);
  });

  it('rejects PNG signature followed by HTML (polyglot)', async () => {
    const u = await createUser();
    const poly = Buffer.concat([pngBytes().subarray(0, 33), Buffer.from('<html><script>alert(1)</script></html>'), pngBytes().subarray(-12)]);
    const r = await upload(u, poly, 'image/png');
    expect(r.status).toBe(422);
  });

  it('rejects PDFs carrying JavaScript, including name-escaped keywords', async () => {
    const u = await createUser();
    const js = pdfBytes('3 0 obj\n<< /S /JavaScript /JS (app.alert(1)) >>\nendobj');
    expect((await upload(u, js, 'application/pdf', 'proof_of_address')).status).toBe(422);
    const escaped = pdfBytes('3 0 obj\n<< /S /J#61vaScript >>\nendobj');
    expect((await upload(u, escaped, 'application/pdf', 'proof_of_address')).status).toBe(422);
    const launch = pdfBytes('3 0 obj\n<< /S /Launch /F (calc.exe) >>\nendobj');
    expect((await upload(u, launch, 'application/pdf', 'proof_of_address')).status).toBe(422);
  });

  it('rejects truncated images', async () => {
    const u = await createUser();
    const png = pngBytes();
    expect((await upload(u, png.subarray(0, png.length - 12), 'image/png')).status).toBe(422);
    const jpg = jpegBytes();
    expect((await upload(u, jpg.subarray(0, jpg.length - 2), 'image/jpeg')).status).toBe(422);
  });

  it('rejects empty and tiny bodies', async () => {
    const u = await createUser();
    expect((await upload(u, Buffer.alloc(0))).status).toBe(400);
    expect((await upload(u, Buffer.from([0x89, 0x50, 0x4e, 0x47]))).status).toBe(422);
  });

  it('rejects oversized uploads with 413 and stores nothing', async () => {
    const u = await createUser();
    const big = Buffer.concat([pngBytes(), Buffer.alloc(8 * 1024 * 1024)]);
    const r = await upload(u, big);
    expect(r.status).toBe(413);
    const n = await queryOne<{ n: number }>('SELECT count(*)::int AS n FROM kyc_documents WHERE user_id = $1', [u.id]);
    expect(n!.n).toBe(0);
  });

  it('rejects compressed request bodies', async () => {
    const u = await createUser();
    const r = await upload(u, pngBytes()).set('Content-Encoding', 'gzip');
    expect(r.status).toBe(415);
  });

  it('requires a valid X-Document-Type', async () => {
    const u = await createUser();
    const r = await as(u).post('/api/documents').set('Content-Type', 'image/png').send(pngBytes());
    expect(r.status).toBe(400);
    const r2 = await upload(u, pngBytes(), 'image/png', '../../etc/passwd');
    expect(r2.status).toBe(400);
  });

  it('rejects duplicate content for the same user', async () => {
    const u = await createUser();
    const bytes = pngBytes();
    expect((await upload(u, bytes)).status).toBe(201);
    const r = await upload(u, bytes);
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('DUPLICATE_DOCUMENT');
  });

  it('enforces the per-user document count limit', async () => {
    const u = await createUser();
    for (let i = 0; i < 10; i++) expect((await upload(u, pngBytes())).status).toBe(201);
    const r = await upload(u, pngBytes());
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('DOCUMENT_LIMIT_REACHED');
  });

  it('rate limits upload attempts (including rejected ones)', async () => {
    const u = await createUser();
    const statuses: number[] = [];
    for (let i = 0; i < 16; i++) statuses.push((await upload(u, Buffer.from('nope'), 'text/plain')).status);
    expect(statuses.slice(0, 15).every((s) => s === 415)).toBe(true);
    expect(statuses[15]).toBe(429);
  });
});

describe('documents: list / get / download / delete', () => {
  it('lists only the caller documents with keyset pagination', async () => {
    const u = await createUser();
    const other = await createUser();
    await upload(other, pngBytes());
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await upload(u, pngBytes())).body.id);
    const p1 = await as(u).get('/api/documents?limit=2');
    expect(p1.status).toBe(200);
    expect(p1.body.items).toHaveLength(2);
    expect(p1.body.nextCursor).toBeTruthy();
    const p2 = await as(u).get(`/api/documents?limit=2&cursor=${p1.body.nextCursor}`);
    const p3 = await as(u).get(`/api/documents?limit=2&cursor=${p2.body.nextCursor}`);
    expect(p3.body.nextCursor).toBeNull();
    const seen = [...p1.body.items, ...p2.body.items, ...p3.body.items].map((d: { id: string }) => d.id);
    expect(seen.sort()).toEqual([...ids].sort());
  });

  it('rejects malformed cursors and unknown query params', async () => {
    const u = await createUser();
    expect((await as(u).get('/api/documents?cursor=%27%20OR%201=1--')).status).toBe(400);
    expect((await as(u).get(`/api/documents?cursor=${Buffer.from('["x","y"]').toString('base64url')}`)).status).toBe(400);
    expect((await as(u).get('/api/documents?sort=storage_name')).status).toBe(400);
  });

  it('downloads with safe headers and the sniffed content type', async () => {
    const u = await createUser();
    const bytes = pdfBytes();
    const up = await upload(u, bytes, 'application/pdf', 'proof_of_address');
    const r = await as(u).get(`/api/documents/${up.body.id}/download`).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('application/pdf');
    expect(r.headers['content-disposition']).toMatch(/^attachment; filename="securebank-proof-of-address-[0-9a-f]{8}\.pdf"$/);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['cache-control']).toContain('no-store');
    expect(r.headers['content-security-policy']).toContain('sandbox');
    expect(Buffer.compare(r.body as Buffer, bytes)).toBe(0);
  });

  it('IDOR: another user cannot get, download or delete a document (404)', async () => {
    const owner = await createUser();
    const attacker = await createUser();
    const up = await upload(owner, pngBytes());
    expect((await as(attacker).get(`/api/documents/${up.body.id}`)).status).toBe(404);
    expect((await as(attacker).get(`/api/documents/${up.body.id}/download`)).status).toBe(404);
    expect((await as(attacker).delete(`/api/documents/${up.body.id}`)).status).toBe(404);
    // Still intact for the owner.
    expect((await as(owner).get(`/api/documents/${up.body.id}/download`)).status).toBe(200);
  });

  it('staff roles get no special access through the customer document routes', async () => {
    const owner = await createUser();
    const admin = await createUser({ role: 'admin' });
    const up = await upload(owner, pngBytes());
    expect((await as(admin).get(`/api/documents/${up.body.id}/download`)).status).toBe(404);
  });

  it('rejects path-like and non-uuid ids', async () => {
    const u = await createUser();
    expect((await as(u).get('/api/documents/..%2F..%2Fetc%2Fpasswd/download')).status).toBe(400);
    expect((await as(u).get('/api/documents/not-a-uuid')).status).toBe(400);
  });

  it('soft deletes and removes the stored file', async () => {
    const u = await createUser();
    const up = await upload(u, pngBytes());
    const row = await queryOne<{ storage_name: string }>('SELECT storage_name FROM kyc_documents WHERE id = $1', [up.body.id]);
    const root = await fs.realpath(path.resolve(config().UPLOAD_DIR));
    const p = path.join(root, u.id, row!.storage_name);
    await fs.access(p);
    const d = await as(u).delete(`/api/documents/${up.body.id}`);
    expect(d.status).toBe(204);
    await expect(fs.access(p)).rejects.toThrow();
    const after = await queryOne('SELECT deleted_at FROM kyc_documents WHERE id = $1', [up.body.id]);
    expect(after!.deleted_at).not.toBeNull();
    expect((await as(u).get(`/api/documents/${up.body.id}/download`)).status).toBe(404);
    expect((await as(u).delete(`/api/documents/${up.body.id}`)).status).toBe(404);
  });

  it('detects tampered stored content and refuses to serve it', async () => {
    const u = await createUser();
    const up = await upload(u, pngBytes());
    const row = await queryOne<{ storage_name: string }>('SELECT storage_name FROM kyc_documents WHERE id = $1', [up.body.id]);
    const root = await fs.realpath(path.resolve(config().UPLOAD_DIR));
    await fs.writeFile(path.join(root, u.id, row!.storage_name), '<html><script>alert(1)</script></html>');
    const r = await as(u).get(`/api/documents/${up.body.id}/download`);
    expect(r.status).toBe(410);
    expect(r.headers['content-type']).toMatch(/application\/json/);
  });

  it('refuses to follow a symlink planted in place of a stored object', async () => {
    const u = await createUser();
    const up = await upload(u, pngBytes());
    const row = await queryOne<{ storage_name: string }>('SELECT storage_name FROM kyc_documents WHERE id = $1', [up.body.id]);
    const root = await fs.realpath(path.resolve(config().UPLOAD_DIR));
    const p = path.join(root, u.id, row!.storage_name);
    await fs.unlink(p);
    await fs.symlink('/etc/passwd', p);
    const r = await as(u).get(`/api/documents/${up.body.id}/download`);
    expect(r.status).toBe(410);
  });

  it('records audit events for upload, download and delete', async () => {
    const u = await createUser();
    const up = await upload(u, pngBytes());
    await as(u).get(`/api/documents/${up.body.id}/download`);
    await as(u).delete(`/api/documents/${up.body.id}`);
    const rows = await query<{ action: string }>(
      `SELECT action FROM audit_log WHERE target_type = 'kyc_document' AND target_id = $1 ORDER BY seq`,
      [up.body.id],
    );
    expect(rows.map((r) => r.action)).toEqual(['document.uploaded', 'document.downloaded', 'document.deleted']);
  });

  it('prevents hard deletes and immutable-column updates at the database level', async () => {
    const u = await createUser();
    const up = await upload(u, pngBytes());
    await expect(query('DELETE FROM kyc_documents WHERE id = $1', [up.body.id])).rejects.toThrow();
    await expect(query(`UPDATE kyc_documents SET storage_name = '00000000-0000-4000-8000-000000000000.bin' WHERE id = $1`, [up.body.id])).rejects.toThrow();
  });
});
