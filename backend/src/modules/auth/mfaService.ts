/**
 * Multi-factor authentication: login completion, step-up re-authentication, TOTP enrolment,
 * recovery codes and MFA removal.
 *
 * Invariants:
 *  - A session created by a password-only login of an MFA user is NOT usable for anything except
 *    POST /api/auth/mfa/verify, and only for {@link TOKEN_TTL.pendingMfaSessionMinutes}.
 *  - Completing MFA never upgrades the pending session in place: a new session is created,
 *    marked MFA-verified, and the pending session is revoked (session rotation).
 *  - Every second-factor failure counts towards the account lockout, exactly like a password
 *    failure; when a lock starts the pending session is revoked.
 *  - Enabling or disabling MFA, and regenerating recovery codes, revoke every other session.
 *  - Secrets are never logged or audited; the TOTP secret is returned exactly once (setup) and
 *    recovery codes exactly once (enable / regenerate).
 *
 * @module auth/mfaService
 */
import { randomUUID } from 'node:crypto';
import { withTransaction } from '../../core/db.js';
import { AppError, unauthorized } from '../../core/errors.js';
import {
  createSession,
  grantStepUp,
  markMfaVerified,
  revokeAllSessions,
  revokeSession,
  type IssuedSession,
} from '../../core/session.js';
import { RECOVERY_CODES, STEP_UP_MINUTES, TOKEN_TTL, TOTP } from './config.js';
import { AuditAction, ErrorCode, Template } from './constants.js';
import { auditAuth, auditUserAgent, notifyUser, type RequestContext } from './context.js';
import {
  codeRequired,
  invalidCode,
  mfaAlreadyEnabled,
  mfaNotEnabled,
  mfaRequiredForRole,
  noEnrollment,
  passwordRequired,
  reauthFailed,
} from './errors.js';
import { verifyPassword } from './password.js';
import * as repo from './repo.js';
import { verifySecondFactor } from './secondFactor.js';
import { registerAuthFailure } from './service.js';
import {
  hashRecoveryCode,
  newRecoveryCodeBatch,
  newTotpSecret,
  openEnrollmentSecret,
  provisioningUri,
  sealEnrollmentSecret,
  sealUserSecret,
  verifyTotp,
} from './totp.js';

function requireIds(ctx: RequestContext): { userId: string; sessionId: string } {
  if (!ctx.userId || !ctx.sessionId) throw unauthorized();
  return { userId: ctx.userId, sessionId: ctx.sessionId };
}

// =============================================================================================
// Login completion
// =============================================================================================

/**
 * Complete a login for an MFA-enabled account with a TOTP or recovery code.
 *
 * @returns the NEW session (the caller must set its cookies); the pending session is revoked.
 */
export async function completeMfaLogin(ctx: RequestContext, code: string): Promise<IssuedSession> {
  const { userId, sessionId } = requireIds(ctx);
  if (ctx.mfaVerified) throw new AppError(409, ErrorCode.MfaNotPending, 'This session does not require verification');

  const meta = await repo.findSessionMeta(sessionId, userId);
  const ageMs = meta ? Date.now() - new Date(meta.created_at).getTime() : Infinity;
  if (!meta || meta.revoked_at || meta.mfa_verified || ageMs > TOKEN_TTL.pendingMfaSessionMinutes * 60_000) {
    await revokeSession(sessionId);
    await auditAuth(ctx, { action: AuditAction.MfaChallengeExpired, targetUserId: userId, actorId: null });
    throw unauthorized('Verification window expired; please sign in again');
  }

  const user = await repo.findUserById(userId);
  if (!user || user.status !== 'active' || !user.totp_enabled) {
    await revokeSession(sessionId);
    throw unauthorized('Please sign in again');
  }
  if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
    await revokeSession(sessionId);
    await auditAuth(ctx, {
      action: AuditAction.LoginLockedOut,
      targetUserId: userId,
      actorId: null,
      metadata: { reason: 'temporarily_locked', method: 'mfa' },
    });
    throw invalidCode();
  }

  const result = await verifySecondFactor(user, code, { allowRecoveryCode: true });
  if (!result.ok) {
    await auditAuth(ctx, {
      action: AuditAction.MfaChallengeFailed,
      targetUserId: userId,
      actorId: null,
      metadata: { reason: result.reason },
    });
    const locked = await registerAuthFailure(ctx, userId, 'bad_second_factor');
    if (locked) await revokeSession(sessionId);
    throw invalidCode();
  }

  const issued = await withTransaction(
    async (client) => {
      // Claim the pending session first: if it was revoked meanwhile (password reset, sign out
      // everywhere, a concurrent completion with another code), no full session may be minted.
      if (!(await repo.retirePendingSession(sessionId, userId, client))) return null;
      const fresh = await createSession(userId, { mfaVerified: false, ip: ctx.ip, userAgent: ctx.userAgent }, client);
      await markMfaVerified(fresh.sessionId, client);
      // markMfaVerified opens a step-up window. Recovery codes are deliberately NOT accepted for
      // step-up, so a login completed with one must not grant it either.
      if (result.method === 'recovery_code') await repo.clearStepUp(fresh.sessionId, client);
      await repo.resetLoginFailures(userId, client);
      await auditAuth(
        ctx,
        {
          action: AuditAction.MfaChallengeSucceeded,
          targetUserId: userId,
          actorId: userId,
          actorRole: user.role,
          metadata: { method: result.method },
        },
        client,
      );
      await auditAuth(
        ctx,
        {
          action: AuditAction.LoginSucceeded,
          targetUserId: userId,
          actorId: userId,
          actorRole: user.role,
          metadata: { method: `password+${result.method}`, userAgent: auditUserAgent(ctx) },
        },
        client,
      );
      return fresh;
    },
    { isolation: 'READ COMMITTED' },
  );
  if (!issued) {
    await auditAuth(ctx, { action: AuditAction.MfaChallengeExpired, targetUserId: userId, actorId: null });
    throw unauthorized('Verification window expired; please sign in again');
  }

  await notifyUser(userId, Template.NewSignIn, { userAgent: auditUserAgent(ctx), ip: ctx.ip }, 'inapp');
  if (result.method === 'recovery_code') await afterRecoveryCodeUse(ctx, userId);
  return issued;
}

/** Audit and notify after a recovery code was spent; warns when few remain. */
async function afterRecoveryCodeUse(ctx: RequestContext, userId: string): Promise<void> {
  const remaining = await repo.countUnusedRecoveryCodes(userId);
  await auditAuth(ctx, {
    action: AuditAction.RecoveryCodeUsed,
    targetUserId: userId,
    actorId: userId,
    metadata: { remaining },
  });
  await notifyUser(
    userId,
    Template.RecoveryCodeUsed,
    { remaining, low: remaining <= RECOVERY_CODES.lowWatermark },
    'email',
  );
}

// =============================================================================================
// Step-up
// =============================================================================================

/**
 * Re-authenticate the current session for high-risk operations.
 *
 * - Accounts with MFA must present a current TOTP code (recovery codes are not accepted for
 *   step-up). A password, if also supplied, must be correct as well.
 * - Accounts without MFA must present their password.
 *
 * Failures count towards account lockout; if a lock starts, the session is revoked.
 */
export async function stepUp(ctx: RequestContext, input: { password?: string | undefined; code?: string | undefined }): Promise<{ stepUpUntil: string }> {
  const { userId, sessionId } = requireIds(ctx);
  const user = await repo.findUserById(userId);
  if (!user || user.status !== 'active') throw unauthorized();
  // A temporary lockout applies to every factor check, not only to login; otherwise a held
  // session could keep guessing (and a success would clear the lock).
  if (repo.isTemporarilyLocked(user)) {
    await auditAuth(ctx, { action: AuditAction.StepUpFailed, targetUserId: userId, metadata: { reason: 'temporarily_locked' } });
    throw reauthFailed();
  }

  let ok = false;
  let method: string;
  if (user.totp_enabled) {
    if (input.code === undefined) throw codeRequired();
    method = input.password !== undefined ? 'password+totp' : 'totp';
    const pwOk = input.password === undefined ? true : await verifyPassword(user.password_hash, input.password);
    const second = await verifySecondFactor(user, input.code, { allowRecoveryCode: false });
    ok = pwOk && second.ok;
  } else {
    if (input.password === undefined) throw passwordRequired();
    method = 'password';
    ok = await verifyPassword(user.password_hash, input.password);
  }

  if (!ok) {
    await auditAuth(ctx, { action: AuditAction.StepUpFailed, targetUserId: userId, metadata: { method } });
    const locked = await registerAuthFailure(ctx, userId, 'bad_step_up');
    if (locked) await revokeSession(sessionId);
    throw reauthFailed();
  }

  await grantStepUp(sessionId, STEP_UP_MINUTES);
  await repo.resetLoginFailures(userId);
  await auditAuth(ctx, { action: AuditAction.StepUpGranted, targetUserId: userId, metadata: { method } });
  return { stepUpUntil: new Date(Date.now() + STEP_UP_MINUTES * 60_000).toISOString() };
}

// =============================================================================================
// Enrolment, enable, disable, recovery codes
// =============================================================================================

/** MFA status for the settings screen. */
export async function mfaStatus(ctx: RequestContext): Promise<{
  enabled: boolean;
  recoveryCodesRemaining: number;
}> {
  const { userId } = requireIds(ctx);
  const user = await repo.findUserById(userId);
  if (!user) throw unauthorized();
  return {
    enabled: user.totp_enabled,
    recoveryCodesRemaining: user.totp_enabled ? await repo.countUnusedRecoveryCodes(userId) : 0,
  };
}

/**
 * Begin TOTP enrolment (requires step-up). Generates a new secret, stores it encrypted as a
 * pending enrolment and returns it once, with the otpauth URI for QR rendering.
 */
export async function startEnrollment(ctx: RequestContext): Promise<{ otpauthUri: string; secret: string; expiresAt: string }> {
  const { userId } = requireIds(ctx);
  const user = await repo.findUserById(userId);
  if (!user) throw unauthorized();
  if (user.totp_enabled) throw mfaAlreadyEnabled();

  const secret = newTotpSecret();
  const expiresAt = await repo.upsertEnrollment(userId, sealEnrollmentSecret(userId, secret), TOKEN_TTL.mfaEnrollmentMinutes);
  await auditAuth(ctx, { action: AuditAction.MfaEnrollmentStarted, targetUserId: userId });
  return { otpauthUri: provisioningUri(secret, user.email), secret, expiresAt: expiresAt.toISOString() };
}

type EnableOutcome =
  | { kind: 'ok'; codes: string[] }
  | { kind: 'already_enabled' }
  | { kind: 'no_enrollment' }
  | { kind: 'bad_code'; attempts: number };

/**
 * Confirm enrolment with a code from the authenticator. On success MFA is enabled, a batch of
 * recovery codes is generated and returned once, and all other sessions are revoked.
 */
export async function confirmEnrollment(ctx: RequestContext, code: string): Promise<{ recoveryCodes: string[] }> {
  const { userId, sessionId } = requireIds(ctx);

  const outcome = await withTransaction<EnableOutcome>(
    async (client) => {
      const user = await repo.lockUser(userId, client);
      if (!user) throw unauthorized();
      if (user.totp_enabled) return { kind: 'already_enabled' };
      const enrollment = await repo.lockEnrollment(userId, client);
      if (!enrollment) return { kind: 'no_enrollment' };
      if (enrollment.attempts >= TOTP.maxEnrollmentAttempts) {
        await repo.deleteEnrollment(userId, client);
        return { kind: 'no_enrollment' };
      }
      let secret: string;
      try {
        secret = openEnrollmentSecret(userId, enrollment.secret_enc);
      } catch {
        await repo.deleteEnrollment(userId, client);
        return { kind: 'no_enrollment' };
      }
      const match = verifyTotp(secret, code, null);
      if (!match) {
        const attempts = await repo.incrementEnrollmentAttempts(userId, client);
        if (attempts >= TOTP.maxEnrollmentAttempts) await repo.deleteEnrollment(userId, client);
        return { kind: 'bad_code', attempts };
      }

      if (!(await repo.enableTotp(userId, sealUserSecret(userId, secret), match.step, client))) {
        return { kind: 'already_enabled' };
      }
      const codes = newRecoveryCodeBatch();
      await repo.replaceRecoveryCodes(userId, randomUUID(), codes.map(hashRecoveryCode), client);
      await repo.deleteEnrollment(userId, client);
      await revokeAllSessions(userId, sessionId, client);
      await auditAuth(ctx, { action: AuditAction.MfaEnabled, targetUserId: userId, metadata: { method: 'totp' } }, client);
      await notifyUser(userId, Template.MfaEnabled, { at: new Date().toISOString() }, 'email', client);
      return { kind: 'ok', codes };
    },
    { isolation: 'READ COMMITTED' },
  );

  switch (outcome.kind) {
    case 'ok':
      return { recoveryCodes: outcome.codes };
    case 'already_enabled':
      throw mfaAlreadyEnabled();
    case 'no_enrollment':
      throw noEnrollment();
    case 'bad_code':
      await auditAuth(ctx, {
        action: AuditAction.MfaEnrollmentFailed,
        targetUserId: userId,
        metadata: { reason: 'invalid_code', remaining: Math.max(0, TOTP.maxEnrollmentAttempts - outcome.attempts) },
      });
      throw invalidCode();
  }
}

/**
 * Disable MFA (requires step-up AND a current TOTP or unused recovery code). Removes the secret
 * and all recovery codes and revokes every other session.
 */
export async function disableMfa(ctx: RequestContext, code: string): Promise<{ status: 'disabled' }> {
  const { userId, sessionId } = requireIds(ctx);
  const user = await repo.findUserById(userId);
  if (!user) throw unauthorized();
  if (!user.totp_enabled) throw mfaNotEnabled();
  // Staff cannot sign in without MFA; they must not be able to remove it from a live session either.
  if (user.role !== 'customer') {
    await auditAuth(ctx, { action: AuditAction.MfaDisableFailed, targetUserId: userId, metadata: { reason: 'required_for_role' } });
    throw mfaRequiredForRole();
  }
  if (repo.isTemporarilyLocked(user)) {
    await auditAuth(ctx, { action: AuditAction.MfaDisableFailed, targetUserId: userId, metadata: { reason: 'temporarily_locked' } });
    throw invalidCode();
  }

  const result = await verifySecondFactor(user, code, { allowRecoveryCode: true });
  if (!result.ok) {
    await auditAuth(ctx, { action: AuditAction.MfaDisableFailed, targetUserId: userId, metadata: { reason: result.reason } });
    const locked = await registerAuthFailure(ctx, userId, 'bad_second_factor');
    if (locked) await revokeSession(sessionId);
    throw invalidCode();
  }

  await withTransaction(
    async (client) => {
      await repo.disableTotp(userId, client);
      await repo.deleteRecoveryCodes(userId, client);
      await repo.deleteEnrollment(userId, client);
      await revokeAllSessions(userId, sessionId, client);
      await auditAuth(ctx, { action: AuditAction.MfaDisabled, targetUserId: userId, metadata: { method: result.method } }, client);
      await notifyUser(userId, Template.MfaDisabled, { at: new Date().toISOString() }, 'email', client);
    },
    { isolation: 'READ COMMITTED' },
  );
  return { status: 'disabled' };
}

/**
 * Replace all recovery codes with a new batch (requires step-up and MFA enabled) and revoke every
 * other session: regeneration is the response to suspected code exposure, so any session that may
 * have been obtained with an old code is ended too.
 */
export async function regenerateRecoveryCodes(ctx: RequestContext): Promise<{ recoveryCodes: string[] }> {
  const { userId, sessionId } = requireIds(ctx);
  const codes = await withTransaction(
    async (client) => {
      const user = await repo.lockUser(userId, client);
      if (!user) throw unauthorized();
      if (!user.totp_enabled) throw mfaNotEnabled();
      const batch = newRecoveryCodeBatch();
      await repo.replaceRecoveryCodes(userId, randomUUID(), batch.map(hashRecoveryCode), client);
      await revokeAllSessions(userId, sessionId, client);
      await auditAuth(
        ctx,
        { action: AuditAction.RecoveryCodesRegenerated, targetUserId: userId, metadata: { remaining: batch.length } },
        client,
      );
      await notifyUser(userId, Template.RecoveryCodesRegenerated, { at: new Date().toISOString() }, 'email', client);
      return batch;
    },
    { isolation: 'READ COMMITTED' },
  );
  return { recoveryCodes: codes };
}
