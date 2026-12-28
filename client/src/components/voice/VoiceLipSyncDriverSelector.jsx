/** Choose the 3D channel's mouth movement model without changing voice or playback. */
import { useEffect, useId, useState } from 'react';
import useMounted from '../../hooks/useMounted';
import { fetchCallableRuntime, installCallableRuntime, removeCallableRuntime } from '../../services/apiVoiceAvatar.js';
import { reloadVoiceRigCallable } from '../../services/voiceRigAudio.js';
import { supportsCallableBrowser } from '../../services/voiceRigCallablePolicy.js';

function formatRuntimeError(err, fallback) {
  const detail = typeof err?.message === 'string' ? err.message.trim() : '';
  if (!detail) return `${fallback} Standard mouth movement remains available.`;
  const sentence = /[.!?]$/.test(detail) ? detail : `${detail}.`;
  return `${sentence} Standard mouth movement remains available.`;
}

export default function VoiceLipSyncDriverSelector({ value = 'baseline', onChange, disabled }) {
  const id = useId();
  const mounted = useMounted();
  const supported = supportsCallableBrowser();
  const [checkState, setCheckState] = useState('idle');
  const [checkAttempt, setCheckAttempt] = useState(0);
  const [status, setStatus] = useState(null);
  const [error, setError] = useState('');
  const [action, setAction] = useState(null);
  const [confirmingRemove, setConfirmingRemove] = useState(false);

  const busy = action !== null;
  const activeCallable = value === 'callable-tiny' && supported;

  useEffect(() => {
    if (!activeCallable) {
      setCheckState('idle');
      setStatus(null);
      setError('');
      setConfirmingRemove(false);
      return;
    }
    const controller = new AbortController();
    setCheckState('checking');
    setError('');
    setConfirmingRemove(false);
    fetchCallableRuntime({ signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      setStatus(result);
      setCheckState('ready');
      setError('');
    }).catch(err => {
      if (controller.signal.aborted) return;
      setStatus(null);
      setCheckState('error');
      setError(formatRuntimeError(err, 'Could not check enhanced mouth movement status.'));
    });
    return () => controller.abort();
  }, [activeCallable, checkAttempt]);

  const retryCheck = () => setCheckAttempt(attempt => attempt + 1);

  const runInstall = async (mode) => {
    setAction(mode);
    setError('');
    setConfirmingRemove(false);
    try {
      const result = await installCallableRuntime();
      if (!mounted.current) return;
      setStatus(result);
      setCheckState('ready');
      if (result?.installed) reloadVoiceRigCallable();
    } catch (err) {
      if (!mounted.current) return;
      setError(formatRuntimeError(err, mode === 'repairing' ? 'Verification and repair failed.' : 'Enhanced mouth movement setup failed.'));
    } finally {
      if (mounted.current) setAction(null);
    }
  };

  const confirmRemove = async () => {
    setAction('removing');
    setError('');
    try {
      const result = await removeCallableRuntime();
      if (!mounted.current) return;
      setStatus(result);
      setCheckState('ready');
      setConfirmingRemove(false);
      reloadVoiceRigCallable();
    } catch (err) {
      if (!mounted.current) return;
      setConfirmingRemove(false);
      setError(formatRuntimeError(err, 'Could not remove the local model files.'));
    } finally {
      if (mounted.current) setAction(null);
    }
  };

  return (
    <div className="space-y-1.5 text-xs">
      <label htmlFor={id} className="font-semibold text-port-text">Mouth movement</label>
      <select
        id={id}
        value={value}
        onChange={event => onChange(event.target.value)}
        disabled={disabled}
        className="block min-h-11 w-full rounded-lg border border-port-border bg-port-bg px-2 py-1 text-port-text"
      >
        <option value="baseline">Standard (default)</option>
        <option value="callable-tiny" disabled={!supported}>Callable Tiny (enhanced, experimental)</option>
      </select>
      <p className="text-port-text-muted">
        Callable Tiny uses an optional local model for more detailed mouth movement in Chrome 156 or newer. Performance varies. If unavailable or slow, standard mouth movement takes over without delaying call audio.
      </p>
      {!supported && (
        <p className="text-port-text-muted">
          Enhanced mouth movement requires Chrome 156 or newer on a secure connection. This browser uses standard mouth movement.
        </p>
      )}
      {activeCallable && (
        <div className="min-h-11 space-y-1.5">
          {checkState === 'checking' && (
            <p role="status" className="flex min-h-11 items-center text-port-text-muted">
              Checking enhanced mouth movement runtime…
            </p>
          )}
          {checkState === 'error' && (
            <div className="space-y-1.5">
              <p role="alert" className="text-port-error-text">{error}</p>
              <button
                type="button"
                disabled={disabled}
                onClick={retryCheck}
                className="port-btn port-btn-secondary min-h-11 text-xs"
              >
                Retry check
              </button>
            </div>
          )}
          {checkState === 'ready' && status?.available === false && (
            <p className="text-port-text-muted">
              Enhanced mouth movement is not available right now. Standard mouth movement remains active.
            </p>
          )}
          {checkState === 'ready' && status?.available !== false && status?.installed && (
            <div className="space-y-1.5">
              <p className="text-port-text-muted">Installed and verified · v{status.version}</p>
              {confirmingRemove ? (
                <div className="space-y-1.5 rounded-lg border border-port-border bg-port-bg/60 p-2">
                  <p className="text-port-text">
                    Remove local model files (~53 MB)? Standard mouth movement stays active.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={disabled || busy}
                      onClick={confirmRemove}
                      className="port-btn port-btn-danger min-h-11 text-xs"
                    >
                      {action === 'removing' ? 'Removing…' : 'Confirm remove'}
                    </button>
                    <button
                      type="button"
                      disabled={disabled || busy}
                      onClick={() => setConfirmingRemove(false)}
                      className="port-btn port-btn-secondary min-h-11 text-xs"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={disabled || busy}
                    onClick={() => runInstall('repairing')}
                    className="port-btn port-btn-secondary min-h-11 text-xs"
                  >
                    {action === 'repairing' ? 'Verifying and repairing…' : 'Verify and repair'}
                  </button>
                  <button
                    type="button"
                    disabled={disabled || busy}
                    onClick={() => { setError(''); setConfirmingRemove(true); }}
                    className="port-btn port-btn-danger min-h-11 text-xs"
                  >
                    Remove (~53 MB)
                  </button>
                </div>
              )}
              {error && <p role="alert" className="text-port-error-text">{error}</p>}
            </div>
          )}
          {checkState === 'ready' && status?.available !== false && !status?.installed && (
            <div className="space-y-1.5">
              <button
                type="button"
                disabled={disabled || busy}
                onClick={() => runInstall('installing')}
                className="port-btn port-btn-secondary min-h-11 text-xs"
              >
                {action === 'installing' ? 'Verifying and installing…' : 'Install enhanced model (~53 MB)'}
              </button>
              {error && <p role="alert" className="text-port-error-text">{error}</p>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
