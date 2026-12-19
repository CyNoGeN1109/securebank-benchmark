import { Link, useParams } from 'react-router-dom';
import { transfersApi } from '../../api/payments';
import type { Counterparty, Transfer } from '../../api/types';
import { useAsync } from '../../hooks/useAsync';
import { useMutation } from '../../hooks/useMutation';
import { useAccounts } from '../../hooks/useAccounts';
import { useIdempotencyKey } from '../../hooks/useIdempotencyKey';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { PageHeader, Panel, DefinitionList } from '../../components/Panel';
import { Alert, ErrorAlert } from '../../components/Alert';
import { Button } from '../../components/Button';
import { DataTable } from '../../components/DataTable';
import { Money } from '../../components/Money';
import { StatusBadge } from '../../components/Badge';
import { PageLoader } from '../../components/Spinner';
import { useConfirm } from '../../components/ConfirmDialog';
import { useToast } from '../../components/Toast';
import { accountLabel } from '../../components/AccountSelect';
import { paths } from '../../lib/routes';
import { formatDateTime, humanize, maskAccountNumber } from '../../lib/format';
import { isZero } from '../../lib/money';
import { isUuid } from '../../lib/validation';

type HistoryRow = NonNullable<Transfer['history']>[number];

/** Display text for a transfer counterparty; never builds a link from server strings. */
export function counterpartyText(c: Counterparty, ownLabel?: string): string {
  if (c.type === 'own_account' && ownLabel) return ownLabel;
  const masked = c.accountNumberMasked ? ` (${maskAccountNumber(c.accountNumberMasked)})` : '';
  return `${c.displayName}${masked}`;
}

export function TransferDetailPage() {
  useDocumentTitle('Transfer details');
  const { transferId = '' } = useParams();
  const valid = isUuid(transferId);
  const confirm = useConfirm();
  const toast = useToast();
  const { byId } = useAccounts();
  const t = useAsync((s) => (valid ? transfersApi.get(transferId, s) : Promise.reject(new Error('invalid'))), [transferId]);
  // One key per cancel intent for this transfer, reused across retries (and the step-up retry).
  const idem = useIdempotencyKey(`cancel:${transferId}`);
  const cancel = useMutation(async () => {
    const updated = await transfersApi.cancel(transferId, idem.keyFor());
    idem.rotate();
    t.setData(updated);
    toast('Transfer cancelled');
  });

  if (!valid) return <Alert tone="error">Transfer not found.</Alert>;
  if (t.loading && !t.data) return <PageLoader />;
  if (!t.data) return <Alert tone="error">{t.error?.kind === 'not_found' || !t.error ? 'Transfer not found.' : t.error.message}</Alert>;
  const tr = t.data;
  const from = byId(tr.fromAccountId);
  const ownTo = tr.counterparty.type === 'own_account' ? byId(tr.counterparty.accountId) : undefined;

  const onCancel = async () => {
    const ok = await confirm({
      title: 'Cancel this transfer?',
      message: 'The funds will be returned to your account. This cannot be undone.',
      confirmLabel: 'Cancel transfer',
      tone: 'danger',
    });
    if (ok) await cancel.run();
  };

  const when: Array<[string, string | null]> = [
    ['Submitted', tr.submittedAt],
    ['Settled', tr.settledAt],
    ['Returned', tr.returnedAt],
    ['Cancelled', tr.cancelledAt],
    ['Failed', tr.failedAt],
  ];

  return (
    <>
      <PageHeader back={<Link to={paths.transfers}>{'\u2190'} Transfer history</Link>} title="Transfer details" />
      <Panel
        actions={
          tr.cancellable && (
            <Button variant="danger" size="sm" onClick={() => void onCancel()} loading={cancel.pending}>
              Cancel transfer
            </Button>
          )
        }
      >
        <div className="balance-big">
          <Money amount={tr.amount} currency={tr.currency} />
        </div>
        <DefinitionList
          items={[
            ['Status', <StatusBadge key="s" status={tr.status} />],
            ['Type', humanize(tr.kind)],
            ['From', from ? accountLabel(from) : 'Your account'],
            ['To', counterpartyText(tr.counterparty, ownTo ? accountLabel(ownTo) : undefined)],
            ...(isZero(tr.fee)
              ? []
              : ([
                  ['Fee', <Money key="f" amount={tr.fee} currency={tr.currency} />],
                  ['Total', <Money key="t" amount={tr.total} currency={tr.currency} />],
                ] as Array<[string, JSX.Element]>)),
            ['Memo', tr.memo ?? '\u2014'],
            ['Created', formatDateTime(tr.createdAt)],
            ...(when.filter(([, v]) => v).map(([k, v]) => [k, formatDateTime(v)]) as Array<[string, string]>),
            ...(tr.returnCode ? ([['Return code', tr.returnCode]] as Array<[string, string]>) : []),
            ...(tr.networkReference ? ([['Network reference', <span key="n" className="mono">{tr.networkReference}</span>]] as Array<[string, JSX.Element]>) : []),
            ['Confirmation number', <span key="id" className="mono">{tr.id}</span>],
          ]}
        />
        {cancel.error?.kind !== 'step_up_cancelled' && <ErrorAlert error={cancel.error} />}
        <p className="small muted">
          Don't recognise this transfer? <Link to={paths.support}>Contact us immediately</Link>.
        </p>
      </Panel>
      {tr.history && tr.history.length > 0 && (
        <Panel title="Status history">
          <DataTable<HistoryRow>
            caption="Status history"
            rows={tr.history}
            rowKey={(h) => `${h.at}|${h.to}`}
            columns={[
              { key: 'at', header: 'When', render: (h) => formatDateTime(h.at) },
              { key: 'to', header: 'Status', render: (h) => <StatusBadge status={h.to} /> },
              { key: 'by', header: 'By', render: (h) => humanize(h.by) },
              { key: 'reason', header: 'Note', render: (h) => (h.reason ? humanize(h.reason) : '\u2014') },
            ]}
          />
        </Panel>
      )}
    </>
  );
}
