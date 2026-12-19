/**
 * Request -> Actor conversion and small request helpers shared by route handlers.
 */
import type { Request } from 'express';
import { authOf } from '../../core/auth.js';
import type { Actor } from './types.js';

/** Build the customer actor for an authenticated request. */
export function actorOf(req: Request): Actor {
  const auth = authOf(req);
  const until = auth.stepUpUntil ? new Date(auth.stepUpUntil).getTime() : 0;
  return {
    userId: auth.userId,
    role: auth.role,
    sessionId: auth.sessionId,
    ip: req.ip ?? null,
    stepUpValid: until > Date.now(),
    channel: 'customer',
  };
}

/** Actor used by background jobs acting on a customer's standing instruction. */
export function systemActorFor(userId: string): Actor {
  return { userId, role: 'customer', sessionId: null, ip: null, stepUpValid: false, channel: 'system' };
}

/** Rate-limit key: the authenticated user, falling back to the client IP. */
export function userKey(req: Request): string {
  return req.auth?.userId ?? `ip:${req.ip ?? 'unknown'}`;
}
