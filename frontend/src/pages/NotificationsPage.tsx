import { useState } from 'react';
import { Link } from 'react-router-dom';
import { notificationsApi } from '../api/notifications';
import type { Notification } from '../api/types';
import { useCursorList } from '../hooks/useCursorList';
import { useMutation } from '../hooks/useMutation';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { PageHeader, Panel, EmptyState } from '../components/Panel';
import { ErrorAlert } from '../components/Alert';
import { Button } from '../components/Button';
import { LoadMore } from '../components/DataTable';
import { Tabs } from '../components/Tabs';
import { Spinner } from '../components/Spinner';
import { renderNotification } from '../lib/notifications';
import { formatRelative, formatDateTime } from '../lib/format';

export function NotificationsPage() {
  useDocumentTitle('Notifications');
  const [filter, setFilter] = useState<'all' | 'unread'>('all');
  const list = useCursorList<Notification>(
    (cursor, signal) => notificationsApi.list({ cursor, limit: 20, unread: filter === 'unread' }, signal),
    filter,
  );
  const markRead = useMutation(async (n: Notification) => {
    const updated = await notificationsApi.markRead(n.id);
    list.setItems((items) => items.map((x) => (x.id === n.id ? updated : x)));
  });
  const markAll = useMutation(async () => {
    await notificationsApi.markAllRead();
    const now = new Date().toISOString();
    list.setItems((items) => (filter === 'unread' ? [] : items.map((x) => ({ ...x, read: true, readAt: x.readAt ?? now }))));
  });

  return (
    <>
      <PageHeader
        title="Notifications"
        actions={
          <Button variant="secondary" onClick={() => void markAll.run()} loading={markAll.pending}>
            Mark all as read
          </Button>
        }
      />
      <Panel>
        <Tabs
          label="Filter"
          value={filter}
          onChange={setFilter}
          tabs={[
            { key: 'all', label: 'All' },
            { key: 'unread', label: 'Unread' },
          ]}
        />
        <ErrorAlert error={list.error ?? markRead.error ?? markAll.error} onRetry={list.refresh} />
        {list.loading && list.items.length === 0 && <Spinner />}
        {!list.loading && list.items.length === 0 && <EmptyState title="You're all caught up">No notifications to show.</EmptyState>}
        <ul className="notif-list">
          {list.items.map((n) => {
            const { title, details, link } = renderNotification(n);
            return (
              <li key={n.id} className={`notif${n.read ? '' : ' notif-unread'}`}>
                <div className="notif-main">
                  <div className="notif-title">{title}</div>
                  {details.length > 0 && <div className="notif-body">{details.join(' \u00b7 ')}</div>}
                  <div className="notif-meta" title={formatDateTime(n.createdAt)}>
                    {formatRelative(n.createdAt)}
                    {link && (
                      <>
                        {' \u00b7 '}
                        <Link to={link} onClick={() => !n.read && void markRead.run(n)}>
                          View
                        </Link>
                      </>
                    )}
                  </div>
                </div>
                {!n.read && (
                  <Button size="sm" variant="ghost" onClick={() => void markRead.run(n)}>
                    Mark read
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
        <LoadMore hasMore={list.hasMore} loading={list.loading} onLoadMore={list.loadMore} />
      </Panel>
    </>
  );
}
