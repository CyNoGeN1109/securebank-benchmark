import { useEffect, useState, type FormEvent } from 'react';
import { meApi } from '../../api/me';
import type { MfaSetup } from '../../api/types';
import { useMutation } from '../../hooks/useMutation';
import { useAsync } from '../../hooks/useAsync';
import { notifySessionsChanged } from './sessionsEvents';
import { Panel } from '../../components/Panel';
import { Button } from '../../components/Button';
import { TextField, Checkbox } from '../../components/Field';
import { Alert, ErrorAlert } from '../../components/Alert';
import { Badge } from '../../components/Badge';
import { QrCode } from '../../components/QrCode';
import { Modal } from '../../components/Modal';
import { useSession, useMe } from '../../components/SessionProvider';
import { useToast } from '../../components/Toast';
import { isTotpCode } from '../../lib/validation';

/** Accept only otpauth://totp/ URIs for QR rendering; anything else is shown as text only. */
export function isTotpUri(uri: string): boolean {
  return /^otpauth:\/\/totp\/[^\s]{1,200}\?[^\s]{1,400}$/.test(uri) && uri.length <= 600;
}

function formatSecret(secret: string): string {
  return secret.replace(/[^A-Z2-7]/gi, '').toUpperCase().replace(/(.{4})(?=.)/g, '$1 ');
}

export function MfaPanel() {
  const me = useMe();
  const { setMe } = useSession();
  const toast = useToast();
  const [setup, setSetup] = useState<MfaSetup | null>(null);
  const [code, setCode] = useState('');
  const [codeErr, setCodeErr] = useState<string | null>(null);
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [savedAck, setSavedAck] = useState(false);
  const [disableOpen, setDisableOpen] = useState(false);
  const [showSecret, setShowSecret] = useState(false);
  const [regenerated, setRegenerated] = useState(false);
  // Staff roles must keep two-step verification (server: 403 MFA_REQUIRED_FOR_ROLE).
  const canDisable = me.role === 'customer';
  const status = useAsync((s) => (me.mfaEnabled ? meApi.mfaStatus(s) : Promise.resolve(null)), [me.mfaEnabled]);
  const regenerate = useMutation(async () => {
    const r = await meApi.regenerateRecoveryCodes();
    setRecoveryCodes(r.recoveryCodes.filter((x) => typeof x === 'string').slice(0, 20));
    setSavedAck(false);
    setRegenerated(true);
    // The server signs out every other session when codes are regenerated.
    notifySessionsChanged();
    return true;
  });

  // The TOTP secret is cleared from memory when the panel unmounts.
  useEffect(() => () => setSetup(null), []);

  const start = useMutation(async () => {
    const s = await meApi.mfaSetup();
    setSetup(s);
    setCode('');
    setShowSecret(false);
  });

  const enable = useMutation(async (c: string) => {
    const r = await meApi.mfaEnable(c);
    setSetup(null);
    setRecoveryCodes(r.recoveryCodes.filter((x) => typeof x === 'string').slice(0, 20));
    setSavedAck(false);
    setMe({ ...me, mfaEnabled: true });
    return true;
  });

  const onEnable = async (e: FormEvent) => {
    e.preventDefault();
    if (!isTotpCode(code)) return setCodeErr('Enter the 6-digit code from your app');
    setCodeErr(null);
    await enable.run(code);
    setCode('');
  };

  const closeRecovery = () => {
    setRecoveryCodes(null);
    toast(regenerated ? 'New recovery codes saved. Old codes no longer work and other sessions were signed out.' : 'Two-step verification is on');
    setRegenerated(false);
    status.reload();
  };

  return (
    <Panel title="Two-step verification" actions={me.mfaEnabled ? <Badge tone="success">On</Badge> : <Badge tone="warning">Off</Badge>}>
      {me.mfaEnabled ? (
        <>
          <p>Each time you sign in, you'll enter a code from your authenticator app. This is required for sensitive actions too.</p>
          {status.data && (
            <p className="small muted">
              Recovery codes remaining: <strong>{status.data.recoveryCodesRemaining}</strong>
            </p>
          )}
          <div className="btn-group">
            <Button variant="secondary" onClick={() => void regenerate.run()} loading={regenerate.pending}>
              Generate new recovery codes
            </Button>
            {canDisable && (
              <Button variant="secondary" onClick={() => setDisableOpen(true)}>
                Turn off two-step verification
              </Button>
            )}
          </div>
          {!canDisable && <p className="small muted">Two-step verification is required for staff accounts and cannot be turned off.</p>}
          {regenerate.error?.kind !== 'step_up_cancelled' && <ErrorAlert error={regenerate.error} />}
        </>
      ) : !setup ? (
        <>
          <p>Add a second step to sign-in using an authenticator app such as Google Authenticator, Microsoft Authenticator or 1Password.</p>
          <Button onClick={() => void start.run()} loading={start.pending}>
            Set up authenticator app
          </Button>
          {start.error?.kind !== 'step_up_cancelled' && <ErrorAlert error={start.error} />}
        </>
      ) : (
        <div className="mfa-setup">
          <ol className="steps">
            <li>Open your authenticator app and scan this QR code.</li>
            <li>Enter the 6-digit code the app shows to finish setup.</li>
          </ol>
          <div className="mfa-grid">
            <div>
              {isTotpUri(setup.otpauthUri) ? <QrCode value={setup.otpauthUri} label="QR code for authenticator setup" /> : <Alert tone="warning">Use the setup key instead.</Alert>}
              <div className="mt">
                {showSecret ? (
                  <div>
                    <div className="small muted">Setup key</div>
                    <code className="secret">{formatSecret(setup.secret)}</code>
                  </div>
                ) : (
                  <button type="button" className="btn-inline-link" onClick={() => setShowSecret(true)}>
                    Can't scan? Show setup key
                  </button>
                )}
              </div>
            </div>
            <form onSubmit={onEnable} autoComplete="off">
              <TextField
                label="6-digit code"
                inputMode="numeric"
                autoComplete="one-time-code"
                value={code}
                maxLength={6}
                onValue={(v) => setCode(v.replace(/\D/g, '').slice(0, 6))}
                error={codeErr ?? undefined}
              />
              <ErrorAlert error={enable.error} />
              <div className="form-actions">
                <Button variant="secondary" onClick={() => setSetup(null)}>
                  Cancel
                </Button>
                <Button type="submit" loading={enable.pending}>
                  Turn on
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}

      <Modal open={recoveryCodes !== null} title="Save your recovery codes" dismissible={false} onClose={closeRecovery}>
        <Alert tone="warning">
          These codes are shown only once. Each code can be used one time if you lose access to your authenticator app. Store them somewhere safe, such
          as a password manager.
        </Alert>
        <ul className="recovery-codes mono">
          {recoveryCodes?.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
        <Checkbox label="I have saved my recovery codes in a safe place" checked={savedAck} onChange={setSavedAck} />
        <div className="form-actions">
          <Button onClick={closeRecovery} disabled={!savedAck}>
            Done
          </Button>
        </div>
      </Modal>

      <DisableMfaModal open={disableOpen} onClose={() => setDisableOpen(false)} onDisabled={() => { setDisableOpen(false); setMe({ ...me, mfaEnabled: false }); toast('Two-step verification is off', 'info'); }} />
    </Panel>
  );
}

function DisableMfaModal({ open, onClose, onDisabled }: { open: boolean; onClose: () => void; onDisabled: () => void }) {
  const [code, setCode] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const disable = useMutation(async (c: string) => {
    await meApi.mfaDisable(c);
    return true;
  });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!isTotpCode(code)) return setErr('Enter the 6-digit code from your app');
    setErr(null);
    const ok = await disable.run(code);
    setCode('');
    if (ok) onDisabled();
  };
  return (
    <Modal open={open} title="Turn off two-step verification?" size="sm" onClose={onClose}>
      <form onSubmit={submit} autoComplete="off">
        <Alert tone="warning">Your account will be protected by your password only. We strongly recommend keeping it on.</Alert>
        <TextField label="Current 6-digit code" inputMode="numeric" value={code} maxLength={6} onValue={(v) => setCode(v.replace(/\D/g, '').slice(0, 6))} error={err ?? undefined} data-autofocus />
        {disable.error?.code === 'MFA_REQUIRED_FOR_ROLE' ? (
          <Alert tone="error">Two-step verification is required for your role and cannot be turned off.</Alert>
        ) : (
          disable.error?.kind !== 'step_up_cancelled' && <ErrorAlert error={disable.error} />
        )}
        <div className="form-actions">
          <Button variant="secondary" onClick={onClose}>
            Keep it on
          </Button>
          <Button variant="danger" type="submit" loading={disable.pending}>
            Turn off
          </Button>
        </div>
      </form>
    </Modal>
  );
}
