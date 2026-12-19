/**
 * Self-service account management for the authenticated user (`/api/me`): profile, password
 * change, session management and the security event feed.
 *
 * Every function derives the subject exclusively from the authenticated request context; no
 * user id is ever accepted from the client. Object-level operations (revoking a session) are
 * scoped with `WHERE id = $1 AND user_id = $2` and return 404 for anything not owned.
 *
 * @module auth/accountService
 */
import { withTransaction } from '../../core/db.js';
import { conflict, notFound, unauthorized } from '../../core/errors.js';
import { revokeAllSessions } from '../../core/session.js';
import { PASSWORD_POLICY } from './config.js';
import { AuditAction, SECURITY_EVENT_LABELS, Template } from './constants.js';
import { auditAuth, auditUserAgent, notifyUser, type RequestContext } from './context.js';
import { decodeSeqCursor, decodeSessionCursor, encodeSeqCursor, encodeSessionCursor } from './cursor.js';
import { passwordReused, reauthFailed, weakPassword } from './errors.js';
import { evaluatePassword, hashPassword, matchesAnyHash, verifyPassword } from './password.js';
import {
  presentProfile,
  presentSecurityEvent,
  presentSession,
  type ProfileDto,
  type SecurityEventDto,
  type SessionDto,
} from './presenters.js';
import * as repo from './repo.js';
import type { ListQuery, UpdateProfileBody } from './schemas.js';
import { registerAuthFailure } from './service.js';

/** A keyset-paginated page. */
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

function self(ctx: RequestContext): { userId: string; sessionId: string } {
  if (!ctx.userId || !ctx.sessionId) throw unauthorized();
  return { userId: ctx.userId, sessionId: ctx.sessionId };
}

// =============================================================================================
// Profile
// =============================================================================================

/** The authenticated user's profile. */
export async function getProfile(ctx: RequestContext): Promise<ProfileDto> {
  const { userId } = self(ctx);
  const row = await repo.findProfile(userId);
  if (!row) throw unauthorized();
  return presentProfile(row);
}

/**
 * Update editable profile fields (full name, phone). Email and role are not editable here.
 * The audit record lists which fields changed, never their values.
 */
export async function updateProfile(ctx: RequestContext, patch: UpdateProfileBody): Promise<ProfileDto> {
  const { userId } = self(ctx);
  const row = await withTransaction(
    async (client) => {
      const before = await repo.lockUser(userId, client);
      if (!before) throw unauthorized();
      const changed: string[] = [];
      if (patch.fullName !== undefined && patch.fullName !== before.full_name) changed.push('fullName');
      if (patch.phone !== undefined && patch.phone !== before.phone) changed.push('phone');
      const updated = await repo.updateProfile(userId, { fullName: patch.fullName, phone: patch.phone }, client);
      if (!updated) throw unauthorized();
      if (changed.length > 0) {
        await auditAuth(ctx, { action: AuditAction.ProfileUpdated, targetUserId: userId, metadata: { fields: changed } }, client);
        await notifyUser(userId, Template.ProfileChanged, { fields: changed }, 'email', client);
      }
      return updated;
    },
    { isolation: 'READ COMMITTED' },
  );
  return presentProfile(row);
}

// =============================================================================================
// Password change
// =============================================================================================

/**
 * Change the password of the authenticated user (route requires step-up).
 *
 * The current password is re-verified even though step-up is fresh: a step-up obtained with a
 * TOTP code alone must not be enough to replace the knowledge factor. The new password must pass
 * the policy and must not match the current or recent passwords. On success every OTHER session
 * is revoked and outstanding reset links are invalidated.
 */
export async function changePassword(
  ctx: RequestContext,
  currentPassword: string,
  newPassword: string,
): Promise<{ status: 'changed'; revokedSessions: number }> {
  const { userId, sessionId } = self(ctx);
  const user = await repo.findUserById(userId);
  if (!user) throw unauthorized();
  if (repo.isTemporarilyLocked(user)) {
    await auditAuth(ctx, { action: AuditAction.PasswordChangeFailed, targetUserId: userId, metadata: { reason: 'temporarily_locked' } });
    throw reauthFailed();
  }

  if (!(await verifyPassword(user.password_hash, currentPassword))) {
    await auditAuth(ctx, { action: AuditAction.PasswordChangeFailed, targetUserId: userId, metadata: { reason: 'bad_password' } });
    await registerAuthFailure(ctx, userId, 'bad_current_password');
    throw reauthFailed();
  }

  const policy = evaluatePassword(newPassword, { email: user.email, fullName: user.full_name });
  if (!policy.ok) throw weakPassword(policy.violations);
  const history = await repo.recentPasswordHashes(userId, PASSWORD_POLICY.historyDepth);
  if (await matchesAnyHash([user.password_hash, ...history], newPassword)) throw passwordReused();

  const newHash = await hashPassword(newPassword);
  const revoked = await withTransaction(
    async (client) => {
      const locked = await repo.lockUser(userId, client);
      // Compare-and-swap: abort if the password changed concurrently (e.g. a reset completed).
      if (!locked || locked.password_hash !== user.password_hash) throw conflict('Password was changed concurrently');
      const others = await repo.countOtherActiveSessions(userId, sessionId, client);
      await repo.setPassword(userId, newHash, client);
      await repo.pushPasswordHistory(userId, user.password_hash, PASSWORD_POLICY.historyDepth, client);
      await repo.invalidateResetTokens(userId, client);
      await revokeAllSessions(userId, sessionId, client);
      await auditAuth(
        ctx,
        {
          action: AuditAction.PasswordChanged,
          targetUserId: userId,
          metadata: { revokedCount: others, userAgent: auditUserAgent(ctx) },
        },
        client,
      );
      await notifyUser(userId, Template.PasswordChanged, { at: new Date().toISOString() }, 'email', client);
      return others;
    },
    { isolation: 'READ COMMITTED' },
  );
  return { status: 'changed', revokedSessions: revoked };
}

// =============================================================================================
// Sessions
// =============================================================================================

/** Active sessions of the authenticated user, newest first. */
export async function listSessions(ctx: RequestContext, q: ListQuery): Promise<Page<SessionDto>> {
  const { userId, sessionId } = self(ctx);
  const after = q.cursor ? decodeSessionCursor(q.cursor) : null;
  const rows = await repo.listActiveSessions(userId, q.limit + 1, after ? { createdAt: after.t, id: after.id } : null);
  const page = rows.slice(0, q.limit);
  const last = page[page.length - 1];
  return {
    items: page.map((r) => presentSession(r, sessionId)),
    nextCursor: rows.length > q.limit && last ? encodeSessionCursor(new Date(last.created_at), last.id) : null,
  };
}

/**
 * Revoke one of the user's own sessions. Sessions of other users are indistinguishable from
 * non-existent ones (404).
 *
 * @returns whether the revoked session was the current one (caller clears cookies).
 */
export async function revokeOwnSession(ctx: RequestContext, targetSessionId: string): Promise<{ current: boolean }> {
  const { userId, sessionId } = self(ctx);
  const ok = await repo.revokeOwnedSession(userId, targetSessionId);
  if (!ok) throw notFound('Session not found');
  await auditAuth(ctx, {
    action: AuditAction.SessionRevoked,
    targetUserId: userId,
    metadata: { sessionId: targetSessionId, current: targetSessionId === sessionId },
  });
  return { current: targetSessionId === sessionId };
}

/** Revoke every session of the user except the current one. */
export async function revokeOtherSessions(ctx: RequestContext): Promise<{ revokedCount: number }> {
  const { userId, sessionId } = self(ctx);
  const count = await withTransaction(
    async (client) => {
      const n = await repo.countOtherActiveSessions(userId, sessionId, client);
      await revokeAllSessions(userId, sessionId, client);
      await auditAuth(ctx, { action: AuditAction.OtherSessionsRevoked, targetUserId: userId, metadata: { revokedCount: n } }, client);
      return n;
    },
    { isolation: 'READ COMMITTED' },
  );
  if (count > 0) await notifyUser(userId, Template.AllSessionsRevoked, { revokedCount: count }, 'email');
  return { revokedCount: count };
}

// =============================================================================================
// Security events
// =============================================================================================

const VISIBLE_ACTIONS = Object.freeze(Object.keys(SECURITY_EVENT_LABELS));

/** The authenticated user's own security events (allow-listed auth actions only). */
export async function listSecurityEvents(ctx: RequestContext, q: ListQuery): Promise<Page<SecurityEventDto>> {
  const { userId } = self(ctx);
  const before = q.cursor ? decodeSeqCursor(q.cursor).s : null;
  const rows = await repo.listSecurityEvents(userId, VISIBLE_ACTIONS, q.limit + 1, before);
  const page = rows.slice(0, q.limit);
  const last = page[page.length - 1];
  return {
    items: page.map((r) => presentSecurityEvent(r, userId)),
    nextCursor: rows.length > q.limit && last ? encodeSeqCursor(last.seq) : null,
  };
}
