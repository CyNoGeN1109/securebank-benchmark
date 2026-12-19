/**
 * Response shaping. Every client-facing object of this module is built here from an explicit
 * allow list of fields; database rows are never passed through to `res.json` directly, so a new
 * column (e.g. a secret) can never leak by accident.
 *
 * @module auth/presenters
 */
import { SECURITY_EVENT_LABELS, SECURITY_EVENT_METADATA_KEYS } from './constants.js';
import type { ProfileRow, SecurityEventRow, SessionListRow } from './repo.js';

/** Profile as returned by GET/PATCH /api/me. */
export interface ProfileDto {
  id: string;
  email: string;
  fullName: string;
  phone: string | null;
  role: string;
  mfaEnabled: boolean;
  emailVerified: boolean;
  passwordChangedAt: string;
  createdAt: string;
}

export function presentProfile(row: ProfileRow): ProfileDto {
  return {
    id: row.id,
    email: row.email,
    fullName: row.full_name,
    phone: row.phone,
    role: row.role,
    mfaEnabled: row.totp_enabled,
    emailVerified: row.email_verified_at != null,
    passwordChangedAt: new Date(row.password_changed_at).toISOString(),
    createdAt: new Date(row.created_at).toISOString(),
  };
}

/** One entry of GET /api/me/sessions. */
export interface SessionDto {
  id: string;
  current: boolean;
  mfaVerified: boolean;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  ip: string | null;
  userAgent: string | null;
}

export function presentSession(row: SessionListRow, currentSessionId: string): SessionDto {
  return {
    id: row.id,
    current: row.id === currentSessionId,
    mfaVerified: row.mfa_verified,
    createdAt: new Date(row.created_at).toISOString(),
    lastSeenAt: new Date(row.last_seen_at).toISOString(),
    expiresAt: new Date(row.expires_at).toISOString(),
    ip: row.ip,
    userAgent: row.user_agent ? row.user_agent.slice(0, 256) : null,
  };
}

/** One entry of GET /api/me/security-events. */
export interface SecurityEventDto {
  id: string;
  type: string;
  description: string;
  occurredAt: string;
  ip: string | null;
  details: Record<string, string | number | boolean | string[]>;
}

/** Keep only allow-listed, primitive (or string array) metadata values. */
function filterMetadata(meta: unknown): SecurityEventDto['details'] {
  const out: SecurityEventDto['details'] = {};
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return out;
  for (const [k, v] of Object.entries(meta as Record<string, unknown>)) {
    if (!SECURITY_EVENT_METADATA_KEYS.has(k)) continue;
    if (typeof v === 'string') out[k] = v.slice(0, 200);
    else if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'boolean') out[k] = v;
    else if (Array.isArray(v) && v.every((x) => typeof x === 'string')) out[k] = (v as string[]).slice(0, 10);
  }
  return out;
}

/**
 * Present an audit row to its subject. The IP is shown only for events performed by the user
 * themself or by an unauthenticated party (e.g. failed sign-in attempts); events performed by
 * another principal (staff) never expose that principal's identity or address.
 */
export function presentSecurityEvent(row: SecurityEventRow, userId: string): SecurityEventDto {
  const showIp = row.actor_id == null || row.actor_id === userId;
  return {
    id: row.seq,
    type: row.action,
    description: SECURITY_EVENT_LABELS[row.action] ?? 'Security event',
    occurredAt: new Date(row.occurred_at).toISOString(),
    ip: showIp ? row.ip : null,
    details: filterMetadata(row.metadata),
  };
}
