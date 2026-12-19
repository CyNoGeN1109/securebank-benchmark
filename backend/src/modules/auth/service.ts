/**
 * Authentication service: registration, email verification, login, logout and password reset.
 *
 * Security properties enforced here (see also mfaService.ts and accountService.ts):
 *
 *  - **No user enumeration.** Register, resend-verification and forgot-password always return the
 *    same response and are padded to a minimum duration. Login returns the same 401 for unknown
 *    email, wrong password, temporarily locked, administratively locked and closed accounts, and
 *    performs a full Argon2id verification on every path (a dummy hash for unknown emails).
 *    Only after the CORRECT password does a pending account learn it must verify its email.
 *  - **Brute-force resistance.** Per-IP and per-address rate limits (the latter keyed by a hashed
 *    address so unknown addresses are limited identically) plus a per-account failure counter
 *    with exponential backoff locks.
 *  - **Session fixation.** Login always issues a brand-new session and revokes any session the
 *    request was carrying. MFA completion rotates the session again (mfaService).
 *  - **One-time tokens** are 256-bit, stored only as keyed hashes, expire, are single use, are
 *    consumed under a row lock, and are invalidated whenever a newer one is issued or the
 *    password changes. A password reset revokes every session of the account.
 *
 * @module auth/service
 */
import { withTransaction } from '../../core/db.js';
import { createSession, revokeAllSessions, revokeSession, type IssuedSession } from '../../core/session.js';
import { PASSWORD_POLICY, RATE_LIMITS, TOKEN_TTL, uniformResponseFloorMs } from './config.js';
import { AuditAction, Template } from './constants.js';
import { auditAuth, auditUserAgent, notifyUser, withMinimumDuration, type RequestContext } from './context.js';
import {
  emailNotVerified,
  invalidCredentials,
  invalidToken,
  mfaEnrollmentRequired,
  passwordReused,
  weakPassword,
} from './errors.js';
import { enforceEmailLimit } from './guards.js';
import {
  evaluatePassword,
  hashPassword,
  matchesAnyHash,
  needsRehash,
  verifyAgainstDummy,
  verifyPassword,
} from './password.js';
import * as repo from './repo.js';
import type { RegisterBody } from './schemas.js';
import { emailBucket, hashPurposeToken, isWellFormedToken, issueToken, passwordFingerprint } from './tokens.js';

/** Uniform acknowledgement for endpoints that must not reveal whether an account exists. */
export const ACCEPTED_RESPONSE = Object.freeze({
  status: 'accepted',
  message: 'If the details are valid, you will receive an email with further instructions shortly.',
});

// =============================================================================================
// Registration and email verification
// =============================================================================================

/**
 * Register a new customer.
 *
 * Outcomes (all produce the same HTTP response):
 *  1. New address: create a `pending_verification` customer and email a verification link.
 *  2. Address of an unverified account: replace its credentials (the newest registrant wins; the
 *     account is unusable until the mailbox owner verifies), invalidate older links and email a
 *     fresh one bound to the new password.
 *  3. Address of any other account: email the owner a notice that someone tried to register.
 *
 * Password policy failures are reported (422) BEFORE any lookup, so they carry no information
 * about the existence of the address.
 */
export async function register(ctx: RequestContext, input: RegisterBody): Promise<typeof ACCEPTED_RESPONSE> {
  await enforceEmailLimit('register', input.email, RATE_LIMITS.registerPerEmail);

  const policy = evaluatePassword(input.password, { email: input.email, fullName: input.fullName });
  if (!policy.ok) throw weakPassword(policy.violations);

  return withMinimumDuration(uniformResponseFloorMs(), async () => {
    // Hash on every path so the expensive step is present whether or not the address exists.
    const passwordHash = await hashPassword(input.password);
    const phone = input.phone ?? null;

    await withTransaction(
      async (client) => {
        const created = await repo.insertPendingUser(
          { email: input.email, passwordHash, fullName: input.fullName, phone },
          client,
        );
        if (created) {
          await issueVerification(ctx, created.id, passwordHash, client);
          await auditAuth(
            ctx,
            {
              action: AuditAction.RegisterRequested,
              targetUserId: created.id,
              actorId: null,
              metadata: { userAgent: auditUserAgent(ctx) },
            },
            client,
          );
          return;
        }

        const existing = await repo.findUserByEmail(input.email, client);
        if (!existing) return; // Deleted concurrently; nothing to do, response stays uniform.
        const existingRow = await repo.lockUser(existing.id, client);
        if (!existingRow) return;

        if (existingRow.status === 'pending_verification' && existingRow.email_verified_at == null) {
          await repo.refreshPendingUser(existingRow.id, { passwordHash, fullName: input.fullName, phone }, client);
          await repo.invalidateVerificationTokens(existingRow.id, client);
          await issueVerification(ctx, existingRow.id, passwordHash, client);
          await auditAuth(
            ctx,
            { action: AuditAction.RegisterPendingRefreshed, targetUserId: existingRow.id, actorId: null },
            client,
          );
          return;
        }

        await notifyUser(existingRow.id, Template.RegisterExistingAccount, { requestedAt: new Date().toISOString() }, 'email', client);
        await auditAuth(ctx, { action: AuditAction.RegisterDuplicate, targetUserId: existingRow.id, actorId: null }, client);
      },
      { isolation: 'READ COMMITTED' },
    );
    return ACCEPTED_RESPONSE;
  });
}

/** Issue and deliver a verification token for `userId`, bound to `passwordHash`. */
async function issueVerification(
  ctx: RequestContext,
  userId: string,
  passwordHash: string,
  client: Parameters<typeof repo.insertVerificationToken>[1],
): Promise<void> {
  const token = issueToken('email_verification', TOKEN_TTL.emailVerificationMinutes);
  const expiresAt = await repo.insertVerificationToken(
    {
      userId,
      tokenHash: token.hash,
      passwordFingerprint: passwordFingerprint(passwordHash),
      ttlMinutes: TOKEN_TTL.emailVerificationMinutes,
      ip: ctx.ip,
    },
    client,
  );
  // The raw token goes only to the address being verified (notify docs permit this).
  await notifyUser(userId, Template.VerifyEmail, { token: token.raw, expiresAt: expiresAt.toISOString() }, 'email', client);
  await auditAuth(ctx, { action: AuditAction.EmailVerificationSent, targetUserId: userId, actorId: null }, client);
}

/**
 * Resend a verification email. Uniform 202 for every address; a new link is issued only for
 * accounts that are still pending verification.
 */
export async function resendVerification(ctx: RequestContext, email: string): Promise<typeof ACCEPTED_RESPONSE> {
  await enforceEmailLimit('resend-verification', email, RATE_LIMITS.resendVerificationPerEmail);
  return withMinimumDuration(uniformResponseFloorMs(), async () => {
    await withTransaction(
      async (client) => {
        const found = await repo.findUserByEmail(email, client);
        if (!found) return;
        const user = await repo.lockUser(found.id, client);
        if (!user || user.status !== 'pending_verification' || user.email_verified_at != null) return;
        await repo.invalidateVerificationTokens(user.id, client);
        await issueVerification(ctx, user.id, user.password_hash, client);
      },
      { isolation: 'READ COMMITTED' },
    );
    return ACCEPTED_RESPONSE;
  });
}

/**
 * Redeem an email verification token, activating the account.
 *
 * The token must be well formed, exist, be unexpired, unconsumed and not superseded, and the
 * account's password must still be the one in force when the token was issued. In addition the
 * caller must present that password: possession of the mailbox alone is not enough, otherwise a
 * second registrant of a pending address (whose password replaced the first one's) could get the
 * mailbox owner to activate an account with a password the owner does not know. A wrong password
 * counts towards the account lockout. Any failure yields the same generic error.
 */
export async function verifyEmail(ctx: RequestContext, rawToken: string, password: string): Promise<{ status: 'verified' }> {
  if (!isWellFormedToken(rawToken)) throw invalidToken();
  const tokenHash = hashPurposeToken('email_verification', rawToken);

  // Phase 1: read-only lookup, then the slow Argon2 check outside any transaction.
  const pre = await repo.findRedeemableVerificationToken(tokenHash);
  const preUser = pre ? await repo.findUserById(pre.user_id) : undefined;
  if (!pre || !preUser || preUser.status !== 'pending_verification') {
    await auditAuth(ctx, { action: AuditAction.EmailVerificationFailed, targetUserId: pre?.user_id ?? null, actorId: null });
    throw invalidToken();
  }
  if (repo.isTemporarilyLocked(preUser)) {
    await auditAuth(ctx, {
      action: AuditAction.EmailVerificationFailed,
      targetUserId: preUser.id,
      actorId: null,
      metadata: { reason: 'temporarily_locked' },
    });
    throw invalidToken();
  }
  if (!(await verifyPassword(preUser.password_hash, password))) {
    await auditAuth(ctx, {
      action: AuditAction.EmailVerificationFailed,
      targetUserId: preUser.id,
      actorId: null,
      metadata: { reason: 'bad_password' },
    });
    await registerAuthFailure(ctx, preUser.id, 'bad_password_verify_email');
    throw invalidToken();
  }

  // Phase 2: atomic redemption. The fingerprint check below also guarantees that the password
  // verified above is still the one in force (a concurrent re-registration changes it).
  const outcome = await withTransaction(
    async (client) => {
      const token = await repo.lockRedeemableVerificationToken(tokenHash, client);
      if (!token) return { ok: false as const, userId: null };
      const user = await repo.lockUser(token.user_id, client);
      if (
        !user ||
        user.status !== 'pending_verification' ||
        user.password_hash !== preUser.password_hash ||
        passwordFingerprint(user.password_hash) !== token.password_fingerprint
      ) {
        return { ok: false as const, userId: token.user_id };
      }
      if (!(await repo.consumeVerificationToken(token.id, client))) return { ok: false as const, userId: user.id };
      if (!(await repo.activateUser(user.id, client))) return { ok: false as const, userId: user.id };
      await repo.invalidateVerificationTokens(user.id, client);
      await repo.pushPasswordHistory(user.id, user.password_hash, PASSWORD_POLICY.historyDepth, client);
      await auditAuth(ctx, { action: AuditAction.EmailVerified, targetUserId: user.id, actorId: null }, client);
      await notifyUser(user.id, Template.WelcomeVerified, {}, 'email', client);
      return { ok: true as const, userId: user.id };
    },
    { isolation: 'READ COMMITTED' },
  );

  if (!outcome.ok) {
    await auditAuth(ctx, {
      action: AuditAction.EmailVerificationFailed,
      targetUserId: outcome.userId,
      actorId: null,
    });
    throw invalidToken();
  }
  return { status: 'verified' };
}

// =============================================================================================
// Login and logout
// =============================================================================================

/** Result of a successful password login. */
export interface LoginResult {
  session: IssuedSession;
  mfaRequired: boolean;
}

/**
 * Authenticate with email and password.
 *
 * The password is ALWAYS verified with Argon2id before any status-dependent branch, so the
 * response time does not depend on whether the account exists, is locked or closed.
 * On success a new session is created: fully verified for accounts without MFA, or
 * `mfaVerified = false` (usable only for POST /api/auth/mfa/verify) for accounts with MFA.
 */
export async function login(ctx: RequestContext, email: string, password: string): Promise<LoginResult> {
  await enforceEmailLimit('login', email, RATE_LIMITS.loginPerEmail);

  const user = await repo.findUserByEmail(email);
  if (!user) {
    await verifyAgainstDummy(password);
    await auditAuth(ctx, {
      action: AuditAction.LoginFailed,
      actorId: null,
      metadata: { reason: 'unknown_account', emailBucket: emailBucket(email) },
    });
    throw invalidCredentials();
  }

  const passwordOk = await verifyPassword(user.password_hash, password);

  // Temporary lockout: reject regardless of password correctness and do not extend the lock.
  if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
    await auditAuth(ctx, {
      action: AuditAction.LoginLockedOut,
      targetUserId: user.id,
      actorId: null,
      metadata: { reason: 'temporarily_locked', userAgent: auditUserAgent(ctx) },
    });
    throw invalidCredentials();
  }

  if (!passwordOk) {
    await registerAuthFailure(ctx, user.id, 'bad_password');
    throw invalidCredentials();
  }

  if (user.status === 'pending_verification') {
    await auditAuth(ctx, {
      action: AuditAction.LoginFailed,
      targetUserId: user.id,
      actorId: null,
      metadata: { reason: 'email_not_verified' },
    });
    throw emailNotVerified();
  }
  if (user.status !== 'active') {
    await auditAuth(ctx, {
      action: AuditAction.LoginFailed,
      targetUserId: user.id,
      actorId: null,
      metadata: { reason: `account_${user.status}` },
    });
    throw invalidCredentials();
  }

  // Staff accounts must always have a second factor. Revealed only after the correct password
  // (like EMAIL_NOT_VERIFIED), so it carries no enumeration signal; no session is created.
  if (user.role !== 'customer' && !user.totp_enabled) {
    await auditAuth(ctx, {
      action: AuditAction.LoginMfaEnrollmentRequired,
      targetUserId: user.id,
      actorId: null,
      metadata: { reason: 'staff_without_mfa', userAgent: auditUserAgent(ctx) },
    });
    throw mfaEnrollmentRequired();
  }

  await maybeUpgradeHash(ctx, user, password);

  const mfaRequired = user.totp_enabled;
  const session = await withTransaction(
    async (client) => {
      // Session fixation / confusion: whatever session the request carried is ended.
      if (ctx.sessionId) await revokeSession(ctx.sessionId, client);
      const issued = await createSession(
        user.id,
        { mfaVerified: !mfaRequired, ip: ctx.ip, userAgent: ctx.userAgent },
        client,
      );
      if (!mfaRequired) {
        // Password is the only factor: the authentication is complete.
        await repo.resetLoginFailures(user.id, client);
        await auditAuth(
          ctx,
          {
            action: AuditAction.LoginSucceeded,
            targetUserId: user.id,
            actorId: user.id,
            actorRole: user.role,
            metadata: { method: 'password', userAgent: auditUserAgent(ctx) },
          },
          client,
        );
      } else {
        await auditAuth(
          ctx,
          {
            action: AuditAction.LoginPasswordAccepted,
            targetUserId: user.id,
            actorId: user.id,
            actorRole: user.role,
            metadata: { userAgent: auditUserAgent(ctx) },
          },
          client,
        );
      }
      return issued;
    },
    { isolation: 'READ COMMITTED' },
  );

  if (!mfaRequired) {
    await notifyUser(user.id, Template.NewSignIn, { userAgent: auditUserAgent(ctx), ip: ctx.ip }, 'inapp');
  }
  return { session, mfaRequired };
}

/**
 * Record a failed authentication factor (password or second factor) against an account and
 * apply exponential backoff. Notifies the owner when a lock starts.
 *
 * @returns whether this failure started a lock.
 */
export async function registerAuthFailure(
  ctx: RequestContext,
  userId: string,
  reason: string,
): Promise<boolean> {
  const r = await repo.recordLoginFailure(userId);
  await auditAuth(ctx, {
    action: AuditAction.LoginFailed,
    targetUserId: userId,
    actorId: null,
    metadata: { reason, userAgent: auditUserAgent(ctx) },
  });
  if (r.newlyLocked && r.lockedUntil) {
    await auditAuth(ctx, {
      action: AuditAction.AccountTemporarilyLocked,
      targetUserId: userId,
      actorId: null,
      metadata: { reason, failures: r.failedLogins, lockedUntil: new Date(r.lockedUntil).toISOString() },
    });
    await notifyUser(
      userId,
      Template.AccountTemporarilyLocked,
      { lockedUntil: new Date(r.lockedUntil).toISOString() },
      'email',
    );
  }
  return r.newlyLocked;
}

/** Transparently upgrade a hash created with older/weaker parameters after a successful verify. */
async function maybeUpgradeHash(ctx: RequestContext, user: repo.AuthUserRow, password: string): Promise<void> {
  if (!needsRehash(user.password_hash)) return;
  const upgraded = await hashPassword(password);
  if (await repo.upgradePasswordHash(user.id, user.password_hash, upgraded)) {
    await auditAuth(ctx, { action: AuditAction.PasswordRehashed, targetUserId: user.id, actorId: null });
  }
}

/** End the current session (works for MFA-pending sessions too). Idempotent. */
export async function logout(ctx: RequestContext): Promise<void> {
  if (!ctx.sessionId || !ctx.userId) return;
  await revokeSession(ctx.sessionId);
  await auditAuth(ctx, { action: AuditAction.Logout, targetUserId: ctx.userId });
}

// =============================================================================================
// Password reset
// =============================================================================================

/**
 * Start a password reset. Always returns the same acknowledgement after the same minimum time.
 * A token is issued only for active accounts; earlier unused tokens are invalidated.
 */
export async function forgotPassword(ctx: RequestContext, email: string): Promise<typeof ACCEPTED_RESPONSE> {
  await enforceEmailLimit('forgot', email, RATE_LIMITS.forgotPerEmail);
  return withMinimumDuration(uniformResponseFloorMs(), async () => {
    await withTransaction(
      async (client) => {
        const found = await repo.findUserByEmail(email, client);
        const user = found ? await repo.lockUser(found.id, client) : undefined;
        if (!user || user.status !== 'active') {
          await auditAuth(
            ctx,
            {
              action: AuditAction.PasswordResetRequestIgnored,
              actorId: null,
              metadata: { emailBucket: emailBucket(email), reason: user ? `account_${user.status}` : 'unknown_account' },
            },
            client,
          );
          return null;
        }
        await repo.invalidateResetTokens(user.id, client);
        const token = issueToken('password_reset', TOKEN_TTL.passwordResetMinutes);
        const expiresAt = await repo.insertResetToken(
          { userId: user.id, tokenHash: token.hash, ttlMinutes: TOKEN_TTL.passwordResetMinutes, ip: ctx.ip },
          client,
        );
        await notifyUser(
          user.id,
          Template.PasswordReset,
          { token: token.raw, expiresAt: expiresAt.toISOString() },
          'email',
          client,
        );
        await auditAuth(
          ctx,
          {
            action: AuditAction.PasswordResetRequested,
            targetUserId: user.id,
            actorId: null,
            metadata: { userAgent: auditUserAgent(ctx) },
          },
          client,
        );
        return user.id;
      },
      { isolation: 'READ COMMITTED' },
    );
    return ACCEPTED_RESPONSE;
  });
}

/**
 * Complete a password reset with a token from email.
 *
 * Validation happens in two phases: a non-locking pre-check (token lookup, policy and history,
 * which involve slow Argon2 work) and then a short transaction that re-locks the token and the
 * user, consumes the token, sets the password, invalidates all other reset tokens, clears any
 * lockout and revokes EVERY session of the account.
 */
export async function resetPassword(ctx: RequestContext, rawToken: string, newPassword: string): Promise<{ status: 'reset' }> {
  if (!isWellFormedToken(rawToken)) throw invalidToken();
  const tokenHash = hashPurposeToken('password_reset', rawToken);

  // Phase 1: read-only validation.
  const pre = await withTransaction(
    async (client) => {
      const t = await repo.lockRedeemableResetToken(tokenHash, client);
      if (!t) return undefined;
      const u = await repo.findUserById(t.user_id, client);
      return u ? { token: t, user: u } : undefined;
    },
    { isolation: 'READ COMMITTED' },
  );
  if (!pre || pre.user.status !== 'active') {
    await auditAuth(ctx, {
      action: AuditAction.PasswordResetFailed,
      targetUserId: pre?.user.id ?? null,
      actorId: null,
      metadata: { reason: pre ? 'account_not_active' : 'invalid_token' },
    });
    throw invalidToken();
  }
  const { user } = pre;

  const policy = evaluatePassword(newPassword, { email: user.email, fullName: user.full_name });
  const history = await repo.recentPasswordHashes(user.id, PASSWORD_POLICY.historyDepth);
  if (await matchesAnyHash([user.password_hash, ...history], newPassword)) throw passwordReused();

  const newHash = await hashPassword(newPassword);

  // Phase 2: atomic redemption.
  const done = await withTransaction(
    async (client) => {
      const t = await repo.lockRedeemableResetToken(tokenHash, client);
      if (!t || t.user_id !== user.id) return false;
      const locked = await repo.lockUser(user.id, client);
      if (!locked || locked.status !== 'active') return false;
      if (!(await repo.consumeResetToken(t.id, client))) return false;
      await repo.setPassword(user.id, newHash, client);
      await repo.pushPasswordHistory(user.id, locked.password_hash, PASSWORD_POLICY.historyDepth, client);
      await repo.invalidateResetTokens(user.id, client);
      await revokeAllSessions(user.id, undefined, client);
      await auditAuth(
        ctx,
        {
          action: AuditAction.PasswordResetCompleted,
          targetUserId: user.id,
          actorId: null,
          metadata: { userAgent: auditUserAgent(ctx) },
        },
        client,
      );
      await notifyUser(user.id, Template.PasswordResetCompleted, { at: new Date().toISOString() }, 'email', client);
      return true;
    },
    { isolation: 'READ COMMITTED' },
  );
  if (!done) {
    await auditAuth(ctx, {
      action: AuditAction.PasswordResetFailed,
      targetUserId: user.id,
      actorId: null,
      metadata: { reason: 'token_race' },
    });
    throw invalidToken();
  }
  return { status: 'reset' };
}
