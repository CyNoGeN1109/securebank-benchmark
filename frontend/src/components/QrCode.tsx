import { useMemo } from 'react';
import { encodeQr, qrToPath } from '../lib/qr';

/** Renders a QR code as an inline SVG built with React elements (no innerHTML, no external service). */
export function QrCode({ value, size = 200, label }: { value: string; size?: number; label: string }) {
  const result = useMemo(() => {
    try {
      const qr = encodeQr(value);
      return { qr, d: qrToPath(qr, 4) };
    } catch {
      return null;
    }
  }, [value]);
  if (!result) return <p className="field-error">Could not render QR code. Use the setup key instead.</p>;
  const dim = result.qr.size + 8;
  return (
    <svg className="qr" width={size} height={size} viewBox={`0 0 ${dim} ${dim}`} role="img" aria-label={label} shapeRendering="crispEdges">
      <rect width={dim} height={dim} fill="#ffffff" />
      <path d={result.d} fill="#000000" />
    </svg>
  );
}
