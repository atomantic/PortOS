/**
 * DawCodePanel — the DAW's docked code viewer and editor for PortOS Synth,
 * Tone.js, SuperCollider, and Strudel lanes.
 *
 * Uses the syntax-highlighted `StudioEditor` with section/track gutter colors
 * across all four engines, keeps untrusted imported sessions inert, and runs
 * Tone.js/Strudel only inside opaque-origin sandboxed iframes on explicit user
 * playback or recording actions.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { Code2, Loader2, Music, Play, Plus, Save, Square } from '../../icons';
import toast from '../../ui/Toast';
import useMounted from '../../../hooks/useMounted';
import { focusGroup } from '../../../lib/a11yKeyboard';
import { formatTimecode } from '../../../lib/formatters';
import { createTrack, renderTrackCode } from '../../../services/apiTracks.js';
import { DAW_CODE_SOURCE_MAX, DAW_SYNTH_SOURCE_MAX } from '../../../../../server/lib/daw/dawLimits.js';
import { FIELD_CLASS, GHOST_BTN, LABEL_CLASS, PRIMARY_BTN } from '../designerStyles';
import { LANGUAGES, LIBRARY_DEMOS, TAKE_SEC } from '../codePanelLanguages';
import { CODE_FRAME_SOURCE } from '../strudelFrame';
import { CODE_PALETTE_NAMES, buildCodePalette } from '../codePalette';
import { DEFAULT_LAYER_GAIN, LAYER_GAIN_MAX, LAYER_GAIN_MIN, LAYER_GAIN_STEP, formatLayerGain, parseStrudelLayers, setStrudelLayerGain } from '../codeLayers';
import StudioEditor from '../studio/StudioEditor';
import { findStudioSections, studioColor } from '../studio/studioCode';
import { mixSource } from '../studio/studioMix';
import { scoreStarter } from '../studio/scoreStarters';
import { selectErrorLine } from '../CodePanelEditor';
import { activeRenderId, isCodeLane, laneCodeField, LANE_KIND_LABELS, mapLane, synthTrackMixOf, synthTrackSilentNames } from './dawArrangement.js';
import { loadSynthPlayer } from './useDawSynthCompiler.js';
import DawLaneCodeWriter from './DawLaneCodeWriter';
import { SuperColliderLanePanel, TakeHistory, useLaneTrack } from './DawGeneratedLane';

const ENGINE_OPTIONS = [
  { id: 'synth', label: 'PortOS Synth' },
  { id: 'tonejs', label: 'Tone.js' },
  { id: 'supercollider', label: 'SuperCollider' },
  { id: 'strudel', label: 'Strudel' },
];

function SynthStatus({ lane, live }) {
  if (live?.status === 'compiling') {
    return <span role="status" className="text-port-text-muted"><Loader2 className="mr-1 inline h-3 w-3 animate-spin" />Compiling…</span>;
  }
  if (live?.status === 'live') {
    const score = live.validated?.engineScore;
    const count = score?.tracks?.length ?? 0;
    return (
      <div className="min-w-0 space-y-1">
        <span role="status" className="text-port-success">
          Live · {score ? `${score.seconds.toFixed(1)}s · ${count} ${count === 1 ? 'track' : 'tracks'}` : 'Ready'}
        </span>
        {live.validated?.warning && <p role="status" className="break-words text-port-warning">{live.validated.warning}</p>}
      </div>
    );
  }
  if (live?.status === 'error') {
    const stale = live.validated && live.source !== lane.synthSource;
    return <span role="alert" className="text-port-error">{live.error}{stale ? ' The last version keeps playing.' : ''}</span>;
  }
  return null;
}

function SynthCodeEditor({ session, lane, live, engine, playing, focusTrack, onChange, onApplySource, onSelectTrack, onSavedTrack }) {
  const source = lane.synthSource ?? '';
  const [draft, setDraft] = useState(source);
  const [saving, setSaving] = useState(false);
  const editorRef = useRef(null);
  const mountedRef = useMounted();
  const inert = Boolean(session.importedCodeInert);
  const score = live?.validated?.engineScore ?? null;
  const trackNames = useMemo(() => (score?.tracks ?? []).map((track) => track.name), [score]);

  useEffect(() => { setDraft(source); }, [source]);

  // Clicking a track in the Arrangement scrolls & selects its declaration in the code editor.
  useEffect(() => {
    if (!focusTrack || !editorRef.current) return;
    const section = findStudioSections(draft, trackNames).find((item) => item.name === focusTrack);
    if (section) selectErrorLine(editorRef.current, section.startLine + 1);
  }, [focusTrack]);

  // Leaving the editor commits too, which removes the Apply button: the button is for the pointer, ⌘↵ for the keyboard.
  const commit = () => {
    if (draft !== source) onChange({ synthSource: draft });
  };

  const locateTrack = (name) => {
    onSelectTrack?.(name);
    const section = findStudioSections(draft, trackNames).find((item) => item.name === name);
    if (section && editorRef.current) {
      editorRef.current.focus();
      selectErrorLine(editorRef.current, section.startLine + 1);
    }
  };

  const saveTake = async () => {
    if (inert || saving || !score || live?.source !== source || live?.status === 'error') return;
    setSaving(true);
    try {
      const { renderSynthWav } = await loadSynthPlayer();
      const mix = synthTrackMixOf(lane);
      const silent = new Set(synthTrackSilentNames(lane, trackNames));
      const levels = Object.fromEntries(trackNames.map((name) => [
        name, silent.has(name) ? 0 : (Object.hasOwn(mix.levels, name) ? mix.levels[name] : 1),
      ]));
      const wav = await renderSynthWav(score, { seconds: score.seconds, intensity: mix.intensity, levels });
      let targetTrackId = session.trackId;
      if (!targetTrackId) {
        const created = await createTrack({ title: session.title || lane.name || 'Synth track' }, { silent: true });
        targetTrackId = created.id;
      }
      const savedSource = mixSource(source, { intensity: mix.intensity, levels }, score.tracks);
      const form = new FormData();
      form.append('track', new Blob([wav], { type: 'audio/wav' }), 'synth-take.wav');
      form.append('title', session.title || lane.name);
      form.append('codeLanguage', 'synth');
      form.append('codeSource', savedSource.length <= DAW_SYNTH_SOURCE_MAX ? savedSource : source);
      form.append('runtimeVersion', LANGUAGES.synth.version);
      if (Number.isInteger(score.seed)) form.append('seed', String(score.seed));
      if (Number.isFinite(score.bpm)) form.append('tempoBpm', String(Math.round(score.bpm)));
      const res = await renderTrackCode(targetTrackId, form, { silent: true });
      if (!mountedRef.current) return;
      onSavedTrack?.(res?.track?.id || targetTrackId);
      toast.success(`Saved PortOS Synth take (${Math.round(score.seconds)}s)`);
    } catch (err) {
      if (mountedRef.current) toast.error(err?.message || 'Could not save the Synth take');
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const dirty = draft !== source;
  const meter = useMemo(() => {
    const synth = engine?.liveSynth?.(lane.id);
    return synth ? () => synth.trackPeaks?.() : null;
  }, [engine, lane.id, live?.status]);

  return (
    <div className="space-y-2">
      {trackNames.length > 0 && (
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Synth tracks in code">
          {trackNames.map((name, index) => (
            <button
              key={name}
              type="button"
              aria-pressed={focusTrack === name}
              onClick={() => locateTrack(name)}
              className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[11px] transition-colors ${
                focusTrack === name ? 'border-port-accent bg-port-accent/15 text-port-text' : 'border-port-border bg-port-bg text-gray-300 hover:border-port-accent'
              }`}
              title={`Jump to ${name} in code`}
            >
              <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: studioColor(index) }} />
              {name}
            </button>
          ))}
        </div>
      )}

      <div>
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <label htmlFor={`daw-code-${lane.id}`} className={LABEL_CLASS}>PortOS Synth source</label>
          <div className="flex items-center gap-1.5">
            {dirty && (
              <button type="button" tabIndex={-1} className="port-studio-btn port-studio-btn-primary text-[11px]" onClick={commit}>
                Apply (⌘↵)
              </button>
            )}
            {!inert && (
              <button
                type="button"
                className="port-studio-btn text-[11px]"
                disabled={saving || !score || dirty || live?.status === 'error'}
                onClick={saveTake}
                title="Render and save this PortOS Synth song as a take on the project track"
              >
                {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
                {saving ? 'Saving…' : 'Save take'}
              </button>
            )}
          </div>
        </div>
        <StudioEditor
          editorRef={editorRef}
          id={`daw-code-${lane.id}`}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
              event.preventDefault();
              commit();
            }
          }}
          maxLength={DAW_SYNTH_SOURCE_MAX}
          laneNames={trackNames}
          meter={meter}
          playing={playing && !inert}
          tall
        />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        {inert ? (
          <span className="text-port-warning">Imported source is kept as text and cannot run in this session.</span>
        ) : (
          <SynthStatus lane={lane} live={live} />
        )}
        {!inert && (
          <button
            type="button"
            className="text-[11px] text-port-accent hover:underline"
            onClick={() => {
              const sketch = scoreStarter({ kind: 'ambient', seed: Math.floor(Math.random() * 2147483648) });
              if (sketch?.code) onChange({ synthSource: sketch.code });
            }}
          >
            New ambient sketch
          </button>
        )}
      </div>

      {!inert && (
        <DawLaneCodeWriter
          language="synth"
          source={source}
          bpm={session.bpm}
          meter={session.timeSignature}
          maxLength={DAW_SYNTH_SOURCE_MAX}
          onApply={onApplySource}
        />
      )}
    </div>
  );
}

function FrameCodeEditor({ session, lane, onChange, onApplySource, onPlaceTake, onOpenTrack }) {
  const language = lane.kind; // 'tonejs' | 'strudel'
  const lang = LANGUAGES[language];
  const source = lane.codeSource ?? '';
  const inert = Boolean(session.importedCodeInert);
  const { trackId, ensure } = useLaneTrack(session, lane);
  const [draft, setDraft] = useState(source);
  const [seconds, setSeconds] = useState(String(TAKE_SEC.DEFAULT));
  const [frameMounted, setFrameMounted] = useState(false);
  const [frameReady, setFrameReady] = useState(false);
  const [frameState, setFrameState] = useState('stopped');
  const [frameError, setFrameError] = useState('');
  const [recordedSec, setRecordedSec] = useState(0);
  const [saving, setSaving] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const frameRef = useRef(null);
  const editorRef = useRef(null);
  const recordingIdRef = useRef(0);
  const pendingRef = useRef(null);
  const queuedActionRef = useRef(null);

  useEffect(() => { setDraft(source); }, [source]);

  const commit = () => {
    if (draft !== source) onChange({ codeSource: draft });
  };

  useEffect(() => {
    if (inert) return undefined;
    let active = true;
    const onMessage = (event) => {
      if (!active || !frameRef.current || event.source !== frameRef.current.contentWindow) return;
      const msg = event.data;
      if (!msg || msg.source !== CODE_FRAME_SOURCE) return;
      if (msg.type === 'ready') {
        setFrameReady(true);
        if (language === 'strudel') {
          try {
            const sounds = buildCodePalette();
            const buffers = CODE_PALETTE_NAMES.map((name) => sounds[name]);
            frameRef.current?.contentWindow?.postMessage({ type: 'palette', sounds }, '*', buffers);
          } catch { /* built-in synths still work */ }
        }
        if (queuedActionRef.current) {
          const queued = queuedActionRef.current;
          queuedActionRef.current = null;
          frameRef.current?.contentWindow?.postMessage(queued, '*');
        }
      } else if (msg.type === 'state') {
        setFrameState(msg.state);
        if (msg.state === 'playing') setFrameError('');
      } else if (msg.type === 'progress') {
        setRecordedSec(Number(msg.seconds) || 0);
      } else if (msg.type === 'error') {
        pendingRef.current = null;
        setSaving(false);
        const message = String(msg.message || 'The code failed to run');
        setFrameError(message);
        selectErrorLine(editorRef.current, message);
      } else if (msg.type === 'recorded' && msg.wav instanceof ArrayBuffer) {
        const pending = pendingRef.current;
        if (!pending || pending.recordingId !== msg.recordingId) return;
        pendingRef.current = null;
        (async () => {
          const id = await ensure();
          if (!active) return;
          const form = new FormData();
          form.append('track', new Blob([msg.wav], { type: 'audio/wav' }), `${language}-take.wav`);
          form.append('title', lane.name);
          form.append('codeLanguage', language);
          form.append('codeSource', pending.code);
          form.append('runtimeVersion', lang.version);
          const res = await renderTrackCode(id, form, { silent: true });
          if (!active) return;
          const renderId = res?.track ? activeRenderId(res.track) : undefined;
          await onPlaceTake({ trackId: id, ...(renderId ? { renderId } : {}) });
          if (active) {
            setRefreshKey((n) => n + 1);
            toast.success(`Recorded ${lang.label} take onto ${lane.name}`);
          }
        })()
          .catch((err) => { if (active) setFrameError(err?.message || 'Could not save the recorded take'); })
          .finally(() => { if (active) setSaving(false); });
      }
    };
    window.addEventListener('message', onMessage);
    return () => {
      active = false;
      window.removeEventListener('message', onMessage);
    };
  }, [inert, language, lang.version, lang.label, lane.name, ensure, onPlaceTake]);

  const post = (msg) => frameRef.current?.contentWindow?.postMessage(msg, '*');
  const runInFrame = (msg) => {
    if (frameMounted && frameReady) {
      post(msg);
      return;
    }
    queuedActionRef.current = msg;
    setFrameMounted(true);
  };
  const durationSec = Number(seconds);
  const validLength = Number.isInteger(durationSec) && durationSec >= TAKE_SEC.MIN && durationSec <= TAKE_SEC.MAX;

  const play = () => {
    commit();
    setFrameError('');
    runInFrame({ type: 'play', code: draft });
  };
  const stop = () => {
    queuedActionRef.current = null;
    pendingRef.current = null;
    setSaving(false);
    post({ type: 'stop' });
  };
  const record = () => {
    if (!validLength || !draft.trim() || saving) return;
    commit();
    setFrameError('');
    setSaving(true);
    setRecordedSec(0);
    const recordingId = ++recordingIdRef.current;
    pendingRef.current = { recordingId, code: draft };
    runInFrame({ type: 'record', code: draft, seconds: durationSec, recordingId });
  };

  const strudelLayers = useMemo(() => (language === 'strudel' ? parseStrudelLayers(draft) : null), [language, draft]);

  return (
    <div className="space-y-2">
      <div>
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <label htmlFor={`daw-code-${lane.id}`} className={LABEL_CLASS}>{lang.label} code</label>
          {draft !== source && (
            <button type="button" tabIndex={-1} className="port-studio-btn port-studio-btn-primary text-[11px]" onClick={commit}>Apply (⌘↵)</button>
          )}
        </div>
        <StudioEditor
          editorRef={editorRef}
          id={`daw-code-${lane.id}`}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
              event.preventDefault();
              commit();
            }
          }}
          maxLength={DAW_CODE_SOURCE_MAX}
          placeholder={lang.placeholder}
          disabled={saving}
          tall
        />
      </div>

      {language === 'strudel' && strudelLayers?.ok && !strudelLayers.empty && (
        <div role="region" aria-label="Strudel layer gains" className="space-y-1.5 rounded border border-port-border bg-port-bg/60 p-2">
          <span className={LABEL_CLASS}>Layer gains</span>
          {strudelLayers.layers.map((layer) => {
            const value = layer.gain ?? DEFAULT_LAYER_GAIN;
            return (
              <div key={layer.index} className="flex items-center gap-2">
                <span className="w-24 shrink-0 truncate font-mono text-[11px] text-gray-300" title={layer.label}>{layer.label}</span>
                <input
                  type="range"
                  aria-label={`${layer.label} gain`}
                  min={LAYER_GAIN_MIN}
                  max={LAYER_GAIN_MAX}
                  step={LAYER_GAIN_STEP}
                  value={value}
                  disabled={inert || saving}
                  onChange={(event) => {
                    const next = setStrudelLayerGain(draft, layer.index, Number(event.target.value));
                    setDraft(next);
                    onChange({ codeSource: next });
                    if (frameState === 'playing') post({ type: 'play', code: next });
                  }}
                  className="min-w-0 flex-1 accent-port-accent"
                />
                <span className="w-9 shrink-0 text-right font-mono text-[11px] tabular-nums text-gray-400">{formatLayerGain(value)}</span>
              </div>
            );
          })}
        </div>
      )}

      {inert ? (
        <p className="text-xs text-port-warning">Imported source is kept as text and cannot run in this session.</p>
      ) : (
        <div className="space-y-2 rounded border border-port-border bg-port-bg/40 p-2">
          {frameMounted && (
            <iframe
              key={`${lane.id}-${language}`}
              ref={frameRef}
              title={`${lang.label} ${lang.version} player`}
              sandbox="allow-scripts"
              allow="autoplay"
              srcDoc={lang.frameDoc}
              className="h-9 w-full rounded border border-port-border bg-port-bg"
            />
          )}
          <div className="flex flex-wrap items-end gap-2">
            {frameState === 'playing' || frameState === 'recording' ? (
              <button type="button" className={GHOST_BTN} onClick={stop}>
                <Square className="h-3.5 w-3.5" /> Stop
              </button>
            ) : (
              <button type="button" className={GHOST_BTN} disabled={!draft.trim() || saving} onClick={play}>
                <Play className="h-3.5 w-3.5" /> Audition
              </button>
            )}
            <label className="w-24">
              <span className={LABEL_CLASS}>Take (s)</span>
              <input
                type="number"
                min={TAKE_SEC.MIN}
                max={TAKE_SEC.MAX}
                step={1}
                value={seconds}
                aria-invalid={!validLength || undefined}
                onChange={(event) => setSeconds(event.target.value)}
                disabled={saving}
                className={FIELD_CLASS}
              />
            </label>
            <button type="button" className={PRIMARY_BTN} disabled={!draft.trim() || !validLength || saving} onClick={record}>
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
              {saving ? `Recording ${formatTimecode(recordedSec)}…` : 'Record to lane'}
            </button>
          </div>
          <div role="status">
            {frameState === 'blocked' && (
              <p className="text-xs text-port-warning">Click “Enable audio” in the player bar above to unlock audio.</p>
            )}
          </div>
          <p className="text-[11px] text-port-text-subtle">
            Audition plays in an isolated browser sandbox; Record to lane captures a WAV take and places it on the DAW timeline at bar 1.
          </p>
        </div>
      )}

      {frameError && (
        <p role="alert" className="whitespace-pre-wrap break-words rounded border border-port-error/50 bg-port-error/10 px-2 py-1.5 font-mono text-xs text-port-error">
          {frameError}
        </p>
      )}

      {!inert && (
        <DawLaneCodeWriter
          language={language}
          source={source}
          bpm={session.bpm}
          meter={session.timeSignature}
          durationSec={validLength ? durationSec : undefined}
          maxLength={DAW_CODE_SOURCE_MAX}
          onApply={onApplySource}
          disabled={saving}
        />
      )}

      <TakeHistory trackId={trackId} currentRenderId={lane.clips[0]?.sourceRenderId} refreshKey={refreshKey} onUse={onPlaceTake} onOpenTrack={onOpenTrack} />
    </div>
  );
}

export default function DawCodePanel({
  session, selectedLane, focusTrack, live, engine, playing,
  onEdit, onPlaceTake, onSelectLane, onAddCodeLane, onStartDemo, onOpenTrack,
}) {
  const codeLanes = useMemo(() => (session?.lanes ?? []).filter(isCodeLane), [session]);
  const activeLane = (selectedLane && isCodeLane(selectedLane)) ? selectedLane : (codeLanes[0] ?? null);

  if (!session || !activeLane) {
    return (
      <section aria-label="DAW code viewer" className="space-y-3">
        <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-port-text-muted">
          <Code2 className="h-3.5 w-3.5" aria-hidden="true" /> Code Studio
        </div>
        <p className="text-xs text-port-text-muted">
          {session
            ? 'This project has no code lane yet. Add a PortOS Synth, Tone.js, SuperCollider, or Strudel lane to write or inspect code right in the DAW.'
            : 'Open a coded project from the project picker, or start a new coded project right here.'}
        </p>
        <div className="flex flex-wrap gap-1.5">
          {ENGINE_OPTIONS.map((item) => (
            <button key={item.id} type="button" className="port-studio-btn" onClick={(event) => { focusGroup(event.currentTarget.closest('[role="tabpanel"]')); onAddCodeLane(item.id); }}>
              <Plus className="h-3 w-3" aria-hidden="true" /> {item.label}
            </button>
          ))}
        </div>
        {LIBRARY_DEMOS.length > 0 && (
          <div className="space-y-1.5 border-t border-port-border/60 pt-2">
            <span className={LABEL_CLASS}>Built-in PortOS Synth demos</span>
            <div className="flex flex-wrap gap-1.5">
              {LIBRARY_DEMOS.map((demo) => (
                <button key={demo.id} type="button" className="port-studio-btn" onClick={(event) => { focusGroup(event.currentTarget.closest('[role="tabpanel"]')); onStartDemo(demo); }}>
                  <Music className="h-3 w-3" aria-hidden="true" /> {demo.title}
                </button>
              ))}
            </div>
          </div>
        )}
      </section>
    );
  }

  const change = (fields) => onEdit((current) => mapLane(current, activeLane.id, () => fields));
  const applySource = (code, expectedSource) => onEdit((current) => {
    const target = current.lanes.find((item) => item.id === activeLane.id);
    if (!target || target.kind !== activeLane.kind) return current;
    const field = laneCodeField(target.kind);
    if ((target[field] ?? '') !== expectedSource || code === expectedSource) return current;
    return mapLane(current, activeLane.id, () => ({ [field]: code }));
  });

  return (
    <section aria-label="DAW code viewer" className="space-y-2.5">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-port-border/60 pb-2">
        {codeLanes.length > 1 ? (
          <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Coded lanes">
            {codeLanes.map((lane) => (
              <button
                key={lane.id}
                type="button"
                aria-pressed={lane.id === activeLane.id}
                onClick={() => onSelectLane(lane.id)}
                className={`rounded border px-2 py-0.5 text-xs ${
                  lane.id === activeLane.id
                    ? 'border-port-accent bg-port-accent/15 text-port-text'
                    : 'border-port-border bg-port-bg text-gray-300 hover:border-port-accent'
                }`}
              >
                {lane.name} · {LANE_KIND_LABELS[lane.kind] ?? lane.kind}
              </button>
            ))}
          </div>
        ) : (
          <span className="text-xs font-semibold text-white">
            {activeLane.name} <span className="ml-1 rounded bg-port-border px-1.5 py-0.5 text-[10px] font-normal uppercase text-gray-300">{LANE_KIND_LABELS[activeLane.kind] ?? activeLane.kind}</span>
          </span>
        )}
      </div>

      {activeLane.kind === 'synth' && (
        <SynthCodeEditor
          key={activeLane.id}
          session={session}
          lane={activeLane}
          live={live?.[activeLane.id]}
          engine={engine}
          playing={playing}
          focusTrack={focusTrack}
          onChange={change}
          onApplySource={applySource}
          onSelectTrack={(name) => onSelectLane(activeLane.id, name)}
          onSavedTrack={(trackId) => onEdit((current) => (current.trackId === trackId ? current : { ...current, trackId }))}
        />
      )}

      {activeLane.kind === 'supercollider' && (
        <SuperColliderLanePanel
          key={activeLane.id}
          session={session}
          lane={activeLane}
          onChange={change}
          onApplySource={applySource}
          onPlaceTake={(take) => onPlaceTake(activeLane.id, take)}
          onOpenTrack={onOpenTrack}
        />
      )}

      {(activeLane.kind === 'tonejs' || activeLane.kind === 'strudel') && (
        <FrameCodeEditor
          key={activeLane.id}
          session={session}
          lane={activeLane}
          onChange={change}
          onApplySource={applySource}
          onPlaceTake={(take) => onPlaceTake(activeLane.id, take)}
          onOpenTrack={onOpenTrack}
        />
      )}
    </section>
  );
}
