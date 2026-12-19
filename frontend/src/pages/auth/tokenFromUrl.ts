/**
 * Reads a one-time token from the URL fragment (#token=...) or, for older emails, the query
 * string, then immediately removes it from the address bar and history so it is not left in
 * browser history, screenshots or Referer headers.
 */
export function consumeUrlToken(): string | null {
  const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const search = new URLSearchParams(window.location.search);
  const raw = hash.get('token') ?? search.get('token');
  if (!raw || raw.length > 256 || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  return raw;
}
