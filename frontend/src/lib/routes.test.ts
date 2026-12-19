import { describe, expect, it } from 'vitest';
import { linkForTarget, safeInternalPath } from './routes';

const ID = '0b9e0c1a-1111-4222-8333-444455556666';

describe('safeInternalPath', () => {
  it.each(['/dashboard', '/transfers/new', `/accounts/${ID}`, `/staff/users/${ID}`, `/accounts/${ID}/statements`])('allows %s', (p) => {
    expect(safeInternalPath(p)).toBe(p);
  });
  it.each([
    'https://evil.example',
    '//evil.example',
    '/\\evil.example',
    'javascript:alert(1)',
    '/accounts/not-a-uuid',
    '/dashboard?x=1',
    '/%2F%2Fevil.example',
    '/unknown',
    `/accounts/${ID}/../../x`,
    '',
    null,
  ])('rejects %s', (p) => {
    expect(safeInternalPath(p, '/fallback')).toBe('/fallback');
  });
});

describe('linkForTarget', () => {
  it('builds internal links only for known types with UUIDs', () => {
    expect(linkForTarget('transfer', ID)).toBe(`/transfers/${ID}`);
    expect(linkForTarget('transfer', 'javascript:alert(1)')).toBeNull();
    expect(linkForTarget('url', 'https://evil.example')).toBeNull();
  });
});
