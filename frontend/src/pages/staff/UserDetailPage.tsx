import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { adminApi } from '../../api/admin';
import type { Role, StaffAccount } from '../../api/types';
import { PermissionGate } from './StaffPermissions';
import { useMutation } from '../../hooks/useMutation';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { PageHeader, Panel, DefinitionList } from '../../components/Panel';
import { DataTable } from '../../components/DataTable';
import { Alert, ErrorAlert } from '../../components/Alert';
import { Button } from '../../components/Button';
import { SelectField } from '../../components/Field';
import { StatusBadge, Badge } from '../../components/Badge';
import { Money } from '../../components/Money';
import { PageLoader } from '../../components/Spinner';
import { useAccessReason } from '../../components/AccessReasonProvider';
import { useMe } from '../../components/SessionProvider';
import { useToast } from '../../components/Toast';
import { useStaffAsync } from './useStaffData';
import { ReasonGate } from './ReasonGate';
import { paths } from '../../lib/routes';
import { formatDate, formatDateTime, humanize, maskAccountNumber } from '../../lib/format';
import { isUuid } from '../../lib/validation';

const ROLES: readonly Role[] = ['customer', 'support', 'compliance', 'admin'];

export function UserDetailPage() {
  useDocumentTitle('User \u00b7 Staff');
  const { userId = '' } = useParams();
  const valid = isUuid(userId);
  const me = useMe();
  const toast = useToast();
  const { askReason } = useAccessReason();
  const user = useStaffAsync((reason, signal) => (valid ? adminApi.getUser(userId, reason, signal) : Promise.reject(new Error('invalid'))), [userId]);
  const [role, setRole] = useState<Role | ''>('');

  const act = useMutation(async (label: string, fn: (reason: string) => Promise<unknown>, done: string) => {
    const reason = await askReason(label);
    if (!reason) return false;
    await fn(reason);
    toast(done);
    user.reload();
    return true;
  });

  if (!valid) return <Alert tone="error">User not found.</Alert>;
  if (user.needsReason) return <ReasonGate onRetry={user.retry} />;
  if (user.loading && !user.data) return <PageLoader />;
  if (!user.data) return <ErrorAlert error={user.error} onRetry={user.reload} />;
  const u = user.data;
  const self = u.id === me.id;

  return (
    <>
      <PageHeader back={<Link to={paths.staffUsers}>{'\u2190'} Users</Link>} title={u.fullNameMasked ?? 'User'} subtitle={u.emailMasked ?? undefined} actions={<StatusBadge status={u.status} />} />
      {self && <Alert tone="info">This is your own account. Staff cannot change their own status or role.</Alert>}
      <div className="grid-2">
        <Panel title="Profile">
          <DefinitionList
            items={[
              ['User ID', <span key="id" className="mono">{u.id}</span>],
              ['Role', <Badge key="r" tone={u.role === 'customer' ? 'neutral' : 'info'}>{humanize(u.role)}</Badge>],
              ['Phone', u.phoneMasked ?? '\u2014'],
              ['Email verified', u.emailVerified ? 'Yes' : 'No'],
              ['Two-step verification', u.mfaEnabled ? 'On' : 'Off'],
              ['Failed sign-ins', String(u.failedLogins)],
              ['Sign-in throttled until', formatDateTime(u.loginThrottledUntil)],
              ['Active sessions', String(u.activeSessions)],
              ['Last session', formatDateTime(u.lastSessionAt)],
              ['Created', formatDate(u.createdAt)],
              ['Updated', formatDateTime(u.updatedAt)],
            ]}
          />
        </Panel>
        <Panel title="Access controls">
          <div className="btn-stack">
            <PermissionGate permission="users:lock">
            {u.status === 'locked' ? (
              <Button disabled={self} loading={act.pending} onClick={() => void act.run('Unlock user', (r) => adminApi.unlockUser(u.id, r), 'User unlocked')}>
                Unlock user
              </Button>
            ) : (
              <Button variant="danger" disabled={self || u.status === 'closed'} loading={act.pending} onClick={() => void act.run('Lock user', (r) => adminApi.lockUser(u.id, r), 'User locked and signed out')}>
                Lock user
              </Button>
            )}
            </PermissionGate>
            <PermissionGate permission="users:sessions:revoke">
              <Button
                variant="secondary"
                disabled={self || u.activeSessions === 0}
                loading={act.pending}
                onClick={() =>
                  void act.run(
                    'Sign out all sessions',
                    (r) => adminApi.revokeUserSessions(u.id, r).then((x) => toast(`${x.revoked} session${x.revoked === 1 ? '' : 's'} signed out`)),
                    'Sessions revoked',
                  )
                }
              >
                Sign out all sessions
              </Button>
            </PermissionGate>
          </div>
          <PermissionGate permission="users:role">
            <div className="mt">
              <SelectField
                label="Change role"
                value={role}
                onValue={(v) => setRole(ROLES.includes(v as Role) ? (v as Role) : '')}
                placeholder="Select a role"
                options={ROLES.filter((r) => r !== u.role).map((r) => ({ value: r, label: humanize(r) }))}
                disabled={self}
              />
              <Button
                size="sm"
                variant="secondary"
                disabled={!role || self}
                loading={act.pending}
                onClick={() => role && void act.run(`Change role to ${humanize(role)}`, (r) => adminApi.setRole(u.id, role, r), 'Role updated').then(() => setRole(''))}
              >
                Apply role
              </Button>
            </div>
          </PermissionGate>
          {act.error?.code === 'MFA_REQUIRED' ? (
            <Alert tone="error">This user must turn on two-step verification before they can be given a staff role.</Alert>
          ) : (
            act.error?.kind !== 'step_up_cancelled' && <ErrorAlert error={act.error} />
          )}
        </Panel>
      </div>
      <Panel title="Accounts">
        <DataTable<StaffAccount>
          caption="Customer accounts"
          rows={u.accounts}
          rowKey={(a) => a.id}
          empty="No accounts."
          columns={[
            { key: 'num', header: 'Number', render: (a) => <Link to={paths.staffAccountLookup(a.id)} className="mono">{maskAccountNumber(a.accountNumberMasked)}</Link> },
            { key: 'type', header: 'Type', render: (a) => humanize(a.type) },
            { key: 'status', header: 'Status', render: (a) => <StatusBadge status={a.status} /> },
            { key: 'bal', header: 'Balance', align: 'right', render: (a) => <Money amount={a.balance} currency={a.currency} /> },
            {
              key: 'x',
              header: '',
              align: 'right',
              render: (a) => (
                <PermissionGate permission="accounts:freeze">
                  {a.status === 'active' && (
                    <Button size="sm" variant="ghost" onClick={() => void act.run('Freeze account', (r) => adminApi.freezeAccount(a.id, r), 'Account frozen')}>
                      Freeze
                    </Button>
                  )}
                  {a.status === 'frozen' && (
                    <Button size="sm" variant="ghost" onClick={() => void act.run('Unfreeze account', (r) => adminApi.unfreezeAccount(a.id, r), 'Account unfrozen')}>
                      Unfreeze
                    </Button>
                  )}
                </PermissionGate>
              ),
            },
          ]}
        />
      </Panel>
    </>
  );
}
