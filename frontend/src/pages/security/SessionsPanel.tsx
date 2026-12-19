import { meApi } from '../../api/me';
import type { SessionInfo } from '../../api/types';
import { useEffect } from 'react';
import { useCursorList } from '../../hooks/useCursorList';
import { onSessionsChanged } from './sessionsEvents';
import { DataTable, LoadMore } from '../../components/DataTable';
import { useMutation } from '../../hooks/useMutation';
import { Panel } from '../../components/Panel';
import { Button } from '../../components/Button';
import { ErrorAlert } from '../../components/Alert';
import { Badge } from '../../components/Badge';
import { useConfirm } from '../../components/ConfirmDialog';
import { useToast } from '../../components/Toast';
import { formatDateTime, formatRelative, truncate } from '../../lib/format';

/** Rough, display-only device description from a user agent string. */
export function describeUserAgent(ua: string | null): string {
  if (!ua) return 'Unknown device';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'macOS' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Linux/.test(ua) ? 'Linux' : 'Unknown OS';
  return `${browser} on ${os}`;
}

export function SessionsPanel() {
  const confirm = useConfirm();
  const toast = useToast();
  const sessions = useCursorList<SessionInfo>((cursor, signal) => meApi.sessions({ cursor, limit: 50 }, signal), 'sessions');
  const { refresh } = sessions;
  useEffect(() => onSessionsChanged(refresh), [refresh]);
  const revoke = useMutation(async (s: SessionInfo) => {
    await meApi.revokeSession(s.id);
    sessions.setItems((prev) => prev.filter((x) => x.id !== s.id));
    toast('Session signed out');
  });
  const revokeOthers = useMutation(async () => {
    const r = await meApi.revokeOtherSessions();
    sessions.setItems((prev) => prev.filter((x) => x.current));
    toast(`Signed out of ${r.revokedCount} other session${r.revokedCount === 1 ? '' : 's'}`);
  });
  const others = sessions.items.filter((s) => !s.current).length;

  return (
    <Panel
      title="Where you're signed in"
      actions={
        others > 0 && (
          <Button
            size="sm"
            variant="secondary"
            loading={revokeOthers.pending}
            onClick={() =>
              void confirm({ title: 'Sign out everywhere else?', message: `This signs out ${others} other session${others === 1 ? '' : 's'}.`, confirmLabel: 'Sign out others', tone: 'danger' }).then(
                (ok) => { if (ok) void revokeOthers.run(); },
              )
            }
          >
            Sign out all other sessions
          </Button>
        )
      }
    >
      <ErrorAlert error={sessions.error ?? revoke.error ?? revokeOthers.error} onRetry={sessions.refresh} />
      <DataTable<SessionInfo>
        caption="Active sessions"
        loading={sessions.loading}
        rows={sessions.items}
        rowKey={(s) => s.id}
        columns={[
          {
            key: 'device',
            header: 'Device',
            render: (s) => (
              <>
                <strong>{describeUserAgent(s.userAgent)}</strong> {s.current && <Badge tone="info">This device</Badge>}
                {s.userAgent && <span className="muted small block">{truncate(s.userAgent, 80)}</span>}
              </>
            ),
          },
          { key: 'ip', header: 'IP address', render: (s) => <span className="mono">{s.ip ?? '\u2014'}</span> },
          { key: 'created', header: 'Signed in', render: (s) => formatDateTime(s.createdAt) },
          { key: 'seen', header: 'Last active', render: (s) => formatRelative(s.lastSeenAt) },
          {
            key: 'x',
            header: '',
            align: 'right',
            render: (s) =>
              !s.current && (
                <Button size="sm" variant="ghost" onClick={() => void revoke.run(s)}>
                  Sign out
                </Button>
              ),
          },
        ]}
      />
      <LoadMore hasMore={sessions.hasMore} loading={sessions.loading} onLoadMore={sessions.loadMore} />
    </Panel>
  );
}
