import { useEffect, useRef, useState } from 'react';

export const IDLE_WARNING_MS = 13 * 60 * 1000;
export const IDLE_LOGOUT_MS = 15 * 60 * 1000;
const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'scroll'] as const;
const TICK_MS = 1000;

/**
 * Tracks user inactivity. After 13 minutes shows a warning (returned `warning=true`, with
 * seconds remaining); after 15 minutes calls `onTimeout` (sign out). Activity while the
 * warning is visible does NOT silently dismiss it: the user must click "Stay signed in"
 * (`extend`), which avoids a stray mouse movement keeping an unattended session alive.
 */
export function useIdleTimeout(enabled: boolean, onTimeout: () => void) {
  const lastActivity = useRef(Date.now());
  const [warning, setWarning] = useState(false);
  const [remaining, setRemaining] = useState(0);
  const warningRef = useRef(false);
  const timeoutRef = useRef(onTimeout);
  timeoutRef.current = onTimeout;

  useEffect(() => {
    if (!enabled) return;
    lastActivity.current = Date.now();
    const onActivity = () => {
      if (!warningRef.current) lastActivity.current = Date.now();
    };
    for (const ev of ACTIVITY_EVENTS) window.addEventListener(ev, onActivity, { passive: true, capture: true });
    const timer = window.setInterval(() => {
      const idle = Date.now() - lastActivity.current;
      if (idle >= IDLE_LOGOUT_MS) {
        window.clearInterval(timer);
        warningRef.current = false;
        setWarning(false);
        timeoutRef.current();
        return;
      }
      if (idle >= IDLE_WARNING_MS) {
        warningRef.current = true;
        setWarning(true);
        setRemaining(Math.ceil((IDLE_LOGOUT_MS - idle) / 1000));
      }
    }, TICK_MS);
    return () => {
      window.clearInterval(timer);
      for (const ev of ACTIVITY_EVENTS) window.removeEventListener(ev, onActivity, { capture: true });
    };
  }, [enabled]);

  const extend = () => {
    lastActivity.current = Date.now();
    warningRef.current = false;
    setWarning(false);
  };

  return { warning, remaining, extend };
}
