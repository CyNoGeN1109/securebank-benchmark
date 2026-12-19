import type { ApiError } from '../../api/errors';
import type { TransferLimits } from '../../api/types';
import { Panel } from '../../components/Panel';
import { ErrorAlert } from '../../components/Alert';
import { Money } from '../../components/Money';
import { usagePercent } from '../../lib/money';
import { formatDateTime } from '../../lib/format';

function Meter({ used, limit, currency, label, resetsAt }: { used: string; limit: string; currency: string; label: string; resetsAt: string }) {
  const pct = usagePercent(used, limit);
  return (
    <div className="meter-row">
      <div className="meter-label">
        <span>{label}</span>
        <span className="muted small">
          <Money amount={used} currency={currency} /> of <Money amount={limit} currency={currency} />
        </span>
      </div>
      <progress className={`meter${pct >= 90 ? ' meter-high' : ''}`} max={100} value={pct} aria-label={`${label}: ${pct}% used`} />
      <div className="muted small">Resets {formatDateTime(resetsAt)}</div>
    </div>
  );
}

export function LimitsPanel({ limits, error }: { limits: TransferLimits | undefined; error?: ApiError }) {
  return (
    <Panel title="Your transfer limits">
      <ErrorAlert error={error} />
      {!limits && !error && <p className="muted">Loading limits{'\u2026'}</p>}
      {limits && (
        <div className="limits-block">
          <h3 className="h4">{limits.currency}</h3>
          <Meter label="Today" used={limits.daily.used} limit={limits.daily.limit} currency={limits.currency} resetsAt={limits.daily.resetsAt} />
          <Meter label="This month" used={limits.monthly.used} limit={limits.monthly.limit} currency={limits.currency} resetsAt={limits.monthly.resetsAt} />
          <p className="small muted">
            Per transfer: <Money amount={limits.perTransfer.internal} currency={limits.currency} /> between your accounts,{' '}
            <Money amount={limits.perTransfer.p2p} currency={limits.currency} /> to SecureBank customers,{' '}
            <Money amount={limits.perTransfer.external} currency={limits.currency} /> to other banks.
          </p>
          <p className="small muted">
            New payees (first {limits.newPayeeCoolingOffHours}h): <Money amount={limits.perTransfer.newPayee} currency={limits.currency} />
          </p>
          <p className="small muted">
            Payments over <Money amount={limits.stepUpThreshold} currency={limits.currency} /> ask you to confirm it's you.
          </p>
        </div>
      )}
    </Panel>
  );
}
