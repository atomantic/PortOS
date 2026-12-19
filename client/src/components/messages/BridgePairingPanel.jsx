import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { RefreshCw } from '../icons';
import toast from '../ui/Toast';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import { FormField } from '../ui/FormField';
import { generateQrCodeSvg } from '../../lib/qrCode.js';
import { SlackAuthorization, SlackChannelSelection } from './SlackBridgeControls.jsx';
import { failureMessage } from './failureMessage';
import { pairBridgeAccount, cancelBridgePairing, connectBridgeAccount, unpairBridgeAccount } from '../../services/apiMessages.js';

// One chat bridge account's pairing and connection controls, shown in place under its account row.
// Pairing values go straight to the server and are cleared after each step; nothing is kept in storage.

const STATUS_TEXT = {
  connected: 'Connected',
  connecting: 'Connecting…',
  pairing: 'Pairing',
  disconnected: 'Not connected',
  disabled: 'Disabled',
  error: 'Needs attention',
  unpaired: 'Not paired',
};

const SDK_LABELS = { telegram: 'Telegram', whatsapp: 'WhatsApp' };

const STATUS_DOT = {
  connected: 'bg-port-success',
  installing: 'bg-port-warning',
  connecting: 'bg-port-warning',
  pairing: 'bg-port-warning',
  error: 'bg-port-error',
};

const STEP_FIELDS = {
  start: { key: 'phone', label: 'Phone number', type: 'tel', placeholder: '+15551234567', autoComplete: 'tel', action: 'Send code' },
  code: { key: 'code', label: 'Login code from Telegram', type: 'text', placeholder: '12345', autoComplete: 'one-time-code', inputMode: 'numeric', action: 'Verify code' },
  password: { key: 'password', label: 'Two-step verification password', type: 'password', placeholder: '', autoComplete: 'current-password', action: 'Sign in' },
};

const inputClass = 'w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-base sm:text-sm text-white placeholder-gray-500 focus:outline-none focus:border-port-accent';
const buttonClass = 'px-3 py-2 rounded-lg text-sm transition-colors disabled:opacity-50 min-h-[44px] pointer-fine:sm:min-h-0';

export default function BridgePairingPanel({ account, onAccountChange }) {
  const slack = account.type === 'slack';
  const device = { signal: 'Signal', whatsapp: 'WhatsApp' }[account.type];
  const [qr, setQr] = useState(null);
  const accountError = device ? `${device} could not complete that action` : slack ? 'Slack could not complete that action' : 'Telegram did not accept that';
  const status = account.bridgeStatus?.status ?? 'unpaired';
  // The pairing step is local UI state; a reload mid-pairing starts over from the phone step.
  const [step, setStep] = useState(status === 'pairing' ? 'code' : 'start');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [missingCredential, setMissingCredential] = useState(false);
  const [confirmUnpair, setConfirmUnpair] = useState(false);

  const run = async (call, onDone) => {
    if (busy) return;
    setBusy(true);
    let failure = null;
    const result = await call().catch(err => { failure = err; return null; });
    setBusy(false);
    if (!result) {
      if (failure?.code === 'TELEGRAM_API_CREDENTIAL_MISSING') setMissingCredential(true);
      else toast.error(failureMessage(accountError, failure));
      return;
    }
    onDone(result);
  };

  const submitStep = (event) => {
    event.preventDefault();
    const field = STEP_FIELDS[step];
    if (!value.trim()) return;
    run(() => pairBridgeAccount(account.id, { step, [field.key]: value }, { silent: true }), (result) => {
      setValue('');
      setMissingCredential(false);
      if (result.account) onAccountChange(result.account);
      if (result.step === 'done') {
        setStep('start');
        toast.success(`Paired as ${result.identity?.name ?? 'your account'}`);
      } else {
        setStep(result.step);
      }
    });
  };

  const startDeviceLink = () => run(() => pairBridgeAccount(account.id, { step: 'qr' }, { silent: true }), (result) => {
    if (result.account) onAccountChange(result.account);
    setQr(result.uri);
  });

  const finishDeviceLink = () => {
    setQr(null);
    run(() => pairBridgeAccount(account.id, { step: 'finish' }, { silent: true }), (result) => {
      if (result.account) onAccountChange(result.account);
      toast.success(`${device} linked`);
    });
  };

  const cancel = () => run(() => cancelBridgePairing(account.id, { silent: true }), (updated) => {
    setStep('start');
    setValue('');
    setQr(null);
    onAccountChange(updated);
  });

  const reconnect = () => run(() => connectBridgeAccount(account.id, { silent: true }), onAccountChange);

  const unpair = () => run(() => unpairBridgeAccount(account.id, { silent: true }), (updated) => {
    setConfirmUnpair(false);
    setStep('start');
    onAccountChange(updated);
    toast.success('Unpaired');
  });

  const paired = account.bridge?.paired === true;
  const identity = account.bridge?.identity;
  const showPairing = !paired && account.enabled !== false;
  const field = STEP_FIELDS[step];

  return (
    <div className="mt-3 pt-3 border-t border-port-border/40 space-y-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <span className="flex items-center gap-2 text-gray-300">
          <span className={`w-2 h-2 rounded-full ${STATUS_DOT[status] ?? 'bg-gray-500'}`} />
          {status === 'installing' ? `Preparing ${SDK_LABELS[account.type] ?? 'bridge'} SDK…` : STATUS_TEXT[status] ?? status}
        </span>
        {paired && identity?.name && (
          <span className="text-gray-500 break-all">{identity.name}{identity.handle ? ` · ${identity.handle}` : ''}</span>
        )}
      </div>
      {account.bridgeStatus?.error && <p role="status" className="text-xs text-port-warning break-words">{account.bridgeStatus.error}</p>}

      {showPairing && device && (
        <div className="space-y-2">
          {qr && (
            <>
              <p className="text-xs text-gray-400">On your phone, open {device} → Linked devices. Scan this code, then choose Finish linking.</p>
              <img
                className="w-48 max-w-full"
                src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(generateQrCodeSvg(qr))}`}
                alt={`${device} linked-device QR code`}
              />
            </>
          )}
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={busy} onClick={qr ? finishDeviceLink : startDeviceLink} className={`${buttonClass} bg-port-accent/20 text-port-accent hover:bg-port-accent/30`}>
              {busy ? 'Working…' : qr ? 'Finish linking' : `Link ${device}`}
            </button>
            {qr && <button type="button" disabled={busy} onClick={cancel} className={`${buttonClass} bg-port-border text-gray-300`}>Cancel</button>}
          </div>
        </div>
      )}

      {showPairing && slack && <SlackAuthorization account={account} />}
      {showPairing && !device && !slack && (
        <form onSubmit={submitStep} className="space-y-2">
          {missingCredential && (
            <p className="text-xs text-port-warning">
              Telegram needs your own API ID and hash first.{' '}
              <Link to="/settings/credentials" className="text-port-accent underline">Add them under Settings › Credentials</Link>
              {' '}(get them at my.telegram.org), then send the code again.
            </p>
          )}
          <FormField label={field.label}>
            <input
              type={field.type}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder={field.placeholder}
              autoComplete={field.autoComplete}
              inputMode={field.inputMode}
              className={inputClass}
            />
          </FormField>
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={busy || !value.trim()} className={`${buttonClass} bg-port-accent text-port-on-accent hover:bg-port-accent/80`}>
              {busy ? <RefreshCw size={14} className="animate-spin" /> : field.action}
            </button>
            {step !== 'start' && (
              <button type="button" onClick={cancel} disabled={busy} className={`${buttonClass} bg-port-border text-gray-300 hover:bg-port-border/80`}>
                Cancel
              </button>
            )}
          </div>
          {step === 'start' && (
            <p className="text-xs text-gray-500">PortOS signs in as a new device on this computer. The login stays here, encrypted, and is never backed up.</p>
          )}
        </form>
      )}

      {paired && (
        <div className="flex flex-wrap gap-2">
          {account.enabled !== false && status !== 'connected' && status !== 'connecting' && status !== 'installing' && (
            <button type="button" onClick={reconnect} disabled={busy} className={`${buttonClass} bg-port-accent/20 text-port-accent hover:bg-port-accent/30`}>
              Reconnect
            </button>
          )}
          <button type="button" onClick={() => setConfirmUnpair(true)} disabled={busy} className={`${buttonClass} bg-port-border text-gray-300 hover:bg-port-border/80`}>
            Unpair
          </button>
        </div>
      )}
      {paired && slack && account.enabled !== false && status === 'connected' && (
        <SlackChannelSelection account={account} onAccountChange={onAccountChange} />
      )}
      {confirmUnpair && (
        <InlineConfirmRow
          question="Sign PortOS out of this account and delete its saved login?"
          confirmText="Unpair"
          confirmTitle="Unpair account"
          cancelTitle="Keep paired"
          onConfirm={unpair}
          onCancel={() => setConfirmUnpair(false)}
        />
      )}
    </div>
  );
}
