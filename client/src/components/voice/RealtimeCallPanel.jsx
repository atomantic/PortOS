import { useEffect, useId, useRef, useState } from 'react';
import { cancelVoiceRealtimeInstall, getVoiceRealtimeStatus, installVoiceRealtime, updateVoiceConfig } from '../../services/apiVoice';
import { useSocketResource } from '../../hooks/useSocketResource';
import useMounted from '../../hooks/useMounted';

import useRealtimeCallSession from './useRealtimeCallSession';
import VoiceSourceCards from './VoiceSourceCards';

const button = 'satphone-key inline-flex min-h-11 items-center justify-center rounded-lg border px-3 text-xs font-mono font-semibold uppercase tracking-wide disabled:opacity-50';
const SETUP_EVENTS = ['voice:realtime:install-changed', 'voice:config:changed'];
const fetchStatus = ({ signal }) => getVoiceRealtimeStatus({ signal, silent: true, hostControlOptional: true });

/**
 * Realtime (speech-to-speech) Voice Call: a local full-duplex voice you can interrupt, which hands lookups and actions
 * to the regular Voice tools and speaks their result. Shows whether the model is installed, the on/off, size and
 * install-path settings, and call controls with live captions.
 */
export default function RealtimeCallPanel({ compact = false }) {
  const { data: status, refetch, error: statusError } = useSocketResource(fetchStatus, { events: SETUP_EVENTS });
  const [homeDraft, setHomeDraft] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const mounted = useMounted();
  const session = useRealtimeCallSession();
  const lastSavedHomeRef = useRef(null);
  const syncHomeNext = useRef(false);
  const modelId = useId();
  const homeId = useId();

  useEffect(() => {
    if (!status) return;
    const nextHome = status.home || '';
    const prevHome = lastSavedHomeRef.current;
    const syncHome = syncHomeNext.current;
    syncHomeNext.current = false;
    lastSavedHomeRef.current = nextHome;
    setHomeDraft((draft) => (syncHome || draft === null || draft.trim() === prevHome ? nextHome : draft));
  }, [status]);

  const runMutation = async (work) => {
    setSaving(true);
    setLoadError('');
    try {
      await work();
      if (mounted.current) await refetch();
    } catch (err) {
      if (mounted.current) setLoadError(err.message);
    } finally {
      if (mounted.current) setSaving(false);
    }
  };

  const save = (patch) => runMutation(async () => {
    await updateVoiceConfig({ realtime: patch }, { silent: true });
    if (mounted.current) syncHomeNext.current = Object.hasOwn(patch, 'home');
  });

  const busy = session.call.phase !== 'idle';
  const setupBusy = status?.install?.busy === true;
  const controlsLocked = saving || busy || setupBusy;
  const homeText = homeDraft ?? status?.home ?? '';
  const trimmedHome = homeText.trim();
  const homeDirty = Boolean(status) && trimmedHome !== (status.home || '');
  const operationError = loadError || statusError?.message;

  const saveHome = (e) => {
    e.preventDefault();
    if (!trimmedHome || !homeDirty || controlsLocked) return;
    save({ home: trimmedHome });
  };

  return (
    <section aria-label="Realtime voice" className={`space-y-3 rounded-xl border border-port-border bg-port-card text-port-text ${compact ? 'p-3' : 'p-4'}`}>
      <RealtimeCallHeader session={session} status={status} controlsLocked={controlsLocked} homeDirty={homeDirty} />
      {operationError && <p role="alert" className="text-xs text-port-error-text">{operationError}</p>}
      {statusError && <button type="button" className={button} onClick={refetch}>Retry status</button>}
      {!status && !operationError && <p role="status" className="text-xs">Checking realtime voice…</p>}
      {status && (
        <div className="space-y-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-3">
            {status.installed && (
              <label className="inline-flex items-center gap-1.5">
                <input type="checkbox" checked={status.enabled} disabled={controlsLocked} onChange={(e) => save({ enabled: e.target.checked })} />
                Enable realtime calls
              </label>
            )}
            <div className="inline-flex items-center gap-1.5">
              <label htmlFor={modelId}>Model</label>
              <select id={modelId} value={status.size} disabled={controlsLocked} onChange={(e) => save({ size: e.target.value })}
                className="min-h-9 rounded-md border border-port-border bg-port-bg px-1.5 font-mono text-xs">
                <option value="32B">32B (smarter, ~24 GB)</option>
                <option value="4B">4B (fastest, ~9 GB)</option>
              </select>
            </div>
          </div>
          <form onSubmit={saveHome} className="flex flex-wrap items-center gap-2 min-w-0">
            <label htmlFor={homeId} className="shrink-0 text-port-text-muted">Install path</label>
            <input
              id={homeId}
              type="text"
              value={homeText}
              disabled={controlsLocked}
              onChange={(e) => setHomeDraft(e.target.value)}
              className="min-h-9 min-w-[12rem] flex-1 rounded-md border border-port-border bg-port-bg px-2 font-mono text-xs text-port-text"
            />
            <button type="submit" className={button} disabled={controlsLocked || !homeDirty || !trimmedHome}>Save path</button>
          </form>
        </div>
      )}
      {status && !status.installed && (
        <RealtimeInstallSection status={status} saving={saving} setupBusy={setupBusy} homeDirty={homeDirty}
          statusFailed={Boolean(statusError)} runMutation={runMutation} />
      )}
      <RealtimeCallFeedback error={session.call.error} captions={session.captions} />
    </section>
  );
}

function RealtimeCallHeader({ session, status, controlsLocked, homeDirty }) {
  const { call, interrupt, hangUp, start } = session;
  const live = call.phase === 'live';
  const loading = call.phase === 'loading';
  const realtimeEnabled = status?.installed && status.enabled;
  const voiceDisabled = status?.voiceEnabled === false;
  const ledTone = live ? 'bg-port-success shadow-[0_0_6px_rgb(var(--port-success)/0.85)]'
    : loading ? 'bg-port-warning animate-pulse' : 'bg-port-text-muted/50';

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${ledTone}`} />
          <h2 className="font-mono text-xs font-semibold uppercase tracking-wider">
            <span aria-live="polite">
              {live ? 'Realtime call live' : loading ? 'Loading realtime voice…' : 'Realtime voice'}
            </span>
          </h2>
        </div>
        {realtimeEnabled && !voiceDisabled && (
          <div className="flex flex-wrap items-center gap-2">
            {live && <button type="button" className={button} onClick={interrupt}>Interrupt</button>}
            {call.phase !== 'idle'
              ? <button type="button" className={button} onClick={hangUp}>Hang up</button>
              : <button type="button" className={button} disabled={controlsLocked || homeDirty} onClick={start}>Start realtime call</button>}
          </div>
        )}
      </div>
      <p className="text-xs text-port-text-muted">
        Speech to speech: you can interrupt it, and it hands lookups and actions to your Voice tools. The first call loads the model (about a minute).
      </p>
      {realtimeEnabled && voiceDisabled && (
        <p role="status" className="text-xs text-port-text-muted">Turn on Voice mode in Voice settings to start a realtime call.</p>
      )}
    </>
  );
}

function RealtimeInstallSection({ status, saving, setupBusy, homeDirty, statusFailed, runMutation }) {
  const install = status.install;
  const installing = install?.phase === 'installing';
  const missing = Object.entries(status.parts || {}).filter(([, ok]) => !ok).map(([part]) => part);

  return (
    <div className="space-y-1.5 text-xs">
      <p>Not installed at <code className="break-all">{status.home}</code> (missing {missing.join(', ')}).</p>
      {install?.detail && <p role={install.phase === 'failed' ? 'alert' : 'status'}>{install.detail}</p>}
      {installing && install.percent != null && <progress className="w-full" aria-label="Model files downloaded" value={install.percent} max={100} />}
      {install && !install.supported && <p className="text-port-text-muted">{install.reason}</p>}
      {installing
        ? <button type="button" className={button} disabled={saving} onClick={() => runMutation(() => cancelVoiceRealtimeInstall({ silent: true }))}>Cancel install</button>
        : install?.supported && <button type="button" className={button} disabled={saving || setupBusy || homeDirty || statusFailed}
          onClick={() => runMutation(() => installVoiceRealtime({ silent: true }))}>Install Sophon {status.size}</button>}
      {homeDirty && <p className="text-port-text-muted">Save the install path before installing.</p>}
      {setupBusy && !installing && <p role="status">Another Sophon install is running on this host.</p>}
    </div>
  );
}

function RealtimeCallFeedback({ error, captions }) {
  return (
    <>
      {error && <p role="alert" className="text-xs text-port-error-text">{error}</p>}
      <div
        role="log"
        aria-live="polite"
        aria-label="Realtime captions"
        className={captions.length > 0 ? undefined : 'sr-only'}
      >
        {captions.length > 0 && (
          <ul className="space-y-1 text-xs">
            {captions.map((c) => (
              <li key={c.id} className={c.kind === 'assistant' ? '' : 'text-port-text-muted'}>
                {c.kind === 'task' ? `Looking up: ${c.text}` : c.kind === 'result' ? `Result: ${c.text}` : c.text}
                <VoiceSourceCards cards={c.sourceCards} />
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}
