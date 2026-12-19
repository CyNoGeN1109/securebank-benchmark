import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { cardsApi } from '../../api/cards';
import type { Card, CardAuthorization, CardLimitsPatch, CardLimitsUsage } from '../../api/types';
import { useAsync } from '../../hooks/useAsync';
import { useMutation } from '../../hooks/useMutation';
import { useCursorList } from '../../hooks/useCursorList';
import { useAccounts } from '../../hooks/useAccounts';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { PageHeader, Panel, DefinitionList } from '../../components/Panel';
import { Alert, ErrorAlert } from '../../components/Alert';
import { Button } from '../../components/Button';
import { Checkbox, SelectField, TextField } from '../../components/Field';
import { MoneyInput } from '../../components/MoneyInput';
import { Modal } from '../../components/Modal';
import { DataTable, LoadMore } from '../../components/DataTable';
import { Money } from '../../components/Money';
import { StatusBadge } from '../../components/Badge';
import { PageLoader } from '../../components/Spinner';
import { useToast } from '../../components/Toast';
import { accountLabel } from '../../components/AccountSelect';
import { CardVisual } from './CardsPage';
import { RevealPan } from './RevealPan';
import { paths } from '../../lib/routes';
import { formatDate, formatDateTime, humanize } from '../../lib/format';
import { compareAmounts, validateAmountInput } from '../../lib/money';
import { checkPin, isUuid } from '../../lib/validation';

export function CardDetailPage() {
  useDocumentTitle('Card');
  const { cardId = '' } = useParams();
  const valid = isUuid(cardId);
  const navigate = useNavigate();
  const toast = useToast();
  const { byId } = useAccounts();
  const card = useAsync((s) => (valid ? cardsApi.get(cardId, s) : Promise.reject(new Error('invalid'))), [cardId]);
  const auths = useCursorList<CardAuthorization>((cursor, signal) => cardsApi.authorizations(cardId, { cursor, limit: 20 }, signal), cardId);
  const [pinOpen, setPinOpen] = useState(false);
  const [selectedAuth, setSelectedAuth] = useState<CardAuthorization | null>(null);
  const [lostReason, setLostReason] = useState<'lost' | 'stolen'>('lost');
  const [lostOpen, setLostOpen] = useState(false);

  const toggleFreeze = useMutation(async (freeze: boolean) => {
    const updated = freeze ? await cardsApi.freeze(cardId) : await cardsApi.unfreeze(cardId);
    card.setData(updated);
    toast(freeze ? 'Card frozen. New purchases will be declined.' : 'Card unfrozen');
  });

  const reportLost = useMutation(async (reason: 'lost' | 'stolen') => {
    const r = await cardsApi.reportLost(cardId, reason);
    setLostOpen(false);
    if (r.replacement) {
      toast('Card blocked. A replacement has been issued.');
      navigate(paths.card(r.replacement.id), { replace: true });
    } else {
      card.setData(r.card);
      toast('Card blocked.');
    }
  });

  if (!valid) return <Alert tone="error">Card not found.</Alert>;
  if (card.loading && !card.data) return <PageLoader />;
  if (!card.data) return <Alert tone="error">{card.error?.kind === 'not_found' || !card.error ? 'Card not found.' : card.error.message}</Alert>;
  const c = card.data;
  const account = byId(c.accountId);
  const usable = c.status === 'active' || c.status === 'frozen';

  const onReportLost = () => {
    reportLost.reset();
    setLostReason('lost');
    setLostOpen(true);
  };

  return (
    <>
      <PageHeader back={<Link to={paths.cards}>{'\u2190'} Cards</Link>} title={`${humanize(c.kind)} card ending ${c.last4.replace(/\D/g, '').slice(-4)}`} />
      <div className="grid-2">
        <Panel>
          <CardVisual card={c} />
          <div className="mt">
            <RevealPan cardId={c.id} disabled={c.status !== 'active'} />
          </div>
        </Panel>
        <Panel title="Card controls">
          <DefinitionList
            items={[
              ['Status', <StatusBadge key="s" status={c.status} />],
              ['Linked account', account ? accountLabel(account) : '\u2014'],
              ['Cardholder', c.cardholderName],
              ['Card number', <span key="p" className="mono">{c.panMasked}</span>],
              ...(c.kind === 'debit' ? ([['PIN', c.pinLocked ? 'Locked (too many wrong attempts)' : c.pinSet ? 'Set' : 'Not set']] as Array<[string, string]>) : []),
              ...(c.blockReason ? ([['Blocked because', humanize(c.blockReason)]] as Array<[string, string]>) : []),
              ...(c.expired ? ([['Expiry', 'Expired']] as Array<[string, string]>) : []),
              ['Issued', formatDate(c.createdAt)],
            ]}
          />
          <div className="btn-stack">
            {c.status === 'active' && (
              <Button variant="secondary" onClick={() => void toggleFreeze.run(true)} loading={toggleFreeze.pending}>
                Freeze card
              </Button>
            )}
            {c.status === 'frozen' && (
              <Button onClick={() => void toggleFreeze.run(false)} loading={toggleFreeze.pending}>
                Unfreeze card
              </Button>
            )}
            {c.kind === 'debit' && c.status === 'active' && (
              <Button variant="secondary" onClick={() => setPinOpen(true)}>
                {c.pinSet ? 'Change PIN' : 'Set PIN'}
              </Button>
            )}
            {usable && (
              <Button variant="danger" onClick={onReportLost} loading={reportLost.pending}>
                Report lost or stolen
              </Button>
            )}
          </div>
          {toggleFreeze.error?.kind !== 'step_up_cancelled' && <ErrorAlert error={toggleFreeze.error} />}
        </Panel>
      </div>
      {usable && <LimitsForm card={c} onSaved={(u) => card.setData(u)} />}
      <Panel title="Recent card activity">
        <ErrorAlert error={auths.error} onRetry={auths.refresh} />
        <DataTable<CardAuthorization>
          caption="Card authorizations"
          loading={auths.loading}
          rows={auths.items}
          rowKey={(a) => a.id}
          onRowClick={setSelectedAuth}
          empty="No card activity yet."
          columns={[
            { key: 'date', header: 'Date', render: (a) => formatDateTime(a.createdAt) },
            {
              key: 'merchant',
              header: 'Merchant',
              render: (a) => (
                <>
                  <span>{a.merchant.name}</span>
                  <span className="muted small block">
                    {[a.merchant.city, a.merchant.country].filter(Boolean).join(', ')} {'\u00b7'} {humanize(a.channel)}
                  </span>
                </>
              ),
            },
            {
              key: 'status',
              header: 'Status',
              render: (a) => (
                <>
                  <StatusBadge status={a.status} />
                  {a.declineReason && <span className="muted small block">{humanize(a.declineReason)}</span>}
                </>
              ),
            },
            { key: 'amt', header: 'Amount', align: 'right', render: (a) => <Money amount={a.amount} currency={a.currency} /> },
          ]}
        />
        <LoadMore hasMore={auths.hasMore} loading={auths.loading} onLoadMore={auths.loadMore} />
      </Panel>
      <AuthorizationModal cardId={c.id} auth={selectedAuth} onClose={() => setSelectedAuth(null)} />
      <Modal open={lostOpen} title="Report card lost or stolen?" size="sm" onClose={() => setLostOpen(false)}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void reportLost.run(lostReason);
          }}
        >
          <Alert tone="warning">
            This card will be permanently blocked{c.kind === 'debit' ? ' and a replacement with a new number will be issued' : ''}. Recurring payments must be updated.
          </Alert>
          <SelectField
            label="What happened?"
            value={lostReason}
            onValue={(v) => setLostReason(v === 'stolen' ? 'stolen' : 'lost')}
            options={[
              { value: 'lost', label: 'I lost it' },
              { value: 'stolen', label: 'It was stolen' },
            ]}
          />
          <ErrorAlert error={reportLost.error} />
          <div className="form-actions">
            <Button variant="secondary" onClick={() => setLostOpen(false)}>
              Cancel
            </Button>
            <Button variant="danger" type="submit" loading={reportLost.pending}>
              Block card
            </Button>
          </div>
        </form>
      </Modal>
      <PinModal open={pinOpen} cardId={c.id} onClose={() => setPinOpen(false)} onDone={() => { setPinOpen(false); toast('PIN updated'); }} />
    </>
  );
}

function AuthorizationModal({ cardId, auth, onClose }: { cardId: string; auth: CardAuthorization | null; onClose: () => void }) {
  const detail = useAsync((s) => (auth ? cardsApi.authorization(cardId, auth.id, s) : Promise.resolve(null)), [cardId, auth?.id]);
  const a = detail.data ?? auth;
  return (
    <Modal open={auth !== null} title="Card transaction" onClose={onClose}>
      {a && (
        <DefinitionList
          items={[
            ['Merchant', a.merchant.name],
            ['Location', [a.merchant.city, a.merchant.country].filter(Boolean).join(', ') || '\u2014'],
            ['Category code', <span key="m" className="mono">{a.merchant.mcc}</span>],
            ['Channel', humanize(a.channel)],
            ['Status', <StatusBadge key="s" status={a.status} />],
            ...(a.declineReason ? ([['Decline reason', humanize(a.declineReason)]] as Array<[string, string]>) : []),
            ['Authorized amount', <Money key="a" amount={a.amount} currency={a.currency} />],
            ...(a.clearedAmount ? ([['Cleared amount', <Money key="c" amount={a.clearedAmount} currency={a.currency} />]] as Array<[string, JSX.Element]>) : []),
            ...(compareAmounts(a.refundedAmount, '0.00') > 0 ? ([['Refunded', <Money key="r" amount={a.refundedAmount} currency={a.currency} />]] as Array<[string, JSX.Element]>) : []),
            ['Date', formatDateTime(a.createdAt)],
            ...(a.clearedAt ? ([['Cleared', formatDateTime(a.clearedAt)]] as Array<[string, string]>) : []),
            ...(a.reversedAt ? ([['Reversed', formatDateTime(a.reversedAt)]] as Array<[string, string]>) : []),
            ['Reference', <span key="id" className="mono">{a.id}</span>],
          ]}
        />
      )}
      {detail.error && detail.error.kind !== 'not_found' && <ErrorAlert error={detail.error} />}
    </Modal>
  );
}

function LimitsForm({ card, onSaved }: { card: Card; onSaved: (c: Card) => void }) {
  const toast = useToast();
  const limits = card.limits;
  const currency = limits.currency;
  const cardId = card.id;
  const usage = useAsync<CardLimitsUsage>((s) => cardsApi.limits(cardId, s), [cardId, limits]);
  const [daily, setDaily] = useState(limits.dailySpend);
  const [atm, setAtm] = useState(limits.atmDaily);
  const [ecom, setEcom] = useState(limits.ecommerceEnabled);
  const [intl, setIntl] = useState(limits.internationalEnabled);
  const [errors, setErrors] = useState<Record<string, string>>({});
  useEffect(() => {
    setDaily(limits.dailySpend);
    setAtm(limits.atmDaily);
    setEcom(limits.ecommerceEnabled);
    setIntl(limits.internationalEnabled);
  }, [limits]);
  const save = useMutation(cardsApi.updateLimits);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const d = validateAmountInput(daily, { maxMinor: 2_500_000n });
    const a = validateAmountInput(atm, { maxMinor: 100_000n });
    const errs: Record<string, string> = {};
    if (!d.ok) errs.daily = d.error;
    if (!a.ok) errs.atm = a.error;
    setErrors(errs);
    if (!d.ok || !a.ok) return;
    // Send only what changed: risk-raising changes need step-up, so unchanged fields must not be sent.
    const patch: CardLimitsPatch = {};
    if (compareAmounts(d.normalized, limits.dailySpend) !== 0) patch.dailySpend = d.normalized;
    if (compareAmounts(a.normalized, limits.atmDaily) !== 0) patch.atmDaily = a.normalized;
    if (ecom !== limits.ecommerceEnabled) patch.ecommerceEnabled = ecom;
    if (intl !== limits.internationalEnabled) patch.internationalEnabled = intl;
    if (Object.keys(patch).length === 0) return toast('Nothing to update', 'info');
    const updated = await save.run(cardId, patch);
    if (updated) {
      onSaved(updated);
      toast('Card limits saved');
    }
  };

  return (
    <Panel title="Spending limits">
      {usage.data && (
        <p className="small muted">
          Spent today: <Money amount={usage.data.usedToday} currency={currency} /> (remaining <Money amount={usage.data.remainingToday} currency={currency} />). ATM today:{' '}
          <Money amount={usage.data.atmUsedToday} currency={currency} /> (remaining <Money amount={usage.data.atmRemainingToday} currency={currency} />).
        </p>
      )}
      <form onSubmit={submit} className="form-grid">
        <MoneyInput label="Daily purchase limit" value={daily} onValue={setDaily} currency={currency} error={errors.daily} hint="Up to 25,000.00" />
        <MoneyInput label="Daily ATM limit" value={atm} onValue={setAtm} currency={currency} error={errors.atm} hint="Up to 1,000.00" />
        <Checkbox label="Allow online and phone purchases" checked={ecom} onChange={setEcom} />
        <Checkbox label="Allow international transactions" checked={intl} onChange={setIntl} />
        {save.error?.kind !== 'step_up_cancelled' && <ErrorAlert error={save.error} />}
        <div className="form-actions">
          <Button type="submit" loading={save.pending}>
            Save limits
          </Button>
        </div>
      </form>
    </Panel>
  );
}

function PinModal({ open, cardId, onClose, onDone }: { open: boolean; cardId: string; onClose: () => void; onDone: () => void }) {
  const [pin, setPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const setPinM = useMutation(async (id: string, value: string) => {
    await cardsApi.setPin(id, value);
    return true as const;
  });
  const wipe = () => {
    setPin('');
    setConfirmPin('');
    setErr(null);
    setPinM.reset();
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const problem = checkPin(pin);
    if (problem) return setErr(problem);
    if (pin !== confirmPin) return setErr('PINs do not match');
    setErr(null);
    const ok = await setPinM.run(cardId, pin);
    // The PIN never outlives the request, whatever the outcome.
    setPin('');
    setConfirmPin('');
    if (ok) {
      wipe();
      onDone();
    }
  };
  return (
    <Modal open={open} title="Set card PIN" size="sm" onClose={() => { wipe(); onClose(); }}>
      <form onSubmit={submit} autoComplete="off">
        <TextField label="New PIN" type="password" inputMode="numeric" maxLength={6} value={pin} onValue={(v) => setPin(v.replace(/\D/g, '').slice(0, 6))} autoComplete="off" hint="4 to 6 digits" data-autofocus required />
        <TextField label="Confirm PIN" type="password" inputMode="numeric" maxLength={6} value={confirmPin} onValue={(v) => setConfirmPin(v.replace(/\D/g, '').slice(0, 6))} autoComplete="off" required />
        {err && <div className="field-error" role="alert">{err}</div>}
        {setPinM.error && setPinM.error.kind !== 'step_up_cancelled' && <ErrorAlert error={setPinM.error} />}
        <div className="form-actions">
          <Button variant="secondary" onClick={() => { wipe(); onClose(); }}>
            Cancel
          </Button>
          <Button type="submit" loading={setPinM.pending}>
            Set PIN
          </Button>
        </div>
      </form>
    </Modal>
  );
}
