import { Link, useNavigate } from 'react-router-dom';
import { useAccounts } from '../../hooks/useAccounts';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { PageHeader, Panel } from '../../components/Panel';
import { DataTable } from '../../components/DataTable';
import { ErrorAlert } from '../../components/Alert';
import { Money } from '../../components/Money';
import { StatusBadge } from '../../components/Badge';
import { paths } from '../../lib/routes';
import { humanize, maskAccountNumber } from '../../lib/format';
import type { Account } from '../../api/types';

export function AccountsPage() {
  useDocumentTitle('Accounts');
  const navigate = useNavigate();
  const { accounts, loading, error, reload } = useAccounts();
  return (
    <>
      <PageHeader
        title="Accounts"
        subtitle="All your SecureBank deposit accounts."
        actions={
          <Link to={paths.openAccount} className="btn btn-primary">
            Open account
          </Link>
        }
      />
      <ErrorAlert error={error} onRetry={reload} />
      <Panel>
        <DataTable<Account>
          caption="Accounts"
          loading={loading}
          rows={accounts}
          rowKey={(a) => a.id}
          onRowClick={(a) => navigate(paths.account(a.id))}
          empty="You have no accounts yet."
          columns={[
            { key: 'name', header: 'Account', render: (a) => <strong>{a.nickname?.trim() || `${humanize(a.type)} account`}</strong> },
            { key: 'type', header: 'Type', render: (a) => humanize(a.type) },
            { key: 'number', header: 'Number', render: (a) => <span className="mono">{maskAccountNumber(a.accountNumberMasked)}</span> },
            { key: 'status', header: 'Status', render: (a) => <StatusBadge status={a.status} /> },
            { key: 'balance', header: 'Balance', align: 'right', render: (a) => <Money amount={a.balance} currency={a.currency} /> },
            { key: 'available', header: 'Available', align: 'right', render: (a) => <Money amount={a.available} currency={a.currency} /> },
          ]}
        />
      </Panel>
    </>
  );
}
