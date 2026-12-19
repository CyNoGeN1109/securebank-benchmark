/**
 * Request schemas for the auth module.
 *
 * Every object schema is `.strict()` (unknown keys are rejected, which also defeats prototype
 * pollution payloads such as `__proto__`), every string is length bounded, and values are
 * normalised (trimmed, lower-cased where appropriate) at the boundary so the service layer only
 * ever sees canonical input.
 *
 * Note: login and step-up accept any password up to the byte bound; the strength policy applies
 * only where a NEW password is chosen (register, reset, change).
 *
 * @module auth/schemas
 */
import { z } from 'zod';
import { PASSWORD_POLICY, MAX_PAGE_SIZE } from './config.js';
import { TOKEN_RE } from './tokens.js';

// eslint-disable-next-line no-control-regex
const NO_CONTROL = /^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]*$/u;

/**
 * Email: trimmed, lower-cased, RFC 5321 length limits, conservative syntax. Lower-casing the
 * whole address is safe here because the column is citext and the bank treats addresses as
 * case-insensitive identifiers.
 */
export const emailSchema = z
  .string()
  .trim()
  .min(3)
  .max(254)
  .transform((v) => v.toLowerCase())
  .pipe(
    z
      .string()
      .regex(
        /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/,
        'Invalid email address',
      ),
  );

/** Any password presented for verification (login, step-up, current password). */
export const presentedPasswordSchema = z
  .string()
  .min(1)
  .max(PASSWORD_POLICY.maxBytes)
  .refine((v) => Buffer.byteLength(v, 'utf8') <= PASSWORD_POLICY.maxBytes, 'Password too long');

/**
 * A NEW password. Only structural bounds are checked here; the full policy (deny list, identity
 * checks, history) runs in the service where the user context is available.
 */
export const newPasswordSchema = z
  .string()
  .min(1)
  .max(PASSWORD_POLICY.maxBytes)
  .refine((v) => Buffer.byteLength(v, 'utf8') <= PASSWORD_POLICY.maxBytes, 'Password too long');

/** Full legal name: 1..200 code points after trimming, no control characters, no angle brackets. */
export const fullNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .transform((v) => v.normalize('NFKC').replace(/\s+/gu, ' '))
  .pipe(
    z
      .string()
      .min(1)
      .max(200)
      .regex(NO_CONTROL, 'Invalid characters in name')
      .regex(/^[^<>{}[\]\\]*$/u, 'Invalid characters in name')
      .regex(/\p{L}/u, 'Name must contain letters'),
  );

/** Phone in E.164 format; separators commonly typed by users are stripped first. */
export const phoneSchema = z
  .string()
  .trim()
  .max(32)
  .transform((v) => v.replace(/[\s().-]/g, ''))
  .pipe(z.string().regex(/^\+[1-9]\d{6,14}$/, 'Phone must be in international format, e.g. +14155550123'));

/** One-time token as delivered in emails. */
export const oneTimeTokenSchema = z.string().trim().regex(TOKEN_RE, 'Invalid token');

/** Second factor input: a 6-digit TOTP code or a recovery code, whitespace tolerant. */
export const secondFactorSchema = z
  .string()
  .trim()
  .min(6)
  .max(16)
  .regex(/^[0-9A-Za-z\s-]+$/, 'Invalid code');

/** Strict 6 digit TOTP code (spaces allowed between digit groups). */
export const totpCodeSchema = z
  .string()
  .trim()
  .max(9)
  .transform((v) => v.replace(/\s/g, ''))
  .pipe(z.string().regex(/^\d{6}$/, 'Code must be 6 digits'));

// ---------------------------------------------------------------------------------------------
// Endpoint bodies
// ---------------------------------------------------------------------------------------------

export const registerBody = z
  .object({
    email: emailSchema,
    password: newPasswordSchema,
    fullName: fullNameSchema,
    phone: phoneSchema.optional(),
  })
  .strict();
export type RegisterBody = z.infer<typeof registerBody>;

export const verifyEmailBody = z.object({ token: oneTimeTokenSchema, password: presentedPasswordSchema }).strict();

export const resendVerificationBody = z.object({ email: emailSchema }).strict();

export const loginBody = z
  .object({
    email: z.string().trim().min(1).max(254).transform((v) => v.toLowerCase()),
    password: presentedPasswordSchema,
  })
  .strict();
export type LoginBody = z.infer<typeof loginBody>;

export const mfaVerifyBody = z.object({ code: secondFactorSchema }).strict();

export const forgotPasswordBody = z.object({ email: emailSchema }).strict();

export const resetPasswordBody = z
  .object({
    token: oneTimeTokenSchema,
    newPassword: newPasswordSchema,
  })
  .strict();

export const stepUpBody = z
  .object({
    password: presentedPasswordSchema.optional(),
    code: totpCodeSchema.optional(),
  })
  .strict()
  .refine((v) => v.password !== undefined || v.code !== undefined, {
    message: 'Provide your password or a verification code',
    path: ['password'],
  });
export type StepUpBody = z.infer<typeof stepUpBody>;

export const updateProfileBody = z
  .object({
    fullName: fullNameSchema.optional(),
    phone: phoneSchema.nullable().optional(),
  })
  .strict()
  .refine((v) => v.fullName !== undefined || v.phone !== undefined, {
    message: 'Nothing to update',
    path: [],
  });
export type UpdateProfileBody = z.infer<typeof updateProfileBody>;

export const changePasswordBody = z
  .object({
    currentPassword: presentedPasswordSchema,
    newPassword: newPasswordSchema,
  })
  .strict();

export const mfaEnableBody = z.object({ code: totpCodeSchema }).strict();

export const mfaDisableBody = z.object({ code: secondFactorSchema }).strict();

export const emptyBody = z.object({}).strict();

export const sessionIdParams = z.object({ id: z.string().uuid() }).strict();

/** Opaque keyset cursor: base64url, bounded. Decoded and validated in cursor.ts. */
export const cursorSchema = z.string().max(200).regex(/^[A-Za-z0-9_-]+$/, 'Invalid cursor');

export const listQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(25),
    cursor: cursorSchema.optional(),
  })
  .strict();
export type ListQuery = z.infer<typeof listQuery>;
