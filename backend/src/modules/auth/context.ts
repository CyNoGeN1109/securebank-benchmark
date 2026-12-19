/**
 * Request context and cross-cutting helpers for the auth module.
 *
 * Services never receive the Express `Request`; routes extract a small, explicit
 * {@link RequestContext} instead. This keeps services unit-testable and makes it obvious which
 * request attributes can influence security decisions (only IP, user agent and the resolved
 * session, never arbitrary headers).
 *
 * @module auth/context
 */
import type { Request } from 'express';
import { audit } from '../../core/audit.js';
import type { Role } from '../../core/auth.js';
import type { Queryable } from '../../core/db.js';
import { logger } from '../../core/logger.js';
import { notify } from '../../core/notify.js';
import type { AuditActionName } from './constants.js';

/** Maximum stored user-agent length (matches core session truncation). */
const UA_MAX = 512;
/** Maximum user-agent length copied into audit metadata. */
const UA_AUDIT_MAX = 200;

/** The request attributes the auth services are allowed to see. */
export interface RequestContext {
  ip: string | null;
  userAgent: string;
  /** Present when the request carries a resolved session (MFA-verified or not). */
  sessionId: string | null;
  userId: string | null;
  role: Role | null;
  mfaVerified: boolean;
}

/** Build the context from an Express request (after core loadSession). */
export function contextOf(req: Request): RequestContext {
  const ua = req.get('user-agent') ?? '';
  return {
    ip: req.ip ?? null,
    userAgent: ua.slice(0, UA_MAX),
    sessionId: req.auth?.sessionId ?? null,
    userId: req.auth?.userId ?? null,
    role: req.auth?.role ?? null,
    mfaVerified: req.auth?.mfaVerified ?? false,
  };
}

/** Short user agent for audit metadata. */
export function auditUserAgent(ctx: RequestContext): string {
  return ctx.userAgent.slice(0, UA_AUDIT_MAX);
}

/** Parameters for {@link auditAuth}. */
export interface AuthAuditEvent {
  action: AuditActionName;
  /** The user the event is about (becomes target_type='user', target_id=<id>). */
  targetUserId?: string | null;
  /** Actor override. Defaults to the authenticated user of the request, or null. */
  actorId?: string | null;
  actorRole?: Role | null;
  metadata?: Record<string, unknown>;
}

/**
 * Append an auth event to the hash-chained audit log. Metadata must never contain secrets
 * (passwords, tokens, codes, TOTP secrets); callers pass only identifiers and reasons.
 */
export async function auditAuth(ctx: RequestContext, ev: AuthAuditEvent, client?: Queryable): Promise<void> {
  const actorId = ev.actorId !== undefined ? ev.actorId : ctx.userId;
  const actorRole = ev.actorRole !== undefined ? ev.actorRole : actorId && actorId === ctx.userId ? ctx.role : null;
  await audit(
    {
      actorId: actorId ?? null,
      actorRole: actorRole ?? null,
      action: ev.action,
      ...(ev.targetUserId ? { targetType: 'user', targetId: ev.targetUserId } : {}),
      ip: ctx.ip,
      metadata: ev.metadata ?? {},
    },
    client,
  );
}

/**
 * Enqueue a notification. Failures outside a transaction are logged and swallowed so that a
 * notification outage cannot turn into an authentication oracle or a denial of service; inside
 * a transaction (client provided) failures propagate so the whole unit rolls back.
 */
export async function notifyUser(
  userId: string,
  template: string,
  payload: Record<string, unknown>,
  channel: 'email' | 'sms' | 'push' | 'inapp',
  client?: Queryable,
): Promise<void> {
  if (client) {
    await notify(userId, template, payload, channel, client);
    return;
  }
  try {
    await notify(userId, template, payload, channel);
  } catch (err) {
    logger.error({ err: (err as Error).message, template }, 'auth notification enqueue failed');
  }
}

/** Sleep helper. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run `fn` and make sure the overall call takes at least `floorMs`. Used on endpoints whose
 * branches (account exists / does not exist) must be indistinguishable by timing. The floor is
 * applied on both success and failure.
 */
export async function withMinimumDuration<T>(floorMs: number, fn: () => Promise<T>): Promise<T> {
  const started = process.hrtime.bigint();
  const pad = async () => {
    const elapsedMs = Number((process.hrtime.bigint() - started) / 1_000_000n);
    if (elapsedMs < floorMs) await sleep(floorMs - elapsedMs);
  };
  try {
    const result = await fn();
    await pad();
    return result;
  } catch (e) {
    await pad();
    throw e;
  }
}
