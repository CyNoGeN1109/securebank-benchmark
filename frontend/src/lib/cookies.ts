/**
 * Minimal cookie reader. The only cookie the SPA reads is the CSRF token (sb_csrf), which the
 * server deliberately issues without HttpOnly for double-submit. The session cookie is HttpOnly
 * and is never visible here.
 */
export const CSRF_COOKIE = 'sb_csrf';
export const CSRF_HEADER = 'X-CSRF-Token';

export function readCookie(name: string, source: string = document.cookie): string | undefined {
  if (!source) return undefined;
  for (const part of source.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim();
    if (k !== name) continue;
    const raw = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** CSRF token shape guard: server tokens are base64url, at most 128 chars. */
export function readCsrfToken(): string | undefined {
  const v = readCookie(CSRF_COOKIE);
  if (!v || v.length > 128 || !/^[A-Za-z0-9_-]+$/.test(v)) return undefined;
  return v;
}
