export function Spinner({ size = 'md', inline, label }: { size?: 'sm' | 'md' | 'lg'; inline?: boolean; label?: string }) {
  return (
    <span className={`spinner spinner-${size}${inline ? ' spinner-inline' : ''}`} role="status" aria-live="polite">
      <span className="visually-hidden">{label ?? 'Loading'}</span>
    </span>
  );
}

export function PageLoader({ label = 'Loading' }: { label?: string }) {
  return (
    <div className="page-loader">
      <Spinner size="lg" label={label} />
    </div>
  );
}
