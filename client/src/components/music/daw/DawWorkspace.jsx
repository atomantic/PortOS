/**
 * DawWorkspace — the dockable workstation for one DAW session (`/music/daw/:sessionId`).
 *
 * Compact single-row session bar (title, tempo, meter, key, bars, snap, zoom,
 * undo/redo, save state, layout presets) over a full-viewport DockWorkspace
 * hosting Transport & Spectrum (`StudioDeck`), Arrangement (`DawIntelTimeline`),
 * Audio Intel (`DawIntelPanel`), Mixer (`DawMixerDrawer`), and Inspector
 * (selected clip or lane + Synth studio). Every panel can be dragged, tabbed,
 * resized, folded, or collapsed without interrupting audio playback.
 */

import { useCallback, useMemo, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import {
  AudioLines, AudioWaveform, Copy, Disc3, Loader2, Play, Plus, Repeat, Scissors, Sliders, SlidersHorizontal, Sparkles, Trash2, Undo2,
} from '../../icons';
import useKeyCapture from '../../../hooks/useKeyCapture';
import useDockLayout from '../../../hooks/useDockLayout.js';
import LoadFailedState from '../../ui/LoadFailedState';
import UnsavedChangesConfirm from '../../ui/UnsavedChangesConfirm';
import DockWorkspace from '../../ui/dock/DockWorkspace.jsx';
import DockLayoutMenu from '../../ui/dock/DockLayoutMenu.jsx';
import useUnsavedChangesGuard from '../../../hooks/useUnsavedChangesGuard';
import StudioDeck from '../studio/StudioDeck';
import { importDawTrack } from '../../../services/apiDaw.js';
import { createTrack, uploadTrackAudio } from '../../../services/apiTracks.js';
import { DAW_SYNTH_SOURCE_MAX } from '../../../../../server/lib/daw/dawLimits.js';
import { PRIMARY_BTN } from '../designerStyles';
import {
  SNAP_MODES, arrangementSeconds, duplicateClip, mapClip, mapLane, moveClip, setClipFades, setClipRate, splitClip, toggleClipLoop,
} from './dawArrangement.js';
import { DAW_ARRANGE_LAYOUT, DAW_LAYOUT_PRESETS, DAW_PANEL_IDS } from './dawDockLayout.js';
import { CommitNumber, CommitSlider, CommitText, CommitTextarea } from './DawFields';
import { newLane, SUPERCOLLIDER_STARTER, synthStarter } from './dawLaneStarters.js';
import { AiLanePanel, SuperColliderLanePanel } from './DawGeneratedLane';
import DawRecordUpload from './DawRecordUpload';
import DawBounceDialog from './DawBounceDialog';
import DawMixerDrawer from './DawMixerDrawer';
import DawSunoDrawer from './DawSunoDrawer';
import DawTrackPicker from './DawTrackPicker';
import DawProjectLoader from './DawProjectLoader';
import DawAddLaneModal from './DawAddLaneModal';
import DawIntelPanel from './DawIntelPanel';
import { DawIntelScope } from './DawIntelProvider';
import DawIntelTimeline from './DawIntelTimeline';
import { intelTargetOf } from './dawIntel.js';
import DawSynthStudio from './DawSynthStudio';
import DawLaneCodeWriter from './DawLaneCodeWriter';
import useDawEngine from './useDawEngine';
import useDawSession from './useDawSession';
import useDawSynthCompiler from './useDawSynthCompiler';

const DENOMINATORS = [1, 2, 4, 8, 16, 32];
const SAVE_LABELS = { saved: 'Saved', dirty: 'Unsaved changes', saving: 'Saving…', error: 'Save failed' };
const ICON_BTN = 'port-studio-btn min-w-7 px-1.5 pointer-coarse:min-h-11 pointer-coarse:min-w-11';
const DAW_PANEL_META = [
  { id: 'transport', title: 'Transport', icon: Play },
  { id: 'intel', title: 'Audio Intel', icon: Sparkles },
  { id: 'arrangement', title: 'Arrangement', icon: AudioWaveform },
  { id: 'mixer', title: 'Mixer', icon: Sliders },
  { id: 'inspector', title: 'Inspector', icon: SlidersHorizontal },
];

function ClipInspector({ lane, clip, onSplit, onEdit, onSelect }) {
  const change = (next) => onEdit((session) => mapClip(session, lane.id, clip.id, () => next));
  const prefix = `daw-clip-${clip.id}`;
  return (
    <section aria-label="Clip inspector" className="@container space-y-2.5">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-port-border/60 pb-2">
        <h3 className="mr-auto truncate text-xs font-semibold uppercase tracking-wider text-port-text-muted">
          Clip · {lane.name}
        </h3>
        <button type="button" className="port-studio-btn" aria-pressed={clip.loop} onClick={() => change(toggleClipLoop(clip))}>
          <Repeat className="h-3 w-3" aria-hidden="true" /> Loop
        </button>
        <button
          type="button"
          className="port-studio-btn"
          disabled={clip.loop}
          title={clip.loop ? 'A looped clip cannot be split' : 'Split at the playhead (S)'}
          onClick={onSplit}
        >
          <Scissors className="h-3 w-3" aria-hidden="true" /> Split (S)
        </button>
        <button
          type="button"
          className="port-studio-btn"
          onClick={() => {
            const copy = duplicateClip(clip);
            onEdit((session) => mapLane(session, lane.id, (current) => ({ clips: [...current.clips, copy] })));
            onSelect({ laneId: lane.id, clipId: copy.id });
          }}
        >
          <Copy className="h-3 w-3" aria-hidden="true" /> Duplicate (D)
        </button>
        <button
          type="button"
          className="port-studio-btn"
          onClick={() => {
            onEdit((session) => mapLane(session, lane.id, (current) => ({ clips: current.clips.filter((c) => c.id !== clip.id) })));
            onSelect({ laneId: lane.id, clipId: null });
          }}
        >
          <Trash2 className="h-3 w-3" aria-hidden="true" /> Delete
        </button>
      </div>
      <div className="grid grid-cols-2 gap-2 @md:grid-cols-3">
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

function LiveStatus({ lane, live }) {
  if (live?.status === 'compiling') return <span role="status" className="text-port-text-muted"><Loader2 className="mr-1 inline h-3 w-3 animate-spin" />Compiling…</span>;
  if (live?.status === 'live') return <span role="status" className="text-port-success">Playing live; edits swap in without stopping.</span>;
  if (live?.status === 'error') {
    const stale = live.validated && live.source !== lane.synthSource;
    return <span role="alert" className="text-port-error">{live.error}{stale ? ' The last version keeps playing.' : ''}</span>;
  }
  return null;
}

function SynthLaneEditor({ session, lane, live, studio, onChange, onApplySource, inert }) {
  return (
    <div className="space-y-1.5">
      <CommitTextarea
        id={`daw-lane-${lane.id}-synth`}
        label="PortOS Synth source"
        value={lane.synthSource ?? ''}
        maxLength={DAW_SYNTH_SOURCE_MAX}
        rows={10}
        onCommit={(synthSource) => onChange({ synthSource })}
      />
      {!inert && <div className="flex flex-wrap items-center gap-2 text-xs">
        <LiveStatus lane={lane} live={live} />
        {live?.validated && <span className="text-port-text-muted">One {live.validated.engineScore.seconds.toFixed(1)} s pass from bar 1.</span>}
      </div>}
      <p className="text-[11px] text-port-text-subtle">
        {inert ? 'Imported source is kept as text and cannot run in this session.' : 'Plays live on the session clock; leave the editor or press ⌘/Ctrl+Enter to apply.'}
      </p>
      {!inert && <DawLaneCodeWriter language="synth" source={lane.synthSource ?? ''} bpm={session.bpm} meter={session.timeSignature}
        maxLength={DAW_SYNTH_SOURCE_MAX} onApply={onApplySource} />}
      {!inert && <DawSynthStudio lane={lane} live={live} maxLength={DAW_SYNTH_SOURCE_MAX} onChange={(synthSource) => onChange({ synthSource })} {...studio} />}
    </div>
  );
}

function LaneInspector({ session, lane, live, studio, onEdit, onPlaceTake }) {
  const { lanes } = session;
  const change = (fields) => onEdit((current) => mapLane(current, lane.id, () => fields));
  const applySource = (code, expectedSource) => onEdit((current) => {
    const target = current.lanes.find((item) => item.id === lane.id);
    if (!target || target.kind !== lane.kind) return current;
    const field = target.kind === 'synth' ? 'synthSource' : 'scSource';
    if ((target[field] ?? '') !== expectedSource || code === expectedSource) return current;
    return mapLane(current, lane.id, () => ({ [field]: code }));
  });
  const band = (key, label) => (
    <CommitSlider
      label={`${lane.name} ${label}`}
      value={lane.eq[key]}
      min={-24}
      max={12}
      step={0.5}
      format={(db) => `${label} ${db > 0 ? '+' : ''}${db}`}
      className="min-w-36 flex-1"
      onCommit={(db) => change({ eq: { ...lane.eq, [key]: db } })}
    />
  );
  const duckCandidates = lanes.filter((other) => {
    for (let key = other.id; key; key = lanes.find((l) => l.id === key)?.duckByLaneId) if (key === lane.id) return false;
    return true;
  });
  return (
    <section aria-label="Lane inspector" className="space-y-2.5">
      <h3 className="border-b border-port-border/60 pb-1 text-xs font-semibold uppercase tracking-wider text-port-text-muted">
        Lane · {lane.name}
      </h3>
      <CommitText id={`daw-lane-${lane.id}-name`} label="Name" value={lane.name} maxLength={200} onCommit={(name) => change({ name })} />
      <div className="space-y-1">
        {band('lowDb', 'Low')}
        {band('midDb', 'Mid')}
        {band('highDb', 'High')}
      </div>
      <div className="space-y-1.5">
        <div>
          <label htmlFor={`daw-lane-${lane.id}-duck`} className="mb-0.5 block text-[10px] uppercase tracking-wider text-port-text-muted">
            Duck under (sidechain)
          </label>
          <select
            id={`daw-lane-${lane.id}-duck`}
            className="w-full rounded border border-port-border bg-port-bg px-2 py-1 text-xs text-white"
            value={lane.duckByLaneId ?? ''}
            onChange={(event) => change(event.target.value ? { duckByLaneId: event.target.value, duckAmount: lane.duckAmount || 0.5 } : { duckByLaneId: null, duckAmount: 0 })}
          >
            <option value="">No ducking</option>
            {duckCandidates.map((other) => <option key={other.id} value={other.id}>{other.name}</option>)}
          </select>
        </div>
        {lane.duckByLaneId && (
          <CommitSlider
            label={`${lane.name} duck amount`}
            value={lane.duckAmount}
            min={0}
            max={1}
            step={0.05}
            format={(amount) => `${Math.round(amount * 100)}%`}
            onCommit={(duckAmount) => change({ duckAmount })}
          />
        )}
      </div>
      {lane.kind === 'synth' && !lane.clips.length && (
        <SynthLaneEditor key={lane.id} session={session} lane={lane} live={live} studio={studio} onChange={change} onApplySource={applySource} inert={session.importedCodeInert} />
      )}
      {lane.kind === 'supercollider' && <SuperColliderLanePanel key={lane.id} session={session} lane={lane} onChange={change} onApplySource={applySource} onPlaceTake={onPlaceTake} />}
      {lane.kind === 'ai' && <AiLanePanel key={lane.id} session={session} lane={lane} onPlaceTake={onPlaceTake} />}
    </section>
  );
}

export default function DawWorkspace({ sessionId }) {
  const daw = useDawSession(sessionId);
  const { session, edit } = daw;
  const routeGuard = useUnsavedChangesGuard(daw.save.status !== 'saved');
  const compiler = useDawSynthCompiler();
  const { engine, controls, transport, sources, live, error: playError } = useDawEngine(session, { compileSynth: session?.importedCodeInert ? null : compiler.compile });
  const [selection, setSelection] = useState(null); // { laneId, clipId }
  const [snap, setSnap] = useState('beat');
  const [pxPerSec, setPxPerSec] = useState(40);
  const [adding, setAdding] = useState(false);
  const [bouncing, setBouncing] = useState(false);
  const [sunoOpen, setSunoOpen] = useState(false);
  const [positionRevision, setPositionRevision] = useState(0);

  const dock = useDockLayout({
    workspaceId: 'music-daw',
    version: 1,
    defaultLayout: DAW_ARRANGE_LAYOUT,
    presets: DAW_LAYOUT_PRESETS,
    panelIds: DAW_PANEL_IDS,
  });

  const synthSeconds = useMemo(() => Object.fromEntries((session?.lanes ?? [])
    .map((lane) => [lane.id, live[lane.id]?.validated?.engineScore.seconds])
    .filter(([, seconds]) => seconds > 0)), [session, live]);
  const seconds = session ? arrangementSeconds(session, synthSeconds) : 0;
  const lane = session?.lanes.find((candidate) => candidate.id === selection?.laneId) ?? null;
  const clip = lane?.clips.find((candidate) => candidate.id === selection?.clipId) ?? null;
  const intelTarget = useMemo(() => intelTargetOf(session, selection), [session, selection]);
  const canPlay = Object.values(sources).some((source) => source?.status === 'ready') || Object.values(live).some((item) => item.validated);

  const selectAndFocus = useCallback((next) => {
    setSelection(next);
    if (next) dock.focusPanel('inspector');
  }, [dock]);

  const seek = useCallback((at) => {
    engine?.seek(at);
    setPositionRevision((n) => n + 1);
  }, [engine]);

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

  const importAudio = async (file, { title, startSec }) => {
    const track = await createTrack({ title: title.slice(0, 200) }, { silent: true });
    const form = new FormData();
    form.append('track', file);
    await uploadTrackAudio(track.id, form, { silent: true });
    const next = await importTake({ trackId: track.id });
    const added = next.lanes.at(-1);
    if (startSec > 0 && added?.clips[0]) {
      edit((current) => mapClip(current, added.id, added.clips[0].id, (c) => moveClip(c, startSec)));
    }
    if (added) selectAndFocus({ laneId: added.id, clipId: null });
  };

  const addLane = (nextLane) => {
    edit((current) => ({ ...current, lanes: [...current.lanes, nextLane] }));
    selectAndFocus({ laneId: nextLane.id, clipId: null });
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
        <p>A PortOS Synth part written as code, played on the session clock at {session.bpm} BPM.</p>
        <button
          type="button"
          className={PRIMARY_BTN}
          disabled={busy || laneFull}
          onClick={() => add(async () => addLane(newLane('synth', 'Synth', { synthSource: synthStarter(session.bpm) })))}
        >
          <Plus className="h-4 w-4" /> Add Synth lane
        </button>
      </div>
    ),
  }, {
    id: 'supercollider',
    label: 'SuperCollider',
    render: ({ busy, add }) => (
      <div className="space-y-2 text-sm text-gray-300">
        <p>SuperCollider code rendered in the contained runtime at the session tempo.</p>
        <button
          type="button"
          className={PRIMARY_BTN}
          disabled={busy || laneFull}
          onClick={() => add(async () => addLane(newLane('supercollider', 'SuperCollider', { scSource: SUPERCOLLIDER_STARTER })))}
        >
          <Plus className="h-4 w-4" /> Add SuperCollider lane
        </button>
      </div>
    ),
  }, {
    id: 'ai',
    label: 'AI generator',
    render: ({ busy, add }) => (
      <div className="space-y-2 text-sm text-gray-300">
        <p>Generate audio with a local music model; every generation is kept as a swappable take.</p>
        <button
          type="button"
          className={PRIMARY_BTN}
          disabled={busy || laneFull}
          onClick={() => add(async () => addLane(newLane('ai', 'AI Gen')))}
        >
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

  const panels = [
    {
      id: 'transport',
      title: 'Transport',
      icon: Play,
      content: (
        <StudioDeck
          compact
          timeline={{ seconds: Math.max(1, seconds), lanes: [{ name: 'master' }] }}
          playing={transport.playing}
          paused={transport.paused}
          canPlay={canPlay}
          error={playError}
          controls={controls ?? undefined}
          engineInfo="Web Audio clock · sidechain on bounce"
        />
      ),
    },
    {
      id: 'intel',
      title: 'Audio Intel',
      icon: Sparkles,
      content: <DawIntelPanel flush />,
    },
    {
      id: 'arrangement',
      title: 'Arrangement',
      icon: AudioWaveform,
      badge: session.lanes.length,
      padless: true,
      content: (
        <div className="min-h-0 flex-1 overflow-auto">
          <DawIntelTimeline
            flush
            session={session}
            seconds={seconds}
            sources={sources}
            engine={engine}
            playing={transport.playing}
            positionRevision={positionRevision}
            pxPerSec={pxPerSec}
            snap={snap}
            selection={selection}
            onSelect={selectAndFocus}
            onEdit={edit}
            onSeek={seek}
          />
        </div>
      ),
    },
    {
      id: 'mixer',
      title: 'Mixer',
      icon: Sliders,
      badge: session.groups.length || null,
      content: <DawMixerDrawer flush session={session} onEdit={edit} controls={controls} playing={transport.playing} />,
    },
    {
      id: 'inspector',
      title: 'Inspector',
      icon: SlidersHorizontal,
      content: clip ? (
        <ClipInspector lane={lane} clip={clip} onSplit={splitSelected} onEdit={edit} onSelect={setSelection} />
      ) : lane ? (
        <LaneInspector
          session={session}
          lane={lane}
          live={live[lane.id]}
          studio={{ engine, playing: transport.playing, onSeek: seek }}
          onEdit={edit}
          onPlaceTake={placeTake(lane.id)}
        />
      ) : (
        <div className="flex h-full flex-col items-center justify-center gap-2 p-3 text-center text-xs text-port-text-muted">
          <AudioLines size={18} className="opacity-50" aria-hidden="true" />
          <p>Select a lane or clip on the arrangement to inspect EQ, sidechain, fades, or Synth code.</p>
        </div>
      ),
    },
  ];

  return (
    <div className="@container flex h-full min-h-0 flex-col">
      <UnsavedChangesConfirm
        guard={routeGuard}
        when={daw.save.status !== 'saving'}
        question="Leave with unsaved DAW edits? They will be saved as you leave."
        label={`Leave ${session.title} with unsaved edits`}
        confirmText="Leave"
        cancelText="Stay"
        onDiscard={routeGuard.proceed}
      />

      {/* Compact single-row DAW studio bar */}
      <header className="port-studio-bar flex shrink-0 flex-wrap items-end gap-x-2 gap-y-1 border-b border-port-border bg-port-card/70 px-2.5 py-1.5">
        <DawProjectLoader sessionId={session.id} />
        {session.trackId && <Link to={`/music/daw/library/${encodeURIComponent(session.trackId)}`} className="port-studio-btn self-center">Track details</Link>}
        <CommitText id={`${prefix}-title`} label="Project" value={session.title} maxLength={200} onCommit={(title) => setField({ title })} className="min-w-36 flex-1 max-w-xs" />
        <CommitNumber id={`${prefix}-bpm`} label="BPM" value={session.bpm} min={30} max={300} onCommit={(bpm) => setField({ bpm })} className="w-16" />
        <div className="flex items-end gap-0.5">
          <CommitNumber id={`${prefix}-beats`} label="Meter" integer value={session.timeSignature[0]} min={1} max={32}
            onCommit={(beats) => setField({ timeSignature: [beats, session.timeSignature[1]] })} className="w-12" />
          <span className="pb-1 text-xs text-port-text-muted">/</span>
          <div className="w-12">
            <label htmlFor={`${prefix}-unit`} className="sr-only">Beat unit</label>
            <select id={`${prefix}-unit`} className="w-full rounded border border-port-border bg-port-bg px-1 py-1 text-xs text-white" value={session.timeSignature[1]}
              onChange={(event) => setField({ timeSignature: [session.timeSignature[0], Number(event.target.value)] })}>
              {DENOMINATORS.map((unit) => <option key={unit} value={unit}>{unit}</option>)}
            </select>
          </div>
        </div>
        <CommitText id={`${prefix}-key`} label="Key" value={session.key ?? ''} maxLength={40} allowBlank onCommit={(key) => setField({ key: key || null })} className="w-16" />
        <CommitNumber id={`${prefix}-bars`} label="Bars" integer value={session.bars} min={1} max={2048} onCommit={(bars) => setField({ bars })} className="w-14" />
        <div className="w-24">
          <label htmlFor={`${prefix}-snap`} className="mb-0.5 block text-[10px] uppercase tracking-wider text-port-text-muted">Snap</label>
          <select id={`${prefix}-snap`} className="w-full rounded border border-port-border bg-port-bg px-1.5 py-1 text-xs text-white" value={snap} onChange={(event) => setSnap(event.target.value)}>
            {SNAP_MODES.map((mode) => <option key={mode.id} value={mode.id}>{mode.label}</option>)}
          </select>
        </div>
        <div className="w-24">
          <label htmlFor={`${prefix}-zoom`} className="mb-0.5 block text-[10px] uppercase tracking-wider text-port-text-muted">Zoom</label>
          <input id={`${prefix}-zoom`} type="range" min={4} max={200} step={1} value={pxPerSec} onChange={(event) => setPxPerSec(Number(event.target.value))} className="h-6 w-full" />
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-1 self-center">
          <button type="button" className={ICON_BTN} disabled={!daw.canUndo} onClick={daw.undo} aria-label="Undo" title="Undo (⌘Z)">
            <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button type="button" className={ICON_BTN} disabled={!daw.canRedo} onClick={daw.redo} aria-label="Redo" title="Redo (⇧⌘Z)">
            <Undo2 className="h-3.5 w-3.5 -scale-x-100" aria-hidden="true" />
          </button>
          <span role="status" className={`px-1 text-[11px] ${daw.save.status === 'error' ? 'text-port-error' : 'text-port-text-muted'}`} title={daw.save.error}>
            {daw.save.status === 'saving' && <Loader2 className="mr-1 inline h-3 w-3 animate-spin" />}
            {SAVE_LABELS[daw.save.status]}
          </span>
          {daw.save.status === 'error' && <button type="button" className="port-studio-btn" onClick={daw.retrySave}>Retry save</button>}
          <button type="button" className="port-studio-btn port-studio-btn-primary" disabled={session.lanes.length >= 32} onClick={() => setAdding(true)}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" /> Add lane
          </button>
          <button type="button" className="port-studio-btn" disabled={!session.lanes.length} onClick={() => setBouncing(true)}>
            <Disc3 className="h-3.5 w-3.5" aria-hidden="true" /> Bounce
          </button>
          <button type="button" className="port-studio-btn" onClick={() => setSunoOpen(true)}>Suno</button>
          <DockLayoutMenu
            presets={DAW_LAYOUT_PRESETS}
            activePresetId={dock.activePresetId}
            panels={DAW_PANEL_META}
            onApplyPreset={dock.applyPreset}
            onFocusPanel={dock.focusPanel}
            onResetLayout={dock.resetLayout}
            label="DAW workspace layout"
          />
        </div>
      </header>

      <div className="z-20 shrink-0 border-b border-port-border px-2.5 py-1.5">
        <DawTrackPicker />
      </div>

      <DawIntelScope target={intelTarget} session={session} edit={edit} importTake={importTake} sources={sources}>
        <DockWorkspace
          layout={dock.layout}
          onLayoutChange={dock.setLayout}
          panels={panels}
          ariaLabel="DAW workspace"
          className="flex-1 min-h-0"
        />
      </DawIntelScope>

      <DawAddLaneModal open={adding} onClose={() => setAdding(false)} onImportTake={importTake} engines={laneEngines} />
      {bouncing && (
        <DawBounceDialog open onClose={() => setBouncing(false)} session={session} live={live} flush={daw.flush}
          onSavedToTrack={(trackId) => edit((current) => (current.trackId === trackId ? current : { ...current, trackId }))} />
      )}
      <DawSunoDrawer open={sunoOpen} onClose={() => setSunoOpen(false)} session={session} live={live} flush={daw.flush} onEdit={edit} onImportTake={importTake} />
      <iframe {...compiler.frameProps} />
    </div>
  );
}
