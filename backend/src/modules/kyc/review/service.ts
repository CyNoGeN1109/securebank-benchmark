import { audit } from '../../../core/audit.js';
import { forbidden, notFound } from '../../../core/errors.js';
import { logger } from '../../../core/logger.js';
import { outranks, type Actor } from '../shared/actor.js';
import { readContent, toView as toDocumentView, type DocumentContent, type DocumentView } from '../documents/service.js';
import { listOwned } from '../documents/repo.js';
import * as kycRepo from '../kyc/repo.js';
import { openAddress, openPii, type StoredAddress } from '../kyc/pii.js';
import { maskTaxId } from '../kyc/validators.js';

/**
 * Compliance review read-model. Lets compliance officers and admins see the evidence behind a
 * KYC submission (decrypted date of birth and address, masked tax ID, risk flags, documents)
 * in order to make the decision recorded through the admin module.
 *
 * Safeguards: role-gated at the route, a business justification (X-Access-Reason) required,
 * self-review and review of equal/higher-ranked staff forbidden, every view and every document
 * download audited (with the justification) with the reviewer as actor and the subject as
 * target. The full tax ID is never decrypted here: reviewers match on last four characters and
 * the duplicate flag.
 */

export interface ReviewCaseView {
  subject: { id: string; fullName: string; email: string; status: string; createdAt: string };
  kyc: {
    status: kycRepo.KycStatus;
    submittedAt: string | null;
    submissionCount: number;
    reviewedBy: string | null;
    reviewedAt: string | null;
    reviewNote: string | null;
    customerMessage: string | null;
    riskFlags: string[];
    nationality: string | null;
    residenceCountry: string | null;
    dateOfBirth: string | null;
    address: StoredAddress | null;
    taxIdMasked: string | null;
  };
  documents: DocumentView[];
  history: Array<{ sequence: number; submittedAt: string; documentCount: number; resubmission: boolean }>;
}

function assertNotSelf(actor: Actor, subjectId: string): void {
  if (actor.userId === subjectId) throw forbidden('Reviewers cannot review their own KYC case');
}

/**
 * Object-level rule: reviewers may only open cases of users ranked strictly below them (the
 * same rule the admin module applies to KYC decisions). Unknown subjects are 404.
 */
type SubjectSummary = NonNullable<Awaited<ReturnType<typeof kycRepo.findUserSummary>>>;

async function assertMayReview(actor: Actor, subjectId: string): Promise<SubjectSummary> {
  assertNotSelf(actor, subjectId);
  const user = await kycRepo.findUserSummary(subjectId);
  if (!user) throw notFound('KYC case not found');
  if (!outranks(actor.role, user.role)) throw forbidden('Insufficient privilege over the subject');
  return user;
}

const iso = (d: Date | null): string | null => (d ? new Date(d).toISOString() : null);

export async function getCase(actor: Actor, subjectId: string, accessReason: string): Promise<ReviewCaseView> {
  const user = await assertMayReview(actor, subjectId);
  const profile = await kycRepo.findProfile(subjectId);
  if (!profile) throw notFound('KYC case not found');

  let dateOfBirth: string | null = null;
  let address: StoredAddress | null = null;
  try {
    dateOfBirth = profile.date_of_birth_enc ? openPii(subjectId, 'date_of_birth', profile.date_of_birth_enc) : null;
    address = profile.address_enc ? openAddress(subjectId, profile.address_enc) : null;
  } catch (err) {
    // Authentication failure means the ciphertext was moved or tampered with. Surface as an
    // integrity problem to the reviewer, never as partially decrypted data.
    logger.error({ subjectId, errName: (err as Error).name }, 'kyc pii failed integrity check');
    throw new Error('KYC record failed integrity verification');
  }

  const [docs, history] = await Promise.all([
    listOwned(subjectId, { limit: 50 }),
    kycRepo.listSubmissionHistory(subjectId),
  ]);

  await audit({
    actorId: actor.userId,
    actorRole: actor.role,
    ip: actor.ip,
    action: 'kyc.review.case_viewed',
    targetType: 'user',
    targetId: subjectId,
    metadata: { status: profile.status, accessReason },
  });

  return {
    subject: {
      id: user.id,
      fullName: user.full_name,
      email: user.email,
      status: user.status,
      createdAt: new Date(user.created_at).toISOString(),
    },
    kyc: {
      status: profile.status,
      submittedAt: iso(profile.submitted_at),
      submissionCount: profile.submission_count,
      reviewedBy: profile.reviewed_by,
      reviewedAt: iso(profile.reviewed_at),
      reviewNote: profile.review_note,
      customerMessage: profile.customer_message,
      riskFlags: profile.risk_flags,
      nationality: profile.nationality,
      residenceCountry: profile.residence_country,
      dateOfBirth,
      address,
      taxIdMasked: profile.tax_id_last4 ? maskTaxId(profile.tax_id_last4.trim()) : null,
    },
    documents: docs.slice(0, 50).map(toDocumentView),
    history: history.map((h) => ({
      sequence: h.sequence_no,
      submittedAt: new Date(h.submitted_at).toISOString(),
      documentCount: h.document_count,
      resubmission: h.previous_status === 'rejected',
    })),
  };
}

export async function downloadDocument(
  actor: Actor,
  subjectId: string,
  documentId: string,
  accessReason: string,
): Promise<DocumentContent> {
  await assertMayReview(actor, subjectId);
  // readContent is scoped by (documentId, subjectId): a document id from another subject 404s.
  const { row, content } = await readContent(subjectId, documentId);
  await audit({
    actorId: actor.userId,
    actorRole: actor.role,
    ip: actor.ip,
    action: 'kyc.review.document_downloaded',
    targetType: 'kyc_document',
    targetId: row.id,
    metadata: { subjectId, documentType: row.document_type, accessReason },
  });
  return content;
}
