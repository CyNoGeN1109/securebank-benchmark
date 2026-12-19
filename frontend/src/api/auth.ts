/** /api/auth: unauthenticated and pre-MFA flows (backend modules/auth/routes.ts buildAuthRouter). */
import { api } from './client';
import type { LoginResult, SessionState } from './types';

export interface RegisterInput {
  email: string;
  password: string;
  fullName: string;
  /** E.164, e.g. +14155550123. */
  phone?: string;
}

/** Uniform 202 body of register / resend / forgot (never reveals whether the email exists). */
export interface AcceptedResponse {
  status: 'accepted';
  message: string;
}

export const authApi = {
  /** Lightweight session probe; never 401s. */
  session: (signal?: AbortSignal) =>
    api.get<SessionState>('/api/auth/session', { signal, redirectOnUnauthorized: false }),

  register: (input: RegisterInput) =>
    api.post<AcceptedResponse>('/api/auth/register', input, { redirectOnUnauthorized: false }),

  /** Requires the account password; every failure is a uniform 400 INVALID_TOKEN. No session is created. */
  verifyEmail: (token: string, password: string) =>
    api.post<{ status: 'verified' }>('/api/auth/verify-email', { token, password }, { redirectOnUnauthorized: false }),

  resendVerification: (email: string) =>
    api.post<AcceptedResponse>('/api/auth/verify-email/resend', { email }, { redirectOnUnauthorized: false }),

  login: (email: string, password: string) =>
    api.post<LoginResult>('/api/auth/login', { email, password }, { redirectOnUnauthorized: false, allowStepUp: false }),

  verifyMfa: (code: string) =>
    api.post<LoginResult>('/api/auth/mfa/verify', { code }, { redirectOnUnauthorized: false, allowStepUp: false }),

  /** 204 No Content. */
  logout: () => api.post<void>('/api/auth/logout', {}, { redirectOnUnauthorized: false, allowStepUp: false }),

  forgotPassword: (email: string) =>
    api.post<AcceptedResponse>('/api/auth/password/forgot', { email }, { redirectOnUnauthorized: false }),

  resetPassword: (token: string, newPassword: string) =>
    api.post<{ status: 'reset' }>('/api/auth/password/reset', { token, newPassword }, { redirectOnUnauthorized: false }),

  /** Never itself triggers the step-up modal (it IS the step-up). */
  stepUp: (input: { password: string } | { code: string }) =>
    api.post<{ stepUpUntil: string }>('/api/auth/step-up', input, { allowStepUp: false }),
};
