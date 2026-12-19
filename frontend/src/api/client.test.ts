import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { request, api, setFetchImplementation, setStepUpHandler, setUnauthorizedHandler, buildUrl, seg, sanitizeAccessReason } from './client';
import { ApiError } from './errors';
import { transfersApi } from './payments';

type Call = { url: string; init: RequestInit };

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

function mockFetch(...responses: Array<Response | (() => Response)>) {
  const calls: Call[] = [];
  const queue = [...responses];
  const fn = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = queue.shift();
    if (!next) throw new Error('unexpected fetch');
    return typeof next === 'function' ? next() : next;
  });
  setFetchImplementation(fn as unknown as typeof fetch);
  return { calls, fn };
}

const header = (c: Call, name: string) => new Headers(c.init.headers).get(name);

beforeEach(() => {
  document.cookie = 'sb_csrf=csrf_token_abc123; path=/';
});

afterEach(() => {
  setStepUpHandler(null);
  setUnauthorizedHandler(null);
});

describe('CSRF header', () => {
  it('sends X-CSRF-Token from the sb_csrf cookie on non-GET requests', async () => {
    const { calls } = mockFetch(jsonResponse(200, { ok: true }));
    await api.post('/api/payees', { name: 'x' });
    expect(header(calls[0]!, 'X-CSRF-Token')).toBe('csrf_token_abc123');
    expect(calls[0]!.init.credentials).toBe('same-origin');
    expect(header(calls[0]!, 'Content-Type')).toBe('application/json');
  });

  it('does not send the CSRF header on GET requests', async () => {
    const { calls } = mockFetch(jsonResponse(200, { items: [] }));
    await api.get('/api/accounts');
    expect(header(calls[0]!, 'X-CSRF-Token')).toBeNull();
  });

  it('ignores a malformed CSRF cookie value', async () => {
    document.cookie = 'sb_csrf=bad%0Avalue; path=/';
    const { calls } = mockFetch(jsonResponse(204, undefined));
    await api.post('/api/auth/logout', {});
    expect(header(calls[0]!, 'X-CSRF-Token')).toBeNull();
  });
});

describe('path safety', () => {
  it('rejects absolute and protocol-relative URLs', () => {
    expect(() => buildUrl('https://evil.example/api/x')).toThrow(ApiError);
    expect(() => buildUrl('//evil.example/api/x')).toThrow(ApiError);
    expect(() => buildUrl('/api/../admin')).toThrow(ApiError);
  });
  it('rejects ids that would alter the path', () => {
    expect(() => seg('../x')).toThrow(ApiError);
    expect(() => seg('a/b')).toThrow(ApiError);
    expect(seg('0b9e0c1a-1111-4222-8333-444455556666')).toBe('0b9e0c1a-1111-4222-8333-444455556666');
  });
  it('encodes query parameters and drops empty values', () => {
    expect(buildUrl('/api/transfers', { status: 'pending', cursor: '', limit: 10, q: 'a&b' })).toBe('/api/transfers?status=pending&limit=10&q=a%26b');
  });
});

describe('idempotency', () => {
  const input = { fromAccountId: 'a', toAccountId: 'b', amount: '10.00', currency: 'USD' as const };

  it('sends the Idempotency-Key header for money-moving calls', async () => {
    const { calls } = mockFetch(jsonResponse(201, { id: 't1' }));
    await transfersApi.internal(input, '3b241101-e2bb-4255-8caf-4136c566a962');
    expect(header(calls[0]!, 'Idempotency-Key')).toBe('3b241101-e2bb-4255-8caf-4136c566a962');
  });

  it('reuses the same key on the retry after step-up', async () => {
    const { calls } = mockFetch(
      jsonResponse(403, { error: { code: 'STEP_UP_REQUIRED', message: 'Additional verification required' } }),
      jsonResponse(201, { id: 't1', status: 'completed' }),
    );
    setStepUpHandler(async () => true);
    const key = '9f7c2a10-5d6e-4f80-9a1b-2c3d4e5f6a7b';
    const r = await transfersApi.internal(input, key);
    expect(r).toEqual({ id: 't1', status: 'completed' });
    expect(calls).toHaveLength(2);
    expect(header(calls[0]!, 'Idempotency-Key')).toBe(key);
    expect(header(calls[1]!, 'Idempotency-Key')).toBe(key);
    expect(calls[1]!.init.body).toBe(calls[0]!.init.body);
  });

  it('rejects malformed idempotency keys before sending', async () => {
    const { fn } = mockFetch();
    await expect(transfersApi.internal(input, 'short')).rejects.toMatchObject({ code: 'INVALID_IDEMPOTENCY_KEY' });
    expect(fn).not.toHaveBeenCalled();
  });
});

describe('step-up', () => {
  it('prompts once and retries exactly once', async () => {
    const stepUp = { code: 'STEP_UP_REQUIRED', message: 'Additional verification required' };
    const { calls } = mockFetch(jsonResponse(403, { error: stepUp }), jsonResponse(403, { error: stepUp }));
    const handler = vi.fn(async () => true);
    setStepUpHandler(handler);
    await expect(api.post('/api/payees', {})).rejects.toMatchObject({ kind: 'step_up_required' });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);
  });

  it('re-reads the CSRF cookie for the retry', async () => {
    const { calls } = mockFetch(jsonResponse(403, { error: { code: 'STEP_UP_REQUIRED', message: 'x' } }), jsonResponse(200, {}));
    setStepUpHandler(async () => {
      document.cookie = 'sb_csrf=rotated_token; path=/';
      return true;
    });
    await api.post('/api/cards/x/reveal', {});
    expect(header(calls[1]!, 'X-CSRF-Token')).toBe('rotated_token');
  });

  it('throws step_up_cancelled without retrying when the user cancels', async () => {
    const { calls } = mockFetch(jsonResponse(403, { error: { code: 'STEP_UP_REQUIRED', message: 'x' } }));
    setStepUpHandler(async () => false);
    await expect(api.post('/api/payees', {})).rejects.toMatchObject({ kind: 'step_up_cancelled' });
    expect(calls).toHaveLength(1);
  });

  it('does not prompt when allowStepUp is false', async () => {
    mockFetch(jsonResponse(403, { error: { code: 'STEP_UP_REQUIRED', message: 'x' } }));
    const handler = vi.fn(async () => true);
    setStepUpHandler(handler);
    await expect(request('/api/auth/step-up', { method: 'POST', body: {}, allowStepUp: false })).rejects.toMatchObject({ kind: 'step_up_required' });
    expect(handler).not.toHaveBeenCalled();
  });

  it('treats a plain 403 FORBIDDEN as forbidden, not step-up', async () => {
    mockFetch(jsonResponse(403, { error: { code: 'FORBIDDEN', message: 'Forbidden' } }));
    const handler = vi.fn(async () => true);
    setStepUpHandler(handler);
    await expect(api.post('/api/admin/users/x/lock', {})).rejects.toMatchObject({ kind: 'forbidden' });
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('error handling', () => {
  it('calls the unauthorized handler on 401', async () => {
    mockFetch(jsonResponse(401, { error: { code: 'UNAUTHORIZED', message: 'Authentication required' } }));
    const onUnauth = vi.fn();
    setUnauthorizedHandler(onUnauth);
    await expect(api.get('/api/accounts')).rejects.toMatchObject({ kind: 'unauthorized' });
    expect(onUnauth).toHaveBeenCalledTimes(1);
  });

  it('does not redirect when redirectOnUnauthorized is false', async () => {
    mockFetch(jsonResponse(401, { error: { code: 'UNAUTHORIZED', message: 'x' } }));
    const onUnauth = vi.fn();
    setUnauthorizedHandler(onUnauth);
    await expect(api.get('/api/me', { redirectOnUnauthorized: false })).rejects.toBeInstanceOf(ApiError);
    expect(onUnauth).not.toHaveBeenCalled();
  });

  it('maps 429 with Retry-After to a friendly message', async () => {
    mockFetch(jsonResponse(429, { error: { code: 'RATE_LIMITED', message: 'Too many requests' } }, { 'retry-after': '90' }));
    const err = await api.post('/api/auth/login', {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).kind).toBe('rate_limited');
    expect((err as ApiError).retryAfterSeconds).toBe(90);
    expect((err as ApiError).message).toMatch(/2 minutes/);
  });

  it('hides server error details for 5xx', async () => {
    mockFetch(jsonResponse(500, { error: { code: 'INTERNAL', message: 'pg: relation "x" does not exist' } }));
    const err = (await api.get('/api/accounts').catch((e: unknown) => e)) as ApiError;
    expect(err.kind).toBe('server');
    expect(err.message).not.toMatch(/relation/);
  });

  it('treats non-JSON success responses as protocol errors', async () => {
    mockFetch(new Response('<html>hi</html>', { status: 200, headers: { 'content-type': 'text/html' } }));
    await expect(api.get('/api/accounts')).rejects.toMatchObject({ kind: 'protocol' });
  });

  it('maps fetch failures to network errors', async () => {
    mockFetch(() => {
      throw new TypeError('Failed to fetch');
    });
    await expect(api.get('/api/accounts')).rejects.toMatchObject({ kind: 'network' });
  });

  it('extracts field errors from zod-style details', async () => {
    mockFetch(jsonResponse(400, { error: { code: 'BAD_REQUEST', message: 'Invalid request', details: { fieldErrors: { amount: ['Invalid amount format'] } } } }));
    const err = (await api.post('/api/transfers/internal', {}).catch((e: unknown) => e)) as ApiError;
    expect(err.fieldErrors()).toEqual({ amount: 'Invalid amount format' });
  });
});

describe('staff access reason', () => {
  it('sends a sanitized X-Access-Reason header', async () => {
    const { calls } = mockFetch(jsonResponse(200, { items: [], nextCursor: null }));
    await api.get('/api/admin/users', { accessReason: '[TICKET] Customer called\r\nX-Injected: 1' });
    expect(header(calls[0]!, 'X-Access-Reason')).toBe('[TICKET] Customer called X-Injected: 1');
  });
  it('refuses to send an empty access reason', async () => {
    const { fn } = mockFetch();
    await expect(api.get('/api/admin/users', { accessReason: '  ' })).rejects.toMatchObject({ code: 'ACCESS_REASON_REQUIRED' });
    expect(fn).not.toHaveBeenCalled();
  });
  it('strips non-printable characters', () => {
    expect(sanitizeAccessReason('a\u0000b\u202ec')).toBe('a b c');
  });
});

describe('backend contract alignment', () => {
  it('does not treat a wrong re-auth credential (401 INVALID_CREDENTIALS) as session expiry', async () => {
    mockFetch(jsonResponse(401, { error: { code: 'INVALID_CREDENTIALS', message: 'Verification failed' } }));
    const onUnauth = vi.fn();
    setUnauthorizedHandler(onUnauth);
    await expect(api.post('/api/me/password', {})).rejects.toMatchObject({ kind: 'validation', code: 'INVALID_CREDENTIALS' });
    expect(onUnauth).not.toHaveBeenCalled();
  });

  it('does not treat a wrong TOTP code (401 INVALID_CODE) as session expiry', async () => {
    mockFetch(jsonResponse(401, { error: { code: 'INVALID_CODE', message: 'Invalid verification code' } }));
    const onUnauth = vi.fn();
    setUnauthorizedHandler(onUnauth);
    await expect(api.post('/api/me/mfa/enable', { code: '123456' })).rejects.toMatchObject({ kind: 'validation' });
    expect(onUnauth).not.toHaveBeenCalled();
  });

  it('enforces the server access-reason rule (10+ chars, 3+ letters) before sending', async () => {
    const { fn } = mockFetch();
    await expect(api.get('/api/admin/me', { accessReason: 'short' })).rejects.toMatchObject({ code: 'ACCESS_REASON_REQUIRED' });
    await expect(api.get('/api/admin/me', { accessReason: '1234567890-12' })).rejects.toMatchObject({ code: 'ACCESS_REASON_REQUIRED' });
    expect(fn).not.toHaveBeenCalled();
  });

  it('sends the transfer limits currency as a query parameter', async () => {
    const { calls } = mockFetch(jsonResponse(200, { currency: 'EUR' }));
    await transfersApi.limits('EUR');
    expect(calls[0]!.url).toBe('/api/transfers/limits?currency=EUR');
  });

  it('sends an Idempotency-Key when cancelling a transfer', async () => {
    const { calls } = mockFetch(jsonResponse(200, {}));
    await transfersApi.cancel('7f1e8f0a-5c1b-4f53-9a0e-1f2b3c4d5e6f', 'abcdefabcdefabcdef12');
    expect(calls[0]!.url).toBe('/api/transfers/7f1e8f0a-5c1b-4f53-9a0e-1f2b3c4d5e6f/cancel');
    expect(header(calls[0]!, 'Idempotency-Key')).toBe('abcdefabcdefabcdef12');
    expect(calls[0]!.init.body).toBe('{}');
  });
});
