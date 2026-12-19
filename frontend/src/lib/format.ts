/** Display formatting helpers (dates, masking, labels). All return plain strings for text nodes. */

const DATE_FMT = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'short', day: '2-digit' });
const DATETIME_FMT = new Intl.DateTimeFormat('en-US', {
  year: 'numeric',
  month: 'short',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});
const MONTH_FMT = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'long' });

function toDate(v: string | null | undefined): Date | null {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function formatDate(v: string | null | undefined): string {
  const d = toDate(v);
  return d ? DATE_FMT.format(d) : '\u2014';
}

export function formatDateTime(v: string | null | undefined): string {
  const d = toDate(v);
  return d ? DATETIME_FMT.format(d) : '\u2014';
}

export function formatMonth(v: string | null | undefined): string {
  const d = toDate(v);
  return d ? MONTH_FMT.format(d) : '\u2014';
}

export function formatRelative(v: string | null | undefined, now: number = Date.now()): string {
  const d = toDate(v);
  if (!d) return '\u2014';
  const diff = Math.round((now - d.getTime()) / 1000);
  if (diff < 45) return 'just now';
  if (diff < 3600) return `${Math.round(diff / 60)} min ago`;
  if (diff < 86400) return `${Math.round(diff / 3600)} h ago`;
  if (diff < 86400 * 7) return `${Math.round(diff / 86400)} d ago`;
  return formatDate(v);
}

/** Show only the last 4 digits of an account number, whatever the server sent. */
export function maskAccountNumber(v: string | null | undefined): string {
  if (!v) return '\u2022\u2022\u2022\u2022';
  const digits = v.replace(/\D/g, '');
  const last4 = digits.slice(-4);
  return last4.length === 4 ? `\u2022\u2022\u2022\u2022 ${last4}` : '\u2022\u2022\u2022\u2022';
}

export function maskPan(last4: string | null | undefined): string {
  const d = (last4 ?? '').replace(/\D/g, '').slice(-4);
  return `\u2022\u2022\u2022\u2022 \u2022\u2022\u2022\u2022 \u2022\u2022\u2022\u2022 ${d.padStart(4, '\u2022')}`;
}

/** Group a full PAN as "4111 1111 1111 1111" for the reveal view. */
export function groupPan(pan: string): string {
  return pan.replace(/\D/g, '').replace(/(.{4})(?=.)/g, '$1 ');
}

export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0) return '\u2022\u2022\u2022';
  const local = email.slice(0, at);
  return `${local.slice(0, 1)}${'\u2022'.repeat(Math.max(1, Math.min(local.length - 1, 6)))}${email.slice(at)}`;
}

/** Turn SNAKE_or_kebab identifiers into a "Sentence case" label. */
export function humanize(v: string | null | undefined): string {
  if (!v) return '';
  const s = v.replace(/[_\-.]+/g, ' ').trim().toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function truncate(v: string, max: number): string {
  return v.length <= max ? v : `${v.slice(0, Math.max(0, max - 1))}\u2026`;
}

export function shortId(id: string): string {
  return id.replace(/[^0-9a-f]/gi, '').slice(0, 8).toUpperCase();
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '\u2014';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** ISO date (YYYY-MM-DD) for <input type="date"> defaults, in local time. */
export function isoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
