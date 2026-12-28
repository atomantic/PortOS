import { useState, useEffect, useCallback, useId, useRef } from 'react';
import { Link } from '../../lib/router/index.js';
import { Save, Mic, Play, Zap, Globe } from '../icons';
import toast from '../ui/Toast';
import BrailleSpinner from '../BrailleSpinner';
import PageSkeleton from '../ui/PageSkeleton';
import { getVoiceStatus, getVoiceConfig, updateVoiceConfig, testTts } from '../../services/apiVoice';
import { playWav, prepareVoicePlayback } from '../../services/voiceClient';
import { readVoiceHidden, writeVoiceHidden } from '../../services/voiceVisibility';
import {
  SFX_EVENT,
  isTransceiverSfxStorageEvent,
  playRadioCue,
  readTransceiverSfx,
  writeTransceiverSfx,
} from '../../lib/voiceTransceiverSfx';
import ListLoadError from '../ui/ListLoadError';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';
import useSettingsSlice from '../../hooks/useSettingsSlice';
import useMounted from '../../hooks/useMounted';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import { useInstanceFeatures } from '../../hooks/useInstanceFeatures';
import VoiceFaceTimeSection from './voice/VoiceFaceTimeSection';
import VoiceSpeechSection from './voice/VoiceSpeechSection';
import VoiceLlmSection from './voice/VoiceLlmSection';
import VoiceFastPathSection from './voice/VoiceFastPathSection';
import VoiceSetupGuide from './voice/VoiceSetupGuide';

const SERVICE_LABELS = {
  whisper: 'Whisper (STT)',
  'web-speech': 'Browser speech (STT)',
  piper: 'Piper (TTS)',
  llm: 'LLM provider',
  facetime: 'FaceTime Audio',
};

const ServiceBadge = ({ label, probe }) => {
  if (!probe) return null;
  const ok = probe.ok;
  return (
    <div className={`flex items-center gap-2 text-sm ${ok ? 'text-port-success' : 'text-port-error'}`}>
      <span aria-hidden="true" className={`w-2 h-2 rounded-full ${ok ? 'bg-port-success' : 'bg-port-error'}`} />
      <span className="sr-only">{ok ? 'Healthy:' : 'Failing:'}</span>
      <span className="font-medium">{label}</span>
      <span className="text-xs text-gray-500">
        {ok ? `${probe.latencyMs ?? probe.state ?? '—'}` : probe.state || probe.error || 'down'}
        {ok && typeof probe.latencyMs === 'number' ? 'ms' : ''}
      </span>
    </div>
  );
};

const inputCls = 'w-full bg-port-bg border border-port-border rounded-lg px-3 py-2 text-sm text-white focus:outline-hidden focus:border-port-accent';

// Structural path updates preserve draft changes made in the same event.
function patchVoiceDraft(draft, [key, ...rest], value) {
  return { ...draft, [key]: rest.length ? patchVoiceDraft(draft?.[key], rest, value) : value };
}

const pickKeys = (object, keys) => Object.fromEntries(keys.map((key) => [key, object?.[key]]));

// What the server's reconcile step reports back after a save: the toast to show, and for guided setup
// the inline message when setup did not finish.
function reconciliationOutcome(rec, enable) {
  if (enable && (rec.error || rec.setupRequired)) {
    return { setupError: rec.error
      ? `Settings saved, but setup failed: ${rec.error}`
      : `Setup still needs ${rec.setupRequired}. Retry setup to finish installing it.` };
  }
  if (rec.error) return { error: `Saved, but reconcile failed: ${rec.error}` };
  if (rec.skipped === 'web-speech') return { success: 'Voice settings saved — using browser speech for STT' };
  if (rec.skipped === true) return { success: 'Voice settings saved (disabled)' };
  if (rec.stopped) return { success: 'Voice settings saved — whisper stopped' };
  if (rec.host) return { success: `Voice settings saved — whisper up on ${rec.host}:${rec.port}` };
  return { success: 'Voice settings saved' };
}

export function VoiceTab({ showCallLink = true, startGuided = false, onOpenCall, onCloseGuide } = {}) {
  const { isFeatureEnabled } = useInstanceFeatures();
  const [guided, setGuided] = useState(startGuided);
  const guideRef = useSwapFocus(guided);
  const [guideDraft, setGuideDraft] = useState(null);
  const guideChanges = useRef(new Map());
  const [setupError, setSetupError] = useState('');
  const mountedRef = useMounted();
  const [status, setStatus] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const statusProbeRef = useRef(null);
  const ttsHintId = useId();
  const [testing, setTesting] = useState(false);
  const [widgetHidden, setWidgetHidden] = useState(readVoiceHidden);
  const [transceiverSfx, setTransceiverSfx] = useState(readTransceiverSfx);
  const retryVoicesRef = useRef(null);
  const traitsSyncRef = useRef(null);

  const toggleWidgetHidden = (next) => {
    writeVoiceHidden(next);
    setWidgetHidden(next);
  };

  const toggleTransceiverSfx = (next) => {
    writeTransceiverSfx(next);
    setTransceiverSfx(next);
    if (next) playRadioCue('click', { enabled: true });
  };

  useEffect(() => {
    const syncSfx = () => setTransceiverSfx(readTransceiverSfx());
    const onStorage = (e) => { if (isTransceiverSfxStorageEvent(e)) syncSfx(); };
    window.addEventListener(SFX_EVENT, syncSfx);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(SFX_EVENT, syncSfx);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const registerRetryVoices = useCallback((fn) => {
    retryVoicesRef.current = fn;
  }, []);

  const probeStatus = useCallback((silent) => {
    if (statusProbeRef.current) return statusProbeRef.current;
    setRefreshing(true);
    const probe = getVoiceStatus({ silent })
      .then((next) => { if (mountedRef.current) setStatus(next); })
      .catch(() => { if (mountedRef.current) setStatus(null); })
      .finally(() => {
        statusProbeRef.current = null;
        setRefreshing(false);
      });
    statusProbeRef.current = probe;
    return probe;
  }, [mountedRef]);

  const refreshStatus = () => {
    if (statusProbeRef.current) return statusProbeRef.current;
    retryVoicesRef.current?.();
    return probeStatus(false);
  };

  // The voice config has its own endpoint and answers a save with the reconciled config, so the hook
  // reads and writes through it. A failed config shows a retryable error row while the independent
  // startup probe is silent.
  const { values: cfg, saved: savedConfig, set: patch, state, loadError: configError, retry: loadConfig, save, saving, discard, guard, markFieldsSaved } = useSettingsSlice({
    read: (config) => config,
    initial: null,
    load: () => {
      probeStatus(true);
      return getVoiceConfig({ silent: true });
    },
    // `setup` lets the server provision missing runtimes: Save is the explicit opt-in.
    send: (body) => updateVoiceConfig(body, { silent: true, setup: true }),
    write: () => {
      const pendingTraits = traitsSyncRef.current?.readPending();
      return pendingTraits === null || pendingTraits === undefined ? cfg : {
        ...cfg,
        llm: { ...cfg.llm, personality: { ...cfg.llm.personality, traits: pendingTraits } },
      };
    },
    // The response is the reconciled config the server actually saved.
    normalizeResult: (_normalized, response) => response.config,
    failureLabel: 'Failed to save voice settings',
    guardUnsaved: true,
    // Edits made only in the guided setup live in `guideDraft`, outside this form.
    guardDirty: guideChanges.current.size > 0,
  });
  const savedFacetime = savedConfig?.facetime || {};
  const savedTts = savedConfig?.tts;

  // A first-time guided setup starts on local Whisper; an install that has used Voice keeps its engine.
  const guidePreset = savedConfig?.stt?.engine === 'web-speech' && !savedConfig.enabled && !savedConfig.everEnabled ? [['stt.engine', 'whisper']] : [];
  const applyPaths = (config, entries) => entries.reduce((current, [path, value]) => patchVoiceDraft(current, path.split('.'), value), config);
  const guideBase = applyPaths(savedConfig, guidePreset);

  const patchGuide = (path, value) => {
    guideChanges.current.set(path, value);
    setGuideDraft((prev) => patchVoiceDraft(prev || guideBase, path.split('.'), value));
  };

  const saveVoice = async ({ enable = false } = {}) => {
    setSetupError('');
    // Guided setup sends only the fields the guide edited (plus `enabled`); only those top-level
    // sections join the saved snapshot, so pending edits in the advanced form stay dirty.
    const guided = [...guidePreset, ...guideChanges.current, ['enabled', true]];
    const guidedPatch = () => applyPaths({}, guided);
    await save({
      ...(enable ? {
        patch: guidedPatch,
        fields: [...new Set(guided.map(([path]) => path.split('.')[0]))],
        failureLabel: null,
        onFailed: (err) => setSetupError(`Could not set up Voice: ${err.message}`),
      } : {}),
      successMessage: (_body, _submitted, r) => reconciliationOutcome(r.reconciliation || {}, enable).success ?? null,
      onSaved: (r, { submitted }) => {
        if (enable) {
          // The server answers with its whole reconciled config. Sections with no unsaved edit adopt it
          // (so another session's change to an untouched section is not overwritten by the next
          // Advanced save). A guided section that already held unsaved advanced edits keeps them, with
          // the guided values on top; the saved baseline is the server's config either way.
          const readField = (keys) => keys.reduce((current, key) => current?.[key], r.config);
          const guidedSections = new Set(guided.map(([path]) => path.split('.')[0]));
          const untouched = (key) => JSON.stringify(submitted[key]) === JSON.stringify(savedConfig[key]);
          const adopted = Object.keys(r.config).filter((key) => !guidedSections.has(key) && untouched(key));
          markFieldsSaved(pickKeys(r.config, adopted), pickKeys(submitted, adopted));
          for (const key of guidedSections) {
            if (untouched(key)) continue;
            const merged = guided.reduce((draft, [path]) => {
              const keys = path.split('.');
              return keys[0] === key ? patchVoiceDraft(draft, keys, readField(keys)) : draft;
            }, submitted);
            patch(key, (current) => (JSON.stringify(current) === JSON.stringify(r.config[key]) ? merged[key] : current));
          }
          setGuideDraft(r.config);
          guideChanges.current.clear();
        }
        traitsSyncRef.current?.clear();
        const outcome = reconciliationOutcome(r.reconciliation || {}, enable);
        if (outcome.setupError) setSetupError(outcome.setupError);
        else if (outcome.error) toast.error(outcome.error, { duration: 12000 });
      },
    });
    // A probe started before the save can contain pre-reconcile status.
    await statusProbeRef.current;
    await refreshStatus();
  };

  const handleTest = async () => {
    prepareVoicePlayback();
    setTesting(true);
    try {
      const buf = await testTts('Voice mode is online. I am ready to help.');
      // The user may have navigated away while the clip was synthesizing; do not play it then.
      if (!mountedRef.current) return;
      playWav(buf);
    } catch (err) {
      if (mountedRef.current) toast.error(`TTS test failed: ${err.message}`);
    } finally {
      if (mountedRef.current) setTesting(false);
    }
    await refreshStatus();
  };

  if (state === 'load-failed') return <ListLoadError what="voice settings" error={configError} onRetry={loadConfig} />;

  const ready = state === 'ready';
  const sttEngine = cfg?.stt?.engine || 'whisper';
  const shownCfg = guided ? (guideDraft || guideBase) : cfg;
  const ttsEngine = shownCfg?.tts?.engine || 'piper';
  const ttsDirty = JSON.stringify(shownCfg?.tts) !== JSON.stringify(savedTts);
  const piperNeedsInstall = ttsEngine === 'piper' && (
    !status?.binaries?.piper || !status?.models?.ttsVoice || savedTts?.engine !== 'piper'
    || shownCfg?.tts?.piper?.voicePath !== savedTts?.piper?.voicePath || shownCfg?.tts?.piper?.voice !== savedTts?.piper?.voice
  );
  const patchShown = guided ? patchGuide : patch;
  const speech = <VoiceSpeechSection cfg={ready ? shownCfg : null} patch={patchShown} inputCls={inputCls} onRegisterRetryVoices={registerRetryVoices} guided={guided} piperNeedsInstall={piperNeedsInstall} />;
  const brain = <VoiceLlmSection cfg={ready ? shownCfg : null} patch={patchShown} inputCls={inputCls} traitsSyncRef={traitsSyncRef} guided={guided} disabled={saving} />;
  const clearGuideDraft = () => {
    setGuideDraft(null);
    guideChanges.current.clear();
  };
  const openGuide = () => {
    setSetupError('');
    clearGuideDraft();
    setGuided(true);
  };
  // Discarding drops both the advanced form's edits and the guided setup's.
  const unsavedConfirm = (
    <UnsavedChangesConfirm
      guard={guard}
      when={!saving}
      question="Discard your unsaved voice settings?"
      label="Discard unsaved voice settings"
      onDiscard={() => { discard(); clearGuideDraft(); guard.proceed(); }}
    />
  );

  if (guided) {
    if (!ready) return <PageSkeleton header="none" label="Loading voice settings" cards={3} sidebar={false} />;
    return <>{unsavedConfirm}<div ref={guideRef} role="group" aria-label="Voice setup"><VoiceSetupGuide cfg={shownCfg} installPiper={piperNeedsInstall} patch={patchGuide} saving={saving} speech={speech} brain={brain}
      error={setupError} testing={testing} onTest={handleTest} ttsDirty={ttsDirty} onOpenCall={onOpenCall}
      onClose={() => { clearGuideDraft(); (onCloseGuide || (() => setGuided(false)))(); }} onSave={() => saveVoice({ enable: true })} /></div></>;
  }

  return (
    <>
      {unsavedConfirm}
      {!ready && <PageSkeleton header="none" label="Loading voice settings" cards={3} sidebar={false} />}
      {/* Mount background-fetching sections on initial mount in the same tree position
          so listVoiceEngines, getProviders, and nanoAvailability run in parallel with
          getVoiceConfig without remounting once cfg arrives. */}
      <div className={ready ? 'bg-port-card border border-port-border rounded-xl p-4 sm:p-6 space-y-6' : undefined}>
        {ready && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 text-white">
              <div className="flex items-center gap-2">
                <Mic size={18} aria-hidden="true" />
                <h2 className="text-lg font-semibold">Local Voice Chief-of-Staff</h2>
              </div>
              {showCallLink && <Link to="/voice/call" className="inline-flex min-h-11 items-center text-sm text-port-accent hover:underline">Open call console</Link>}
            </div>
            <p className="text-xs text-gray-500 -mt-4">
              Hands-free or push-to-talk voice. Whisper (STT) + local TTS + your chosen LLM
              provider with tool calling for real actions (brain capture, goal updates, background app control, feed
              digests, time, and more). Pick a local provider (LM Studio, Ollama) to keep everything on
              this machine, or any OpenAI-compatible API.
            </p>

            <section aria-label="Voice setup" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-port-border bg-port-bg p-3">
              <p className="text-sm text-port-text-muted">
                {piperNeedsInstall ? 'Piper or its selected voice needs setup.' : 'Choose a brain and voice, and decide whether to use realtime audio or an avatar.'}
              </p>
              <button ref={guideRef} onClick={openGuide} disabled={saving} className="min-h-11 text-sm font-medium text-port-accent-text">{piperNeedsInstall ? 'Set up Piper' : 'Open guided setup'}</button>
            </section>

            <label className="flex items-start gap-3 cursor-pointer">
              <input type="checkbox" checked={cfg.enabled} onChange={(e) => patch('enabled', e.target.checked)} className="w-4 h-4 mt-0.5 shrink-0" />
              <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-baseline gap-x-3 gap-y-0.5 min-w-0 flex-1">
                <span className="text-sm text-white">Enable voice mode</span>
                <span className="text-xs text-gray-500">(toggling on installs missing binaries + downloads selected models)</span>
              </div>
            </label>

            <label className="flex items-start gap-3 cursor-pointer">
              <input type="checkbox" checked={!widgetHidden} onChange={(e) => toggleWidgetHidden(!e.target.checked)} className="w-4 h-4 mt-0.5 shrink-0" />
              <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-baseline gap-x-3 gap-y-0.5 min-w-0 flex-1">
                <span className="text-sm text-white">Show floating voice widget</span>
                <span className="text-xs text-gray-500">(per-browser preference; does not hide the Voice Call screen)</span>
              </div>
            </label>

            <label className="flex items-start gap-3 cursor-pointer">
              <input type="checkbox" checked={transceiverSfx} onChange={(e) => toggleTransceiverSfx(e.target.checked)} className="w-4 h-4 mt-0.5 shrink-0" />
              <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-baseline gap-x-3 gap-y-0.5 min-w-0 flex-1">
                <span className="text-sm text-white">Transceiver sound effects (SFX)</span>
                <span className="text-xs text-gray-500">(radio squelch chirps, roger beeps, and key ticks; defaults on)</span>
              </div>
            </label>

            <label className="flex items-start gap-3 cursor-pointer">
              <input type="checkbox" checked={cfg.realtime?.enabled === true} onChange={(e) => patch('realtime.enabled', e.target.checked)} className="w-4 h-4 mt-0.5 shrink-0" />
              <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-baseline gap-x-3 gap-y-0.5 min-w-0 flex-1">
                <span className="text-sm text-white">Enable realtime speech-to-speech calls</span>
                <span className="text-xs text-gray-500">(requires Sophon, installed in the Realtime voice tab)</span>
              </div>
            </label>

            <label className="flex items-start gap-3 cursor-pointer">
              <input type="checkbox" checked={cfg.avatar?.autoStart !== false} onChange={(e) => patch('avatar.autoStart', e.target.checked)} className="w-4 h-4 mt-0.5 shrink-0" />
              <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-baseline gap-x-3 gap-y-0.5 min-w-0 flex-1">
                <span className="text-sm text-white">Start an installed avatar automatically</span>
                <span className="text-xs text-gray-500">(optional AvatarForcing, installed in Video feed)</span>
              </div>
            </label>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {status?.services && Object.entries(status.services).map(([k, probe]) => (
                <ServiceBadge key={k} label={SERVICE_LABELS[k] || k} probe={probe} />
              ))}
            </div>

            {isFeatureEnabled('facetime') && (
              <VoiceFaceTimeSection facetime={cfg.facetime || {}} savedFacetime={savedFacetime} saving={saving} patch={patch} inputCls={inputCls} />
            )}

            <div className="flex items-start gap-3 bg-port-bg border border-port-border rounded-lg p-3">
              <Globe size={16} className="text-port-accent mt-0.5 shrink-0" />
              <div className="text-xs text-gray-400 min-w-0">
                <span className="text-white">Serve TTS as an API.</span>{' '}
                Expose <code className="text-port-accent">POST /api/voice/public/synthesize</code> so other
                machines on your tailnet can request audio (any engine/voice). Configure exposure and
                passwordless/auth gating under{' '}
                <Link to="/settings/api-access" className="text-port-accent hover:underline">Settings → API Access</Link>.
              </div>
            </div>
          </>
        )}

        <div className={ready ? 'grid grid-cols-1 md:grid-cols-2 gap-4' : undefined}>
          {speech}
          {brain}
          <VoiceFastPathSection fastPathCfg={ready ? (cfg.llm.fastPath || {}) : null} sttEngine={sttEngine} patch={patch} inputCls={inputCls} />
        </div>

        {ready && (
          <>
            <div className="flex flex-wrap items-center gap-2 sm:gap-3 pt-2">
              <button onClick={() => saveVoice()} disabled={saving} className="port-btn port-btn-primary gap-2 min-h-[40px]">
                {saving ? <BrailleSpinner /> : <Save size={14} />}
                Save & Reconcile
              </button>
              <button onClick={handleTest} disabled={testing || saving || ttsDirty} aria-describedby={ttsDirty ? ttsHintId : undefined} className="inline-flex items-center justify-center gap-2 min-h-[40px] px-4 py-2 bg-port-border hover:bg-port-border/70 text-white text-sm rounded-lg transition-colors disabled:opacity-50" title="Synthesize a test phrase with the active TTS engine">
                {testing ? <BrailleSpinner /> : <Play size={14} />}
                Test voice
              </button>
              <button onClick={refreshStatus} disabled={refreshing} className="inline-flex items-center justify-center gap-2 min-h-[40px] px-4 py-2 bg-port-border hover:bg-port-border/70 text-white text-sm rounded-lg transition-colors disabled:opacity-50">
                {refreshing ? <BrailleSpinner text="Refreshing…" /> : <><Zap size={14} /> Refresh</>}
              </button>
            </div>

            {ttsDirty && (
              <p id={ttsHintId} className="text-xs text-gray-400">Save &amp; Reconcile your text-to-speech changes before testing the voice.</p>
            )}

            <details className="text-xs text-gray-500">
              <summary className="cursor-pointer">Binary + model paths</summary>
              <dl className="mt-2 space-y-1 font-mono">
                {sttEngine === 'whisper' ? (
                  <>
                    <div>whisper-server: {status?.binaries?.whisper || <em className="text-port-error">not found</em>}</div>
                    <div>STT model: {status?.models?.sttModel || <em className="text-port-error">missing</em>}</div>
                    {cfg.stt.coreml && (
                      <div>CoreML encoder: {status?.models?.coreml || <em className="text-port-error">missing</em>}</div>
                    )}
                  </>
                ) : (
                  <div>STT: <em>Browser speech (no server binaries required)</em></div>
                )}
                {ttsEngine === 'piper' && (
                  <div>piper: {status?.binaries?.piper || <em className="text-port-error">not found</em>}</div>
                )}
                {ttsEngine === 'piper' ? (
                  <div>TTS voice: {status?.models?.ttsVoice || <em className="text-port-error">missing</em>}</div>
                ) : (
                  <div>TTS voice: <em>managed by the Qwen3-TTS runtime</em></div>
                )}
              </dl>
            </details>
          </>
        )}
      </div>
    </>
  );
}

export default VoiceTab;
