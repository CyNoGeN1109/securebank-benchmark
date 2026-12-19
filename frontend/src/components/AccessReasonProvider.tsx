import { createContext, useCallback, useContext, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Modal } from './Modal';
import { Button } from './Button';
import { SelectField, TextAreaField, TextField } from './Field';
import { sanitizeAccessReason } from '../api/client';

/**
 * Staff console access justification. Read access uses a session-scoped reason (re-asked
 * after 10 minutes); every write action asks for its own reason. Reasons are kept in memory
 * only and sent as the X-Access-Reason header, which the server writes to the audit log.
 */
const READ_REASON_TTL_MS = 10 * 60 * 1000;
const CATEGORIES = [
  { value: 'TICKET', label: 'Customer support ticket' },
  { value: 'FRAUD', label: 'Fraud investigation' },
  { value: 'COMPLIANCE', label: 'Compliance review' },
  { value: 'OPS', label: 'Operational incident' },
] as const;

interface Ctx {
  /** Cached reason for read access; prompts when missing or expired. Rejects if cancelled. */
  ensureReason: () => Promise<string>;
  /** Always prompts; used for state-changing staff actions. */
  askReason: (action: string) => Promise<string | null>;
  current: string | null;
  clear: () => void;
}

const AccessReasonContext = createContext<Ctx | null>(null);

export class AccessReasonCancelled extends Error {
  constructor() {
    super('Access reason required');
  }
}

export function AccessReasonProvider({ children }: { children: ReactNode }) {
  const cached = useRef<{ reason: string; until: number } | null>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const [prompt, setPrompt] = useState<{ action: string | null } | null>(null);
  const resolver = useRef<((r: string | null) => void) | null>(null);
  const inflight = useRef<Promise<string | null> | null>(null);
  const [category, setCategory] = useState<string>('TICKET');
  const [reference, setReference] = useState('');
  const [details, setDetails] = useState('');
  const [error, setError] = useState<string | null>(null);

  const open = useCallback((action: string | null) => {
    if (inflight.current) return inflight.current;
    setCategory('TICKET');
    setReference('');
    setDetails('');
    setError(null);
    setPrompt({ action });
    inflight.current = new Promise<string | null>((resolve) => {
      resolver.current = resolve;
    });
    return inflight.current;
  }, []);

  const close = (r: string | null) => {
    resolver.current?.(r);
    resolver.current = null;
    inflight.current = null;
    setPrompt(null);
  };

  const ensureReason = useCallback(async () => {
    const c = cached.current;
    if (c && c.until > Date.now()) return c.reason;
    const r = await open(null);
    if (!r) throw new AccessReasonCancelled();
    cached.current = { reason: r, until: Date.now() + READ_REASON_TTL_MS };
    setCurrent(r);
    return r;
  }, [open]);

  const askReason = useCallback((action: string) => open(action), [open]);

  const clear = useCallback(() => {
    cached.current = null;
    setCurrent(null);
  }, []);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const ref = reference.trim();
    const text = details.trim();
    if (text.length < 10) return setError('Describe the reason in at least 10 characters.');
    if (ref && !/^[A-Za-z0-9-]{1,32}$/.test(ref)) return setError('Reference may contain letters, digits and dashes only.');
    close(sanitizeAccessReason(`[${category}${ref ? `:${ref}` : ''}] ${text}`));
  };

  return (
    <AccessReasonContext.Provider value={{ ensureReason, askReason, current, clear }}>
      {children}
      <Modal open={prompt !== null} title={prompt?.action ? `Reason for: ${prompt.action}` : 'Reason for access'} onClose={() => close(null)}>
        <form onSubmit={submit}>
          <p className="muted">
            Staff access to customer data is logged with your justification and reviewed by Compliance. Provide a specific business reason.
          </p>
          <SelectField label="Category" value={category} onValue={setCategory} options={CATEGORIES} />
          <TextField label="Case / ticket reference" value={reference} onValue={setReference} maxLength={32} hint="Optional, e.g. CASE-10423" />
          <TextAreaField label="Justification" value={details} onValue={setDetails} maxLength={160} rows={3} required data-autofocus />
          {error && <div className="field-error" role="alert">{error}</div>}
          <div className="form-actions">
            <Button variant="secondary" onClick={() => close(null)}>
              Cancel
            </Button>
            <Button type="submit">Continue</Button>
          </div>
        </form>
      </Modal>
    </AccessReasonContext.Provider>
  );
}

export function useAccessReason(): Ctx {
  const c = useContext(AccessReasonContext);
  if (!c) throw new Error('useAccessReason outside AccessReasonProvider');
  return c;
}
