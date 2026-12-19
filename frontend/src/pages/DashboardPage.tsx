import { Link } from 'react-router-dom';
import { useAccounts } from '../hooks/useAccounts';
import { useAsync } from '../hooks/useAsync';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useMe } from '../components/SessionProvider';
import { PageHeader, Panel, EmptyState } from '../components/Panel';
import { ErrorAlert, Alert } from '../components/Alert';
import { PageLoader } from '../components/Spinner';
import { Money } from '../components/Money';
import { StatusBadge } from '../components/Badge';
import { transfersApi } from '../api/payments';
import { kycApi } from '../api/kyc';
import { paths } from '../lib/routes';
import { addAmounts, SUPPORTED_CURRENCIES } from '../lib/money';
import { formatDate, humanize, maskAccountNumber } from '../lib/format';

function greeting(): string {
  const h = new Date().getHours();
  return h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

export function DashboardPage() {
  useDocumentTitle('Dashboard');
  const me = useMe();
  const { accounts, loading, error, reload } = useAccounts();
  // Transfers are a customer-only API; staff accounts have none.
  const isCustomer = me.role === 'customer';
  const recent = useAsync(
    (s) => (isCustomer ? transfersApi.list({ limit: 5 }, s) : Promise.resolve({ items: [], nextCursor: null })),
    [isCustomer],
  );
  const kyc = useAsync((s) => kycApi.status(s), []);

  const totals = SUPPORTED_CURRENCIES.map((c) => {
    const inCcy = accounts.filter((a) => a.currency === c && a.status !== 'closed');
    return { currency: c, count: inCcy.length, total: inCcy.length ? addAmounts(...inCcy.map((a) => a.balance)) : '0.00' };
  }).filter((t) => t.count > 0);

  const firstName = me.fullName.trim().split(/\s+/)[0] ?? '';

  return (
    <>
      <PageHeader
        title={`${greeting()}, ${firstName}`}
        subtitle="Here's an overview of your money today."
        actions={
          <>
            <Link to={paths.newTransfer} className="btn btn-primary">
              Move money
            </Link>
            <Link to={paths.openAccount} className="btn btn-secondary">
              Open account
            </Link>
          </>
        }
      />
      {kyc.data && kyc.data.status !== 'approved' && (
        <Alert tone={kyc.data.status === 'rejected' ? 'error' : 'warning'} title="Identity verification">
          {kyc.data.status === 'submitted'
            ? 'Your documents are under review. Some features are limited until verification completes.'
            : kyc.data.status === 'rejected'
              ? 'We could not verify your identity. Please review and resubmit your information.'
              : 'Verify your identity to unlock transfers and cards.'}{' '}
          <Link to={paths.kyc}>Go to verification</Link>
        </Alert>
      )}
      {!me.mfaEnabled && (
        <Alert tone="info" title="Protect your account">
          Turn on two-step verification to keep your money safe. <Link to={paths.security}>Set it up now</Link>
        </Alert>
      )}
      <ErrorAlert error={error} onRetry={reload} />
      {loading ? (
        <PageLoader />
      ) : (
        <>
          <div className="stat-grid">
            {totals.map((t) => (
              <div className="stat" key={t.currency}>
                <div className="stat-label">Total balance ({t.currency})</div>
                <div className="stat-value">
                  <Money amount={t.total} currency={t.currency} />
                </div>
                <div className="stat-sub">
                  across {t.count} account{t.count === 1 ? '' : 's'}
                </div>
              </div>
            ))}
          </div>
          <Panel title="Your accounts" actions={<Link to={paths.accounts}>View all</Link>}>
            {accounts.length === 0 ? (
              <EmptyState title="No accounts yet" action={<Link to={paths.openAccount} className="btn btn-primary">Open your first account</Link>}>
                Open a checking or savings account in minutes.
              </EmptyState>
            ) : (
              <div className="account-cards">
                {accounts
                  .filter((a) => a.status !== 'closed')
                  .map((a) => (
                    <Link key={a.id} to={paths.account(a.id)} className="account-card">
                      <div className="account-card-top">
                        <span className="account-name">{a.nickname?.trim() || `${humanize(a.type)} account`}</span>
                        {a.status !== 'active' && <StatusBadge status={a.status} />}
                      </div>
                      <div className="account-number">{maskAccountNumber(a.accountNumberMasked)}</div>
                      <div className="account-balance">
                        <Money amount={a.balance} currency={a.currency} />
                      </div>
                      <div className="account-available">
                        Available <Money amount={a.available} currency={a.currency} />
                      </div>
                    </Link>
                  ))}
              </div>
            )}
          </Panel>
        </>
      )}
      <Panel title="Recent transfers" actions={<Link to={paths.transfers}>See all</Link>}>
        <ErrorAlert error={recent.error} onRetry={recent.reload} />
        {recent.data && recent.data.items.length === 0 && <p className="muted">No transfers yet.</p>}
        {recent.data && recent.data.items.length > 0 && (
          <ul className="list">
            {recent.data.items.map((t) => (
              <li key={t.id} className="list-item">
                <Link to={paths.transfer(t.id)} className="list-link">
                  <span>
                    <strong>{t.counterparty.displayName || humanize(t.kind)}</strong>
                    <span className="muted block">{formatDate(t.createdAt)}</span>
                  </span>
                  <span className="list-right">
                    <Money amount={t.amount} currency={t.currency} />
                    <StatusBadge status={t.status} />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </>
  );
}
