import { describe, expect, it } from 'vitest';
import {
  PERMISSIONS,
  ROLE_PERMISSIONS,
  canActOn,
  canAssignRole,
  hasPermission,
  permissionsOf,
  rankOf,
} from '../../src/modules/admin/rbac.js';
import { normalizeAccessReason } from '../../src/modules/admin/accessReason.js';
import { maskAccountNumber, maskEmail, maskIp, maskName, maskPhone } from '../../src/modules/admin/masking.js';
import { decodeCursor, encodeCursor, seqCursor, timeIdCursor } from '../../src/modules/admin/cursor.js';
import { escapeLike } from '../../src/modules/admin/repo/users.repo.js';
import { compareJsonbKeys, toJsonbOrder } from '../../src/modules/admin/auditTrail.js';
import { createAdjustmentBody, auditQuery, kycDecisionBody, userSearchQuery } from '../../src/modules/admin/schemas.js';

describe('rbac matrix', () => {
  it('customers hold no permissions', () => {
    for (const p of PERMISSIONS) expect(hasPermission('customer', p)).toBe(false);
    expect(permissionsOf('customer')).toEqual([]);
  });

  it('is strictly hierarchical: support ⊂ compliance ⊂ admin', () => {
    const s = ROLE_PERMISSIONS.get('support')!;
    const c = ROLE_PERMISSIONS.get('compliance')!;
    const a = ROLE_PERMISSIONS.get('admin')!;
    for (const p of s) expect(c.has(p)).toBe(true);
    for (const p of c) expect(a.has(p)).toBe(true);
    expect(c.size).toBeGreaterThan(s.size);
    expect(a.size).toBeGreaterThan(c.size);
  });

  it('assigns the documented capabilities per role', () => {
    expect(hasPermission('support', 'users:read')).toBe(true);
    expect(hasPermission('support', 'users:lock')).toBe(true);
    expect(hasPermission('support', 'audit:read:customer')).toBe(true);
    expect(hasPermission('support', 'audit:read:all')).toBe(false);
    expect(hasPermission('support', 'accounts:freeze')).toBe(false);
    expect(hasPermission('support', 'adjustments:approve')).toBe(false);
    expect(hasPermission('support', 'kyc:decide')).toBe(false);
    expect(hasPermission('support', 'users:role')).toBe(false);
    expect(hasPermission('compliance', 'accounts:freeze')).toBe(true);
    expect(hasPermission('compliance', 'adjustments:approve')).toBe(true);
    expect(hasPermission('compliance', 'kyc:decide')).toBe(true);
    expect(hasPermission('compliance', 'users:role')).toBe(false);
    expect(hasPermission('admin', 'users:role')).toBe(true);
  });

  it('never resolves prototype keys or unknown roles to a grant', () => {
    for (const role of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'superadmin', '']) {
      for (const p of PERMISSIONS) expect(hasPermission(role, p)).toBe(false);
      expect(permissionsOf(role)).toEqual([]);
    }
    expect(hasPermission('admin', '__proto__' as never)).toBe(false);
    expect(rankOf('__proto__')).toBe(Number.POSITIVE_INFINITY);
  });

  it('matrix sets are frozen', () => {
    const s = ROLE_PERMISSIONS.get('support')! as Set<string>;
    expect(Object.isFrozen(s)).toBe(true);
  });
});

describe('object-level rules', () => {
  const sup = { id: 's', role: 'support' as const };
  const comp = { id: 'c', role: 'compliance' as const };
  const adm = { id: 'a', role: 'admin' as const };

  it('staff act only on strictly lower ranks', () => {
    expect(canActOn(sup, { id: 'x', role: 'customer' })).toBe(true);
    expect(canActOn(sup, { id: 'x', role: 'support' })).toBe(false);
    expect(canActOn(sup, { id: 'x', role: 'admin' })).toBe(false);
    expect(canActOn(comp, { id: 'x', role: 'support' })).toBe(true);
    expect(canActOn(comp, { id: 'x', role: 'compliance' })).toBe(false);
    expect(canActOn(adm, { id: 'x', role: 'compliance' })).toBe(true);
    expect(canActOn(adm, { id: 'x', role: 'admin' })).toBe(false);
  });

  it('nobody acts on themselves', () => {
    expect(canActOn(adm, { id: 'a', role: 'customer' })).toBe(false);
  });

  it('customers can never act, unknown subject roles are untouchable', () => {
    expect(canActOn({ id: 'u', role: 'customer' }, { id: 'v', role: 'customer' })).toBe(false);
    expect(canActOn(adm, { id: 'v', role: 'root' })).toBe(false);
  });

  it('roles can only be assigned below the assigner', () => {
    expect(canAssignRole('admin', 'compliance')).toBe(true);
    expect(canAssignRole('admin', 'support')).toBe(true);
    expect(canAssignRole('admin', 'customer')).toBe(true);
    expect(canAssignRole('admin', 'admin')).toBe(false);
    expect(canAssignRole('compliance', 'support')).toBe(true);
    expect(canAssignRole('admin', '__proto__')).toBe(false);
  });
});

describe('access reason', () => {
  it('accepts and normalises a descriptive reason', () => {
    expect(normalizeAccessReason('  Ticket   SUP-1: card fraud  ')).toBe('Ticket SUP-1: card fraud');
  });
  it('rejects missing, short, long, non-descriptive and control-character reasons', () => {
    expect(() => normalizeAccessReason(undefined)).toThrow();
    expect(() => normalizeAccessReason('')).toThrow();
    expect(() => normalizeAccessReason('short')).toThrow();
    expect(() => normalizeAccessReason('x'.repeat(257))).toThrow();
    expect(() => normalizeAccessReason('1234567890123')).toThrow();
    expect(() => normalizeAccessReason('Ticket 123\nadmin.user.lock forged line')).toThrow();
    expect(() => normalizeAccessReason('Ticket 123 \u202Egnirts desrever')).toThrow();
    expect(() => normalizeAccessReason('Ticket 123 \u200Bhidden')).toThrow();
  });
});

describe('masking', () => {
  it('masks emails', () => {
    expect(maskEmail('jane.doe@example.com')).toBe('j***@e***.com');
    expect(maskEmail('bad')).toBe('***');
    expect(maskEmail(null)).toBeNull();
  });
  it('masks phones, names, account numbers and IPs', () => {
    expect(maskPhone('+1 (555) 123-4589')).toBe('*********89');
    expect(maskPhone('12')).toBe('****');
    expect(maskName('Jane Q. Doe')).toBe('J*** Q*** D***');
    expect(maskAccountNumber('123456789012')).toBe('********9012');
    expect(maskIp('::ffff:10.1.2.3')).toBe('10.1.2.0');
    expect(maskIp('2001:db8:1:2::5')).toBe('2001:db8:1::');
  });
  it('never returns the full input', () => {
    const email = 'someone@bank.example';
    expect(maskEmail(email)).not.toContain('someone');
    expect(maskAccountNumber('999988887777')).not.toContain('99998888');
  });
});

describe('cursors', () => {
  it('round-trips', () => {
    const c = encodeCursor(['2026-01-01T00:00:00.123456Z', '00000000-0000-4000-8000-000000000000']);
    expect(decodeCursor(c, timeIdCursor)).toEqual(['2026-01-01T00:00:00.123456Z', '00000000-0000-4000-8000-000000000000']);
    expect(decodeCursor(encodeCursor(['42']), seqCursor)).toEqual(['42']);
    expect(decodeCursor(undefined, seqCursor)).toBeUndefined();
  });
  it('rejects malformed or hostile cursors', () => {
    expect(() => decodeCursor('!!!', seqCursor)).toThrow();
    expect(() => decodeCursor(encodeCursor(["1; DROP TABLE users"]), seqCursor)).toThrow();
    expect(() => decodeCursor(encodeCursor(['x', 'not-a-uuid']), timeIdCursor)).toThrow();
    expect(() => decodeCursor(Buffer.from('{"__proto__":{}}').toString('base64url'), seqCursor)).toThrow();
    expect(() => decodeCursor('a'.repeat(500), seqCursor)).toThrow();
  });
});

describe('escapeLike', () => {
  it('escapes wildcards and the escape character', () => {
    expect(escapeLike('100%_\\x')).toBe('100\\%\\_\\\\x');
  });
});

describe('jsonb key ordering', () => {
  it('orders like postgres jsonb: by length then bytes', () => {
    expect(['bb', 'a', 'ab', 'c'].sort(compareJsonbKeys)).toEqual(['a', 'c', 'ab', 'bb']);
    expect(JSON.stringify(toJsonbOrder({ zz: 1, a: { yy: 2, b: 3 }, n: 5n }))).toBe('{"a":{"b":3,"yy":2},"n":"5","zz":1}');
  });
  it('drops undefined and produces null-prototype objects', () => {
    const o = toJsonbOrder(JSON.parse('{"__proto__":{"polluted":true},"x":1}')) as Record<string, unknown>;
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.keys(toJsonbOrder({ a: undefined, b: 1 }) as object)).toEqual(['b']);
    expect(o.x).toBe(1);
  });
});

describe('schemas', () => {
  const acc = '6f1c2f9e-5d3b-4f6c-9a7e-1b2c3d4e5f60';
  it('adjustment body is strict and parses money to bigint', () => {
    const ok = createAdjustmentBody.parse({ accountId: acc, amount: '12.34', currency: 'USD', direction: 'credit', reason: 'Goodwill refund for fee' });
    expect(ok.amount).toBe(1234n);
    expect(() => createAdjustmentBody.parse({ ...ok, amount: '12.34', extra: 1 })).toThrow();
    expect(() => createAdjustmentBody.parse({ accountId: acc, amount: '-1', currency: 'USD', direction: 'credit', reason: 'Goodwill refund for fee' })).toThrow();
    expect(() => createAdjustmentBody.parse({ accountId: acc, amount: '1e3', currency: 'USD', direction: 'credit', reason: 'Goodwill refund for fee' })).toThrow();
    expect(() => createAdjustmentBody.parse({ accountId: acc, amount: '10', currency: 'JPY', direction: 'credit', reason: 'Goodwill refund for fee' })).toThrow();
    expect(() => createAdjustmentBody.parse({ accountId: acc, amount: '10', currency: 'USD', direction: 'steal', reason: 'Goodwill refund for fee' })).toThrow();
    expect(() => createAdjustmentBody.parse({ accountId: acc, amount: '10', currency: 'USD', direction: 'credit', reason: 'short' })).toThrow();
    expect(() => createAdjustmentBody.parse({ accountId: acc, amount: '10', currency: 'USD', direction: 'credit', reason: 'Goodwill \u0000 refund' })).toThrow();
  });
  it('audit query refuses conflicting or malformed filters', () => {
    expect(() => auditQuery.parse({ action: 'a', actionPrefix: 'b' })).toThrow();
    expect(() => auditQuery.parse({ action: "x' OR 1=1 --" })).toThrow();
    expect(() => auditQuery.parse({ from: '2026-02-01T00:00:00Z', to: '2026-01-01T00:00:00Z' })).toThrow();
    expect(() => auditQuery.parse({ sort: 'seq' })).toThrow();
  });
  it('search query is bounded', () => {
    expect(() => userSearchQuery.parse({ q: 'a' })).toThrow();
    expect(() => userSearchQuery.parse({ q: 'a'.repeat(101) })).toThrow();
    expect(() => userSearchQuery.parse({ limit: '1000' })).toThrow();
    expect(userSearchQuery.parse({}).limit).toBe(25);
  });
  it('kyc decision is an enum with a required note', () => {
    expect(() => kycDecisionBody.parse({ decision: 'approved', note: 'fine' })).toThrow();
    expect(() => kycDecisionBody.parse({ decision: 'approve' })).toThrow();
    expect(kycDecisionBody.parse({ decision: 'reject', note: ' docs blurry ' }).note).toBe('docs blurry');
  });
});
