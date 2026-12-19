import { useId } from 'react';

export function Tabs<K extends string>({ tabs, value, onChange, label }: { tabs: ReadonlyArray<{ key: K; label: string }>; value: K; onChange: (k: K) => void; label: string }) {
  const id = useId();
  return (
    <div className="tabs" role="tablist" aria-label={label}>
      {tabs.map((t) => (
        <button
          key={t.key}
          id={`${id}-${t.key}`}
          role="tab"
          type="button"
          aria-selected={value === t.key}
          tabIndex={value === t.key ? 0 : -1}
          className={`tab${value === t.key ? ' tab-active' : ''}`}
          onClick={() => onChange(t.key)}
          onKeyDown={(e) => {
            const i = tabs.findIndex((x) => x.key === value);
            if (e.key === 'ArrowRight') onChange(tabs[(i + 1) % tabs.length]!.key);
            if (e.key === 'ArrowLeft') onChange(tabs[(i - 1 + tabs.length) % tabs.length]!.key);
          }}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}
