import type { Request } from 'express';
import type { Role } from '../../../core/auth.js';
import { withTransaction } from '../../../core/db.js';
import { AppError, conflict, forbidden, notFound, unprocessable } from '../../../core/errors.js';
import { notify } from '../../../core/notify.js';
import { auditAdmin } from '../auditTrail.js';
import { decodeCursor, page, timeIdCursor } from '../cursor.js';
import { presentUserDetail, presentUserSummary, type UserDetailDto, type UserSummaryDto } from '../presenters.js';
import { actorOf, assertCanActOn, canAssignRole, isStaffRole } from '../rbac.js';
import * as accountsRepo from '../repo/accounts.repo.js';
import * as usersRepo from '../repo/users.repo.js';
import type { UserSearchQuery } from '../schemas.js';
import { lockActor } from './actorGuard.js';

/**
 * Back-office user management: search, detail view, lock/unlock, forced sign-out and role
 * changes.
 *
 * Invariants enforced here (in addition to route-level permissions):
 *  - Staff may only mutate users ranked strictly below them and never themselves
 *    ({@link assertCanActOn}).
 *  - Every mutation runs in a SERIALIZABLE transaction that locks the target row, re-validates
 *    the actor ({@link lockActor}) and writes the audit record atomically with the change.
 *  - Locking or changing the role of a user revokes all of their sessions in the same
 *    transaction, so the effect is immediate.
 *  - Every read of customer data is audited before the data is returned (fail closed).
 */

export async function searchUsers(
  req: Request,
  q: UserSearchQuery,
): Promise<{ items: UserSummaryDto[]; nextCursor: string | null }> {
  const after = decodeCursor(q.cursor, timeIdCursor);
  const rows = await usersRepo.searchUsers({
    q: q.q,
    role: q.role,
    status: q.status,
    after: after ? { ts: after[0], id: after[1] } : undefined,
    fetch: q.limit + 1,
  });
  const result = page(rows, q.limit, presentUserSummary, (r) => [r.cursor_ts, r.id]);
  await auditAdmin(req, {
    action: 'users.search',
    metadata: {
      query: q.q ?? null,
      role: q.role ?? null,
      status: q.status ?? null,
      paged: q.cursor !== undefined,
      resultCount: result.items.length,
    },
  });
  return result;
}

export async function getUserDetail(req: Request, userId: string): Promise<UserDetailDto> {
  const user = await usersRepo.findUserById(userId);
  if (!user) throw notFound();
  const [accounts, sessions, lastSession] = await Promise.all([
    accountsRepo.listAccountsByOwner(user.id),
    usersRepo.countActiveSessions(user.id),
    usersRepo.lastLoginAt(user.id),
  ]);
  await auditAdmin(req, {
    action: 'user.view',
    targetType: 'user',
    targetId: user.id,
    metadata: { accountCount: accounts.length },
  });
  return presentUserDetail(user, accounts, sessions, lastSession);
}

/**
 * Administratively lock a user: blocks sign-in (core auth only admits `active` users) and
 * revokes every live session immediately.
 */
export async function lockUser(req: Request, userId: string): Promise<UserSummaryDto> {
  const actor = actorOf(req);
  return withTransaction(async (client) => {
    const current = await lockActor(client, actor, 'users:lock');
    const target = await usersRepo.lockUserById(client, userId);
    if (!target) throw notFound();
    assertCanActOn(current, target);
    if (target.status === 'locked') throw conflict('User is already locked');
    if (target.status === 'closed') throw unprocessable('Closed users cannot be locked', 'USER_CLOSED');
    if (!(await usersRepo.updateUserStatus(client, target.id, target.status, 'locked', false))) {
      throw conflict('User status changed concurrently');
    }
    const revoked = await usersRepo.revokeUserSessions(client, target.id);
    await notify(target.id, 'account_locked_by_staff', {}, 'email', client);
    await auditAdmin(
      req,
      {
        action: 'user.lock',
        targetType: 'user',
        targetId: target.id,
        metadata: { fromStatus: target.status, sessionsRevoked: revoked, targetRole: target.role },
      },
      client,
    );
    return presentUserSummary({ ...target, status: 'locked' });
  });
}

/**
 * Unlock a previously locked user. Users who never verified their email go back to
 * `pending_verification` rather than `active`. Brute-force counters are reset.
 */
export async function unlockUser(req: Request, userId: string): Promise<UserSummaryDto> {
  const actor = actorOf(req);
  return withTransaction(async (client) => {
    const current = await lockActor(client, actor, 'users:lock');
    const target = await usersRepo.lockUserById(client, userId);
    if (!target) throw notFound();
    assertCanActOn(current, target);
    if (target.status !== 'locked') throw conflict('User is not locked');
    const next = target.email_verified_at ? 'active' : 'pending_verification';
    if (!(await usersRepo.updateUserStatus(client, target.id, 'locked', next, true))) {
      throw conflict('User status changed concurrently');
    }
    await notify(target.id, 'account_unlocked_by_staff', {}, 'email', client);
    await auditAdmin(
      req,
      {
        action: 'user.unlock',
        targetType: 'user',
        targetId: target.id,
        metadata: { toStatus: next, targetRole: target.role },
      },
      client,
    );
    return presentUserSummary({ ...target, status: next, failed_logins: 0, locked_until: null });
  });
}

/** Force sign-out of a user everywhere (e.g. suspected account takeover). */
export async function revokeSessions(req: Request, userId: string): Promise<{ revoked: number }> {
  const actor = actorOf(req);
  return withTransaction(async (client) => {
    const current = await lockActor(client, actor, 'users:sessions:revoke');
    const target = await usersRepo.lockUserById(client, userId);
    if (!target) throw notFound();
    assertCanActOn(current, target);
    const revoked = await usersRepo.revokeUserSessions(client, target.id);
    await notify(target.id, 'sessions_revoked_by_staff', { count: revoked }, 'email', client);
    await auditAdmin(
      req,
      {
        action: 'user.sessions_revoke',
        targetType: 'user',
        targetId: target.id,
        metadata: { sessionsRevoked: revoked, targetRole: target.role },
      },
      client,
    );
    return { revoked };
  });
}

/**
 * Change a user's role (admin only).
 *
 * Rules: not on oneself; only on users ranked below the actor; the new role must rank below
 * the actor (admins are provisioned out-of-band); closed users cannot change role; staff roles
 * are only granted to users with TOTP enabled (409 MFA_REQUIRED); the system
 * must keep at least one active admin. All of the target's sessions are revoked so the new
 * privileges (or their loss) apply from the next sign-in.
 */
export async function changeRole(req: Request, userId: string, newRole: Role): Promise<UserSummaryDto> {
  const actor = actorOf(req);
  if (actor.id === userId) throw forbidden('Staff cannot change their own role');
  return withTransaction(async (client) => {
    const current = await lockActor(client, actor, 'users:role');
    const target = await usersRepo.lockUserById(client, userId);
    if (!target) throw notFound();
    assertCanActOn(current, target);
    if (!canAssignRole(current.role, newRole)) throw forbidden('You cannot assign this role');
    if (target.role === newRole) throw conflict('User already has this role');
    if (target.status === 'closed') throw unprocessable('Closed users cannot change role', 'USER_CLOSED');
    // Staff sign-in requires MFA; never provision a staff role on an account without TOTP.
    if (isStaffRole(newRole) && !target.totp_enabled) {
      throw new AppError(409, 'MFA_REQUIRED', 'The user must enable two-factor authentication before receiving a staff role');
    }
    if (target.role === 'admin' && (await usersRepo.countOtherActiveAdmins(client, target.id)) < 1) {
      throw unprocessable('At least one active admin must remain', 'LAST_ADMIN');
    }
    if (!(await usersRepo.updateUserRole(client, target.id, target.role, newRole))) {
      throw conflict('User role changed concurrently');
    }
    const revoked = await usersRepo.revokeUserSessions(client, target.id);
    await notify(target.id, 'role_changed', { role: newRole }, 'email', client);
    await auditAdmin(
      req,
      {
        action: 'user.role_change',
        targetType: 'user',
        targetId: target.id,
        metadata: { fromRole: target.role, toRole: newRole, sessionsRevoked: revoked },
      },
      client,
    );
    return presentUserSummary({ ...target, role: newRole });
  });
}
