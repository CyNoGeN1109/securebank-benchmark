import type { Request, Response } from 'express';
import { config, isProduction } from './config.js';
import { hashToken, randomToken } from './crypto.js';
import { query, queryOne, type Queryable } from './db.js';

export const SESSION_COOKIE = isProductionSafeName();
export const CSRF_COOKIE = 'sb_csrf';
export const CSRF_HEADER = 'x-csrf-token';

function isProductionSafeName(): string {
  // __Host- prefix forces Secure, Path=/ and no Domain in browsers. Only valid over HTTPS.
  return process.env.NODE_ENV === 'production' ? '__Host-sb_session' : 'sb_session';
}

export interface SessionRow {
  id: string;
  user_id: string;
  csrf_token_hash: string;
  mfa_verified: boolean;
  step_up_until: Date | null;
  created_at: Date;
  last_seen_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
}

export interface IssuedSession {
  sessionId: string;
  token: string;
  csrfToken: string;
}

/** Create a new session. Always call on login (prevents session fixation). */
export async function createSession(
  userId: string,
  opts: { mfaVerified: boolean; ip?: string | null; userAgent?: string | null },
  client?: Queryable,
): Promise<IssuedSession> {
  const token = randomToken(32);
  const csrfToken = randomToken(32);
  const row = await queryOne<{ id: string }>(
    `INSERT INTO sessions (user_id, token_hash, csrf_token_hash, mfa_verified, ip, user_agent, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(hours => $7))
     RETURNING id`,
    [userId, hashToken(token), hashToken(csrfToken), opts.mfaVerified, opts.ip ?? null,
      (opts.userAgent ?? '').slice(0, 512), config().SESSION_ABSOLUTE_HOURS],
    client,
  );
  return { sessionId: row!.id, token, csrfToken };
}

/** Look up an active (non-revoked, non-expired, non-idle) session by raw token and touch it. */
export async function resolveSession(token: string): Promise<SessionRow | undefined> {
  if (!token || token.length > 128) return undefined;
  return queryOne<SessionRow>(
    `UPDATE sessions SET last_seen_at = now()
     WHERE token_hash = $1
       AND expires_at > now()
       AND last_seen_at > now() - make_interval(mins => $2)
     RETURNING id, user_id, csrf_token_hash, mfa_verified, step_up_until, created_at, last_seen_at, expires_at, revoked_at`,
    [hashToken(token), config().SESSION_IDLE_MINUTES],
  );
}

export async function revokeSession(sessionId: string, client?: Queryable): Promise<void> {
  await query('UPDATE sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL', [sessionId], client);
}

/** Revoke every session of a user, optionally keeping one (e.g. the current). */
export async function revokeAllSessions(userId: string, exceptSessionId?: string, client?: Queryable): Promise<void> {
  await query(
    `UPDATE sessions SET revoked_at = now()
     WHERE user_id = $1 AND revoked_at IS NULL AND ($2::uuid IS NULL OR id <> $2::uuid)`,
    [userId, exceptSessionId ?? null],
    client,
  );
}

export async function markMfaVerified(sessionId: string, client?: Queryable): Promise<void> {
  await query('UPDATE sessions SET mfa_verified = true, step_up_until = now() + interval \'5 minutes\' WHERE id = $1',
    [sessionId], client);
}

export async function grantStepUp(sessionId: string, minutes = 5, client?: Queryable): Promise<void> {
  await query('UPDATE sessions SET step_up_until = now() + make_interval(mins => $2) WHERE id = $1',
    [sessionId, minutes], client);
}

export function setSessionCookies(res: Response, s: IssuedSession): void {
  const secure = isProduction();
  res.cookie(SESSION_COOKIE, s.token, {
    httpOnly: true,
    secure,
    sameSite: 'strict',
    path: '/',
    maxAge: config().SESSION_ABSOLUTE_HOURS * 3600 * 1000,
  });
  // Readable by the SPA so it can echo it in the X-CSRF-Token header (double submit, bound to session).
  res.cookie(CSRF_COOKIE, s.csrfToken, {
    httpOnly: false,
    secure,
    sameSite: 'strict',
    path: '/',
    maxAge: config().SESSION_ABSOLUTE_HOURS * 3600 * 1000,
  });
}

export function clearSessionCookies(res: Response): void {
  // Attributes must mirror setSessionCookies: browsers ignore a clearing Set-Cookie for a
  // __Host- cookie that lacks Secure.
  const base = { path: '/', secure: isProduction(), sameSite: 'strict' as const };
  res.clearCookie(SESSION_COOKIE, { ...base, httpOnly: true });
  res.clearCookie(CSRF_COOKIE, { ...base, httpOnly: false });
}

export function readSessionToken(req: Request): string | undefined {
  const v = req.cookies?.[SESSION_COOKIE];
  return typeof v === 'string' ? v : undefined;
}
