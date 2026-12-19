import { z } from 'zod';
import { singleLineText } from '../shared/text.js';
import { HIGH_RISK_JURISDICTIONS, isIsoCountry, US_STATES } from '../shared/countries.js';
import { LIMITS } from '../shared/limits.js';
import { checkDateOfBirth, isValidPostalCode, looksLikePoBox, parseTaxId } from './validators.js';

/** Address lines: letters (any script), marks, digits, and a small set of punctuation. */
const ADDRESS_LINE_RE = /^[\p{L}\p{M}\p{N} .,'#/&()-]+$/u;
const LOCALITY_RE = /^[\p{L}\p{M} .,'()-]+$/u;

const countryCode = z
  .string()
  .length(2)
  .transform((v) => v.toUpperCase())
  .refine(isIsoCountry, 'Must be an ISO 3166-1 alpha-2 country code');

export const addressSchema = z
  .object({
    line1: singleLineText(1, 100).refine((v) => ADDRESS_LINE_RE.test(v), 'Contains unsupported characters'),
    line2: singleLineText(1, 100)
      .refine((v) => ADDRESS_LINE_RE.test(v), 'Contains unsupported characters')
      .optional(),
    city: singleLineText(1, 60).refine((v) => LOCALITY_RE.test(v), 'Contains unsupported characters'),
    region: singleLineText(1, 60)
      .refine((v) => LOCALITY_RE.test(v), 'Contains unsupported characters')
      .optional(),
    postalCode: singleLineText(1, 12),
    country: countryCode,
  })
  .strict()
  .superRefine((a, ctx) => {
    if (typeof a.line1 !== 'string' || typeof a.postalCode !== 'string' || typeof a.country !== 'string') return;
    if (looksLikePoBox(a.line1) || (a.line2 !== undefined && looksLikePoBox(a.line2))) {
      ctx.addIssue({ code: 'custom', path: ['line1'], message: 'A residential address is required (no PO boxes)' });
    }
    if (!isValidPostalCode(a.postalCode, a.country)) {
      ctx.addIssue({ code: 'custom', path: ['postalCode'], message: 'Invalid postal code for country' });
    }
    if (a.country === 'US' && (a.region === undefined || !US_STATES.has(a.region.toUpperCase()))) {
      ctx.addIssue({ code: 'custom', path: ['region'], message: 'A valid US state code is required' });
    }
  })
  .transform((a) => ({
    ...a,
    postalCode: a.postalCode.toUpperCase(),
    region: a.country === 'US' && a.region !== undefined ? a.region.toUpperCase() : a.region,
  }));

export type Address = z.infer<typeof addressSchema>;

/**
 * POST /api/kyc/submit body. Tax ID validity depends on nationality and residence, so it is
 * checked in a superRefine after the individual fields parsed successfully.
 */
export const submitKycSchema = z
  .object({
    dateOfBirth: z.string().max(10),
    address: addressSchema,
    taxId: z.string().min(1).max(40),
    nationality: countryCode,
  })
  .strict()
  .superRefine((v, ctx) => {
    if (typeof v.dateOfBirth !== 'string') return;
    const dobProblem = checkDateOfBirth(v.dateOfBirth, LIMITS.kyc.minAgeYears, LIMITS.kyc.maxAgeYears);
    if (dobProblem === 'format') ctx.addIssue({ code: 'custom', path: ['dateOfBirth'], message: 'Must be a valid YYYY-MM-DD date' });
    if (dobProblem === 'future') ctx.addIssue({ code: 'custom', path: ['dateOfBirth'], message: 'Cannot be in the future' });
    if (dobProblem === 'too_young') {
      ctx.addIssue({ code: 'custom', path: ['dateOfBirth'], message: `Applicant must be at least ${LIMITS.kyc.minAgeYears}` });
    }
    if (dobProblem === 'implausible') ctx.addIssue({ code: 'custom', path: ['dateOfBirth'], message: 'Date of birth is not plausible' });
    // Guard against partially-invalid input: refinements must never throw on bad shapes.
    const residence = typeof v.address?.country === 'string' ? v.address.country : '';
    if (typeof v.taxId === 'string' && typeof v.nationality === 'string' && !parseTaxId(v.taxId, v.nationality, residence)) {
      // Never echo the submitted value back.
      ctx.addIssue({ code: 'custom', path: ['taxId'], message: 'Invalid tax identifier for the given jurisdiction' });
    }
  });

export type SubmitKycInput = z.infer<typeof submitKycSchema>;

export const reviewParamsSchema = z.object({ userId: z.string().uuid() }).strict();
export const reviewDocumentParamsSchema = z
  .object({ userId: z.string().uuid(), documentId: z.string().uuid() })
  .strict();

/** Risk flags computed at submission time; never exposed to the customer. */
export function jurisdictionRiskFlags(nationality: string, residence: string): string[] {
  const flags: string[] = [];
  if (HIGH_RISK_JURISDICTIONS.has(nationality)) flags.push('high_risk_nationality');
  if (HIGH_RISK_JURISDICTIONS.has(residence)) flags.push('high_risk_residence');
  if (nationality !== residence) flags.push('non_resident_national');
  return flags;
}
