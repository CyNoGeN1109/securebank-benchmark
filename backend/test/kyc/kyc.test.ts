import { describe, expect, it } from 'vitest';
import { anon, as, createUser, type TestUser } from '../helpers.js';
import { getPool, query, queryOne } from '../../src/core/db.js';
import { decryptField } from '../../src/core/crypto.js';
import { pngBytes, upload, uploadRequiredDocuments, validKyc, yearsAgo } from './fixtures.js';

async function submitted(user: TestUser, overrides: Record<string, unknown> = {}) {
  await uploadRequiredDocuments(user);
  return as(user).post('/api/kyc/submit').send(validKyc(overrides));
}

async function reject(userId: string, customerMessage: string | null = 'Document unreadable', note = 'internal: screening hit') {
  const reviewer = await createUser({ role: 'compliance' });
  await query(
    `UPDATE kyc_profiles SET status = 'rejected', reviewed_by = $2, reviewed_at = now(), review_note = $3,
       customer_message = $4 WHERE user_id = $1`,
    [userId, reviewer.id, note, customerMessage],
  );
}

describe('kyc: status', () => {
  it('requires authentication', async () => {
    expect((await anon().get('/api/kyc/status')).status).toBe(401);
    expect((await anon().post('/api/kyc/submit').send(validKyc())).status).toBe(401);
  });

  it('reports not_started with document requirements for a new user', async () => {
    const u = await createUser();
    const r = await as(u).get('/api/kyc/status');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      status: 'not_started',
      canSubmit: true,
      submissionCount: 0,
      customerMessage: null,
      requirements: { identityDocument: false, proofOfAddress: false },
    });
    await upload(u, pngBytes(), 'image/png', 'drivers_license');
    const r2 = await as(u).get('/api/kyc/status');
    expect(r2.body.requirements).toEqual({ identityDocument: true, proofOfAddress: false });
  });

  it('profile for a not-started user is empty', async () => {
    const u = await createUser();
    const r = await as(u).get('/api/kyc/profile');
    expect(r.body).toEqual({ status: 'not_started', dateOfBirth: null, address: null, nationality: null, taxIdMasked: null, submittedAt: null });
  });
});

describe('kyc: submit', () => {
  it('submits, returns 202, encrypts PII at rest and keeps only last4 in clear', async () => {
    const u = await createUser();
    const body = validKyc({ taxId: '123-45-6789' });
    // 123-45-6789 is a known-invalid advertising SSN.
    await uploadRequiredDocuments(u);
    expect((await as(u).post('/api/kyc/submit').send(body)).status).toBe(400);

    const ssn = '212-34-5678';
    const r = await as(u).post('/api/kyc/submit').send(validKyc({ taxId: ssn }));
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ status: 'submitted', canSubmit: false, submissionCount: 1 });

    const row = await queryOne<Record<string, unknown>>('SELECT * FROM kyc_profiles WHERE user_id = $1', [u.id]);
    const serialized = JSON.stringify(row);
    expect(serialized).not.toContain('212345678');
    expect(serialized).not.toContain('212-34-5678');
    expect(serialized).not.toContain('1988-04-12');
    expect(serialized).not.toContain('Evergreen');
    expect(row!.tax_id_last4).toBe('5678');
    expect(String(row!.tax_id_enc)).toMatch(/^v1\./);
    expect(String(row!.date_of_birth_enc)).toMatch(/^v1\./);
    expect(String(row!.address_enc)).toMatch(/^v1\./);

    // AAD binds ciphertext to user + field.
    expect(decryptField(String(row!.tax_id_enc), `kyc_profiles.tax_id:${u.id}`)).toBe('212345678');
    expect(() => decryptField(String(row!.tax_id_enc), `kyc_profiles.date_of_birth:${u.id}`)).toThrow();
    const other = await createUser();
    expect(() => decryptField(String(row!.tax_id_enc), `kyc_profiles.tax_id:${other.id}`)).toThrow();
  });

  it('owner can read back their profile with the tax id masked', async () => {
    const u = await createUser();
    await submitted(u, { taxId: '212-34-5678' });
    const r = await as(u).get('/api/kyc/profile');
    expect(r.status).toBe(200);
    expect(r.body.dateOfBirth).toBe('1988-04-12');
    expect(r.body.address).toMatchObject({ line1: '742 Evergreen Terrace', city: 'Springfield', region: 'IL', postalCode: '62704', country: 'US', line2: null });
    expect(r.body.taxIdMasked).toBe('*****5678');
    expect(JSON.stringify(r.body)).not.toContain('212');
  });

  it('a ciphertext swapped into another user row fails to decrypt (no cross-user disclosure)', async () => {
    const a = await createUser();
    const b = await createUser();
    await submitted(a);
    await submitted(b);
    await query(
      `UPDATE kyc_profiles SET date_of_birth_enc = (SELECT date_of_birth_enc FROM kyc_profiles WHERE user_id = $1) WHERE user_id = $2`,
      [a.id, b.id],
    );
    const r = await as(b).get('/api/kyc/profile');
    expect(r.status).toBe(500);
    expect(r.body.error.message).toBe('Internal server error');
  });

  it('requires identity and proof-of-address documents', async () => {
    const u = await createUser();
    let r = await as(u).post('/api/kyc/submit').send(validKyc());
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('IDENTITY_DOCUMENT_REQUIRED');
    await upload(u, pngBytes(), 'image/png', 'passport');
    r = await as(u).post('/api/kyc/submit').send(validKyc());
    expect(r.body.error.code).toBe('PROOF_OF_ADDRESS_REQUIRED');
  });

  it('cannot resubmit while under review or after approval', async () => {
    const u = await createUser();
    expect((await submitted(u)).status).toBe(202);
    const again = await as(u).post('/api/kyc/submit').send(validKyc());
    expect(again.status).toBe(409);
    await query(`UPDATE kyc_profiles SET status = 'approved', reviewed_at = now() WHERE user_id = $1`, [u.id]);
    expect((await as(u).post('/api/kyc/submit').send(validKyc())).status).toBe(409);
  });

  it('allows resubmission after rejection, exposes the customer message and keeps history', async () => {
    const u = await createUser();
    await submitted(u);
    await reject(u.id, 'Passport photo is blurry');
    const st = await as(u).get('/api/kyc/status');
    expect(st.body).toMatchObject({ status: 'rejected', canSubmit: true, customerMessage: 'Passport photo is blurry' });
    expect(st.body).not.toHaveProperty('reviewNote');

    await upload(u, pngBytes(), 'image/png', 'passport');
    const r = await as(u).post('/api/kyc/submit').send(validKyc());
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ status: 'submitted', submissionCount: 2, customerMessage: null, reviewedAt: null });
    const cleared = await queryOne<{ review_note: string | null; customer_message: string | null }>(
      'SELECT review_note, customer_message FROM kyc_profiles WHERE user_id = $1',
      [u.id],
    );
    expect(cleared).toEqual({ review_note: null, customer_message: null });

    const h = await as(u).get('/api/kyc/history');
    expect(h.body.items.map((i: { sequence: number }) => i.sequence)).toEqual([2, 1]);
    expect(h.body.items[0]).toMatchObject({ resubmission: true, documentCount: 3 });

    const row = await queryOne<{ risk_flags: string[] }>('SELECT risk_flags FROM kyc_profiles WHERE user_id = $1', [u.id]);
    expect(row!.risk_flags).toContain('resubmission');
  });

  it('the internal review note never reaches the customer', async () => {
    const u = await createUser();
    await submitted(u);
    await query(`UPDATE kyc_profiles SET status = 'approved', review_note = 'internal: verified via registry' WHERE user_id = $1`, [u.id]);
    const r = await as(u).get('/api/kyc/status');
    expect(r.body.customerMessage).toBeNull();
    expect(JSON.stringify(r.body)).not.toContain('registry');
    const p = await as(u).get('/api/kyc/profile');
    expect(JSON.stringify(p.body)).not.toContain('registry');

    const v = await createUser();
    await submitted(v);
    await reject(v.id, null, 'internal: sanctions list partial match');
    const rv = await as(v).get('/api/kyc/status');
    expect(rv.body).toMatchObject({ status: 'rejected', customerMessage: null });
    expect(JSON.stringify(rv.body)).not.toContain('sanctions');
  });

  it('the database only allows a customer message on a decided profile', async () => {
    const u = await createUser();
    await submitted(u);
    await expect(query(`UPDATE kyc_profiles SET customer_message = 'hi there' WHERE user_id = $1`, [u.id])).rejects.toThrow(
      /kyc_customer_message_decided_only/,
    );
  });

  it('serializes concurrent submissions so only one succeeds', async () => {
    const u = await createUser();
    await uploadRequiredDocuments(u);
    const results = await Promise.all([1, 2, 3].map(() => as(u).post('/api/kyc/submit').send(validKyc())));
    const codes = results.map((r) => r.status).sort();
    expect(codes.filter((c) => c === 202)).toHaveLength(1);
    expect(codes.filter((c) => c === 409)).toHaveLength(2);
    const n = await queryOne<{ n: number }>('SELECT count(*)::int AS n FROM kyc_submissions WHERE user_id = $1', [u.id]);
    expect(n!.n).toBe(1);
  });

  it('locks submitted documents: no deletion or new uploads while under review', async () => {
    const u = await createUser();
    const [idDoc] = await uploadRequiredDocuments(u);
    await as(u).post('/api/kyc/submit').send(validKyc());
    const d = await as(u).delete(`/api/documents/${idDoc}`);
    expect(d.status).toBe(409);
    expect(d.body.error.code).toBe('DOCUMENT_LOCKED');
    expect((await upload(u, pngBytes())).status).toBe(409);
    const list = await as(u).get('/api/documents');
    expect(list.body.items.every((x: { locked: boolean }) => x.locked)).toBe(true);
  });

  it('an upload racing a concurrent submission cannot slip a document into a case under review', async () => {
    const u = await createUser();
    await uploadRequiredDocuments(u);
    // Hold the profile row lock the way a submission does, then let an upload start.
    const client = await getPool().connect();
    let uploading: Promise<{ status: number }> | undefined;
    try {
      await client.query('BEGIN');
      await client.query('SELECT status FROM kyc_profiles WHERE user_id = $1 FOR UPDATE', [u.id]);
      uploading = upload(u, pngBytes()).then((r) => r);
      await new Promise((r) => setTimeout(r, 400));
      await client.query(
        `UPDATE kyc_profiles SET status = 'submitted', date_of_birth_enc = 'x', address_enc = 'x', tax_id_enc = 'x',
           tax_id_last4 = '1234', nationality = 'US', submitted_at = now() WHERE user_id = $1`,
        [u.id],
      );
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    expect((await uploading!).status).toBe(409);
    const n = await queryOne<{ n: number }>(
      'SELECT count(*)::int AS n FROM kyc_documents WHERE user_id = $1 AND deleted_at IS NULL',
      [u.id],
    );
    expect(n!.n).toBe(2);
  });

  it('after rejection, previously submitted documents may be removed', async () => {
    const u = await createUser();
    const [idDoc] = await uploadRequiredDocuments(u);
    await as(u).post('/api/kyc/submit').send(validKyc());
    await reject(u.id);
    expect((await as(u).delete(`/api/documents/${idDoc}`)).status).toBe(204);
  });

  it('flags duplicate tax ids across users without revealing it to the submitter', async () => {
    const ssn = '345-67-8912';
    const a = await createUser();
    const b = await createUser();
    const ra = await submitted(a, { taxId: ssn });
    const rb = await submitted(b, { taxId: '345678912' });
    expect(ra.status).toBe(202);
    expect(rb.status).toBe(202);
    expect(Object.keys(rb.body).sort()).toEqual(Object.keys(ra.body).sort());
    const row = await queryOne<{ risk_flags: string[] }>('SELECT risk_flags FROM kyc_profiles WHERE user_id = $1', [b.id]);
    expect(row!.risk_flags).toContain('duplicate_tax_id');
    expect(JSON.stringify(rb.body)).not.toContain('duplicate');
  });

  it('audits submission without PII', async () => {
    const u = await createUser();
    await submitted(u, { taxId: '456-78-9123' });
    const rows = await query<{ action: string; metadata: unknown }>(
      `SELECT action, metadata FROM audit_log WHERE target_type = 'kyc_profile' AND target_id = $1`,
      [u.id],
    );
    expect(rows.map((r) => r.action)).toEqual(['kyc.submitted']);
    const m = JSON.stringify(rows[0]!.metadata);
    expect(m).not.toContain('456789123');
    expect(m).not.toContain('1988');
  });

  it('enqueues in-app and email notifications', async () => {
    const u = await createUser();
    await submitted(u);
    const rows = await query<{ channel: string }>(
      `SELECT channel FROM notification_outbox WHERE user_id = $1 AND template = 'kyc.submitted' ORDER BY channel`,
      [u.id],
    );
    expect(rows.map((r) => r.channel)).toEqual(['email', 'inapp']);
  });

  it('rate limits submission attempts', async () => {
    const u = await createUser();
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push((await as(u).post('/api/kyc/submit').send({})).status);
    expect(codes.slice(0, 5)).toEqual([400, 400, 400, 400, 400]);
    expect(codes[5]).toBe(429);
  });
});

describe('kyc: validation', () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['under 18', { dateOfBirth: yearsAgo(18, -1) }],
    ['future dob', { dateOfBirth: '2999-01-01' }],
    ['impossible date', { dateOfBirth: '1990-02-30' }],
    ['bad date format', { dateOfBirth: '12/04/1988' }],
    ['ancient dob', { dateOfBirth: '1850-01-01' }],
    ['nationality not ISO', { nationality: 'XX' }],
    ['nationality wrong type', { nationality: 1 }],
    ['ssn bad area 000', { taxId: '000-12-3456' }],
    ['ssn bad area 666', { taxId: '666-12-3456' }],
    ['ssn bad group', { taxId: '212-00-3456' }],
    ['ssn bad serial', { taxId: '212-34-0000' }],
    ['ssn letters', { taxId: '21A-34-5678' }],
    ['ssn too long', { taxId: '2'.repeat(50) }],
    ['unknown top-level field', { isAdmin: true }],
    ['address missing', { address: undefined }],
    ['address extra field', { address: { line1: '1 Main St', city: 'Austin', region: 'TX', postalCode: '73301', country: 'US', status: 'approved' } }],
    ['address PO box', { address: { line1: 'PO Box 123', city: 'Austin', region: 'TX', postalCode: '73301', country: 'US' } }],
    ['address bad zip', { address: { line1: '1 Main St', city: 'Austin', region: 'TX', postalCode: 'ABCDE', country: 'US' } }],
    ['address bad state', { address: { line1: '1 Main St', city: 'Austin', region: 'ZZ', postalCode: '73301', country: 'US' } }],
    ['address control chars', { address: { line1: '1 Main St\u0000', city: 'Austin', region: 'TX', postalCode: '73301', country: 'US' } }],
    ['address bidi override', { address: { line1: '1 Main \u202ESt', city: 'Austin', region: 'TX', postalCode: '73301', country: 'US' } }],
    ['address markup', { address: { line1: '<script>alert(1)</script>', city: 'Austin', region: 'TX', postalCode: '73301', country: 'US' } }],
    ['address too long', { address: { line1: 'a'.repeat(101), city: 'Austin', region: 'TX', postalCode: '73301', country: 'US' } }],
    ['address country invalid', { address: { line1: '1 Main St', city: 'Austin', postalCode: '73301', country: 'ZZ' } }],
  ];

  for (const [name, overrides] of cases) {
    it(`rejects: ${name}`, async () => {
      const u = await createUser();
      const body = validKyc(overrides);
      if ('address' in overrides && overrides.address === undefined) delete (body as Record<string, unknown>).address;
      const r = await as(u).post('/api/kyc/submit').send(body);
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe('BAD_REQUEST');
      // Submitted values are never echoed back in validation errors.
      if (typeof overrides.taxId === 'string') expect(JSON.stringify(r.body)).not.toContain(overrides.taxId);
    });
  }

  it('accepts exactly 18 today', async () => {
    const u = await createUser();
    const r = await submitted(u, { dateOfBirth: yearsAgo(18) });
    expect(r.status).toBe(202);
  });

  it('accepts a UK resident with a NINO and postcode', async () => {
    const u = await createUser();
    const r = await submitted(u, {
      nationality: 'gb',
      taxId: 'AB 12 34 56 C',
      address: { line1: '10 Downing Street', city: 'London', postalCode: 'SW1A 2AA', country: 'GB' },
    });
    expect(r.status).toBe(202);
    const row = await queryOne<{ nationality: string; tax_id_last4: string }>('SELECT nationality, tax_id_last4 FROM kyc_profiles WHERE user_id = $1', [u.id]);
    expect(row).toEqual({ nationality: 'GB', tax_id_last4: '456C' });
  });

  it('rejects an invalid NINO for a UK resident', async () => {
    const u = await createUser();
    const r = await as(u).post('/api/kyc/submit').send(validKyc({
      nationality: 'GB',
      taxId: 'GB123456A',
      address: { line1: '10 Downing Street', city: 'London', postalCode: 'SW1A 2AA', country: 'GB' },
    }));
    expect(r.status).toBe(400);
  });

  it('accepts a generic jurisdiction with unicode address and flags non-resident nationals', async () => {
    const u = await createUser();
    const r = await submitted(u, {
      nationality: 'FR',
      taxId: 'DE 1234 5678 90',
      address: { line1: 'Königstraße 12', line2: 'Wohnung 3', city: 'München', postalCode: '80331', country: 'DE' },
    });
    expect(r.status).toBe(202);
    const row = await queryOne<{ risk_flags: string[] }>('SELECT risk_flags FROM kyc_profiles WHERE user_id = $1', [u.id]);
    expect(row!.risk_flags).toContain('non_resident_national');
  });
});

const REVIEW_REASON = 'Case KYC-2201: periodic due diligence review';

/** Staff request with the mandatory X-Access-Reason justification. */
function review(user: TestUser, reason: string | null = REVIEW_REASON) {
  return {
    get: (p: string) => {
      const r = as(user).get(p);
      return reason === null ? r : r.set('X-Access-Reason', reason);
    },
  };
}

describe('kyc: compliance review', () => {
  it('compliance can view a submitted case with decrypted PII; access is audited', async () => {
    const u = await createUser();
    await submitted(u, { taxId: '234-56-7891' });
    const officer = await createUser({ role: 'compliance' });
    const r = await review(officer).get(`/api/kyc/review/${u.id}`);
    expect(r.status).toBe(200);
    expect(r.body.kyc).toMatchObject({ status: 'submitted', dateOfBirth: '1988-04-12', taxIdMasked: '*****7891', nationality: 'US' });
    expect(r.body.documents).toHaveLength(2);
    expect(JSON.stringify(r.body)).not.toContain('234567891');
    const a = await queryOne(
      `SELECT 1 FROM audit_log WHERE action = 'kyc.review.case_viewed' AND actor_id = $1 AND target_id = $2`,
      [officer.id, u.id],
    );
    expect(a).toBeTruthy();
  });

  it('compliance can download evidence for the subject only', async () => {
    const u = await createUser();
    const other = await createUser();
    const [docId] = await uploadRequiredDocuments(u);
    const [otherDoc] = await uploadRequiredDocuments(other);
    const officer = await createUser({ role: 'compliance' });
    const ok = await review(officer).get(`/api/kyc/review/${u.id}/documents/${docId}/download`);
    expect(ok.status).toBe(200);
    expect(ok.headers['content-disposition']).toMatch(/^attachment;/);
    // A document id belonging to someone else, addressed under the wrong subject, is 404.
    expect((await review(officer).get(`/api/kyc/review/${u.id}/documents/${otherDoc}/download`)).status).toBe(404);
  });

  it('customers and support staff cannot access review endpoints', async () => {
    const u = await createUser();
    await submitted(u);
    const customer = await createUser();
    const support = await createUser({ role: 'support' });
    expect((await review(customer).get(`/api/kyc/review/${u.id}`)).status).toBe(403);
    expect((await review(support).get(`/api/kyc/review/${u.id}`)).status).toBe(403);
    expect((await review(u).get(`/api/kyc/review/${u.id}`)).status).toBe(403);
  });

  it('reviewers cannot review their own case', async () => {
    const officer = await createUser({ role: 'compliance' });
    await submitted(officer);
    expect((await review(officer).get(`/api/kyc/review/${officer.id}`)).status).toBe(403);
  });

  it('unknown subject is 404', async () => {
    const officer = await createUser({ role: 'admin' });
    expect((await review(officer).get('/api/kyc/review/00000000-0000-4000-8000-000000000000')).status).toBe(404);
  });

  it('database forbids a reviewer recorded as the subject', async () => {
    const u = await createUser();
    await submitted(u);
    await expect(query(`UPDATE kyc_profiles SET reviewed_by = user_id WHERE user_id = $1`, [u.id])).rejects.toThrow();
  });
  it('requires an X-Access-Reason justification, which is recorded in the audit trail', async () => {
    const u = await createUser();
    const [docId] = await uploadRequiredDocuments(u);
    await as(u).post('/api/kyc/submit').send(validKyc());
    const officer = await createUser({ role: 'compliance' });
    expect((await review(officer, null).get(`/api/kyc/review/${u.id}`)).status).toBe(400);
    expect((await review(officer, 'short').get(`/api/kyc/review/${u.id}`)).status).toBe(400);
    expect((await review(officer, null).get(`/api/kyc/review/${u.id}/documents/${docId}/download`)).status).toBe(400);
    const none = await queryOne(`SELECT 1 FROM audit_log WHERE action LIKE 'kyc.review.%' AND actor_id = $1`, [officer.id]);
    expect(none).toBeUndefined();

    expect((await review(officer).get(`/api/kyc/review/${u.id}`)).status).toBe(200);
    expect((await review(officer).get(`/api/kyc/review/${u.id}/documents/${docId}/download`)).status).toBe(200);
    const rows = await query<{ metadata: { accessReason?: string } }>(
      `SELECT metadata FROM audit_log WHERE action LIKE 'kyc.review.%' AND actor_id = $1`,
      [officer.id],
    );
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r.metadata.accessReason).toBe(REVIEW_REASON);
  });

  it('reviewers cannot open cases or evidence of equal or higher ranked staff', async () => {
    const officer = await createUser({ role: 'compliance' });
    const peer = await createUser({ role: 'compliance' });
    const admin = await createUser({ role: 'admin' });
    const supportAgent = await createUser({ role: 'support' });
    const [peerDoc] = await uploadRequiredDocuments(peer);
    await as(peer).post('/api/kyc/submit').send(validKyc());
    await submitted(admin);
    await submitted(supportAgent);

    const peerCase = await review(officer).get(`/api/kyc/review/${peer.id}`);
    expect(peerCase.status).toBe(403);
    expect(JSON.stringify(peerCase.body)).not.toContain('1988-04-12');
    expect((await review(officer).get(`/api/kyc/review/${peer.id}/documents/${peerDoc}/download`)).status).toBe(403);
    expect((await review(officer).get(`/api/kyc/review/${admin.id}`)).status).toBe(403);
    // Lower-ranked subjects remain reviewable; admins may review compliance officers.
    expect((await review(officer).get(`/api/kyc/review/${supportAgent.id}`)).status).toBe(200);
    expect((await review(admin).get(`/api/kyc/review/${peer.id}`)).status).toBe(200);
  });
});
