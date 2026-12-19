import { afterEach } from 'vitest';

afterEach(() => {
  // Clear cookies set via document.cookie between tests.
  for (const c of document.cookie.split(';')) {
    const name = c.split('=')[0]?.trim();
    if (name) document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
  }
});
