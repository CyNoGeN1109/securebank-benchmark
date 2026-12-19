import { audit } from '../../../core/audit.js';
import { withTransaction } from '../../../core/db.js';
import { conflict, unprocessable } from '../../../core/errors.js';
import { logger } from '../../../core/logger.js';
import { notify } from '../../../core/notify.js';
import type { Actor } from '../shared/actor.js';
import * as repo from './repo.js';
import { PII_KEY_VERSION, openAddress, openPii, sealAddress, sealPii, taxIdFingerprint, type StoredAddress } from './pii.js';
import { jurisdictionRiskFlags, type SubmitKycInput } from './schemas.js';
import { maskTaxId, parseTaxId } from './validators.js';

/**
 * KYC (customer due diligence) business logic.
 *
 * State machine owned by this module:
 *   not_started --submit--> submitted
 *   rejected    --submit--> submitted   (resubmission)
 * The review transitions submitted -> approved | rejected are made by compliance staff via
 * the admin module, which writes reviewed_by / reviewed_at / review_note (internal) and
 * customer_message (customer-facing) on kyc_profiles.
 */

export interface KycStatusView {
  status: repo.KycStatus;
  submittedAt: string | null;
  reviewedAt: string | null;
  /**
   * Customer-facing decision message (approved/rejected only). The reviewer's internal note is
   * never part of this view.
   */
  customerMessage: string | null;
  canSubmit: boolean;
  submissionCount: number;
  requirements: {
    identityDocument: boolean;
    proofOfAddress: boolean;
  };
}

export interface KycProfileView {
  status: repo.KycStatus;
  dateOfBirth: string | null;
  address: StoredAddress | null;
  nationality: string | null;
  taxIdMasked: string | null;
  submittedAt: string | null;
}

const iso = (d: Date | null): string | null => (d ? new Date(d).toISOString() : null);

export function canSubmitFrom(status: repo.KycStatus): boolean {
  return status === 'not_started' || status === 'rejected';
}

export async function getStatus(userId: string): Promise<KycStatusView> {
  const [profile, docs] = await Promise.all([repo.findProfile(userId), repo.countActiveDocuments(userId)]);
  const status: repo.KycStatus = profile?.status ?? 'not_started';
  return {
    status,
    submittedAt: iso(profile?.submitted_at ?? null),
    reviewedAt: iso(profile?.reviewed_at ?? null),
    customerMessage: status === 'approved' || status === 'rejected' ? (profile?.customer_message ?? null) : null,
    canSubmit: canSubmitFrom(status),
    submissionCount: profile?.submission_count ?? 0,
    requirements: {
      identityDocument: docs.identity > 0,
      proofOfAddress: docs.proofOfAddress > 0,
    },
  };
}

/**
 * Decrypt the caller's own profile. The tax ID is never returned in full, not even to its
 * owner; only the stored last four characters are shown.
 */
export async function getOwnProfile(userId: string): Promise<KycProfileView> {
  const profile = await repo.findProfile(userId);
  if (!profile || profile.status === 'not_started') {
    return { status: 'not_started', dateOfBirth: null, address: null, nationality: null, taxIdMasked: null, submittedAt: null };
  }
  return {
    status: profile.status,
    dateOfBirth: profile.date_of_birth_enc ? openPii(userId, 'date_of_birth', profile.date_of_birth_enc) : null,
    address: profile.address_enc ? openAddress(userId, profile.address_enc) : null,
    nationality: profile.nationality,
    taxIdMasked: profile.tax_id_last4 ? maskTaxId(profile.tax_id_last4.trim()) : null,
    submittedAt: iso(profile.submitted_at),
  };
}

/**
 * Submit (or resubmit after rejection) identity information for review.
 *
 * Runs in a SERIALIZABLE transaction with the profile row locked, so two concurrent submits
 * cannot both succeed, and a submit racing a compliance decision is serialized.
 */
export async function submit(actor: Actor, input: SubmitKycInput): Promise<KycStatusView> {
  const tax = parseTaxId(input.taxId, input.nationality, input.address.country);
  // Schema validation already guarantees this; re-checked so the service is safe on its own.
  if (!tax) throw unprocessable('Invalid tax identifier', 'INVALID_TAX_ID');
  const userId = actor.userId;

  await withTransaction(async (client) => {
    await repo.ensureProfile(client, userId);
    const current = await repo.lockProfile(client, userId);
    if (!current) throw new Error('kyc profile vanished inside transaction');

    if (current.status === 'submitted') throw conflict('KYC submission is already under review');
    if (current.status === 'approved') throw conflict('KYC is already approved');

    const docs = await repo.countActiveDocuments(userId, client);
    if (docs.identity === 0) throw unprocessable('An identity document (passport or driver\'s license) is required', 'IDENTITY_DOCUMENT_REQUIRED');
    if (docs.proofOfAddress === 0) throw unprocessable('A proof of address document is required', 'PROOF_OF_ADDRESS_REQUIRED');

    const fingerprint = taxIdFingerprint(tax.scheme, tax.value);
    const riskFlags = jurisdictionRiskFlags(input.nationality, input.address.country);
    // Duplicate identities are flagged for compliance, never rejected inline: a distinct error
    // would let anyone probe whether a given tax ID is registered with the bank.
    if (await repo.fingerprintUsedByOtherUser(client, userId, fingerprint)) riskFlags.push('duplicate_tax_id');
    if (current.status === 'rejected') riskFlags.push('resubmission');

    const updated = await repo.writeSubmission(client, {
      userId,
      dateOfBirthEnc: sealPii(userId, 'date_of_birth', input.dateOfBirth),
      addressEnc: sealAddress(userId, input.address),
      taxIdEnc: sealPii(userId, 'tax_id', tax.value),
      taxIdLast4: tax.last4,
      taxIdFingerprint: fingerprint,
      nationality: input.nationality,
      residenceCountry: input.address.country,
      riskFlags,
      keyVersion: PII_KEY_VERSION,
    });
    if (!updated) throw conflict('KYC state changed concurrently; please retry');

    const documentIds = await repo.lockDocumentsForSubmission(client, userId);
    await repo.insertSubmissionHistory(
      client,
      userId,
      updated.submission_count,
      current.status === 'rejected' ? 'rejected' : 'not_started',
      riskFlags,
      documentIds,
    );

    await audit(
      {
        actorId: actor.userId,
        actorRole: actor.role,
        ip: actor.ip,
        action: current.status === 'rejected' ? 'kyc.resubmitted' : 'kyc.submitted',
        targetType: 'kyc_profile',
        targetId: userId,
        // No PII in the audit trail: only shapes and counts.
        metadata: { submission: updated.submission_count, documents: documentIds.length, taxIdScheme: tax.scheme, riskFlagCount: riskFlags.length },
      },
      client,
    );
    await notify(userId, 'kyc.submitted', { submission: updated.submission_count }, 'inapp', client);
    await notify(userId, 'kyc.submitted', {}, 'email', client);
  });

  logger.info({ userId, event: 'kyc.submitted' }, 'kyc submission recorded');
  return getStatus(userId);
}
