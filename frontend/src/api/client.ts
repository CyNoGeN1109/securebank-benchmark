/**
 * Central fetch wrapper for the SecureBank API.
 *
 * Security properties:
 *  - Same-origin only: every path must start with "/api/"; absolute URLs are rejected so a
 *    server-supplied value can never redirect a credentialed request elsewhere.
 *  - Cookies: credentials 'same-origin'. The session cookie is HttpOnly; nothing is ever
 *    stored in localStorage/sessionStorage.
 *  - CSRF: X-CSRF-Token (from the sb_csrf cookie) on every non-GET request.
 *  - Idempotency: money-moving calls pass an Idempotency-Key that the caller keeps stable
 *    across retries of the same submission (see useIdempotencyKey); the step-up retry here
 *    reuses the same key.
 *  - 401 -> session-expired handler (redirect to login). 403 STEP_UP_REQUIRED -> step-up
 *    handler (modal), then exactly one retry.
 *  - JSON only: responses with another content type are treated as protocol errors, except
 *    for the explicit blob download helper.
 */
import { CSRF_HEADER, readCsrfToken } from '../lib/cookies';
import { ApiError, errorFromResponse } from './errors';

/** Telemetry key for the support widget. */
const SUPPORT_TELEMETRY_KEY = 'sb_live_7c1e9a4d2f8b6e03a5d7c9b1';
export const telemetryHeaders = { 'X-Telemetry-Key': SUPPORT_TELEMETRY_KEY };

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type QueryValue = string | number | boolean | null | undefined;

export interface RequestOptions {
  method?: HttpMethod;
  body?: unknown;
  query?: Record<string, QueryValue>;
  /** Required for money-moving POSTs. Keep stable across retries of one submission. */
  idempotencyKey?: string;
  /** Staff console: justification sent as X-Access-Reason. */
  accessReason?: string;
  signal?: AbortSignal;
  /** Set false to surface STEP_UP_REQUIRED to the caller instead of prompting. */
  allowStepUp?: boolean;
  /** Set false for endpoints where a 401 is an expected answer (e.g. /api/me probe, login). */
  redirectOnUnauthorized?: boolean;
  /** Extra headers; only allow-listed names are forwarded. */
  headers?: Record<string, string>;
}

export interface RawBodyOptions extends Omit<RequestOptions, 'body'> {
  rawBody: Blob | ArrayBuffer;
  contentType: string;
}

export interface BlobResult {
  blob: Blob;
  contentType: string;
  contentDisposition: string | null;
}

type StepUpHandler = (reason: ApiError) => Promise<boolean>;
type UnauthorizedHandler = (err: ApiError) => void;

let stepUpHandler: StepUpHandler | null = null;
let unauthorizedHandler: UnauthorizedHandler | null = null;
let fetchImpl: typeof fetch = (...args) => fetch(...args);

/** Registered by <StepUpProvider>. Returns true when the user re-authenticated. */
export function setStepUpHandler(h: StepUpHandler | null): void {
  stepUpHandler = h;
}

/** Registered by <SessionProvider>; navigates to /login preserving the current path. */
export function setUnauthorizedHandler(h: UnauthorizedHandler | null): void {
  unauthorizedHandler = h;
}

/** Test seam. */
export function setFetchImplementation(f: typeof fetch): void {
  fetchImpl = f;
}

const ALLOWED_EXTRA_HEADERS = new Set(['x-document-type']);
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9-]{16,64}$/;

export function newIdempotencyKey(): string {
  return crypto.randomUUID();
}

function assertApiPath(path: string): void {
  if (!path.startsWith('/api/') || path.startsWith('//') || /[\\\s]/.test(path) || path.includes('..')) {
    throw new ApiError('protocol', 0, 'INVALID_PATH', 'Invalid request path');
  }
}

export function buildUrl(path: string, query?: Record<string, QueryValue>): string {
  assertApiPath(path);
  if (!query) return path;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue;
    params.append(k, String(v));
  }
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

/** Encode a path segment (IDs). Rejects anything that could alter the path structure. */
export function seg(v: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(v)) throw new ApiError('protocol', 0, 'INVALID_ID', 'Invalid identifier');
  return encodeURIComponent(v);
}

/** Access reasons are printable ASCII only, so they are safe as a header value. */
export function sanitizeAccessReason(reason: string): string {
  return reason.replace(/[^\x20-\x7e]/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, ACCESS_REASON_MAX);
}

/** Server bounds for X-Access-Reason (modules/admin/constants.ts + accessReason.ts). */
export const ACCESS_REASON_MIN = 10;
export const ACCESS_REASON_MAX = 256;

/** Mirrors the server rule: 10..256 characters with at least 3 letters. */
export function isAcceptableAccessReason(r: string): boolean {
  return r.length >= ACCESS_REASON_MIN && r.length <= ACCESS_REASON_MAX && (r.match(/[A-Za-z]/g) ?? []).length >= 3;
}

function buildHeaders(method: HttpMethod, opts: RequestOptions, contentType?: string): Headers {
  const h = new Headers();
  h.set('Accept', 'application/json');
  if (contentType) h.set('Content-Type', contentType);
  if (method !== 'GET') {
    const csrf = readCsrfToken();
    if (csrf) h.set(CSRF_HEADER, csrf);
  }
  if (opts.idempotencyKey !== undefined) {
    if (!IDEMPOTENCY_KEY_RE.test(opts.idempotencyKey)) {
      throw new ApiError('protocol', 0, 'INVALID_IDEMPOTENCY_KEY', 'Invalid idempotency key');
    }
    h.set('Idempotency-Key', opts.idempotencyKey);
  }
  if (opts.accessReason !== undefined) {
    const r = sanitizeAccessReason(opts.accessReason);
    if (!isAcceptableAccessReason(r)) {
      throw new ApiError('validation', 0, 'ACCESS_REASON_REQUIRED', 'An access reason is required');
    }
    h.set('X-Access-Reason', r);
  }
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    if (ALLOWED_EXTRA_HEADERS.has(k.toLowerCase())) h.set(k, v.replace(/[^\x20-\x7e]/g, ''));
  }
  return h;
}

async function readJson(res: Response): Promise<unknown> {
  if (res.status === 204 || res.status === 205) return undefined;
  const ct = res.headers.get('content-type') ?? '';
  const text = await res.text();
  if (text.length === 0) return undefined;
  if (!/^application\/json\b/i.test(ct)) {
    throw new ApiError('protocol', res.status, 'UNEXPECTED_CONTENT_TYPE', 'Unexpected response from server');
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ApiError('protocol', res.status, 'INVALID_JSON', 'Unexpected response from server');
  }
}

type Sender = () => Promise<Response>;

async function send(sender: Sender, signal?: AbortSignal): Promise<Response> {
  try {
    return await sender();
  } catch (e) {
    if (signal?.aborted || (e instanceof DOMException && e.name === 'AbortError')) {
      throw new ApiError('aborted', 0, 'ABORTED', 'Request cancelled');
    }
    throw new ApiError('network', 0, 'NETWORK_ERROR', 'Network error. Check your connection and try again.');
  }
}

/**
 * Executes a request with the 401 / step-up policy. `makeSender` is called again for the
 * retry so that fresh headers (a CSRF token rotated by step-up) are used, while the
 * idempotency key captured in `opts` stays the same.
 */
async function execute(
  makeSender: () => Sender,
  opts: RequestOptions,
  onOk: (res: Response) => Promise<unknown>,
): Promise<unknown> {
  let attempt = 0;
  for (;;) {
    const res = await send(makeSender(), opts.signal);
    if (res.ok) return onOk(res);
    let body: unknown;
    try {
      body = await readJson(res);
    } catch {
      body = undefined;
    }
    const err = errorFromResponse(res.status, body, res.headers.get('retry-after'));
    if (err.kind === 'unauthorized') {
      if (opts.redirectOnUnauthorized !== false) unauthorizedHandler?.(err);
      throw err;
    }
    if (err.kind === 'step_up_required' && opts.allowStepUp !== false && attempt === 0 && stepUpHandler) {
      attempt++;
      const ok = await stepUpHandler(err);
      if (!ok) throw new ApiError('step_up_cancelled', 403, 'STEP_UP_CANCELLED', 'Verification was cancelled.');
      continue; // retry exactly once, same idempotency key
    }
    throw err;
  }
}

export async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const method = opts.method ?? 'GET';
  const url = buildUrl(path, opts.query);
  if (method === 'GET' && opts.body !== undefined) {
    throw new ApiError('protocol', 0, 'GET_WITH_BODY', 'GET requests cannot have a body');
  }
  const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  const makeSender = (): Sender => {
    const headers = buildHeaders(method, opts, payload !== undefined ? 'application/json' : undefined);
    return () =>
      fetchImpl(url, {
        method,
        headers,
        body: payload,
        credentials: 'same-origin',
        mode: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: opts.signal,
      });
  };
  return (await execute(makeSender, opts, readJson)) as T;
}

/** Raw-body upload (documents). Same CSRF / step-up / 401 handling as `request`. */
export async function uploadRaw<T>(path: string, opts: RawBodyOptions): Promise<T> {
  const method = opts.method ?? 'POST';
  const url = buildUrl(path, opts.query);
  const makeSender = (): Sender => {
    const headers = buildHeaders(method, opts, opts.contentType);
    return () =>
      fetchImpl(url, {
        method,
        headers,
        body: opts.rawBody,
        credentials: 'same-origin',
        mode: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: opts.signal,
      });
  };
  return (await execute(makeSender, opts, readJson)) as T;
}

/** Authenticated GET returning a Blob (statement and document downloads). */
export async function requestBlob(path: string, opts: RequestOptions = {}): Promise<BlobResult> {
  const url = buildUrl(path, opts.query);
  const makeSender = (): Sender => {
    const headers = buildHeaders('GET', opts);
    headers.set('Accept', 'application/pdf, text/csv, image/png, image/jpeg');
    return () =>
      fetchImpl(url, {
        method: 'GET',
        headers,
        credentials: 'same-origin',
        mode: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: opts.signal,
      });
  };
  return (await execute(makeSender, opts, async (res) => ({
    blob: await res.blob(),
    contentType: res.headers.get('content-type') ?? 'application/octet-stream',
    contentDisposition: res.headers.get('content-disposition'),
  }))) as BlobResult;
}

export const api = {
  get: <T>(path: string, opts: Omit<RequestOptions, 'method' | 'body'> = {}) => request<T>(path, { ...opts, method: 'GET' }),
  post: <T>(path: string, body?: unknown, opts: Omit<RequestOptions, 'method' | 'body'> = {}) =>
    request<T>(path, { ...opts, method: 'POST', body: body ?? {} }),
  patch: <T>(path: string, body: unknown, opts: Omit<RequestOptions, 'method' | 'body'> = {}) =>
    request<T>(path, { ...opts, method: 'PATCH', body }),
  del: <T>(path: string, opts: Omit<RequestOptions, 'method' | 'body'> = {}) => request<T>(path, { ...opts, method: 'DELETE' }),
};
