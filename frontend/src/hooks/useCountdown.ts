import { useEffect, useState } from 'react';

/** Seconds remaining until `deadline` (ms epoch); null deadline -> 0. Calls onExpire once. */
export function useCountdown(deadline: number | null, onExpire?: () => void): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (deadline === null) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 250);
    const e = window.setTimeout(() => onExpire?.(), Math.max(0, deadline - Date.now()));
    return () => {
      window.clearInterval(t);
      window.clearTimeout(e);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deadline]);
  if (deadline === null) return 0;
  return Math.max(0, Math.ceil((deadline - now) / 1000));
}
