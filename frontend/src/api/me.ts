/** /api/me: profile, password, MFA and session management (backend modules/auth/routes.ts buildMeRouter). */
import { api, seg } from './client';
import type { Me, MfaSetup, MfaStatus, SecurityEvent, SessionInfo, Page, PageQuery } from './types';

export const meApi = {
  /** Probe used at boot; a 401 here simply means "signed out". */
  get: (signal?: AbortSignal) => api.get<Me>('/api/me', { signal, redirectOnUnauthorized: false }),

  update: (patch: { fullName?: string; phone?: string | null }) => api.patch<Me>('/api/me', patch),

  /** Step-up protected. Signs out every other session. */
  changePassword: (currentPassword: string, newPassword: string) =>
    api.post<{ status: 'changed'; revokedSessions: number }>('/api/me/password', { currentPassword, newPassword }),

  mfaStatus: (signal?: AbortSignal) => api.get<MfaStatus>('/api/me/mfa', { signal }),
  /** Step-up protected. */
  mfaSetup: () => api.post<MfaSetup>('/api/me/mfa/setup', {}),
  mfaEnable: (code: string) => api.post<{ recoveryCodes: string[] }>('/api/me/mfa/enable', { code }),
  /** Step-up protected. Accepts a TOTP or a recovery code. */
  mfaDisable: (code: string) => api.post<{ status: 'disabled' }>('/api/me/mfa/disable', { code }),
  /** Step-up protected. Invalidates all previous recovery codes. */
  regenerateRecoveryCodes: () => api.post<{ recoveryCodes: string[] }>('/api/me/mfa/recovery-codes', {}),

  sessions: (q: PageQuery = {}, signal?: AbortSignal) =>
    api.get<Page<SessionInfo>>('/api/me/sessions', { query: { limit: q.limit, cursor: q.cursor }, signal }),
  /** 204 No Content. */
  revokeSession: (id: string) => api.del<void>(`/api/me/sessions/${seg(id)}`),
  revokeOtherSessions: () => api.post<{ revokedCount: number }>('/api/me/sessions/revoke-others', {}),

  securityEvents: (q: PageQuery = {}, signal?: AbortSignal) =>
    api.get<Page<SecurityEvent>>('/api/me/security-events', { query: { limit: q.limit, cursor: q.cursor }, signal }),
};
