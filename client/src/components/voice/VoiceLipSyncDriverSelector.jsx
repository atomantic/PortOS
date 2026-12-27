/** Choose the 3D channel's articulation engine without changing voice or playback. */
import { useEffect, useId, useState } from 'react';
import { fetchCallableRuntime, installCallableRuntime } from '../../services/apiVoiceAvatar.js';
import { reloadVoiceRigCallable } from '../../services/voiceRigAudio.js';

export default function VoiceLipSyncDriverSelector({ value = 'baseline', onChange, disabled }) {
  const id = useId();
  const [status, setStatus] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (value !== 'callable-tiny') return;
    const controller = new AbortController();
    fetchCallableRuntime({ signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) { setStatus(result); setError(''); }
    }).catch(() => {
      if (!controller.signal.aborted) setError('Could not check local runtime.');
    });
    return () => controller.abort();
  }, [value]);
  const install = async () => {
    setBusy(true);
    setError('');
    try {
      const result = await installCallableRuntime();
      setStatus(result);
      if (result?.installed) reloadVoiceRigCallable();
    } catch {
      setError('Callable Tiny setup failed. The default driver remains available. Try again.');
    } finally { setBusy(false); }
  };
  return (
    <div className="space-y-1 text-xs">
      <label htmlFor={id} className="font-semibold text-port-text">Lip-sync driver</label>
      <select id={id} value={value} onChange={event => onChange(event.target.value)} disabled={disabled}
        className="block min-h-11 w-full rounded-lg border border-port-border bg-port-bg px-2 py-1 text-port-text">
        <option value="baseline">Local spectral (default)</option>
        <option value="callable-tiny">Callable Tiny (experimental)</option>
      </select>
      <p className="text-port-text-muted">Callable Tiny uses a local mouth-motion model. Late, missing or unavailable results use the default driver without delaying audio.</p>
      {value === 'callable-tiny' && (
        <div className="space-y-1">
          {status?.available === false ? <p className="text-port-text-muted">Callable Tiny is not available while browser isolation verification is pending. The default driver remains active.</p> : status?.installed ? <p className="text-port-text-muted">Verified runtime installed · v{status.version}</p> : (
            <button type="button" disabled={disabled || busy} onClick={install}
              className="min-h-11 rounded-lg border border-port-border px-3 py-1 text-port-text">
              {busy ? 'Verifying and installing…' : 'Install / repair Callable Tiny (~53 MB download)'}
            </button>
          )}
          {error && <p role="alert" className="text-port-error">{error}</p>}
        </div>
      )}
    </div>
  );
}
