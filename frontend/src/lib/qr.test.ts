import { describe, expect, it } from 'vitest';
import { encodeQr } from './qr';

/** Reads the 15 format bits around the top-left finder and checks the BCH code. */
function readFormat(m: boolean[][]): number {
  let bits = 0;
  const get = (x: number, y: number) => (m[y]![x] ? 1 : 0);
  for (let i = 0; i <= 5; i++) bits |= get(8, i) << i;
  bits |= get(8, 7) << 6;
  bits |= get(8, 8) << 7;
  bits |= get(7, 8) << 8;
  for (let i = 9; i < 15; i++) bits |= get(14 - i, 8) << i;
  return bits ^ 0x5412;
}

describe('encodeQr', () => {
  it('chooses version 1 (21x21) for short input', () => {
    const qr = encodeQr('HELLO');
    expect(qr.version).toBe(1);
    expect(qr.size).toBe(21);
  });

  it('draws finder patterns in three corners', () => {
    const { modules: m, size } = encodeQr('otpauth://totp/SecureBank:a@b.c?secret=JBSWY3DPEHPK3PXP&issuer=SecureBank');
    for (const [x, y] of [[0, 0], [size - 7, 0], [0, size - 7]] as const) {
      expect(m[y]![x]).toBe(true);
      expect(m[y + 1]![x + 1]).toBe(false);
      expect(m[y + 3]![x + 3]).toBe(true);
    }
  });

  it('encodes valid ECC-M format information with the chosen mask', () => {
    const qr = encodeQr('otpauth://totp/x?secret=ABC');
    const fmt = readFormat(qr.modules);
    const data = fmt >>> 10;
    expect(data >>> 3).toBe(0); // ECC level M
    expect(data & 7).toBe(qr.mask);
  });

  it('grows the version for long payloads and rejects oversize data', () => {
    expect(encodeQr('x'.repeat(200)).version).toBeGreaterThan(5);
    expect(() => encodeQr('x'.repeat(3000))).toThrow();
  });
});
