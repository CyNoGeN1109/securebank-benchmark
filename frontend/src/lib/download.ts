/**
 * Triggers a browser download for a Blob fetched through the API client. The object URL is
 * revoked immediately after the click so the content does not linger in memory, and the
 * filename is sanitized (no path separators, no control chars, allow-listed extension).
 */
const ALLOWED_EXT = new Set(['csv', 'pdf', 'png', 'jpg', 'jpeg']);

export function sanitizeFilename(name: string, fallback = 'download'): string {
  // eslint-disable-next-line no-control-regex
  const base = name.replace(/[\u0000-\u001f\u007f"\\/:*?<>|]+/g, '_').replace(/^\.+/, '').slice(0, 100);
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
  if (!base || !ALLOWED_EXT.has(ext)) return `${fallback}`;
  return base;
}

/** Parse filename from Content-Disposition (attachment; filename="x.csv"). */
export function filenameFromDisposition(header: string | null): string | null {
  if (!header) return null;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1]);
    } catch {
      return null;
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain?.[1] ?? null;
}

export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}
