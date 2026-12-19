/**
 * Error factories for the auth module. All return core {@link AppError}s so the global error
 * handler serialises them; messages are fixed strings that never embed user input or reveal
 * internal state (account existence, lock status, which factor failed).
 *
 * @module auth/errors
 */
import { AppError } from '../../core/errors.js';
import {
  ErrorCode,
  GENERIC_CODE_FAILURE,
  GENERIC_LOGIN_FAILURE,
  GENERIC_TOKEN_FAILURE,
} from './constants.js';
import type { PolicyViolation } from './password.js';

/** Uniform failure for every unsuccessful login. */
export const invalidCredentials = (): AppError => new AppError(401, ErrorCode.InvalidCredentials, GENERIC_LOGIN_FAILURE);

/**
 * Returned only AFTER the correct password was presented for an account that has not yet
 * verified its email address.
 */
export const emailNotVerified = (): AppError =>
  new AppError(403, ErrorCode.EmailNotVerified, 'Please verify your email address before signing in');

/** Any invalid, expired, consumed or superseded one-time token. */
export const invalidToken = (): AppError => new AppError(400, ErrorCode.InvalidToken, GENERIC_TOKEN_FAILURE);

/** New password rejected by policy. Details list the stable violation codes and messages. */
export const weakPassword = (violations: PolicyViolation[]): AppError =>
  new AppError(422, ErrorCode.WeakPassword, 'Password does not meet the security requirements', violations);

/** New password equals the current one or a recent one. */
export const passwordReused = (): AppError =>
  new AppError(422, ErrorCode.PasswordReused, 'Choose a password you have not used recently');

/** Invalid TOTP or recovery code. */
export const invalidCode = (): AppError => new AppError(401, ErrorCode.InvalidCode, GENERIC_CODE_FAILURE);

/** Re-authentication failed (wrong password or code during step-up / password change). */
export const reauthFailed = (): AppError => new AppError(401, ErrorCode.InvalidCredentials, 'Verification failed');

export const mfaAlreadyEnabled = (): AppError =>
  new AppError(409, ErrorCode.MfaAlreadyEnabled, 'Two-factor authentication is already enabled');

export const mfaNotEnabled = (): AppError =>
  new AppError(409, ErrorCode.MfaNotEnabled, 'Two-factor authentication is not enabled');

export const noEnrollment = (): AppError =>
  new AppError(422, ErrorCode.NoEnrollment, 'No two-factor setup in progress; start setup again');

export const codeRequired = (): AppError =>
  new AppError(400, ErrorCode.CodeRequired, 'A verification code from your authenticator app is required');

export const passwordRequired = (): AppError =>
  new AppError(400, ErrorCode.PasswordRequired, 'Your password is required');

/**
 * Returned only AFTER the correct password was presented by a staff account (support,
 * compliance, admin) that has no second factor. No session is created; staff MFA is
 * provisioned out of band.
 */
export const mfaEnrollmentRequired = (): AppError =>
  new AppError(403, ErrorCode.MfaEnrollmentRequired, 'Two-factor authentication must be set up for this account before signing in');

/** Staff accounts may not remove their second factor. */
export const mfaRequiredForRole = (): AppError =>
  new AppError(403, ErrorCode.MfaRequiredForRole, 'Two-factor authentication is mandatory for this account');
