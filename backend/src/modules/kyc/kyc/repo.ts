import { query, queryOne, type Queryable } from '../../../core/db.js';

/**
 * Data access for kyc_profiles / kyc_submissions. All functions are owner-keyed: there is no
 * lookup that takes anything other than the subject user's id, which always comes from the
 * authenticated session (customer routes) or a role-gated, audited review route.
 */
export type KycStatus = 'not_started' | 'submitted' | 'approved' | 'rejected';

export interface KycProfileRow {
  user_id: string;
  status: KycStatus;
  date_of_birth_enc: string | null;
  address_enc: string | null;
  tax_id_enc: string | null;
  tax_id_last4: string | null;
  nationality: string | null;
  residence_country: string | null;
  risk_flags: string[];
  submission_count: number;
  submitted_at: Date | null;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  /** INTERNAL reviewer note; never returned on a customer path. */
  review_note: string | null;
  /** Decision text intended for the customer (the only one shown to them). */
  customer_message: string | null;
  created_at: Date;
  updated_at: Date;
}

const PROFILE_COLUMNS = `user_id, status, date_of_birth_enc, address_enc, tax_id_enc, tax_id_last4, nationality,
  residence_country, risk_flags, submission_count, submitted_at, reviewed_by, reviewed_at, review_note,
  customer_message, created_at, updated_at`;

/** Create the profile row lazily; a no-op if it already exists. */
export async function ensureProfile(client: Queryable, userId: string): Promise<void> {
  await query('INSERT INTO kyc_profiles (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [userId], client);
}

export async function findProfile(userId: string, client?: Queryable): Promise<KycProfileRow | undefined> {
  return queryOne<KycProfileRow>(`SELECT ${PROFILE_COLUMNS} FROM kyc_profiles WHERE user_id = $1`, [userId], client);
}

/** Row-lock the profile for a state transition. */
export async function lockProfile(client: Queryable, userId: string): Promise<KycProfileRow | undefined> {
  return queryOne<KycProfileRow>(
    `SELECT ${PROFILE_COLUMNS} FROM kyc_profiles WHERE user_id = $1 FOR UPDATE`,
    [userId],
    client,
  );
}

export interface SubmissionWrite {
  userId: string;
  dateOfBirthEnc: string;
  addressEnc: string;
  taxIdEnc: string;
  taxIdLast4: string;
  taxIdFingerprint: string;
  nationality: string;
  residenceCountry: string;
  riskFlags: string[];
  keyVersion: number;
}

/**
 * Persist a submission. The status precondition is repeated in the WHERE clause so that a
 * concurrent transition (e.g. a reviewer approving) can never be overwritten even if a caller
 * forgot to lock first.
 */
export async function writeSubmission(client: Queryable, w: SubmissionWrite): Promise<KycProfileRow | undefined> {
  return queryOne<KycProfileRow>(
    `UPDATE kyc_profiles SET
       status = 'submitted',
       date_of_birth_enc = $2, address_enc = $3, tax_id_enc = $4, tax_id_last4 = $5,
       tax_id_fingerprint = $6, nationality = $7, residence_country = $8, risk_flags = $9::text[],
       pii_key_version = $10, submission_count = submission_count + 1, submitted_at = now(),
       reviewed_by = NULL, reviewed_at = NULL, review_note = NULL, customer_message = NULL, updated_at = now()
     WHERE user_id = $1 AND status IN ('not_started', 'rejected')
     RETURNING ${PROFILE_COLUMNS}`,
    [w.userId, w.dateOfBirthEnc, w.addressEnc, w.taxIdEnc, w.taxIdLast4, w.taxIdFingerprint, w.nationality,
      w.residenceCountry, w.riskFlags, w.keyVersion],
    client,
  );
}

export async function insertSubmissionHistory(
  client: Queryable,
  userId: string,
  sequenceNo: number,
  previousStatus: 'not_started' | 'rejected',
  riskFlags: string[],
  documentIds: string[],
): Promise<void> {
  await query(
    `INSERT INTO kyc_submissions (user_id, sequence_no, previous_status, risk_flags, document_ids)
     VALUES ($1, $2, $3, $4::text[], $5::uuid[])`,
    [userId, sequenceNo, previousStatus, riskFlags, documentIds],
    client,
  );
}

/** True when ANOTHER user's profile carries the same tax-ID fingerprint. */
export async function fingerprintUsedByOtherUser(client: Queryable, userId: string, fingerprint: string): Promise<boolean> {
  const row = await queryOne<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM kyc_profiles WHERE tax_id_fingerprint = $2 AND user_id <> $1 AND status <> 'not_started'
     ) AS exists`,
    [userId, fingerprint],
    client,
  );
  return row?.exists === true;
}

export interface DocumentCounts {
  identity: number;
  proofOfAddress: number;
}

export async function countActiveDocuments(userId: string, client?: Queryable): Promise<DocumentCounts> {
  const row = await queryOne<{ identity: number; proof: number }>(
    `SELECT
       count(*) FILTER (WHERE document_type IN ('passport', 'drivers_license'))::int AS identity,
       count(*) FILTER (WHERE document_type = 'proof_of_address')::int AS proof
     FROM kyc_documents WHERE user_id = $1 AND deleted_at IS NULL`,
    [userId],
    client,
  );
  return { identity: row?.identity ?? 0, proofOfAddress: row?.proof ?? 0 };
}

/** Freeze the current document set as evidence for a submission; returns the locked ids. */
export async function lockDocumentsForSubmission(client: Queryable, userId: string): Promise<string[]> {
  await query(
    `UPDATE kyc_documents SET locked_at = now()
     WHERE user_id = $1 AND deleted_at IS NULL AND locked_at IS NULL`,
    [userId],
    client,
  );
  const rows = await query<{ id: string }>(
    'SELECT id FROM kyc_documents WHERE user_id = $1 AND deleted_at IS NULL ORDER BY created_at, id',
    [userId],
    client,
  );
  return rows.map((r) => r.id);
}

export interface SubmissionHistoryRow {
  sequence_no: number;
  previous_status: string;
  submitted_at: Date;
  document_count: number;
}

export async function listSubmissionHistory(userId: string, client?: Queryable): Promise<SubmissionHistoryRow[]> {
  return query<SubmissionHistoryRow>(
    `SELECT sequence_no, previous_status, submitted_at, cardinality(document_ids) AS document_count
     FROM kyc_submissions WHERE user_id = $1 ORDER BY sequence_no DESC LIMIT 50`,
    [userId],
    client,
  );
}

/** Minimal user facts needed by the compliance review view. */
export async function findUserSummary(
  userId: string,
): Promise<{ id: string; full_name: string; email: string; role: string; status: string; created_at: Date } | undefined> {
  return queryOne(
    'SELECT id, full_name, email::text AS email, role::text AS role, status::text AS status, created_at FROM users WHERE id = $1',
    [userId],
  );
}
