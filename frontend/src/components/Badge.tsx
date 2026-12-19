import { humanize } from '../lib/format';

type Tone = 'neutral' | 'success' | 'warning' | 'danger' | 'info';

const STATUS_TONES: Record<string, Tone> = {
  active: 'success', approved: 'success', cleared: 'success', settled: 'success', executed: 'success', verified: 'success',
  pending: 'warning', submitted: 'warning', paused: 'warning', awaiting_customer: 'warning', pending_verification: 'warning',
  open: 'info', awaiting_support: 'info', frozen: 'info', not_started: 'neutral',
  locked: 'danger', blocked: 'danger', failed: 'danger', rejected: 'danger', declined: 'danger', returned: 'danger',
  cancelled: 'neutral', closed: 'neutral', completed: 'neutral', reversed: 'neutral', expired: 'neutral',
};

export function Badge({ tone = 'neutral', children }: { tone?: Tone; children: string }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

export function StatusBadge({ status }: { status: string }) {
  return <Badge tone={STATUS_TONES[status] ?? 'neutral'}>{humanize(status)}</Badge>;
}
