import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { cardsApi } from '../../api/cards';
import type { Card, CardKind } from '../../api/types';
import { useAsync } from '../../hooks/useAsync';
import { useAccounts } from '../../hooks/useAccounts';
import { useMutation } from '../../hooks/useMutation';
import { useIdempotencyKey, fingerprintOf } from '../../hooks/useIdempotencyKey';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { PageHeader, Panel, EmptyState } from '../../components/Panel';
import { ErrorAlert } from '../../components/Alert';
import { Button } from '../../components/Button';
import { Modal } from '../../components/Modal';
import { SelectField } from '../../components/Field';
import { AccountSelect } from '../../components/AccountSelect';
import { StatusBadge } from '../../components/Badge';
import { PageLoader } from '../../components/Spinner';
import { useToast } from '../../components/Toast';
import { paths } from '../../lib/routes';
import { humanize, maskPan } from '../../lib/format';

export function CardVisual({ card, holder }: { card: Card; holder?: string }) {
  return (
    <div className={`card-visual card-${card.kind}${card.status !== 'active' ? ' card-inactive' : ''}`}>
      <div className="card-visual-top">
        <span className="card-brand">SecureBank</span>
        <span className="card-kind">{humanize(card.kind)}</span>
      </div>
      <div className="card-pan mono">{maskPan(card.last4)}</div>
      <div className="card-visual-bottom">
        <span>{holder ?? card.cardholderName ?? ''}</span>
        <span className="mono">
          {String(card.expMonth).padStart(2, '0')}/{String(card.expYear).slice(-2)}
          {card.expired ? ' (expired)' : ''}
        </span>
      </div>
    </div>
  );
}

export function CardsPage() {
  useDocumentTitle('Cards');
  const toast = useToast();
  const cards = useAsync((s) => cardsApi.list({ limit: 100 }, s).then((r) => r.items), []);
  const [open, setOpen] = useState(false);

  if (cards.loading && !cards.data) return <PageLoader />;
  const list = cards.data ?? [];
  return (
    <>
      <PageHeader title="Cards" subtitle="Manage debit and virtual cards." actions={<Button onClick={() => setOpen(true)}>Get a new card</Button>} />
      <ErrorAlert error={cards.error} onRetry={cards.reload} />
      {list.length === 0 ? (
        <Panel>
          <EmptyState title="No cards yet" action={<Button onClick={() => setOpen(true)}>Get a card</Button>}>
            Virtual cards are ready to use online instantly.
          </EmptyState>
        </Panel>
      ) : (
        <div className="card-grid">
          {list.map((c) => (
            <Link key={c.id} to={paths.card(c.id)} className="card-tile">
              <CardVisual card={c} />
              <div className="card-tile-meta">
                <StatusBadge status={c.status} />
                <span className="muted small">Ending {c.last4.replace(/\D/g, '').slice(-4)}</span>
              </div>
            </Link>
          ))}
        </div>
      )}
      <IssueCardModal
        open={open}
        onClose={() => setOpen(false)}
        onIssued={(c) => {
          cards.setData((prev) => [c, ...(prev ?? [])]);
          setOpen(false);
          toast(c.kind === 'virtual' ? 'Virtual card created' : 'Your card is on its way (5\u20137 business days)');
        }}
      />
    </>
  );
}

function IssueCardModal({ open, onClose, onIssued }: { open: boolean; onClose: () => void; onIssued: (c: Card) => void }) {
  const { active } = useAccounts();
  const [accountId, setAccountId] = useState('');
  const [kind, setKind] = useState<CardKind>('virtual');
  const [err, setErr] = useState<string | undefined>();
  const idem = useIdempotencyKey(fingerprintOf({ accountId, kind }));
  const issue = useMutation(cardsApi.issue);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!accountId) return setErr('Choose the account this card draws from');
    setErr(undefined);
    const c = await issue.run(accountId, kind, idem.keyFor());
    if (c) {
      idem.rotate();
      onIssued(c);
    }
  };
  return (
    <Modal open={open} title="Get a new card" onClose={onClose}>
      <form onSubmit={submit}>
        <AccountSelect label="Linked account" accounts={active} value={accountId} onValue={setAccountId} error={err} required />
        <SelectField
          label="Card type"
          value={kind}
          onValue={(v) => setKind(v === 'debit' ? 'debit' : 'virtual')}
          options={[
            { value: 'virtual', label: 'Virtual card (instant, online only)' },
            { value: 'debit', label: 'Physical debit card (mailed)' },
          ]}
        />
        <ErrorAlert error={issue.error} />
        <div className="form-actions">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={issue.pending}>
            Create card
          </Button>
        </div>
      </form>
    </Modal>
  );
}
