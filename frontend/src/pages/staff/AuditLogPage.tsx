import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { adminApi, type AuditQuery } from '../../api/admin';
import type { AuditEntry, AuditVerifyResult } from '../../api/types';
import { useMutation } from '../../hooks/useMutation';
import { useDocumentTitle } from '../../hooks/useDocumentTitle';
import { PageHeader, Panel, DefinitionList } from '../../components/Panel';
import { DataTable, LoadMore } from '../../components/DataTable';
import { Alert, ErrorAlert } from '../../components/Alert';
import { Button } from '../../components/Button';
import { TextField } from '../../components/Field';
import { Modal } from '../../components/Modal';
import { useAccessReason } from '../../components/AccessReasonProvider';
import { useStaffCursorList } from './useStaffData';
import { ReasonGate } from './ReasonGate';
import { staffLinkForTarget } from '../../lib/routes';
import { formatDateTime, humanize, shortId } from '../../lib/format';
import { isUuid } from '../../lib/validation';
import { PermissionGate, useStaffPermissions } from './StaffPermissions';

/** Renders audit metadata as escaped text: a sorted, depth-limited JSON pretty print. */
export function renderMetadata(meta: unknown): string {
  const seen = new WeakSet<object>();
  const walk = (v: unknown, depth: number): unknown => {
    if (depth > 4) return '\u2026';
    if (v && typeof v === 'object') {
      if (seen.has(v)) return '[circular]';
      seen.add(v);
      if (Array.isArray(v)) return v.slice(0, 50).map((x) => walk(x, depth + 1));
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort().slice(0, 50)) out[k] = walk((v as Record<string, unknown>)[k], depth + 1);
      return out;
    }
    if (typeof v === 'string') return v.length > 500 ? `${v.slice(0, 500)}\u2026` : v;
    return v;
  };
  try {
    return JSON.stringify(walk(meta, 0), null, 2) ?? '';
  } catch {
    return '';
  }
}

export function AuditLogPage() {
  useDocumentTitle('Audit log \u00b7 Staff');
  const { ensureReason } = useAccessReason();
  const { has } = useStaffPermissions();
  // Support staff (audit:read:customer) may only search one customer's records: userId is required.
  const customerScoped = !has('audit:read:all');
  const [userId, setUserId] = useState('');
  const [actorId, setActorId] = useState('');
  const [targetId, setTargetId] = useState('');
  const [action, setAction] = useState('');
  const [filters, setFilters] = useState<AuditQuery>({});
  const [err, setErr] = useState<string | null>(null);
  const [selected, setSelected] = useState<AuditEntry | null>(null);
  const [verify, setVerify] = useState<AuditVerifyResult | null>(null);
  const list = useStaffCursorList<AuditEntry>(
    (reason, cursor, signal) =>
      customerScoped && !filters.userId ? Promise.resolve({ items: [], nextCursor: null }) : adminApi.audit({ ...filters, cursor, limit: 50 }, reason, signal),
    JSON.stringify(filters),
  );
  const verifyM = useMutation(async () => {
    const reason = await ensureReason();
    setVerify(await adminApi.verifyAudit(reason));
  });

  const apply = (e: FormEvent) => {
    e.preventDefault();
    if (userId.trim() && !isUuid(userId.trim())) return setErr('Customer ID must be a UUID');
    if (customerScoped && !userId.trim()) return setErr('Enter the customer ID whose records you need');
    if (actorId.trim() && !isUuid(actorId.trim())) return setErr('Actor ID must be a UUID');
    if (action.trim() && !/^[a-z][a-z0-9_.]{0,99}$/.test(action.trim())) return setErr('Action must be lower case: letters, digits, dots and underscores');
    if (targetId.trim() && !/^[A-Za-z0-9_.:-]{1,100}$/.test(targetId.trim())) return setErr('Target ID contains unsupported characters');
    setErr(null);
    // A trailing dot means "prefix", e.g. "auth." matches every auth event.
    const act = action.trim();
    setFilters({
      userId: userId.trim().toLowerCase() || undefined,
      actorId: actorId.trim().toLowerCase() || undefined,
      targetId: targetId.trim() || undefined,
      ...(act.endsWith('.') ? { actionPrefix: act.slice(0, -1) } : { action: act || undefined }),
    });
  };

  return (
    <>
      <PageHeader
        title="Audit log"
        subtitle="Append-only and hash-chained. Any modification breaks the chain."
        actions={
          <PermissionGate permission="audit:verify">
            <Button variant="secondary" onClick={() => void verifyM.run()} loading={verifyM.pending}>
              Verify hash chain
            </Button>
          </PermissionGate>
        }
      />
      {verify && (
        <Alert tone={verify.valid ? 'success' : 'error'} title={verify.valid ? 'Audit chain verified' : 'Audit chain verification FAILED'} onDismiss={() => setVerify(null)}>
          {verify.valid
            ? `${verify.checked} entries checked (#${verify.firstSeq ?? '\u2014'} to #${verify.lastSeq ?? '\u2014'}${verify.anchoredAtGenesis ? ', from genesis' : ''}). Last hash ${verify.lastHash ? verify.lastHash.slice(0, 16) : '\u2014'}\u2026${verify.complete ? '' : ' Partial check: run again to continue.'}`
            : `Entry #${verify.failure?.seq ?? '?'} failed (${humanize((verify.failure?.reason ?? 'unknown').toLowerCase())}). Escalate to Security immediately.`}
        </Alert>
      )}
      <ErrorAlert error={verifyM.error} />
      <Panel>
        <form className="filters" onSubmit={apply}>
          <TextField label={customerScoped ? 'Customer ID (required)' : 'Customer ID'} value={userId} onValue={setUserId} maxLength={36} spellCheck={false} />
          <TextField label="Actor ID" value={actorId} onValue={setActorId} maxLength={36} spellCheck={false} />
          <TextField label="Target ID" value={targetId} onValue={setTargetId} maxLength={100} spellCheck={false} />
          <TextField label="Action" value={action} onValue={setAction} maxLength={100} placeholder="e.g. auth.login or auth." />
          <div className="filters-actions">
            <Button type="submit" size="sm">
              Filter
            </Button>
          </div>
        </form>
        {customerScoped && !filters.userId && <p className="muted small">Your role can only view audit records of a specific customer.</p>}
        {err && <div className="field-error">{err}</div>}
        {list.error?.code === 'ACCESS_REASON_REQUIRED' ? <ReasonGate onRetry={list.refresh} /> : <ErrorAlert error={list.error} onRetry={list.refresh} />}
        <DataTable<AuditEntry>
          caption="Audit entries"
          loading={list.loading}
          rows={list.items}
          rowKey={(e) => e.seq}
          onRowClick={setSelected}
          empty="No entries."
          columns={[
            { key: 'seq', header: '#', width: 'xs', render: (e) => <span className="mono">{String(e.seq)}</span> },
            { key: 'when', header: 'When', render: (e) => formatDateTime(e.occurredAt) },
            { key: 'action', header: 'Action', render: (e) => <span className="mono">{e.action}</span> },
            { key: 'actor', header: 'Actor', render: (e) => (e.actorId ? `${shortId(e.actorId)} (${humanize(e.actorRole ?? '')})` : 'System') },
            {
              key: 'target',
              header: 'Target',
              render: (e) => {
                const link = staffLinkForTarget(e.targetType, e.targetId);
                const label = e.targetType ? `${e.targetType}:${e.targetId ? shortId(e.targetId) : ''}` : '\u2014';
                return link ? (
                  <Link to={link} onClick={(ev) => ev.stopPropagation()}>
                    {label}
                  </Link>
                ) : (
                  label
                );
              },
            },
            { key: 'ip', header: 'IP', render: (e) => <span className="mono">{e.ip ?? '\u2014'}</span> },
          ]}
        />
        <LoadMore hasMore={list.hasMore} loading={list.loading} onLoadMore={list.loadMore} />
      </Panel>
      <Modal open={selected !== null} title={`Audit entry #${String(selected?.seq ?? '')}`} size="lg" onClose={() => setSelected(null)}>
        {selected && (
          <>
            <DefinitionList
              items={[
                ['Action', <span key="a" className="mono">{selected.action}</span>],
                ['When', formatDateTime(selected.occurredAt)],
                ['Actor', selected.actorId ?? 'System'],
                ['Target', `${selected.targetType ?? '\u2014'} ${selected.targetId ?? ''}`],
                ['IP', selected.ip ?? '\u2014'],
                ['Hash', <span key="h" className="mono break">{selected.hash}</span>],
              ]}
            />
            <h3 className="h4">Metadata</h3>
            <pre className="code-block">{renderMetadata(selected.metadata)}</pre>
          </>
        )}
      </Modal>
    </>
  );
}
