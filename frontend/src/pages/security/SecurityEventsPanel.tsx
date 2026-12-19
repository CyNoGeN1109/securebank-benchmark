import { meApi } from '../../api/me';
import type { SecurityEvent } from '../../api/types';
import { useCursorList } from '../../hooks/useCursorList';
import { Panel } from '../../components/Panel';
import { DataTable, LoadMore } from '../../components/DataTable';
import { ErrorAlert } from '../../components/Alert';
import { formatDateTime, humanize } from '../../lib/format';

const ACTION_LABELS: Record<string, string> = {
  'auth.login': 'Signed in',
  'auth.login_failed': 'Failed sign-in attempt',
  'auth.logout': 'Signed out',
  'auth.mfa_verified': 'Two-step verification passed',
  'auth.mfa_failed': 'Two-step verification failed',
  'auth.step_up': 'Identity re-confirmed',
  'auth.password_reset': 'Password reset',
  'me.password_changed': 'Password changed',
  'me.mfa_enabled': 'Two-step verification turned on',
  'me.mfa_disabled': 'Two-step verification turned off',
  'me.session_revoked': 'Session signed out',
  'payees.created': 'Payee added',
  'cards.revealed': 'Card number viewed',
};

export function SecurityEventsPanel() {
  const events = useCursorList<SecurityEvent>((cursor, signal) => meApi.securityEvents({ cursor, limit: 20 }, signal), 'events');
  return (
    <Panel title="Recent security activity">
      <p className="muted small">If you see activity you don't recognise, change your password and contact us.</p>
      <ErrorAlert error={events.error} onRetry={events.refresh} />
      <DataTable<SecurityEvent>
        caption="Security events"
        loading={events.loading}
        rows={events.items}
        rowKey={(e) => e.id}
        empty="No security events yet."
        columns={[
          { key: 'when', header: 'When', render: (e) => formatDateTime(e.occurredAt) },
          {
            key: 'what',
            header: 'Event',
            // The server supplies a plain-text description; it is rendered as text, never as HTML.
            render: (e) => e.description || (Object.prototype.hasOwnProperty.call(ACTION_LABELS, e.type) ? ACTION_LABELS[e.type] : humanize(e.type)),
          },
          { key: 'ip', header: 'IP address', render: (e) => <span className="mono">{e.ip ?? '\u2014'}</span> },
        ]}
      />
      <LoadMore hasMore={events.hasMore} loading={events.loading} onLoadMore={events.loadMore} />
    </Panel>
  );
}
