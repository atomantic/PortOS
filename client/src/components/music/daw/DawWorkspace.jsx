/**
 * DawWorkspace — the workstation for one DAW session (`/music/daw/:sessionId`).
 *
 * Header (title, tempo, meter, key, bars, snap, zoom, undo/redo, save state),
 * the shared `StudioDeck` transport and spectrum driven by the DAW engine,
 * the arrangement timeline (with the audio-intelligence panel and the Lyrics &
 * Chords lane), an inspector for the selected clip or lane (a Synth lane adds
 * the Synth studio drawer), the mixer drawer and the bounce dialog. Synth
 * lanes compile in a hidden sandboxed frame and play live.
 * Edits autosave; ⌘/Ctrl+Z undoes, S splits the selected clip at the playhead,
 * D duplicates it and Delete removes it.
 */

import { useCallback, useMemo, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { Copy, Disc3, Loader2, Plus, Repeat, Scissors, Trash2, Undo2 } from '../../icons';
import useKeyCapture from '../../../hooks/useKeyCapture';
import LoadFailedState from '../../ui/LoadFailedState';
import UnsavedChangesConfirm from '../../ui/UnsavedChangesConfirm';
import useUnsavedChangesGuard from '../../../hooks/useUnsavedChangesGuard';
import StudioDeck from '../studio/StudioDeck';
import { importDawTrack } from '../../../services/apiDaw.js';
import { createTrack, uploadTrackAudio } from '../../../services/apiTracks.js';
import { GHOST_BTN, PRIMARY_BTN } from '../designerStyles';
import {
  SNAP_MODES, arrangementSeconds, duplicateClip, mapClip, mapLane, moveClip, setClipFades, setClipRate, splitClip, toggleClipLoop,
} from './dawArrangement.js';
import { synthBufferKey } from './dawAudioEngine.js';
import { CommitNumber, CommitSlider, CommitText, CommitTextarea } from './DawFields';
import { newLane, SUPERCOLLIDER_STARTER, synthStarter } from './dawLaneStarters.js';
import { AiLanePanel, SuperColliderLanePanel } from './DawGeneratedLane';
import DawRecordUpload from './DawRecordUpload';
import DawBounceDialog from './DawBounceDialog';
import DawMixerDrawer from './DawMixerDrawer';
import DawSunoDrawer from './DawSunoDrawer';
import DawAddLaneModal from './DawAddLaneModal';
import DawIntelPanel from './DawIntelPanel';
import DawIntelProvider from './DawIntelProvider';
import DawIntelTimeline from './DawIntelTimeline';
import { intelTargetKey, intelTargetOf } from './dawIntel.js';
import DawSynthStudio from './DawSynthStudio';
import useDawEngine from './useDawEngine';
import useDawSession from './useDawSession';
import useDawSynthCompiler from './useDawSynthCompiler';

const SMALL_BTN = 'inline-flex min-h-9 items-center gap-1 rounded border border-port-border px-2 text-xs text-gray-200 hover:border-port-accent disabled:opacity-40 pointer-coarse:min-h-11';
const DENOMINATORS = [1, 2, 4, 8, 16, 32];
const SAVE_LABELS = { saved: 'Saved', dirty: 'Unsaved changes', saving: 'Saving…', error: 'Save failed' };

function ClipInspector({ lane, clip, onSplit, onEdit, onSelect }) {
  const change = (next) => onEdit((session) => mapClip(session, lane.id, clip.id, () => next));
  const prefix = `daw-clip-${clip.id}`;
  return (
    <section aria-label="Clip inspector" className="space-y-2 rounded-lg border border-port-border bg-port-card p-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="mr-auto text-xs font-semibold uppercase tracking-wider text-gray-400">Clip · {lane.name}</h3>
        <button type="button" className={SMALL_BTN} aria-pressed={clip.loop} onClick={() => change(toggleClipLoop(clip))}><Repeat className="h-3 w-3" /> Loop</button>
        <button type="button" className={SMALL_BTN} disabled={clip.loop}
          title={clip.loop ? 'A looped clip cannot be split' : 'Split at the playhead (S)'} onClick={onSplit}>
          <Scissors className="h-3 w-3" /> Split (S)
        </button>
        <button type="button" className={SMALL_BTN} onClick={() => {
          const copy = duplicateClip(clip);
          onEdit((session) => mapLane(session, lane.id, (current) => ({ clips: [...current.clips, copy] })));
          onSelect({ laneId: lane.id, clipId: copy.id });
        }}><Copy className="h-3 w-3" /> Duplicate (D)</button>
        <button type="button" className={SMALL_BTN} onClick={() => {
          onEdit((session) => mapLane(session, lane.id, (current) => ({ clips: current.clips.filter((c) => c.id !== clip.id) })));
          onSelect({ laneId: lane.id, clipId: null });
        }}><Trash2 className="h-3 w-3" /> Delete</button>
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        <CommitText id={`${prefix}-label`} label="Label" value={clip.label} maxLength={200} onCommit={(label) => change({ ...clip, label })} className="col-span-2" />
        <CommitNumber id={`${prefix}-start`} label="Start (s)" value={clip.startSec} min={0} onCommit={(startSec) => change({ ...clip, startSec })} />
        <CommitNumber id={`${prefix}-gain`} label="Gain (dB)" value={clip.gainDb} min={-60} max={12} onCommit={(gainDb) => change({ ...clip, gainDb })} />
        <CommitNumber id={`${prefix}-rate`} label="Rate" value={clip.playbackRate} min={0.25} max={4} step={0.01} onCommit={(rate) => change(setClipRate(clip, rate))} />
        <CommitNumber id={`${prefix}-fade-in`} label="Fade in (s)" value={clip.fadeInSec} min={0} onCommit={(fadeInSec) => change(setClipFades(clip, { fadeInSec }))} />
        <CommitNumber id={`${prefix}-fade-out`} label="Fade out (s)" value={clip.fadeOutSec} min={0} onCommit={(fadeOutSec) => change(setClipFades(clip, { fadeOutSec }))} />
      </div>
    </section>
  );
}

// The renderer's own source cap (server/lib/songSynth/songSynthRestrictedSource.js).
const SYNTH_SOURCE_MAX_BYTES = 32 * 1024;

function LiveStatus({ live }) {
  if (live?.status === 'compiling') return <span role="status" className="text-gray-400"><Loader2 className="mr-1 inline h-3 w-3 animate-spin" />Compiling…</span>;
  if (live?.status === 'live') return <span role="status" className="text-port-success">Playing live; edits swap in without stopping.</span>;
  if (live?.status === 'error') {
    return <span role="alert" className="text-port-error">{live.error}{live.validated ? ' The last version keeps playing.' : ''}</span>;
  }
  return null;
}

function SynthLaneEditor({ lane, source, live, studio, onChange, onRerender }) {
  return (
    <div className="space-y-1">
      <CommitTextarea id={`daw-lane-${lane.id}-synth`} label="PortOS Synth source" value={lane.synthSource ?? ''} maxBytes={SYNTH_SOURCE_MAX_BYTES}
        rows={12} onCommit={(synthSource) => onChange({ synthSource })} />
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <LiveStatus live={live} />
        {source?.status === 'loading' && <span role="status" className="text-gray-400"><Loader2 className="mr-1 inline h-3 w-3 animate-spin" />Rendering…</span>}
        {source?.status === 'ready' && <span role="status" className="text-gray-400">Rendered one {source.seconds.toFixed(1)} s pass from bar 1.</span>}
        {source?.status === 'error' && <span role="alert" className="text-port-error">{source.error}</span>}
        <button type="button" className={SMALL_BTN} onClick={onRerender} disabled={!lane.synthSource?.trim()}>Render again</button>
      </div>
      <p className="text-[11px] text-gray-500">
        The lane plays live in the browser on the session clock. The bounce renderer also renders it, so the bounce matches, and that render plays until the browser compile is ready.
        Leave the editor (or press ⌘/Ctrl+Enter) to apply a change.
      </p>
      <DawSynthStudio lane={lane} live={live} maxBytes={SYNTH_SOURCE_MAX_BYTES} onChange={(synthSource) => onChange({ synthSource })} {...studio} />
    </div>
  );
}

function LaneInspector({ session, lane, source, live, studio, onEdit, onRerender, onPlaceTake }) {
  const { lanes } = session;
  const change = (fields) => onEdit((session) => mapLane(session, lane.id, () => fields));
  const band = (key, label) => (
    <CommitSlider label={`${lane.name} ${label}`} value={lane.eq[key]} min={-24} max={12} step={0.5}
      format={(db) => `${label} ${db > 0 ? '+' : ''}${db}`} className="min-w-40 flex-1"
      onCommit={(db) => change({ eq: { ...lane.eq, [key]: db } })} />
  );
  // A lane cannot duck from itself or from a lane that (through others) ducks from it.
  const duckCandidates = lanes.filter((other) => {
    for (let key = other.id; key; key = lanes.find((l) => l.id === key)?.duckByLaneId) if (key === lane.id) return false;
    return true;
  });
  return (
    <section aria-label="Lane inspector" className="space-y-2 rounded-lg border border-port-border bg-port-card p-3">
      <h3 className="text-xs font-semibold uppercase tracking-wider text-gray-400">Lane</h3>
      <div className="flex flex-wrap items-end gap-3">
        <CommitText id={`daw-lane-${lane.id}-name`} label="Name" value={lane.name} maxLength={200} onCommit={(name) => change({ name })} className="w-56" />
        {band('lowDb', 'Low')}
        {band('midDb', 'Mid')}
        {band('highDb', 'High')}
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <div className="w-56">
          <label htmlFor={`daw-lane-${lane.id}-duck`} className="mb-0.5 block text-[10px] uppercase tracking-wider text-gray-500">Duck under (sidechain)</label>
          <select id={`daw-lane-${lane.id}-duck`} className="w-full rounded border border-port-border bg-port-bg px-2 py-1 text-sm text-white"
            value={lane.duckByLaneId ?? ''}
            onChange={(event) => change(event.target.value ? { duckByLaneId: event.target.value, duckAmount: lane.duckAmount || 0.5 } : { duckByLaneId: null, duckAmount: 0 })}>
            <option value="">No ducking</option>
            {duckCandidates.map((other) => <option key={other.id} value={other.id}>{other.name}</option>)}
          </select>
        </div>
        {lane.duckByLaneId && (
          <CommitSlider label={`${lane.name} duck amount`} value={lane.duckAmount} min={0} max={1} step={0.05} className="min-w-40 flex-1"
            format={(amount) => `${Math.round(amount * 100)}%`} onCommit={(duckAmount) => change({ duckAmount })} />
        )}
      </div>
      {lane.kind === 'synth' && !lane.clips.length && (
        <SynthLaneEditor lane={lane} source={source} live={live} studio={studio} onChange={change} onRerender={onRerender} />
      )}
      {lane.kind === 'supercollider' && <SuperColliderLanePanel key={lane.id} session={session} lane={lane} onChange={change} onPlaceTake={onPlaceTake} />}
      {lane.kind === 'ai' && <AiLanePanel key={lane.id} session={session} lane={lane} onPlaceTake={onPlaceTake} />}
    </section>
  );
}

export default function DawWorkspace({ sessionId }) {
  const daw = useDawSession(sessionId);
  const { session, edit } = daw;
  // Leaving with an unsaved edit (a failed save or one inside the autosave delay) asks first; leaving sends it.
  const routeGuard = useUnsavedChangesGuard(daw.save.status !== 'saved');
  const compiler = useDawSynthCompiler();
  const { engine, controls, transport, sources, live, rerenderSynth, error: playError } = useDawEngine(session, { compileSynth: compiler.compile });
  const [selection, setSelection] = useState(null); // { laneId, clipId }
  const [snap, setSnap] = useState('beat');
  const [pxPerSec, setPxPerSec] = useState(40);
  const [adding, setAdding] = useState(false);
  const [bouncing, setBouncing] = useState(false);
  const [sunoOpen, setSunoOpen] = useState(false);
  const [positionRevision, setPositionRevision] = useState(0);

  // A live lane's length is its compiled score's; otherwise its render's.
  const synthSeconds = useMemo(() => Object.fromEntries((session?.lanes ?? [])
    .map((lane) => [lane.id, live[lane.id]?.validated?.engineScore.seconds ?? sources[synthBufferKey(lane.id)]?.seconds])
    .filter(([, seconds]) => seconds > 0)), [session, sources, live]);
  const seconds = session ? arrangementSeconds(session, synthSeconds) : 0;
  const lane = session?.lanes.find((candidate) => candidate.id === selection?.laneId) ?? null;
  const clip = lane?.clips.find((candidate) => candidate.id === selection?.clipId) ?? null;
  const intelTarget = useMemo(() => intelTargetOf(session, selection), [session, selection]);
  const canPlay = Object.values(sources).some((source) => source?.status === 'ready') || Object.values(live).some((lane) => lane.validated);

  const seek = useCallback((at) => {
    engine?.seek(at);
    setPositionRevision((n) => n + 1);
  }, [engine]);

  /** Cut the selected clip at the playhead; false when the playhead is outside it. */
  const splitSelected = () => {
    const parts = clip && splitClip(clip, engine?.position() ?? 0);
    if (parts) edit((current) => mapLane(current, lane.id, (l) => ({ clips: l.clips.flatMap((c) => (c.id === clip.id ? parts : [c])) })));
    return !!parts;
  };

  const importTake = async (take) => {
    await daw.flush();
    const next = await importDawTrack(sessionId, take, { silent: true });
    daw.replace(next);
    return next;
  };
  // New audio becomes a library track first, so the take keeps its own record.
  const importAudio = async (file, { title, startSec }) => {
    const track = await createTrack({ title: title.slice(0, 200) }, { silent: true });
    const form = new FormData();
    form.append('track', file);
    await uploadTrackAudio(track.id, form, { silent: true });
    const next = await importTake({ trackId: track.id });
    const added = next.lanes.at(-1);
    if (startSec > 0 && added?.clips[0]) {
      edit((current) => mapClip(current, added.id, added.clips[0].id, (clip) => moveClip(clip, startSec)));
    }
    if (added) setSelection({ laneId: added.id, clipId: null });
  };

  const addLane = (lane) => {
    edit((current) => ({ ...current, lanes: [...current.lanes, lane] }));
    setSelection({ laneId: lane.id, clipId: null });
  };
  const laneFull = (session?.lanes.length ?? 0) >= 32;
  const laneEngines = [{
    id: 'record',
    label: 'Record or upload',
    render: ({ busy, add }) => (
      <DawRecordUpload busy={busy || laneFull} add={add} decode={(bytes) => engine.decode(bytes)} playhead={() => engine?.position() ?? 0} onAudio={importAudio} />
    ),
  }, {
    id: 'synth',
    label: 'PortOS Synth',
    render: ({ busy, add }) => (
      <div className="space-y-2 text-sm text-gray-300">
        <p>A PortOS Synth part written as code, rendered on the session clock. It starts with a short part at {session.bpm} BPM that you can edit in the lane inspector.</p>
        <button type="button" className={PRIMARY_BTN} disabled={busy || laneFull}
          onClick={() => add(async () => addLane(newLane('synth', 'Synth', { synthSource: synthStarter(session.bpm) })))}>
          <Plus className="h-4 w-4" /> Add Synth lane
        </button>
      </div>
    ),
  }, {
    id: 'supercollider',
    label: 'SuperCollider',
    render: ({ busy, add }) => (
      <div className="space-y-2 text-sm text-gray-300">
        <p>SuperCollider code rendered in the contained runtime at the session tempo. Each render is saved as a take and placed on the lane. Set up the runtime once from the Code tab.</p>
        <button type="button" className={PRIMARY_BTN} disabled={busy || laneFull}
          onClick={() => add(async () => addLane(newLane('supercollider', 'SuperCollider', { scSource: SUPERCOLLIDER_STARTER })))}>
          <Plus className="h-4 w-4" /> Add SuperCollider lane
        </button>
      </div>
    ),
  }, {
    id: 'ai',
    label: 'AI generator',
    render: ({ busy, add }) => (
      <div className="space-y-2 text-sm text-gray-300">
        <p>A lane filled by a local music generator (MusicGen, AudioLDM2, ACE-Step, MiniMax Music 3 and others). Write a prompt in the lane inspector and generate. Every generation is kept as a take you can swap back in.</p>
        <button type="button" className={PRIMARY_BTN} disabled={busy || laneFull}
          onClick={() => add(async () => addLane(newLane('ai', 'AI Gen')))}>
          <Plus className="h-4 w-4" /> Add AI lane
        </button>
      </div>
    ),
  }];
  const placeTake = (laneId) => (take) => importTake({ ...take, laneId });

  useKeyCapture({
    enabled: !!session,
    onKeyDown: (event) => {
      const mod = event.metaKey || event.ctrlKey;
      const key = event.key.toLowerCase();
      if (mod && key === 'z') {
        if (event.shiftKey) daw.redo();
        else daw.undo();
        return true;
      }
      if (mod && key === 'y') {
        daw.redo();
        return true;
      }
      if (mod || event.altKey || !clip) return false;
      if (key === 's') {
        splitSelected();
        return true;
      }
      if (key === 'd') {
        const copy = duplicateClip(clip);
        edit((current) => mapLane(current, lane.id, (l) => ({ clips: [...l.clips, copy] })));
        setSelection({ laneId: lane.id, clipId: copy.id });
        return true;
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        edit((current) => mapLane(current, lane.id, (l) => ({ clips: l.clips.filter((c) => c.id !== clip.id) })));
        setSelection({ laneId: lane.id, clipId: null });
        return true;
      }
      return false;
    },
  });

  if (daw.load.status === 'missing') {
    return (
      <div className="p-6 text-sm text-gray-300">
        This DAW session no longer exists. <Link to="/music/daw" className="text-port-accent hover:underline">Back to sessions</Link>
      </div>
    );
  }
  if (daw.load.status === 'error') return <LoadFailedState title="Could not load the DAW session" hint={daw.load.error} onRetry={daw.reload} />;
  if (!session) return <p className="p-6 text-sm text-gray-400">Loading session…</p>;

  const setField = (fields) => edit((current) => ({ ...current, ...fields }));
  const prefix = `daw-${session.id}`;

  return (
    <div className="@container flex min-h-full flex-col gap-3 p-3">
      <UnsavedChangesConfirm
        guard={routeGuard}
        when={daw.save.status !== 'saving'}
        question="Leave with unsaved DAW edits? They will be saved as you leave."
        label={`Leave ${session.title} with unsaved edits`}
        confirmText="Leave"
        cancelText="Stay"
        onDiscard={routeGuard.proceed}
      />
      <header className="flex flex-wrap items-end gap-2 rounded-lg border border-port-border bg-port-card p-3">
        <Link to="/music/daw" className="self-center text-xs text-port-accent hover:underline">Sessions</Link>
        <CommitText id={`${prefix}-title`} label="Session" value={session.title} maxLength={200} onCommit={(title) => setField({ title })} className="min-w-48 flex-1" />
        <CommitNumber id={`${prefix}-bpm`} label="BPM" value={session.bpm} min={30} max={300} onCommit={(bpm) => setField({ bpm })} className="w-20" />
        <div className="flex items-end gap-1">
          <CommitNumber id={`${prefix}-beats`} label="Meter" integer value={session.timeSignature[0]} min={1} max={32}
            onCommit={(beats) => setField({ timeSignature: [beats, session.timeSignature[1]] })} className="w-16" />
          <span className="pb-1.5 text-gray-500">/</span>
          <div className="w-16">
            <label htmlFor={`${prefix}-unit`} className="sr-only">Beat unit</label>
            <select id={`${prefix}-unit`} className="w-full rounded border border-port-border bg-port-bg px-2 py-1 text-sm text-white" value={session.timeSignature[1]}
              onChange={(event) => setField({ timeSignature: [session.timeSignature[0], Number(event.target.value)] })}>
              {DENOMINATORS.map((unit) => <option key={unit} value={unit}>{unit}</option>)}
            </select>
          </div>
        </div>
        <CommitText id={`${prefix}-key`} label="Key" value={session.key ?? ''} maxLength={40} allowBlank onCommit={(key) => setField({ key: key || null })} className="w-24" />
        <CommitNumber id={`${prefix}-bars`} label="Bars" integer value={session.bars} min={1} max={2048} onCommit={(bars) => setField({ bars })} className="w-20" />
        <div className="w-28">
          <label htmlFor={`${prefix}-snap`} className="mb-0.5 block text-[10px] uppercase tracking-wider text-gray-500">Snap</label>
          <select id={`${prefix}-snap`} className="w-full rounded border border-port-border bg-port-bg px-2 py-1 text-sm text-white" value={snap} onChange={(event) => setSnap(event.target.value)}>
            {SNAP_MODES.map((mode) => <option key={mode.id} value={mode.id}>{mode.label}</option>)}
          </select>
        </div>
        <div className="w-32">
          <label htmlFor={`${prefix}-zoom`} className="mb-0.5 block text-[10px] uppercase tracking-wider text-gray-500">Zoom</label>
          <input id={`${prefix}-zoom`} type="range" min={4} max={200} step={1} value={pxPerSec} onChange={(event) => setPxPerSec(Number(event.target.value))} className="h-8 w-full" />
        </div>
        <div className="flex items-center gap-1">
          <button type="button" className={`${SMALL_BTN} pointer-coarse:min-w-11`} disabled={!daw.canUndo} onClick={daw.undo} aria-label="Undo"><Undo2 className="h-4 w-4" /></button>
          <button type="button" className={`${SMALL_BTN} pointer-coarse:min-w-11`} disabled={!daw.canRedo} onClick={daw.redo} aria-label="Redo"><Undo2 className="h-4 w-4 -scale-x-100" /></button>
        </div>
        <span role="status" className={`self-center text-xs ${daw.save.status === 'error' ? 'text-port-error' : 'text-gray-400'}`} title={daw.save.error}>
          {daw.save.status === 'saving' && <Loader2 className="mr-1 inline h-3 w-3 animate-spin" />}
          {SAVE_LABELS[daw.save.status]}
        </span>
        {daw.save.status === 'error' && <button type="button" className={GHOST_BTN} onClick={daw.retrySave}>Retry save</button>}
        <button type="button" className={PRIMARY_BTN} disabled={session.lanes.length >= 32} onClick={() => setAdding(true)}><Plus className="h-4 w-4" /> Add lane</button>
        <button type="button" className={GHOST_BTN} disabled={!session.lanes.length} onClick={() => setBouncing(true)}><Disc3 className="h-4 w-4" /> Bounce</button>
        <button type="button" className={GHOST_BTN} onClick={() => setSunoOpen(true)}>Suno</button>
      </header>

      <div className="grid gap-3 @4xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <StudioDeck
          timeline={{ seconds: Math.max(1, seconds), lanes: [{ name: 'master' }] }}
          playing={transport.playing}
          paused={transport.paused}
          canPlay={canPlay}
          error={playError}
          controls={controls ?? undefined}
          engineInfo="One Web Audio clock · sidechain ducking applies on bounce"
        />
      </div>

      <DawIntelProvider key={intelTargetKey(intelTarget)} target={intelTarget} session={session} edit={edit} importTake={importTake} sources={sources}>
        <DawIntelTimeline
          session={session} seconds={seconds} sources={sources} engine={engine} playing={transport.playing}
          positionRevision={positionRevision} pxPerSec={pxPerSec} snap={snap}
          selection={selection} onSelect={setSelection} onEdit={edit} onSeek={seek}
        />
        <DawIntelPanel />
      </DawIntelProvider>

      {clip ? (
        <ClipInspector lane={lane} clip={clip} onSplit={splitSelected} onEdit={edit} onSelect={setSelection} />
      ) : lane ? (
        <LaneInspector session={session} lane={lane} source={sources[synthBufferKey(lane.id)]} live={live[lane.id]}
          studio={{ engine, playing: transport.playing, onSeek: seek }} onEdit={edit}
          onRerender={() => rerenderSynth(lane.id)} onPlaceTake={placeTake(lane.id)} />
      ) : null}

      <DawMixerDrawer session={session} onEdit={edit} controls={controls} playing={transport.playing} />

      <DawAddLaneModal open={adding} onClose={() => setAdding(false)} onImportTake={importTake} engines={laneEngines} />
      {bouncing && (
        <DawBounceDialog open onClose={() => setBouncing(false)} session={session} flush={daw.flush}
          onSavedToTrack={(trackId) => edit((current) => (current.trackId === trackId ? current : { ...current, trackId }))} />
      )}
      <DawSunoDrawer open={sunoOpen} onClose={() => setSunoOpen(false)} session={session} flush={daw.flush} onEdit={edit} onImportTake={importTake} />
      <iframe {...compiler.frameProps} />
    </div>
  );
}
