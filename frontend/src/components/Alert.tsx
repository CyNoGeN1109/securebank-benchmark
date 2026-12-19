import type { ReactNode } from 'react';
import type { ApiError } from '../api/errors';

type Tone = 'info' | 'success' | 'warning' | 'error';

export function Alert({ tone = 'info', title, children, onDismiss }: { tone?: Tone; title?: string; children?: ReactNode; onDismiss?: () => void }) {
  return (
    <div className={`alert alert-${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
      <div className="alert-body">
        {title && <strong className="alert-title">{title}</strong>}
        {children && <div>{children}</div>}
      </div>
      {onDismiss && (
        <button type="button" className="alert-close" aria-label="Dismiss" onClick={onDismiss}>
          {'\u00d7'}
        </button>
      )}
    </div>
  );
}

/** Renders an ApiError's message as plain text (never HTML). */
export function ErrorAlert({ error, onRetry }: { error: ApiError | undefined | null; onRetry?: () => void }) {
  if (!error) return null;
  return (
    <Alert tone="error">
      {error.message}
      {onRetry && error.isRetryable && (
        <>
          {' '}
          <button type="button" className="btn-inline-link" onClick={onRetry}>
            Try again
          </button>
        </>
      )}
    </Alert>
  );
}
