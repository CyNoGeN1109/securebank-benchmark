/** Typed error objects produced by the API client. UI code switches on `kind` / `code`. */

export type ApiErrorKind =
  | 'unauthorized'
  | 'forbidden'
  | 'step_up_required'
  | 'step_up_cancelled'
  | 'not_found'
  | 'conflict'
  | 'validation'
  | 'rate_limited'
  | 'server'
  | 'network'
  | 'protocol'
  | 'aborted';

export interface ApiErrorBody {
  code: string;
  message: string;
  details?: unknown;
}

export class ApiError extends Error {
  override readonly name = 'ApiError';
  constructor(
    readonly kind: ApiErrorKind,
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }

  get isRetryable(): boolean {
    return this.kind === 'network' || this.kind === 'rate_limited' || (this.kind === 'server' && this.status >= 502);
  }

  /** Field-level messages from zod-style `details` ({ fieldErrors: { field: [msg] } } or [{path, message}]). */
  fieldErrors(): Record<string, string> {
    const out: Record<string, string> = {};
    const d = this.details as unknown;
    if (d && typeof d === 'object' && !Array.isArray(d)) {
      const fe = (d as { fieldErrors?: unknown }).fieldErrors;
      if (fe && typeof fe === 'object') {
        for (const [k, v] of Object.entries(fe as Record<string, unknown>)) {
          if (Array.isArray(v) && typeof v[0] === 'string') out[k] = v[0].slice(0, 200);
        }
      }
    } else if (Array.isArray(d)) {
      for (const issue of d) {
        if (issue && typeof issue === 'object') {
          const path = (issue as { path?: unknown }).path;
          const msg = (issue as { message?: unknown }).message;
          const key = Array.isArray(path) ? path.join('.') : typeof path === 'string' ? path : '';
          if (key && typeof msg === 'string' && !(key in out)) out[key] = msg.slice(0, 200);
        }
      }
    }
    return out;
  }
}

/**
 * 401 codes that mean "the credential you just presented was wrong" (wrong current password on
 * step-up / password change, wrong TOTP code on MFA enable/disable), NOT "your session is gone".
 * They must not trigger the session-expired redirect.
 */
const REAUTH_FAILURE_CODES = new Set(['INVALID_CREDENTIALS', 'INVALID_CODE']);

function kindForStatus(status: number, code: string): ApiErrorKind {
  if (status === 401) return REAUTH_FAILURE_CODES.has(code) ? 'validation' : 'unauthorized';
  if (status === 403) return code === 'STEP_UP_REQUIRED' ? 'step_up_required' : 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 400 || status === 413 || status === 415 || status === 422) return 'validation';
  if (status === 429) return 'rate_limited';
  return 'server';
}

const GENERIC_MESSAGES: Partial<Record<ApiErrorKind, string>> = {
  unauthorized: 'Your session has ended. Please sign in again.',
  forbidden: 'You do not have permission to do that.',
  not_found: 'We could not find what you were looking for.',
  server: 'Something went wrong on our side. Please try again.',
};

/** Parse an error response body defensively; never trust its shape. */
export function errorFromResponse(status: number, body: unknown, retryAfter: string | null): ApiError {
  let code = `HTTP_${status}`;
  let message = '';
  let details: unknown;
  if (body && typeof body === 'object' && 'error' in body) {
    const e = (body as { error: unknown }).error;
    if (e && typeof e === 'object') {
      const c = (e as { code?: unknown }).code;
      const m = (e as { message?: unknown }).message;
      if (typeof c === 'string' && /^[A-Z0-9_]{1,64}$/.test(c)) code = c;
      if (typeof m === 'string') message = m.slice(0, 300);
      details = (e as { details?: unknown }).details;
    }
  }
  const kind = kindForStatus(status, code);
  let retryAfterSeconds: number | undefined;
  if (kind === 'rate_limited') {
    const n = retryAfter ? Number.parseInt(retryAfter, 10) : NaN;
    retryAfterSeconds = Number.isFinite(n) && n > 0 && n < 86400 ? n : undefined;
    message = retryAfterSeconds
      ? `Too many attempts. Please wait ${formatWait(retryAfterSeconds)} and try again.`
      : 'Too many attempts. Please wait a moment and try again.';
  }
  if (!message) message = GENERIC_MESSAGES[kind] ?? 'The request could not be completed.';
  if (kind === 'server') message = GENERIC_MESSAGES.server!;
  return new ApiError(kind, status, code, message, details, retryAfterSeconds);
}

function formatWait(s: number): string {
  if (s < 60) return `${s} second${s === 1 ? '' : 's'}`;
  const m = Math.ceil(s / 60);
  return `${m} minute${m === 1 ? '' : 's'}`;
}

export function isApiError(e: unknown): e is ApiError {
  return e instanceof ApiError;
}

/** Human message for any thrown value, never exposing stack traces or internals. */
export function messageOf(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  return 'Something went wrong. Please try again.';
}
