import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { accountsApi } from '../../api/accounts';
import { ACCOUNT_CLOSE_REASONS, type AccountCloseReason, type AccountDetails, type CounterpartyLeg, type Transaction } from '../../api/types';
import { isApiError } from '../../api/errors';
import { useAsync } from '../../hooks/useAsync';
import { useCursorList } from '../../hooks/useCursorList';
import { useMutation } from '../../hooks/useMutation';
import { useCountdown } from '../../hooks/useCountdown';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { PageHeader, Panel, DefinitionList } from '../../components/Panel';
import { DataTable, LoadMore } from '../../components/DataTable';
import { ErrorAlert, Alert } from '../../components/Alert';
import { PageLoader } from '../../components/Spinner';
import { Money } from '../../components/Money';
import { StatusBadge } from '../../components/Badge';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { SelectField, TextField } from '../../components/Field';
import { useToast } from '../../components/Toast';
import { TransactionFilters, type TxFilters } from './TransactionFilters';
import { paths } from '../../lib/routes';
import { formatDate, formatDateTime, humanize, maskAccountNumber } from '../../lib/format';
import { isZero, signedAmount } from '../../lib/money';
import { cleanLine, isUuid } from '../../lib/validation';

const DETAILS_VISIBLE_SECONDS = 60;

export function AccountDetailPage() {
  const { accountId = '' } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const valid = isUuid(accountId);
  const account = useAsync((s) => (valid ? accountsApi.get(accountId, s) : Promise.reject(new Error('invalid'))), [accountId]);
  const [filters, setFilters] = useState<TxFilters>({ sort: 'date_desc' });
  const [selectedTx, setSelectedTx] = useState<Transaction | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);
  const [nickname, setNickname] = useState('');
  const [closeReason, setCloseReason] = useState<AccountCloseReason | ''>('');
  const [closeOpen, setCloseOpen] = useState(false);
  const [details, setDetails] = useState<AccountDetails | null>(null);
  const [detailsUntil, setDetailsUntil] = useState<number | null>(null);
  useDocumentTitle(account.data?.nickname || 'Account');

  const hideDetails = useCallback(() => {
    setDetails(null);
    setDetailsUntil(null);
  }, []);
  const remaining = useCountdown(detailsUntil, hideDetails);
  useEffect(() => hideDetails, [accountId, hideDetails]);

  const tx = useCursorList<Transaction>(
    (cursor, signal) => accountsApi.transactions(accountId, { ...filters, cursor, limit: 25 }, signal),
    `${accountId}|${JSON.stringify(filters)}`,
  );

  const reveal = useMutation(async () => {
    const d = await accountsApi.details(accountId);
    setDetails(d);
    setDetailsUntil(Date.now() + DETAILS_VISIBLE_SECONDS * 1000);
  });

  const rename = useMutation(async (name: string | null) => {
    const updated = await accountsApi.rename(accountId, name);
    account.setData(updated);
    setRenameOpen(false);
    toast('Nickname updated');
  });

  const close = useMutation(async (reason: AccountCloseReason | '') => {
    await accountsApi.close(accountId, reason || undefined);
    setCloseOpen(false);
    toast('Account closed');
    navigate(paths.accounts);
  });

  if (!valid) return <Alert tone="error">Account not found.</Alert>;
  if (account.loading && !account.data) return <PageLoader />;
  if (account.error || !account.data) {
    return <Alert tone="error">{account.error?.kind === 'not_found' ? 'Account not found.' : (account.error?.message ?? 'Account not found.')}</Alert>;
  }
  const a = account.data;
  const title = a.nickname?.trim() || `${humanize(a.type)} account`;

  const onClose = async () => {
    if (!isZero(a.balance)) {
      toast('Move the remaining balance out before closing this account.', 'error');
      return;
    }
    if (!isZero(a.held)) {
      toast('This account has pending card holds. Try again once they clear.', 'error');
      return;
    }
    close.reset();
    setCloseReason('');
    setCloseOpen(true);
  };

  return (
    <>
      <PageHeader
        back={<Link to={paths.accounts}>{'\u2190'} Accounts</Link>}
        title={title}
        subtitle={`${humanize(a.type)} \u00b7 ${maskAccountNumber(a.accountNumberMasked)} \u00b7 ${a.currency}`}
        actions={
          <>
            <Link to={paths.newTransfer} className="btn btn-primary">
              Transfer
            </Link>
            <Link to={paths.accountStatements(a.id)} className="btn btn-secondary">
              Statements
            </Link>
          </>
        }
      />
      {a.status !== 'active' && (
        <Alert tone="warning" title={`This account is ${a.status}.`}>
          {a.status === 'frozen' ? 'Outgoing payments are blocked. Contact support for help.' : 'No further activity is possible.'}
        </Alert>
      )}
      <div className="grid-2">
        <Panel title="Balance">
          <div className="balance-big">
            <Money amount={a.balance} currency={a.currency} />
          </div>
          <div className="muted">
            Available: <Money amount={a.available} currency={a.currency} />
          </div>
          <div className="mt">
            <StatusBadge status={a.status} />
          </div>
        </Panel>
        <Panel
          title="Account details"
          actions={
            <>
              <Button size="sm" variant="ghost" onClick={() => { setNickname(a.nickname ?? ''); rename.reset(); setRenameOpen(true); }} disabled={a.status === 'closed'}>
                Rename
              </Button>
              <Button size="sm" variant="ghost" onClick={() => void onClose()} disabled={a.status !== 'active'} loading={close.pending}>
                Close account
              </Button>
            </>
          }
        >
          {details ? (
            <>
              <DefinitionList
                items={[
                  ['Account holder', details.accountHolderName],
                  ['Account number', <span className="mono" key="n">{details.accountNumberFormatted || details.accountNumber}</span>],
                  ['Routing number', <span className="mono" key="r">{details.routingNumber}</span>],
                  ['SWIFT / BIC', <span className="mono" key="s">{details.swiftBic}</span>],
                  ...(details.iban ? ([['IBAN', <span className="mono" key="i">{details.iban}</span>]] as Array<[string, JSX.Element]>) : []),
                  ['Bank', `${details.bankName}, ${details.bankAddress}`],
                ]}
              />
              <p className="muted small">
                Hiding in {remaining}s.{' '}
                <button type="button" className="btn-inline-link" onClick={hideDetails}>
                  Hide now
                </button>
              </p>
            </>
          ) : (
            <>
              <DefinitionList
                items={[
                  ['Account number', <span className="mono" key="n">{maskAccountNumber(a.accountNumberMasked)}</span>],
                  ['Opened', formatDate(a.createdAt)],
                  ...(a.type === 'checking' ? ([['Overdraft limit', <Money key="o" amount={a.overdraftLimit} currency={a.currency} />]] as Array<[string, JSX.Element]>) : []),
                  ['On hold', <Money key="h" amount={a.held} currency={a.currency} />],
                ]}
              />
              <Button size="sm" variant="secondary" onClick={() => void reveal.run()} loading={reveal.pending}>
                Show full account &amp; routing number
              </Button>
              {reveal.error && reveal.error.kind !== 'step_up_cancelled' && <ErrorAlert error={reveal.error} />}
            </>
          )}
          <ErrorAlert error={close.error} />
        </Panel>
      </div>
      <Panel title="Transactions">
        <TransactionFilters value={filters} onApply={setFilters} />
        <ErrorAlert error={tx.error} onRetry={tx.refresh} />
        <DataTable<Transaction>
          caption="Transactions"
          loading={tx.loading}
          rows={tx.items}
          rowKey={(t) => t.entryId}
          onRowClick={setSelectedTx}
          empty="No transactions match these filters."
          columns={[
            { key: 'date', header: 'Date', width: 'sm', render: (t) => formatDate(t.createdAt) },
            {
              key: 'desc',
              header: 'Description',
              render: (t) => (
                <>
                  <span>{t.description}</span>
                  {t.reversed && <span className="muted block small">Reversed</span>}
                </>
              ),
            },
            { key: 'kind', header: 'Type', width: 'sm', render: (t) => humanize(t.kind) },
            { key: 'amount', header: 'Amount', align: 'right', render: (t) => <Money amount={signedAmount(t.amount, t.direction)} currency={t.currency} signed /> },
            {
              key: 'bal',
              header: 'Balance',
              align: 'right',
              render: (t) => <Money amount={t.balanceAfter} currency={t.currency} />,
            },
          ]}
        />
        <LoadMore hasMore={tx.hasMore} loading={tx.loading} onLoadMore={tx.loadMore} />
      </Panel>

      <TransactionModal accountId={a.id} tx={selectedTx} onClose={() => setSelectedTx(null)} />

      <Modal open={renameOpen} title="Rename account" size="sm" onClose={() => setRenameOpen(false)}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const n = cleanLine(nickname.trim(), 60);
            // An empty nickname clears it (the server accepts null).
            void rename.run(n.length === 0 ? null : n);
          }}
        >
          <TextField label="Nickname" value={nickname} onValue={setNickname} maxLength={60} hint="Leave empty to remove the nickname." data-autofocus />
          <ErrorAlert error={rename.error} />
          <div className="form-actions">
            <Button variant="secondary" onClick={() => setRenameOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" loading={rename.pending}>
              Save
            </Button>
          </div>
        </form>
      </Modal>

      <Modal open={closeOpen} title="Close this account?" size="sm" onClose={() => setCloseOpen(false)}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void close.run(closeReason);
          }}
        >
          <Alert tone="warning">
            {title} ({maskAccountNumber(a.accountNumberMasked)}) will be closed permanently. Scheduled transfers and cards linked to it will stop working.
          </Alert>
          <SelectField
            label="Reason"
            value={closeReason}
            onValue={(v) => setCloseReason((ACCOUNT_CLOSE_REASONS as readonly string[]).includes(v) ? (v as AccountCloseReason) : '')}
            placeholder="Prefer not to say"
            options={ACCOUNT_CLOSE_REASONS.map((r) => ({ value: r, label: humanize(r) }))}
          />
          {close.error?.kind !== 'step_up_cancelled' && <ErrorAlert error={close.error} />}
          <div className="form-actions">
            <Button variant="secondary" onClick={() => setCloseOpen(false)}>
              Keep account
            </Button>
            <Button variant="danger" type="submit" loading={close.pending}>
              Close account
            </Button>
          </div>
        </form>
      </Modal>
    </>
  );
}

function describeLeg(l: CounterpartyLeg): string {
  if (l.kind === 'bank') return 'SecureBank';
  if (l.kind === 'own_account') return `Your account ${maskAccountNumber(l.accountNumberMasked)}`;
  return 'Another SecureBank customer';
}

function TransactionModal({ accountId, tx, onClose }: { accountId: string; tx: Transaction | null; onClose: () => void }) {
  const detail = useAsync(
    (s) => (tx ? accountsApi.transaction(accountId, tx.id, s) : Promise.resolve(null)),
    [accountId, tx?.id],
  );
  const t = detail.data ?? tx;
  const legs = detail.data?.counterparties ?? [];
  return (
    <Modal open={tx !== null} title="Transaction details" onClose={onClose}>
      {t && (
        <DefinitionList
          items={[
            ['Description', t.description],
            ['Amount', <Money key="a" amount={signedAmount(t.amount, t.direction)} currency={t.currency} signed />],
            ['Balance after', <Money key="b" amount={t.balanceAfter} currency={t.currency} />],
            ['Posted', formatDateTime(t.createdAt)],
            ['Type', humanize(t.kind)],
            ['Counterparty', legs.length ? legs.map(describeLeg).join(', ') : '\u2014'],
            ...(detail.data?.reverses ? ([['Reverses', <span key="r" className="mono">{detail.data.reverses}</span>]] as Array<[string, JSX.Element]>) : []),
            ...(detail.data?.reversedBy ? ([['Reversed by', <span key="rb" className="mono">{detail.data.reversedBy}</span>]] as Array<[string, JSX.Element]>) : []),
            ['Reference', <span key="id" className="mono">{t.id}</span>],
          ]}
        />
      )}
      {detail.error && !(isApiError(detail.error) && detail.error.kind === 'not_found') && <ErrorAlert error={detail.error} />}
    </Modal>
  );
}
