/**
 * Stable identifiers used by the auth module: audit action names, notification templates and
 * client-facing error codes. Keep these stable; downstream consumers (SIEM rules, the
 * notification renderer, the SPA) match on them.
 *
 * @module auth/constants
 */

/** Audit actions emitted by the auth module. Every one targets `user:<id>` where a user is known. */
export const AuditAction = Object.freeze({
  RegisterRequested: 'auth.register.requested',
  RegisterDuplicate: 'auth.register.duplicate',
  RegisterPendingRefreshed: 'auth.register.pending_refreshed',
  EmailVerificationSent: 'auth.email_verification.sent',
  EmailVerified: 'auth.email_verification.completed',
  EmailVerificationFailed: 'auth.email_verification.failed',
  LoginSucceeded: 'auth.login.succeeded',
  LoginPasswordAccepted: 'auth.login.password_accepted',
  LoginFailed: 'auth.login.failed',
  LoginMfaEnrollmentRequired: 'auth.login.mfa_enrollment_required',
  LoginLockedOut: 'auth.login.locked_out',
  AccountTemporarilyLocked: 'auth.account.temporarily_locked',
  PasswordRehashed: 'auth.password.rehashed',
  MfaChallengeSucceeded: 'auth.mfa.challenge_succeeded',
  MfaChallengeFailed: 'auth.mfa.challenge_failed',
  MfaChallengeExpired: 'auth.mfa.challenge_expired',
  RecoveryCodeUsed: 'auth.mfa.recovery_code_used',
  MfaEnrollmentStarted: 'auth.mfa.enrollment_started',
  MfaEnrollmentFailed: 'auth.mfa.enrollment_failed',
  MfaEnabled: 'auth.mfa.enabled',
  MfaDisabled: 'auth.mfa.disabled',
  MfaDisableFailed: 'auth.mfa.disable_failed',
  RecoveryCodesRegenerated: 'auth.mfa.recovery_codes_regenerated',
  StepUpGranted: 'auth.step_up.granted',
  StepUpFailed: 'auth.step_up.failed',
  Logout: 'auth.logout',
  PasswordResetRequested: 'auth.password_reset.requested',
  PasswordResetRequestIgnored: 'auth.password_reset.request_ignored',
  PasswordResetCompleted: 'auth.password_reset.completed',
  PasswordResetFailed: 'auth.password_reset.failed',
  PasswordChanged: 'auth.password.changed',
  PasswordChangeFailed: 'auth.password.change_failed',
  SessionRevoked: 'auth.session.revoked',
  OtherSessionsRevoked: 'auth.session.revoked_others',
  ProfileUpdated: 'auth.profile.updated',
} as const);
export type AuditActionName = (typeof AuditAction)[keyof typeof AuditAction];

/** Notification templates enqueued through core/notify. */
export const Template = Object.freeze({
  VerifyEmail: 'auth.verify_email',
  RegisterExistingAccount: 'auth.register_existing_account',
  WelcomeVerified: 'auth.welcome',
  PasswordReset: 'auth.password_reset',
  PasswordResetCompleted: 'auth.password_reset_completed',
  PasswordChanged: 'auth.password_changed',
  AccountTemporarilyLocked: 'auth.account_temporarily_locked',
  NewSignIn: 'auth.new_sign_in',
  MfaEnabled: 'auth.mfa_enabled',
  MfaDisabled: 'auth.mfa_disabled',
  RecoveryCodeUsed: 'auth.recovery_code_used',
  RecoveryCodesRegenerated: 'auth.recovery_codes_regenerated',
  ProfileChanged: 'auth.profile_changed',
  AllSessionsRevoked: 'auth.sessions_revoked',
} as const);

/** Client facing error codes specific to this module (besides core AppError codes). */
export const ErrorCode = Object.freeze({
  InvalidCredentials: 'INVALID_CREDENTIALS',
  EmailNotVerified: 'EMAIL_NOT_VERIFIED',
  InvalidToken: 'INVALID_TOKEN',
  WeakPassword: 'WEAK_PASSWORD',
  PasswordReused: 'PASSWORD_REUSED',
  InvalidCode: 'INVALID_CODE',
  MfaNotPending: 'MFA_NOT_PENDING',
  MfaAlreadyEnabled: 'MFA_ALREADY_ENABLED',
  MfaNotEnabled: 'MFA_NOT_ENABLED',
  NoEnrollment: 'MFA_ENROLLMENT_NOT_FOUND',
  CodeRequired: 'CODE_REQUIRED',
  PasswordRequired: 'PASSWORD_REQUIRED',
  MfaEnrollmentRequired: 'MFA_ENROLLMENT_REQUIRED',
  MfaRequiredForRole: 'MFA_REQUIRED_FOR_ROLE',
} as const);

/**
 * Generic message returned for every failed login, whatever the reason (unknown email, wrong
 * password, locked, closed, temporarily locked out). Must never vary.
 */
export const GENERIC_LOGIN_FAILURE = 'Invalid email or password';

/** Generic message for any invalid, expired or already used one-time token. */
export const GENERIC_TOKEN_FAILURE = 'This link is invalid or has expired';

/** Generic message for an invalid TOTP / recovery code. */
export const GENERIC_CODE_FAILURE = 'Invalid verification code';

/**
 * Audit actions that a customer may see in their own security event feed, with the
 * human-readable label shown in the UI. Anything not listed here is never returned by
 * GET /api/me/security-events.
 */
export const SECURITY_EVENT_LABELS: Readonly<Record<string, string>> = Object.freeze({
  [AuditAction.RegisterRequested]: 'Account created',
  [AuditAction.EmailVerified]: 'Email address verified',
  [AuditAction.LoginSucceeded]: 'Signed in',
  [AuditAction.LoginFailed]: 'Failed sign-in attempt',
  [AuditAction.LoginLockedOut]: 'Sign-in blocked while account temporarily locked',
  [AuditAction.AccountTemporarilyLocked]: 'Account temporarily locked after failed attempts',
  [AuditAction.MfaChallengeFailed]: 'Failed two-factor verification',
  [AuditAction.RecoveryCodeUsed]: 'Recovery code used',
  [AuditAction.MfaEnabled]: 'Two-factor authentication enabled',
  [AuditAction.MfaDisabled]: 'Two-factor authentication disabled',
  [AuditAction.RecoveryCodesRegenerated]: 'Recovery codes regenerated',
  [AuditAction.StepUpGranted]: 'Identity re-confirmed',
  [AuditAction.StepUpFailed]: 'Failed identity re-confirmation',
  [AuditAction.Logout]: 'Signed out',
  [AuditAction.PasswordResetRequested]: 'Password reset requested',
  [AuditAction.PasswordResetCompleted]: 'Password reset',
  [AuditAction.PasswordChanged]: 'Password changed',
  [AuditAction.SessionRevoked]: 'Session signed out',
  [AuditAction.OtherSessionsRevoked]: 'All other sessions signed out',
  [AuditAction.ProfileUpdated]: 'Profile updated',
});

/** Metadata keys that may be surfaced in the security event feed. Everything else is dropped. */
export const SECURITY_EVENT_METADATA_KEYS: ReadonlySet<string> = new Set([
  'method',
  'reason',
  'fields',
  'userAgent',
  'revokedCount',
  'remaining',
]);
