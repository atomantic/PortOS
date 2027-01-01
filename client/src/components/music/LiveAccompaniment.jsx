/** Opt-in local accompaniment, monitor controls and capture in Music Designer. */
import { useEffect, useId, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, ChevronDown, Square, X } from '../icons';
import { liveMusic } from '../../services/apiMusic.js';
import { listTrackSummaries } from '../../services/apiTracks.js';
import useMounted from '../../hooks/useMounted';
import useUnsavedChangesGuard from '../../hooks/useUnsavedChangesGuard';
import { Link } from '../../lib/router/index.js';
import { trackOptionLabels } from '../../lib/trackOptionLabels.js';
import Banner from '../ui/Banner.jsx';
import InlineConfirmRow from '../ui/InlineConfirmRow.jsx';
import InlineStatus from '../ui/InlineStatus.jsx';
import ProgressBar from '../ui/ProgressBar.jsx';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm.jsx';
import { FIELD_CLASS, GHOST_BTN, LABEL_CLASS, PRIMARY_BTN } from './designerStyles.js';
import { dawTrackProjectPath } from './daw/dawArrangement.js';
import { createAudioSave } from './daw/dawAudioSave.js';
import { createMrtSession, MAX_DURATION_SEC } from './mrtSession.js';

const ROLE_OPTIONS = [
  { value: 'bass', label: 'Bass' },
  { value: 'drums', label: 'Drums' },
  { value: 'other', label: 'Keys, guitar & synths' },
  { value: 'bass+drums', label: 'Bass & Drums' },
  { value: 'bass+other', label: 'Bass & Melodic' },
  { value: 'drums+other', label: 'Drums & Melodic' },
  { value: 'bass+drums+other', label: 'Full Band (Bass, Drums & Melodic)' },
];

const ROLE_LABEL_MAP = new Map(ROLE_OPTIONS.map(option => [option.value, option.label]));

const RUNTIME_STATUS_COPY = {
  status: 'Checking runtime…',
  install: 'Installing and verifying MRT3…',
  remove: 'Removing runtime and weights…',
};

const SESSION_STATUS_COPY = {
  starting_audio: 'Setting up audio input…',
  warming_up: 'Warming up Magenta RealTime 3…',
  stopping: 'Stopping session…',
  saving: 'Saving take to music library…',
};

// Session states in which leaving the page would lose audio.
const UNSAVED_STATES = new Set(['recording', 'stopping', 'reviewing', 'saving']);

const INITIAL_METRICS = {
  elapsedSec: 0,
  remainingSec: MAX_DURATION_SEC,
  maxDurationSec: MAX_DURATION_SEC,
  frames: 0,
  inputLevel: 0,
  accompanimentLevel: 0,
};

function formatClock(seconds) {
  const clamped = Math.max(0, Math.floor(seconds || 0));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function defaultTakeTitle(style, role) {
  const roleLabel = ROLE_LABEL_MAP.get(role) || role;
  const trimmedStyle = style.trim();
  return trimmedStyle ? `${trimmedStyle} · ${roleLabel}` : `Live accompaniment · ${roleLabel}`;
}

function revokePreviewUrl(url) {
  if (url && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url);
  }
}

export default function LiveAccompaniment() {
  const mountedRef = useMounted();
  const baseId = useId();
  const [health, setHealth] = useState(null);
  const [tracks, setTracks] = useState(null);
  const trackLabels = trackOptionLabels(tracks ?? []);
  const [filename, setFilename] = useState('');
  const [role, setRole] = useState('bass');
  const [style, setStyle] = useState('Warm upright bass');
  const [dry, setDry] = useState(0);
  const [wet, setWet] = useState(0.7);
  const [offset, setOffset] = useState(40);
  const [runtimeAction, setRuntimeAction] = useState('');
  const [sessionState, setSessionState] = useState('idle');
  const [metrics, setMetrics] = useState(INITIAL_METRICS);
  const [error, setError] = useState('');
  const [errorSource, setErrorSource] = useState('');
  const [lastRuntimeAction, setLastRuntimeAction] = useState('status');
  const [take, setTake] = useState(null);
  const [savedTrackId, setSavedTrackId] = useState('');
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  const sessionRef = useRef(null);
  const audioRef = useRef(null);
  const previewUrlRef = useRef('');
  const removeBtnRef = useRef(null);
  const discardBtnRef = useRef(null);
  // The designer steps keep this panel mounted, so only leaving them asks.
  const guard = useUnsavedChangesGuard(UNSAVED_STATES.has(sessionState), { scopePath: '/music/generate' });

  useEffect(() => () => {
    const previous = sessionRef.current;
    sessionRef.current = null;
    void previous?.stop();
    audioRef.current?.drop();
    audioRef.current = null;
    revokePreviewUrl(previewUrlRef.current);
    previewUrlRef.current = '';
  }, []);

  function clearTakePreview() {
    revokePreviewUrl(previewUrlRef.current);
    previewUrlRef.current = '';
  }

  async function setup(action) {
    setConfirmRemove(false);
    setLastRuntimeAction(action);
    setRuntimeAction(action);
    setError('');
    setErrorSource('');
    try {
      const result = await liveMusic({ action });
      if (!mountedRef.current) return;
      setHealth(result);
      if (result.ready) {
        const list = await listTrackSummaries({ silent: true });
        if (!mountedRef.current) return;
        setTracks(list);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err.message);
      setErrorSource('runtime');
    } finally {
      if (mountedRef.current) setRuntimeAction('');
    }
  }

  async function start() {
    if (take || sessionRef.current || runtimeAction) return;
    setSavedTrackId('');
    setError('');
    setErrorSource('');
    setConfirmRemove(false);
    setConfirmDiscard(false);
    setMetrics(INITIAL_METRICS);
    setSessionState('starting_audio');
    const capturedRole = role;
    const capturedStyle = style;
    let current = null;
    try {
      current = createMrtSession({
        filename,
        role: capturedRole,
        style: capturedStyle,
        offset,
        onState(nextState) {
          if (!mountedRef.current || sessionRef.current !== current) return;
          setSessionState(nextState);
        },
        onMetrics(nextMetrics) {
          if (!mountedRef.current || sessionRef.current !== current) return;
          setMetrics(nextMetrics);
        },
        finish(makeFile, message) {
          if (sessionRef.current !== current) return;
          sessionRef.current = null;
          if (!mountedRef.current) return;
          if (message) {
            setError(message);
            setErrorSource('session');
          }
          if (makeFile) {
            clearTakePreview();
            const wavFile = typeof makeFile === 'function' ? makeFile() : makeFile;
            const previewUrl = wavFile instanceof Blob && typeof URL.createObjectURL === 'function'
              ? URL.createObjectURL(wavFile)
              : '';
            previewUrlRef.current = previewUrl;
            audioRef.current = createAudioSave();
            setTake({
              file: wavFile ? () => wavFile : makeFile,
              previewUrl,
              title: defaultTakeTitle(capturedStyle, capturedRole),
            });
            setSessionState('reviewing');
          } else {
            setSessionState('idle');
          }
        },
      });
      sessionRef.current = current;
      current.mix(dry, wet);
      await current.start();
      if (mountedRef.current && sessionRef.current === current) {
        setSessionState(prev => (prev === 'starting_audio' || prev === 'warming_up' ? 'recording' : prev));
      }
    } catch (err) {
      if (sessionRef.current === current && current) {
        await current.stop(err.message);
      } else if (mountedRef.current) {
        setSessionState('idle');
        setError(err.message);
        setErrorSource('session');
      }
    }
  }

  function cancelStartup() {
    void sessionRef.current?.stop();
  }

  function stopRecording() {
    void sessionRef.current?.stop();
  }

  async function saveTake() {
    if (!take || !take.title.trim() || sessionState !== 'reviewing') return;
    setConfirmDiscard(false);
    setSessionState('saving');
    setError('');
    setErrorSource('');
    try {
      await audioRef.current.run(take.title.trim(), take.file, (trackId) => {
        if (mountedRef.current) setSavedTrackId(trackId);
      });
      if (!mountedRef.current) return;
      clearTakePreview();
      setTake(null);
      audioRef.current = null;
      setSessionState('idle');
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err.message);
      setErrorSource('save');
      setSessionState('reviewing');
    }
  }

  function discardTake() {
    if (!take || sessionState !== 'reviewing') return;
    setConfirmDiscard(false);
    audioRef.current?.drop();
    audioRef.current = null;
    clearTakePreview();
    setTake(null);
    setError('');
    setErrorSource('');
    setSessionState('idle');
  }

  function handleRetry() {
    if (errorSource === 'save' && take && sessionState === 'reviewing') {
      void saveTake();
      return;
    }
    if (errorSource === 'session' && !take && health?.ready && !health.busy) {
      void start();
      return;
    }
    if (errorSource === 'runtime' && !take) {
      void setup(lastRuntimeAction || 'status');
    }
  }

  const isStartup = sessionState === 'starting_audio' || sessionState === 'warming_up';
  const isRecording = sessionState === 'recording';
  const isStopping = sessionState === 'stopping';
  const isReviewing = sessionState === 'reviewing';
  const isSaving = sessionState === 'saving';
  const isBusy = Boolean(runtimeAction) || sessionState !== 'idle';
  const runtimeBusy = Boolean(runtimeAction);
  const canRetry = Boolean(error) && (
    (errorSource === 'save' && Boolean(take) && isReviewing)
    || (errorSource === 'session' && !take && Boolean(health?.ready && !health.busy))
    || (errorSource === 'runtime' && !take)
  );
  const statusMessage = runtimeAction
    ? (RUNTIME_STATUS_COPY[runtimeAction] || 'Checking runtime…')
    : (SESSION_STATUS_COPY[sessionState] || '');

  const inputId = `${baseId}-input`;
  const roleId = `${baseId}-role`;
  const styleId = `${baseId}-style`;
  const delayId = `${baseId}-delay`;
  const dryId = `${baseId}-dry`;
  const wetId = `${baseId}-wet`;
  const titleId = `${baseId}-title`;

  const inputMeterPct = Math.round(Math.max(0, Math.min(1, metrics.inputLevel)) * 100);
  const accompMeterPct = Math.round(Math.max(0, Math.min(1, metrics.accompanimentLevel)) * 100);

  return (
    <>
      {/* Outside <details>, so a collapsed panel cannot hide the question. */}
      <UnsavedChangesConfirm
        guard={guard}
        when={!isSaving}
        question="Leave and lose this unsaved take?"
        label="Leave with an unsaved accompaniment take"
        confirmText="Discard and leave"
        cancelText="Stay"
        onDiscard={guard.proceed}
      />
      <details
        className="group rounded-xl border border-port-border bg-port-card text-sm text-port-text overflow-hidden"
        onToggle={event => {
          if (event.currentTarget.open && !health && !runtimeAction) void setup('status');
        }}
      >
        <summary className="flex flex-wrap items-center justify-between gap-3 cursor-pointer list-none px-4 py-3 bg-port-card hover:bg-port-border/20 transition-colors">
          <span className="inline-flex items-center gap-2 font-semibold text-port-text">
            <ChevronDown size={16} aria-hidden="true" className="text-port-accent transition-transform -rotate-90 group-open:rotate-0" />
            <span>Live accompaniment · Magenta RealTime 3</span>
          </span>
          {health && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-port-border bg-port-bg px-2.5 py-0.5 text-xs text-port-text-muted">
              <span
                aria-hidden="true"
                className={`h-2 w-2 rounded-full ${
                  !health.supported
                    ? 'bg-port-error'
                    : health.busy
                      ? 'bg-port-warning'
                      : health.ready
                        ? 'bg-port-success'
                        : 'bg-port-accent'
                }`}
              />
              <span>
                {!health.supported
                  ? 'Apple Silicon required'
                  : health.busy
                    ? 'Runtime in use'
                    : health.ready
                      ? 'Local runtime verified'
                      : 'Not installed'}
              </span>
            </span>
          )}
        </summary>

        <div className="border-t border-port-border p-4 space-y-4">
          {error && (
            <Banner
              tone="error"
              icon={AlertCircle}
              align="center"
              actions={canRetry ? (
                <button
                  type="button"
                  className={`${GHOST_BTN} min-h-8 px-2.5 py-1 text-xs`}
                  disabled={runtimeBusy || isStartup || isRecording || isStopping || isSaving}
                  onClick={handleRetry}
                >
                  Retry
                </button>
              ) : null}
            >
              {error}
            </Banner>
          )}

          {savedTrackId && (
            <Banner tone="success" icon={CheckCircle2} align="center">
              Saved. <Link className="text-port-accent hover:underline" to={dawTrackProjectPath(savedTrackId)}>Open in DAW</Link>
            </Banner>
          )}

          {statusMessage && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-port-border bg-port-bg px-3 py-2">
              <InlineStatus className="text-xs text-port-text-muted">
                {statusMessage}
              </InlineStatus>
              {isStartup && (
                <button
                  type="button"
                  className={`${GHOST_BTN} min-h-8 px-3 py-1 text-xs`}
                  onClick={cancelStartup}
                >
                  <X size={14} aria-hidden="true" />
                  <span>Cancel startup</span>
                </button>
              )}
            </div>
          )}

          {health && !health.supported && (
            <p className="text-xs text-port-text-muted">Requires an Apple Silicon Mac running PortOS.</p>
          )}

          {health?.supported && !health.ready && !health.busy && (
            <p className="text-xs text-port-text-muted">
              Install locally · about 4.2 GB of model files plus Python dependencies. Google Magenta MRT3, CC BY 4.0.
            </p>
          )}

          {!runtimeBusy && sessionState === 'idle' && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className={`${GHOST_BTN} min-h-8 px-3 py-1 text-xs`}
                onClick={() => setup('status')}
              >
                Refresh status
              </button>
              {health?.supported && !health.busy && (
                <>
                  <button
                    type="button"
                    className={`${GHOST_BTN} min-h-8 px-3 py-1 text-xs`}
                    onClick={() => setup('install')}
                  >
                    {health.ready ? 'Reinstall' : 'Install and verify'}
                  </button>
                  {health.installed && (
                    <button
                      ref={removeBtnRef}
                      type="button"
                      className={`${GHOST_BTN} min-h-8 px-3 py-1 text-xs hover:border-port-error/60 hover:text-port-error`}
                      onClick={() => setConfirmRemove(true)}
                    >
                      Remove runtime and weights
                    </button>
                  )}
                </>
              )}
            </div>
          )}

          {confirmRemove && (
            <InlineConfirmRow
              tone="error"
              dismissOnEscape
              returnFocusRef={removeBtnRef}
              question="Remove the local MRT3 runtime and model weights?"
              description="This deletes about 4.2 GB of local files. You will need to re-download them to use Live Accompaniment again."
              confirmText="Remove runtime"
              cancelText="Cancel"
              onConfirm={() => void setup('remove')}
              onCancel={() => setConfirmRemove(false)}
            />
          )}

          {health?.ready && !health.busy && (
            <>
              <fieldset disabled={isBusy} className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-12 items-end disabled:opacity-60">
                <div className="lg:col-span-4">
                  <label htmlFor={inputId} className={LABEL_CLASS}>Input</label>
                  <select
                    id={inputId}
                    className={FIELD_CLASS}
                    value={filename}
                    onChange={event => {
                      setFilename(event.target.value);
                      setDry(event.target.value ? 0.7 : 0);
                    }}
                  >
                    <option value="">Microphone / line in</option>
                    {tracks?.filter(track => track.audioFilename).map(track => (
                      <option key={track.id} value={track.audioFilename}>{trackLabels.get(track.id)}</option>
                    ))}
                  </select>
                </div>

                <div className="lg:col-span-2">
                  <label htmlFor={roleId} className={LABEL_CLASS}>Role</label>
                  <select
                    id={roleId}
                    className={FIELD_CLASS}
                    value={role}
                    onChange={event => setRole(event.target.value)}
                  >
                    {ROLE_OPTIONS.map(option => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </select>
                </div>

                <div className="lg:col-span-3">
                  <label htmlFor={styleId} className={LABEL_CLASS}>Style</label>
                  <input
                    id={styleId}
                    type="text"
                    maxLength={256}
                    className={FIELD_CLASS}
                    value={style}
                    onChange={event => setStyle(event.target.value)}
                  />
                </div>

                <div className="lg:col-span-3">
                  <div className="flex items-center justify-between mb-1">
                    <label htmlFor={delayId} className={`${LABEL_CLASS} mb-0`}>Return delay</label>
                    <span className="font-mono text-xs text-port-accent tabular-nums">{offset} ms</span>
                  </div>
                  <div className="flex h-10 items-center">
                    <input
                      id={delayId}
                      type="range"
                      min="0"
                      max="320"
                      step="10"
                      className="w-full accent-port-accent"
                      value={offset}
                      onChange={event => setOffset(Number(event.target.value))}
                    />
                  </div>
                </div>
              </fieldset>

              <div
                className={`rounded-lg border px-4 py-3 flex flex-wrap items-center justify-between gap-4 bg-port-bg ${
                  isRecording ? 'border-port-accent/50' : 'border-port-border'
                }`}
              >
                {isRecording ? (
                  <>
                    <div className="flex items-center gap-2.5 shrink-0">
                      <span aria-hidden="true" className="h-2.5 w-2.5 rounded-full bg-port-error animate-pulse" />
                      <div className="font-mono text-sm tabular-nums">
                        <span className="font-semibold text-port-text">{formatClock(metrics.elapsedSec)}</span>
                        <span className="text-port-text-muted"> / {formatClock(metrics.maxDurationSec)}</span>
                      </div>
                      <span className="font-mono text-xs text-port-text-muted tabular-nums">
                        ({formatClock(metrics.remainingSec)} left)
                      </span>
                    </div>

                    <div className="flex-1 min-w-[200px] max-w-md space-y-2">
                      <div className="flex items-center gap-3">
                        <span className="w-28 shrink-0 text-xs text-port-text-muted">Input</span>
                        <ProgressBar
                          percent={inputMeterPct}
                          tone="accent"
                          role="meter"
                          label="Input level"
                          size="md"
                          track="border"
                          duration={75}
                          className="flex-1"
                        />
                      </div>
                      <div className="flex items-center gap-3">
                        <span className="w-28 shrink-0 text-xs text-port-text-muted">Accompaniment</span>
                        <ProgressBar
                          percent={accompMeterPct}
                          tone="success"
                          role="meter"
                          label="Accompaniment level"
                          size="md"
                          track="border"
                          duration={75}
                          className="flex-1"
                        />
                      </div>
                    </div>
                  </>
                ) : (
                  <p className="text-xs text-port-text-muted flex-1 min-w-[200px]">
                    {take
                      ? 'Save or discard the latest take before starting a new recording.'
                      : 'Use headphones. Audio streams to this PortOS host. Stop to keep up to five minutes of accompaniment.'}
                  </p>
                )}

                <div className="flex flex-wrap items-center gap-4 shrink-0">
                  <div className="w-28 space-y-1">
                    <label htmlFor={dryId} className="block text-xs text-port-text-muted">Input monitor</label>
                    <input
                      id={dryId}
                      type="range"
                      min="0"
                      max="1"
                      step="0.01"
                      className="w-full accent-port-accent"
                      value={dry}
                      onChange={event => {
                        const value = Number(event.target.value);
                        setDry(value);
                        sessionRef.current?.mix(value, wet);
                      }}
                    />
                  </div>
                  <div className="w-28 space-y-1">
                    <label htmlFor={wetId} className="block text-xs text-port-text-muted">Accompaniment</label>
                    <input
                      id={wetId}
                      type="range"
                      min="0"
                      max="1"
                      step="0.01"
                      className="w-full accent-port-accent"
                      value={wet}
                      onChange={event => {
                        const value = Number(event.target.value);
                        setWet(value);
                        sessionRef.current?.mix(dry, value);
                      }}
                    />
                  </div>

                  {isRecording ? (
                    <button
                      type="button"
                      className="port-btn port-btn-danger min-h-[40px] gap-1.5"
                      onClick={stopRecording}
                    >
                      <Square size={14} aria-hidden="true" />
                      <span>Stop</span>
                    </button>
                  ) : isStartup ? (
                    <button
                      type="button"
                      className={GHOST_BTN}
                      onClick={cancelStartup}
                    >
                      <X size={14} aria-hidden="true" />
                      <span>Cancel startup</span>
                    </button>
                  ) : !take ? (
                    <button
                      type="button"
                      disabled={isBusy || !style.trim()}
                      className={PRIMARY_BTN}
                      onClick={start}
                    >
                      Start and record
                    </button>
                  ) : null}
                </div>
              </div>
            </>
          )}

          {take && (
            <div className="rounded-lg border border-port-border bg-port-bg px-4 py-3 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-3 flex-1 min-w-[240px]">
                  <span className="text-xs font-medium uppercase tracking-wider text-port-text-muted shrink-0">
                    Latest take
                  </span>
                  <audio
                    controls
                    src={take.previewUrl || undefined}
                    aria-label="Latest take audio preview"
                    className="h-9 flex-1 min-w-[200px]"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <div className="w-full sm:w-56">
                    <label htmlFor={titleId} className="sr-only">Track title</label>
                    <input
                      id={titleId}
                      type="text"
                      maxLength={200}
                      disabled={!isReviewing}
                      placeholder="Track title"
                      className={FIELD_CLASS}
                      value={take.title}
                      onChange={event => setTake(prev => (prev ? { ...prev, title: event.target.value } : prev))}
                    />
                  </div>
                  <button
                    type="button"
                    disabled={!isReviewing || !take.title.trim()}
                    className={PRIMARY_BTN}
                    onClick={saveTake}
                  >
                    Save as new track
                  </button>
                  <button
                    ref={discardBtnRef}
                    type="button"
                    disabled={!isReviewing}
                    className={`${GHOST_BTN} hover:border-port-error/60 hover:text-port-error`}
                    onClick={() => setConfirmDiscard(true)}
                  >
                    Discard take
                  </button>
                </div>
              </div>

              {confirmDiscard && isReviewing && (
                <InlineConfirmRow
                  tone="error"
                  dismissOnEscape
                  returnFocusRef={discardBtnRef}
                  question="Discard this recorded take?"
                  description="The unsaved accompaniment audio will be permanently lost."
                  confirmText="Discard take"
                  cancelText="Cancel"
                  onConfirm={discardTake}
                  onCancel={() => setConfirmDiscard(false)}
                />
              )}
            </div>
          )}
        </div>
      </details>
    </>
  );
}
