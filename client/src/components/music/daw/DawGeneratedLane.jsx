/**
 * Lane-inspector panels for generated lanes. A SuperCollider lane renders its
 * code in the contained runtime; an AI lane runs a local music generator. Each
 * new take is saved on the lane's own track and placed as the lane's clip, so
 * earlier takes stay on that track and can be swapped back in.
 */

import { useEffect, useRef, useState } from 'react';
import { Loader2, Settings2 } from '../../icons';
import LimitedTextarea from '../../ui/LimitedTextarea.jsx';
import ProgressBar from '../../ui/ProgressBar';
import { JobStage } from '../../ui/JobProgress.jsx';
import { formatDateTime } from '../../../lib/formatters';
import useFieldDraft from '../../../hooks/useFieldDraft';
import useSwapFocus from '../../../hooks/useSwapFocus.js';
import { isTerminalSseFrame, useSseProgress } from '../../../hooks/useSseProgress';
import {
  cancelSuperColliderRender, getSuperColliderStatus, renderSuperCollider, setupSuperCollider, superColliderRenderEventsUrl,
} from '../../../services/apiMusic.js';
import { TRACK_PROMPT_MAX, createTrack, getTrack, saveSuperColliderTake } from '../../../services/apiTracks.js';
import MusicGenPanel from '../MusicGenPanel';
import { FIELD_CLASS, GHOST_BTN, LABEL_CLASS, PRIMARY_BTN } from '../designerStyles';
import StudioEditor from '../studio/StudioEditor';
import { selectErrorLine } from '../CodePanelEditor';
import { activeRenderId, arrangementSeconds } from './dawArrangement.js';
import { ApplyCodeButton } from './DawFields';
import DawLaneCodeWriter from './DawLaneCodeWriter';
import { DAW_SUPERCOLLIDER_SOURCE_MAX } from '../../../../../server/lib/daw/dawLimits.js';

// The runtime's limits
// (server/lib/superColliderRuntime.js SUPERCOLLIDER_RENDER).
const SC_SECONDS = { min: 4, max: 300 };
const SC_TEMPO = { min: 40, max: 240 };
const TAKE_HISTORY_LIMIT = 8;
const clamp = (value, { min, max }) => Math.min(max, Math.max(min, value));

/** The track holding a generated lane's takes: the source of its placed clip. */
export const laneTakeTrackId = (lane) => lane.clips.find((clip) => clip.sourceTrackId)?.sourceTrackId ?? null;

// One track per lane, created on the first take. A failed first take keeps the
// created track for the next attempt instead of making another.
export function useLaneTrack(session, lane) {
  const createdRef = useRef(null);
  const placed = laneTakeTrackId(lane) ?? (session.lanes.length === 1 ? session.trackId : null);
  const ensure = async () => {
    if (placed) return placed;
    createdRef.current ??= createTrack({ title: `${session.title} · ${lane.name}`.slice(0, 200) }, { silent: true })
      .then((track) => track.id)
      .catch((err) => {
        createdRef.current = null;
        throw err;
      });
    return createdRef.current;
  };
  return { trackId: placed, ensure };
}

export function TakeHistory({ trackId, currentRenderId, refreshKey, onUse, onOpenTrack }) {
  const [takes, setTakes] = useState(null);
  const [error, setError] = useState('');
  const [using, setUsing] = useState('');
  // "On the lane" takes the place of the pressed "Use", so its row takes the keyboard.
  const currentRef = useSwapFocus(currentRenderId);
  useEffect(() => {
    if (!trackId) return undefined;
    let live = true;
    getTrack(trackId, { silent: true })
      .then((track) => {
        if (!live) return;
        setError('');
        setTakes((track.renders ?? []).filter((render) => render.audioFilename).slice(-TAKE_HISTORY_LIMIT).reverse());
      })
      .catch((err) => live && setError(err?.message || 'Could not load the takes'));
    return () => { live = false; };
  }, [trackId, refreshKey]);
  if (!trackId) return null;
  const use = async (renderId) => {
    setUsing(renderId);
    setError('');
    try {
      await onUse({ trackId, renderId });
    } catch (err) {
      setError(err?.message || 'Could not swap the take');
    } finally {
      setUsing('');
    }
  };
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <span className={LABEL_CLASS}>Takes</span>
        {onOpenTrack && (
          <button type="button" className="text-xs text-port-accent hover:underline" onClick={() => onOpenTrack(trackId)}>
            Track details
          </button>
        )}
      </div>
      {error && <p role="alert" className="text-xs text-port-error">{error}</p>}
      {takes === null && !error && <p role="status" className="text-xs text-gray-500">Loading takes…</p>}
      <ul className="space-y-1">
        {(takes ?? []).map((take) => {
          const name = `${take.engine || 'Take'} · ${take.createdAt ? formatDateTime(take.createdAt) : take.audioFilename}`;
          return (
          <li key={take.id} ref={take.id === currentRenderId ? currentRef : undefined} className="flex items-center justify-between gap-2 rounded border border-port-border px-2 py-1 text-xs text-gray-300">
            <span className="min-w-0 truncate">{name}</span>
            {take.id === currentRenderId ? <span className="text-port-success">On the lane</span> : (
              <button type="button" className={GHOST_BTN} aria-label={`Use ${name}`} disabled={!!using} onClick={() => use(take.id)}>
                {using === take.id ? <Loader2 className="h-4 w-4 animate-spin" /> : null} Use
              </button>
            )}
          </li>
          );
        })}
      </ul>
    </div>
  );
}

export function SuperColliderLanePanel({ session, lane, onChange, onApplySource, onPlaceTake, onOpenTrack }) {
  const { trackId, ensure } = useLaneTrack(session, lane);
  const [seconds, setSeconds] = useState(() => String(clamp(Math.round(arrangementSeconds(session)), SC_SECONDS)));
  const [job, setJob] = useState(null);
  const [phase, setPhase] = useState(''); // '' | starting | rendering | saving
  const [error, setError] = useState(null); // { message, unavailable? }
  const [setupLog, setSetupLog] = useState(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const source = lane.scSource ?? '';
  const { value: draft, onChange: editDraft, onBlur: commitDraft, isDirty: dirty } = useFieldDraft(source, (scSource) => onChange({ scSource }));
  const editorRef = useRef(null);
  const handledRef = useRef(null);
  // Bumped by each new render and on unmount, so a finished save that a newer
  // render (or leaving the lane) superseded writes no state.
  const generationRef = useRef(0);
  useEffect(() => () => { generationRef.current += 1; }, []);
  const durationSec = Number(seconds);
  const validLength = Number.isInteger(durationSec) && durationSec >= SC_SECONDS.min && durationSec <= SC_SECONDS.max;
  const { latest, closed } = useSseProgress(job ? superColliderRenderEventsUrl(job.jobId) : null, { enabled: phase === 'rendering' });

  useEffect(() => {
    if (!latest || !job || handledRef.current === latest) return;
    handledRef.current = latest;
    if (latest.type === 'complete') {
      const generation = ++generationRef.current;
      const current = () => generation === generationRef.current;
      setPhase('saving');
      (async () => {
        const id = await ensure();
        const saved = await saveSuperColliderTake(id, { jobId: job.jobId, title: lane.name }, { silent: true });
        await onPlaceTake({ trackId: id, renderId: saved.track?.renders?.find((render) => render.audioFilename === saved.filename)?.id });
        if (current()) setRefreshKey((key) => key + 1);
      })()
        .catch((err) => { if (current()) setError({ message: err?.message || 'Could not place the take' }); })
        .finally(() => {
          if (!current()) return;
          setPhase('');
          setJob(null);
        });
    } else if (latest.type === 'canceled') {
      setError({ message: 'Render canceled' });
      setPhase('');
      setJob(null);
    } else if (latest.type === 'error') {
      const message = String(latest.error || 'The render failed');
      setError({ message });
      selectErrorLine(editorRef.current, message);
      setPhase('');
      setJob(null);
    }
  }, [latest]);
  useEffect(() => {
    if (phase !== 'rendering' || !closed || isTerminalSseFrame(latest)) return;
    setError({ message: 'The render stopped before it finished. Render again.' });
    setPhase('');
    setJob(null);
  }, [phase, closed, latest]);

  const render = async () => {
    commitDraft();
    generationRef.current += 1;
    setError(null);
    setPhase('starting');
    try {
      setJob(await renderSuperCollider({ code: draft, durationSec, tempoBpm: clamp(session.bpm, SC_TEMPO) }, { silent: true }));
      setPhase('rendering');
    } catch (err) {
      setError({ message: err?.message || 'Could not start the render', unavailable: err?.code === 'SUPERCOLLIDER_UNAVAILABLE' });
      setPhase('');
    }
  };
  const cancel = () => cancelSuperColliderRender(job.jobId, { silent: true })
    .catch((err) => setError({ message: err?.message || 'Could not cancel the render' }));

  const runSetup = async () => {
    setSetupLog([]);
    try {
      const status = await getSuperColliderStatus({ silent: true }).catch(() => null);
      const rebuild = status?.state === 'smoke-failed' || status?.state === 'image-stale';
      await setupSuperCollider({ rebuild }, (frame) => {
        if (frame.type === 'log') setSetupLog((log) => [...(log || []), frame.message].slice(-120));
      });
      setError(null);
    } catch (err) {
      setError({ message: err?.message || 'SuperCollider setup failed', unavailable: true });
    } finally {
      setSetupLog(null);
    }
  };

  return (
    <div className="space-y-2">
      <div>
        <div className="mb-1 flex items-center justify-between gap-2">
          <label htmlFor={`daw-lane-${lane.id}-sc`} className={LABEL_CLASS}>SuperCollider code</label>
          <ApplyCodeButton dirty={dirty} onApply={commitDraft} />
        </div>
        <StudioEditor
          editorRef={editorRef}
          id={`daw-lane-${lane.id}-sc`}
          value={draft}
          onChange={editDraft}
          onBlur={commitDraft}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
              event.preventDefault();
              commitDraft();
            }
          }}
          maxLength={DAW_SUPERCOLLIDER_SOURCE_MAX}
          disabled={!!phase}
        />
      </div>
      {!session.importedCodeInert && <DawLaneCodeWriter language="supercollider" source={source} bpm={clamp(session.bpm, SC_TEMPO)} meter={session.timeSignature}
        durationSec={validLength ? durationSec : undefined} maxLength={DAW_SUPERCOLLIDER_SOURCE_MAX} onApply={onApplySource} disabled={!!phase} />}
      <div className="flex flex-wrap items-end gap-2">
        <label className="w-32">
          <span className={LABEL_CLASS}>Length (s)</span>
          <input type="number" min={SC_SECONDS.min} max={SC_SECONDS.max} step={1} value={seconds} className={FIELD_CLASS}
            aria-invalid={!validLength || undefined} aria-describedby={validLength ? undefined : `daw-length-${lane.id}`} onChange={(event) => setSeconds(event.target.value)} />
        </label>
        {phase === 'rendering' ? (
          <button type="button" className={GHOST_BTN} onClick={cancel}>Cancel render</button>
        ) : (
          <button type="button" className={PRIMARY_BTN} disabled={session.importedCodeInert || !!phase || !validLength || !draft.trim()} onClick={render}>
            {phase ? <Loader2 className="h-4 w-4 animate-spin" /> : null} {trackId ? 'Render new take' : 'Render'}
          </button>
        )}
      </div>
      {!validLength && <p id={`daw-length-${lane.id}`} role="alert" className="text-xs text-port-error">Use a whole number from {SC_SECONDS.min} to {SC_SECONDS.max} seconds.</p>}
      <p className="text-[11px] text-gray-500">
        Renders at the session tempo ({clamp(session.bpm, SC_TEMPO)} BPM) in the contained SuperCollider runtime and places the take at bar 1.
      </p>
      {session.importedCodeInert && <p className="text-xs text-port-warning">Imported source is kept as text and cannot run in this session.</p>}
      {phase === 'rendering' && (
        <div className="space-y-1">
          <ProgressBar percent={typeof latest?.progress === 'number' ? Math.round(latest.progress * 100) : null} label="SuperCollider render progress" />
          <p className="text-xs text-gray-400"><JobStage icon={null} label={latest?.message || (latest?.type === 'queued' ? 'Waiting in the media queue…' : 'Rendering…')} /></p>
        </div>
      )}
      {phase === 'saving' && <p role="status" className="text-xs text-gray-400">Saving the take…</p>}
      {setupLog !== null && (
        <pre role="log" aria-label="SuperCollider setup log" className="max-h-36 overflow-auto whitespace-pre-wrap break-words rounded border border-port-border bg-port-bg p-2 text-[11px] text-gray-400">
          {setupLog.slice(-24).join('\n') || 'Starting SuperCollider setup…'}
        </pre>
      )}
      {error && (
        <div role="alert" className="space-y-1.5 text-xs text-port-error">
          <p>{error.message}</p>
          {error.unavailable && !session.importedCodeInert && (
            <button type="button" className={GHOST_BTN} disabled={setupLog !== null} onClick={runSetup}>
              {setupLog !== null ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Settings2 className="h-3.5 w-3.5" />}
              {setupLog !== null ? 'Setting up SuperCollider…' : 'Set up SuperCollider'}
            </button>
          )}
        </div>
      )}
      <TakeHistory trackId={trackId} currentRenderId={lane.clips[0]?.sourceRenderId} refreshKey={refreshKey} onUse={onPlaceTake} onOpenTrack={onOpenTrack} />
    </div>
  );
}

export function AiLanePanel({ session, lane, onPlaceTake, onOpenTrack }) {
  const { trackId, ensure } = useLaneTrack(session, lane);
  const [prompt, setPrompt] = useState('');
  const [error, setError] = useState('');
  const [refreshKey, setRefreshKey] = useState(0);
  const placeGenerated = (track) => {
    setError('');
    onPlaceTake({ trackId: track.id, renderId: activeRenderId(track) })
      .then(() => setRefreshKey((key) => key + 1))
      .catch((err) => setError(err?.message || 'Could not place the take'));
  };
  return (
    <div className="space-y-2">
      <label htmlFor={`daw-lane-${lane.id}-prompt`} className={LABEL_CLASS}>Prompt</label>
      <LimitedTextarea id={`daw-lane-${lane.id}-prompt`} rows={3} value={prompt} limit={TRACK_PROMPT_MAX} className={FIELD_CLASS}
        placeholder={`What this lane plays, e.g. warm Rhodes chords at ${session.bpm} BPM`} onChange={(event) => setPrompt(event.target.value)} />
      <MusicGenPanel key={lane.id} track={{ id: trackId }} resolveTrackId={ensure} title={`${session.title} · ${lane.name}`.slice(0, 200)}
        prompt={prompt} onGenerated={placeGenerated} />
      <p className="text-[11px] text-gray-500">Each generation becomes a take on this lane&apos;s track and is placed at bar 1.</p>
      {error && <p role="alert" className="text-xs text-port-error">{error}</p>}
      <TakeHistory trackId={trackId} currentRenderId={lane.clips[0]?.sourceRenderId} refreshKey={refreshKey} onUse={onPlaceTake} onOpenTrack={onOpenTrack} />
    </div>
  );
}
