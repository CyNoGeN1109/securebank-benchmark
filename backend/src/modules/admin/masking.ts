/**
 * PII masking for back-office views. Staff tooling shows enough to recognise a customer on a
 * call ("j***@e***.com", "+1 *** *** **89", "****1234") but never the full value: support work
 * does not require it, and masked values keep screenshots, screen-shares and exported tickets
 * from becoming data leaks.
 *
 * All functions are total: they accept null/empty input and never throw.
 */

const MASK = '*';

/** "jane.doe@example.com" -> "j***@e***.com"; malformed input is fully masked. */
export function maskEmail(email: string | null | undefined): string | null {
  if (!email) return null;
  const at = email.lastIndexOf('@');
  if (at <= 0 || at === email.length - 1) return MASK.repeat(3);
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  const host = dot > 0 ? domain.slice(0, dot) : domain;
  const tld = dot > 0 ? domain.slice(dot) : '';
  const firstOf = (s: string) => Array.from(s)[0] ?? '';
  return `${firstOf(local)}${MASK.repeat(3)}@${firstOf(host)}${MASK.repeat(3)}${tld.slice(0, 16)}`;
}

/** Keeps only the last two digits of a phone number. */
export function maskPhone(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 4) return MASK.repeat(4);
  return `${MASK.repeat(Math.min(digits.length - 2, 12))}${digits.slice(-2)}`;
}

/** Keeps the first letter of each name part: "Jane Q. Doe" -> "J*** Q*** D***". */
export function maskName(name: string | null | undefined): string | null {
  if (!name) return null;
  const parts = name.trim().split(/\s+/u).slice(0, 6);
  return parts.map((p) => `${Array.from(p)[0] ?? ''}${MASK.repeat(3)}`).join(' ');
}

/** "123456789012" -> "********9012". */
export function maskAccountNumber(accountNumber: string | null | undefined): string | null {
  if (!accountNumber) return null;
  if (accountNumber.length <= 4) return MASK.repeat(4);
  return `${MASK.repeat(accountNumber.length - 4)}${accountNumber.slice(-4)}`;
}

/** Masks an IP address down to its network part (IPv4 /24, IPv6 /48). */
export function maskIp(ip: string | null | undefined): string | null {
  if (!ip) return null;
  const v4 = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/i.exec(ip);
  if (v4) return `${v4[1]}.${v4[2]}.${v4[3]}.0`;
  if (ip.includes(':')) {
    const groups = ip.split(':').filter((g) => g.length > 0).slice(0, 3);
    return `${groups.join(':')}::`;
  }
  return null;
}
