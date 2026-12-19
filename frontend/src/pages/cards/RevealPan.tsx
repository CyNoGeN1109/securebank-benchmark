import { useCallback, useEffect, useRef, useState } from 'react';
import { cardsApi } from '../../api/cards';
import type { RevealedCard } from '../../api/types';
import { ApiError, isApiError } from '../../api/errors';
import { useCountdown } from '../../hooks/useCountdown';
import { Button } from '../../components/Button';
import { ErrorAlert } from '../../components/Alert';
import { groupPan } from '../../lib/format';

export const REVEAL_SECONDS = 30;

/**
 * Shows the full PAN/CVV for 30 seconds after a step-up protected request.
 *  - The secret lives only in this component's state; it is never written to storage, a
 *    global store, a DOM attribute (title/data-/value) or the clipboard.
 *  - It is wiped on timeout, on "Hide", when the tab becomes hidden, and on unmount.
 *  - Text selection/copy is blocked on the reveal box to discourage clipboard persistence.
 */
export function RevealPan({ cardId, disabled }: { cardId: string; disabled?: boolean }) {
  // Only the fields that are displayed are copied out of the response.
  const [secret, setSecret] = useState<Pick<RevealedCard, 'pan' | 'cvv' | 'expMonth' | 'expYear'> | null>(null);
  const [until, setUntil] = useState<number | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const mounted = useRef(true);

  const hide = useCallback(() => {
    setSecret(null);
    setUntil(null);
  }, []);
  const remaining = useCountdown(until, hide);

  useEffect(() => {
    mounted.current = true;
    const onVis = () => {
      if (document.visibilityState === 'hidden') hide();
    };
    window.addEventListener('pagehide', hide);
    return () => {
      mounted.current = false;
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('pagehide', hide);
    };
  }, [hide]);


  const reveal = async () => {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      const r = await cardsApi.reveal(cardId);
      if (!mounted.current) return;
      setSecret({ pan: r.pan, cvv: r.cvv, expMonth: r.expMonth, expYear: r.expYear });
      setUntil(Date.now() + REVEAL_SECONDS * 1000);
    } catch (e) {
      if (isApiError(e) && e.kind !== 'step_up_cancelled' && mounted.current) setError(e);
    } finally {
      if (mounted.current) setPending(false);
    }
  };

  const block = (e: React.ClipboardEvent | React.DragEvent | React.MouseEvent) => e.preventDefault();

  if (!secret) {
    return (
      <div>
        <Button variant="secondary" onClick={() => void reveal()} loading={pending} disabled={disabled}>
          Show card number
        </Button>
        <p className="small muted">You'll be asked to verify it's you. The number is hidden again after {REVEAL_SECONDS} seconds.</p>
        <ErrorAlert error={error} />
      </div>
    );
  }

  return (
    <div className="reveal-box" aria-live="polite" onCopy={block} onCut={block} onDragStart={block} onContextMenu={block}>
      <div className="reveal-row">
        <span className="reveal-label">Card number</span>
        <span className="reveal-value mono">{groupPan(secret.pan)}</span>
      </div>
      <div className="reveal-row">
        <span className="reveal-label">Expires</span>
        <span className="reveal-value mono">
          {String(secret.expMonth).padStart(2, '0')}/{String(secret.expYear).slice(-2)}
        </span>
        <span className="reveal-label">CVV</span>
        <span className="reveal-value mono">{secret.cvv}</span>
      </div>
      <div className="reveal-footer">
        <span className="small">Hiding in {remaining}s</span>
        <Button size="sm" variant="ghost" onClick={hide}>
          Hide now
        </Button>
      </div>
    </div>
  );
}
