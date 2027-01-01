/**
 * DawWorkspace — the full-screen dockable workstation for the Music DAW
 * (`/music/daw/:sessionId`).
 *
 * Compact single-row session bar (project switcher, title, tempo, meter, key,
 * bars, snap, zoom, undo/redo, save state, layout presets) over a full-viewport
 * DockWorkspace hosting Transport & Spectrum (`StudioDeck`), Audio Intel
 * (`DawIntelPanel`), Arrangement (`DawIntelTimeline` with multi-track PortOS
 * Synth expansion, or `DawProjectBrowser` when no project is open), Mixer
 * (`DawMixerDrawer`), Inspector (clip/lane controls + Synth Studio), Code
 * (`DawCodePanel` for PortOS Synth, Tone.js, SuperCollider, and Strudel), and
 * Track (`DawTrackDetailsPanel` replacing the retired standalone Tracks page).
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from '../../../lib/router/index.js';
import {
  Activity, AudioLines, AudioWaveform, Code2, Copy, FileText, Loader2, Play, Plus, Repeat, Scissors, Sliders, SlidersHorizontal, Sparkles, Trash2, Undo2, ZoomIn,
} from '../../icons';
import toast from '../../ui/Toast';
import useKeyCapture from '../../../hooks/useKeyCapture';
import useSwapFocus from '../../../hooks/useSwapFocus';
import { focusGroup, passPointerFocusProps } from '../../../lib/a11yKeyboard';
import { formatDateTime } from '../../../lib/formatters';
import { modKey } from '../../../lib/platform.js';
import useDockLayout from '../../../hooks/useDockLayout.js';
import LoadFailedState from '../../ui/LoadFailedState';
import UnsavedChangesConfirm from '../../ui/UnsavedChangesConfirm';
import DockWorkspace from '../../ui/dock/DockWorkspace.jsx';
import useUnsavedChangesGuard from '../../../hooks/useUnsavedChangesGuard';
import StudioDeck from '../studio/StudioDeck';
import { importDawTrack, trustImportedDawSource } from '../../../services/apiDaw.js';
import ImportedSourceTrustBanner from '../../ui/ImportedSourceTrustBanner.jsx';
import { mergeTrack } from '../../../services/apiTracks.js';
import { fetchTrackMidiBytes } from '../../../services/apiTrackMidi.js';
import { DAW_MAX_CLIPS_PER_LANE, DAW_MAX_SECONDS, DAW_SAMPLE_RATE, DAW_SYNTH_SOURCE_MAX } from '../../../../../server/lib/daw/dawLimits.js';
import { repointSessionTrack } from '../../../../../server/lib/daw/dawRepoint.js';
import { PRIMARY_BTN } from '../designerStyles';
import {
  SNAP_MODES, arrangementSeconds, duplicateClip, duplicateTimeRange, isCodeLane, laneCodeField, mapClip, mapLane, moveClip, setClipFades, setDawSend, setClipRate, splitClip, toggleClipLoop, trimClipEnd, trimClipStart,
} from './dawArrangement.js';
import { DAW_ARRANGE_LAYOUT, DAW_LAYOUT_PRESETS, DAW_PANEL_IDS, DAW_RESET_PANEL } from './dawDockLayout.js';
import { CommitNumber, CommitSlider, CommitText } from './DawFields';
import { LaneColorPicker } from './DawLaneHeader';
import { fitPxPerSec, MAX_PX_PER_SEC, MIN_PX_PER_SEC } from './DawTimeline';
import { newCodeLane, newLane, SUPERCOLLIDER_STARTER, strudelStarter, synthStarter, tonejsStarter } from './dawLaneStarters.js';
import { AiLanePanel } from './DawGeneratedLane';
import DawRecordUpload from './DawRecordUpload';
import DawBounceDialog from './DawBounceDialog';
import DawMixerDrawer from './DawMixerDrawer';
import { DawSendControls } from './DawSendControls';
import DawSunoDrawer from './DawSunoDrawer';
import DawVisualizer from './DawVisualizer';
import DawAddLaneModal from './DawAddLaneModal';
import DawIntelPanel from './DawIntelPanel';
import { DawIntelScope } from './DawIntelProvider';
import DawIntelTimeline from './DawIntelTimeline';
import { clipTimeMapper, intelTargetOf, midiSynthLanes } from './dawIntel.js';
import DawSynthBars from './DawSynthBars';
import DawSynthStudio from './DawSynthStudio';
import DawCodePanel from './DawCodePanel';
import DawTrackDetailsPanel from './DawTrackDetailsPanel';
import DawProjectBrowser from './DawProjectBrowser';
import { DawShortcutsPopover, DawToolsMenu, ProjectTitleControl } from './DawStudioMenus';
import useDawEngine from './useDawEngine';
import useDawSession from './useDawSession';
import { dawSessionPath } from './useDawSessionList.js';
import useDawSynthCompiler from './useDawSynthCompiler';

const MIN_CLIP_SEC = 0.01;
const DENOMINATORS = [1, 2, 4, 8, 16, 32];
const SAVE_LABELS = { saved: 'Saved', dirty: 'Unsaved changes', saving: 'Saving…', error: 'Save failed', conflict: 'Conflict' };
const DAW_PANEL_META = [
  { id: 'transport', title: 'Transport', icon: Play },
  { id: 'intel', title: 'Audio Intel', icon: Sparkles },
  { id: 'arrangement', title: 'Arrangement', icon: AudioWaveform },
  { id: 'mixer', title: 'Mixer', icon: Sliders },
  { id: 'inspector', title: 'Inspector', icon: SlidersHorizontal },
  { id: 'code', title: 'Code', icon: Code2 },
  { id: 'track', title: 'Track', icon: FileText },
];

function ClipInspector({ ref, lane, clip, sourceSeconds, onSplit, onDuplicate, onEdit, onSelect }) {
  const change = (next) => onEdit((session) => mapClip(session, lane.id, clip.id, () => next));
  const prefix = `daw-clip-${clip.id}`;
  // A one-shot ends with its source, as when its right edge is dragged.
  const remaining = DAW_MAX_SECONDS - clip.startSec;
  const passLength = (Math.max(clip.outSec, sourceSeconds ?? 0) - clip.inSec) / clip.playbackRate;
  const longest = Math.max(1 / DAW_SAMPLE_RATE, Math.min(remaining, clip.loop ? remaining : passLength));
  return (
    <section ref={ref} aria-label="Clip inspector" className="@container space-y-2.5">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-port-border/60 pb-2">
        <h2 className="mr-auto truncate text-xs font-semibold uppercase tracking-wider text-port-text-muted">
          Clip · {lane.name}
        </h2>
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
          onClick={onDuplicate}
        >
          <Copy className="h-3 w-3" aria-hidden="true" /> Duplicate (D)
        </button>
        <button
          type="button"
          className="port-studio-btn"
          onClick={(event) => {
            focusGroup(event.currentTarget.closest('[role="tabpanel"]'));
            onEdit((session) => mapLane(session, lane.id, (current) => ({ clips: current.clips.filter((c) => c.id !== clip.id) })));
            onSelect({ laneId: lane.id, clipId: null, synthTrack: null });
          }}
        >
          <Trash2 className="h-3 w-3" aria-hidden="true" /> Delete
        </button>
      </div>
      <div className="grid grid-cols-2 gap-2 @md:grid-cols-3">
        <CommitText id={`${prefix}-label`} label="Label" value={clip.label} maxLength={200} onCommit={(label) => change({ ...clip, label })} className="col-span-2" />
        <CommitNumber id={`${prefix}-start`} label="Start (s)" value={clip.startSec} min={0} max={Math.max(0, DAW_MAX_SECONDS - clip.durationSec)} onCommit={(startSec) => change({ ...clip, startSec })} />
        <CommitNumber id={`${prefix}-length`} label="Length (s)" value={clip.durationSec} min={Math.min(MIN_CLIP_SEC, longest)} max={longest}
          onCommit={(length) => change(trimClipEnd(clip, clip.startSec + length, sourceSeconds))} />
        {!clip.loop && (
          <CommitNumber id={`${prefix}-trim`} label="Trim start (s)" value={clip.inSec} min={Math.max(0, clip.inSec - clip.startSec * clip.playbackRate)} max={Math.max(clip.inSec, clip.outSec - MIN_CLIP_SEC)}
            onCommit={(inSec) => change(trimClipStart(clip, clip.startSec + (inSec - clip.inSec) / clip.playbackRate))} />
        )}
        <CommitNumber id={`${prefix}-gain`} label="Gain (dB)" value={clip.gainDb} min={-60} max={12} onCommit={(gainDb) => change({ ...clip, gainDb })} />
        <CommitNumber id={`${prefix}-rate`} label="Rate" value={clip.playbackRate} min={0.25} max={4} step={0.01} onCommit={(rate) => change(setClipRate(clip, rate))} />
        <CommitNumber id={`${prefix}-fade-in`} label="Fade in (s)" value={clip.fadeInSec} min={0} onCommit={(fadeInSec) => change(setClipFades(clip, { fadeInSec }))} />
        <CommitNumber id={`${prefix}-fade-out`} label="Fade out (s)" value={clip.fadeOutSec} min={0} onCommit={(fadeOutSec) => change(setClipFades(clip, { fadeOutSec }))} />
      </div>
    </section>
  );
}

function LaneInspector({ ref, session, lane, synthTrack, live, studio, onEdit, onPlaceTake, onOpenCode, onOpenTrack }) {
  const { lanes, groups, returns } = session;
  const group = groups.find(({ id }) => id === lane.groupId);
  const change = (fields) => onEdit((current) => mapLane(current, lane.id, () => fields));
  const score = live?.validated?.engineScore;
  const track = synthTrack && score?.tracks.find(({ name }) => name === synthTrack);
  const band = (key, label) => (
    <CommitSlider
      label={`${lane.name} ${label}`}
      value={lane.eq[key]}
      defaultValue={0}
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
    <section ref={ref} aria-label="Lane inspector" className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-port-border/60 pb-1">
        <h2 className="truncate text-xs font-semibold uppercase tracking-wider text-port-text-muted">
          Lane · {lane.name}{synthTrack ? ` / ${synthTrack}` : ''}
        </h2>
        {isCodeLane(lane) && (
          <button type="button" className="port-studio-btn text-[11px]" onClick={onOpenCode}>
            <Code2 className="h-3 w-3" aria-hidden="true" /> Open Code
          </button>
        )}
      </div>
      {track?.windows?.length > 0 && (
        <DawSynthBars key={`bars-${lane.id}-${synthTrack}`} lane={lane} track={track} bars={Math.max(1, Math.round(score.bars || 1))} onChange={(synthSource) => change({ synthSource })} />
      )}
      <CommitText id={`daw-lane-${lane.id}-name`} label="Name" value={lane.name} maxLength={200} onCommit={(name) => change({ name })} />
      <div>
        <span className="mb-0.5 block text-[10px] uppercase tracking-wider text-port-text-muted">Color</span>
        <LaneColorPicker laneName={lane.name} value={lane.color} onChange={(color) => change({ color })} />
      </div>
      <div className="space-y-1">
        {band('lowDb', 'Low')}
        {band('midDb', 'Mid')}
        {band('highDb', 'High')}
      </div>
      <DawSendControls owner={lane} returns={returns}
        onSend={(id, gain) => onEdit((current) => mapLane(current, lane.id, (item) => setDawSend(item, id, gain)))} />
      {group && (
        <DawSendControls owner={group} returns={returns}
          onSend={(id, gain) => onEdit((current) => ({
            ...current,
            groups: current.groups.map((item) => item.id === group.id ? { ...item, ...setDawSend(item, id, gain) } : item),
          }))} />
      )}
      <div className="space-y-1.5">
        <div>
          <label htmlFor={`daw-lane-${lane.id}-duck`} className="mb-0.5 block text-[10px] uppercase tracking-wider text-port-text-muted">
            Duck under (sidechain)
          </label>
          <select
            id={`daw-lane-${lane.id}-duck`}
            className="w-full rounded border border-port-border bg-port-bg px-2 py-1 text-xs text-port-text"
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
            defaultValue={0}
            min={0}
            max={1}
            step={0.05}
            format={(amount) => `${Math.round(amount * 100)}%`}
            onCommit={(duckAmount) => change({ duckAmount })}
          />
        )}
      </div>
      {lane.kind === 'synth' && !session.importedCodeInert && (
        <DawSynthStudio
          key={`${lane.id}-${synthTrack || ''}`}
          lane={lane}
          live={live}
          focusTrack={synthTrack}
          loopRange={session.loopRange}
          maxLength={DAW_SYNTH_SOURCE_MAX}
          onChange={(synthSource) => change({ synthSource })}
          {...studio}
        />
      )}
      {lane.kind === 'ai' && <AiLanePanel key={lane.id} session={session} lane={lane} onPlaceTake={onPlaceTake} onOpenTrack={onOpenTrack} />}
    </section>
  );
}

export default function DawWorkspace({ sessionId, initialPanel = null, pendingTake = null, onPendingTakeDone }) {
  const navigate = useNavigate();
  const daw = useDawSession(sessionId);
  const { session, edit } = daw;
  const routeGuard = useUnsavedChangesGuard(Boolean(session) && daw.save.status !== 'saved');
  const compiler = useDawSynthCompiler();
  const { engine, controls, transport, sources, live, error: playError } = useDawEngine(session, {
    compileSynth: session && !session.importedCodeInert ? compiler.compile : null,
  });
  const [selection, setSelection] = useState(null); // { laneId, clipId, synthTrack }
  const [snap, setSnap] = useState('beat');
  const [pxPerSec, setPxPerSec] = useState(40);
  const [follow, setFollow] = useState(false);
  const [automationMode, setAutomationMode] = useState(false);
  const timelineRef = useRef(null);
  const [adding, setAdding] = useState(false);
  const [bouncing, setBouncing] = useState(false);
  const [sunoOpen, setSunoOpen] = useState(false);
  const [visualizing, setVisualizing] = useState(false);
  const [browserOpen, setBrowserOpen] = useState(false);
  const [trackOverrideId, setTrackOverrideId] = useState(null);
  const [positionRevision, setPositionRevision] = useState(0);
  const [timeSelection, setTimeSelection] = useState(null);
  const [auditionLoop, setAuditionLoop] = useState(null);
  const autoFocusedRef = useRef(null);

  const dock = useDockLayout({
    workspaceId: 'music-daw',
    version: 2,
    defaultLayout: DAW_ARRANGE_LAYOUT,
    presets: DAW_LAYOUT_PRESETS,
    panelIds: DAW_PANEL_IDS,
  });

  // A preset or reset also opens its panel: a narrow window shows one panel, so the layout alone would look unchanged.
  // Not taking focus keeps the menu's own focus return, so the wide layout behaves as before.
  const applyPreset = useCallback((presetId) => {
    dock.applyPreset(presetId);
    dock.showPanel(DAW_LAYOUT_PRESETS.find((preset) => preset.id === presetId)?.mainPanel ?? DAW_RESET_PANEL);
  }, [dock]);
  const resetLayout = useCallback(() => {
    dock.resetLayout();
    dock.showPanel(DAW_RESET_PANEL);
  }, [dock]);

  // Focus the requested panel (or Code for coded sessions) once per loaded session.
  useEffect(() => {
    if (!session) return;
    const key = `${session.id}:${initialPanel || ''}`;
    if (autoFocusedRef.current === key) return;
    autoFocusedRef.current = key;
    setTrackOverrideId(null);
    if (initialPanel && DAW_PANEL_IDS.includes(initialPanel)) {
      dock.focusPanel(initialPanel);
    } else if (session.lanes.some(isCodeLane)) {
      dock.focusPanel('code');
    }
  }, [session?.id, initialPanel]);

  const synthSeconds = useMemo(() => Object.fromEntries((session?.lanes ?? [])
    .map((lane) => [lane.id, live[lane.id]?.validated?.engineScore.seconds])
    .filter(([, seconds]) => seconds > 0)), [session, live]);
  const seconds = session ? arrangementSeconds(session, synthSeconds) : 0;
  const handlePxPerSecChange = useCallback((next) => {
    setFollow(false);
    setPxPerSec(next);
  }, []);
  const fitTimeline = useCallback(() => {
    const el = timelineRef.current;
    if (!el || !(seconds > 0)) return;
    setFollow(false);
    setPxPerSec(fitPxPerSec(el, seconds));
    el.scrollLeft = 0;
  }, [seconds]);
  const lane = session?.lanes.find((candidate) => candidate.id === selection?.laneId) ?? null;
  const clip = lane?.clips.find((candidate) => candidate.id === selection?.clipId) ?? null;
  const saveRef = useSwapFocus(daw.save.status === 'error'); // "Retry save" goes away once it is pressed.
  // An undo can remove the clip or lane shown in the inspector: what it shows next takes the keyboard.
  const inspectorRef = useSwapFocus(clip?.id ?? lane?.id);
  const intelTarget = useMemo(() => intelTargetOf(session, selection), [session, selection]);
  const activeTrackId = trackOverrideId || clip?.sourceTrackId || session?.trackId || null;
  const canPlay = Boolean(session) && (Object.values(sources).some((source) => source?.status === 'ready') || Object.values(live).some((item) => item.validated));

  const openSession = useCallback((id, options = {}) => {
    navigate(dawSessionPath(id), options.focusPanel ? { state: { focusPanel: options.focusPanel, pendingTake: options.pendingTake } } : undefined);
  }, [navigate]);
  const [addingPendingTake, setAddingPendingTake] = useState(false);

  const openTrackPanel = useCallback((trackId, takeFocus = false) => {
    if (trackId) setTrackOverrideId(trackId);
    dock.showPanel('track', takeFocus);
  }, [dock]);

  const openCodeForLane = useCallback((laneId, synthTrack = null) => {
    setSelection({ laneId, clipId: null, synthTrack });
    dock.showPanel('code');
  }, [dock]);

  const selectAndFocus = useCallback((next) => {
    setSelection(next);
    setTimeSelection(null);
    if (!next) return;
    // Selecting a clip inspects its trim/fades; selecting a Synth track keeps Code visible if already viewing it.
    if (next.clipId) dock.focusPanel('inspector');
    else if (!next.synthTrack) dock.focusPanel('inspector');
  }, [dock]);

  const seek = useCallback((at) => {
    engine?.seek(at);
    setPositionRevision((n) => n + 1);
  }, [engine]);
  // The transport seeks through here too, so the timeline's playhead follows its keys while the song is stopped.
  const deckControls = useMemo(() => controls && {
    ...controls, seek,
    start: () => {
      if (!timeSelection || auditionLoop) return controls.start();
      controls.seek(timeSelection.startSec);
      return controls.resume();
    },
  }, [controls, seek, timeSelection, auditionLoop]);

  const selectTimeRange = (range) => {
    setTimeSelection(range);
    setSelection(null);
    if (!engine?.isPlaying()) seek(range.startSec);
  };

  const duplicateSelection = () => {
    if (!timeSelection) return;
    const result = duplicateTimeRange(session, timeSelection);
    if (result.error) {
      toast.error(result.error);
      return;
    }
    edit((current) => current === session ? result.session : duplicateTimeRange(current, timeSelection).session);
    selectTimeRange(result.range);
  };

  const changeAuditionLoop = (range) => {
    engine?.setAuditionLoop(range);
    setAuditionLoop(range);
    setPositionRevision((n) => n + 1);
  };
  const toggleAudition = () => changeAuditionLoop(auditionLoop ? null : timeSelection);
  const clearRange = () => {
    setTimeSelection(null);
    changeAuditionLoop(null);
  };
  const commitAuditionLoop = () => {
    const activeRange = timeSelection ?? auditionLoop;
    if (!activeRange) return;
    edit((current) => ({ ...current, loopRange: { startSec: activeRange.startSec, endSec: activeRange.endSec } }));
    changeAuditionLoop(null);
  };

  const splitAtPlayhead = (target) => {
    if (target.lane.clips.length >= DAW_MAX_CLIPS_PER_LANE) {
      toast.error('Splitting would exceed the clip limit on this lane.');
      return;
    }
    const parts = splitClip(target.clip, engine?.position() ?? 0);
    if (parts) edit((current) => mapLane(current, target.lane.id, (l) => ({ clips: l.clips.flatMap((c) => (c.id === target.clip.id ? parts : [c])) })));
  };

  const duplicate = (target) => {
    if (target.lane.clips.length >= DAW_MAX_CLIPS_PER_LANE) {
      toast.error('Duplicating would exceed the clip limit on this lane.');
      return null;
    }
    const copy = duplicateClip(target.clip);
    if (!copy) {
      toast.error('The duplicate would exceed the DAW time limit.');
      return null;
    }
    edit((current) => mapLane(current, target.lane.id, (l) => ({ clips: [...l.clips, copy] })));
    setSelection({ laneId: target.lane.id, clipId: copy.id, synthTrack: null });
    return copy;
  };

  // The clip keys act on the clip that has keyboard focus. The mouse leaves no focus on a clip, so there it is the selected one.
  const focusedClip = () => {
    const id = document.activeElement?.closest('[data-clip-id]')?.dataset.clipId;
    const owner = id && session.lanes.find((candidate) => candidate.clips.some((c) => c.id === id));
    return owner ? { lane: owner, clip: owner.clips.find((c) => c.id === id) } : null;
  };
  const [copyToFocus, setCopyToFocus] = useState(null);
  useLayoutEffect(() => {
    if (copyToFocus) document.querySelector(`[data-clip-id="${copyToFocus}"] > button`)?.focus();
  }, [copyToFocus]);

  const importTake = async (take) => {
    if (!sessionId) return null;
    await daw.flush();
    const next = await importDawTrack(sessionId, take, { silent: true });
    daw.replace(next);
    return next;
  };

  const addPendingTake = async () => {
    setAddingPendingTake(true);
    try {
      const next = await importTake({ trackId: pendingTake.trackId, renderId: pendingTake.renderId });
      const added = next?.lanes?.at(-1);
      if (added) selectAndFocus({ laneId: added.id, clipId: null, synthTrack: null });
      onPendingTakeDone?.();
    } catch (err) {
      toast.error(err?.message || 'Could not add the take');
    } finally {
      setAddingPendingTake(false);
    }
  };

  // Saved first so adopting the trusted session drops no edit. Adopting it starts no playback or render.
  const trustSource = async () => {
    await daw.flush();
    daw.replace(await trustImportedDawSource(sessionId, { silent: true }));
  };

  // Pending edits are saved first so the server repoints what this studio holds,
  // then the same repoint is applied to every undo step, so neither autosave nor
  // undo sends the removed track's id back.
  const mergeInto = async (fromId, intoId) => {
    await daw.flush();
    const result = await mergeTrack(fromId, intoId, { silent: true });
    const synced = await daw.syncFromServer({
      rewrite: (current) => {
        const patch = repointSessionTrack(current, fromId, intoId, result.renderIds);
        return patch ? { ...current, ...patch } : current;
      },
    });
    if (synced) setTrackOverrideId(intoId);
    return result;
  };

  const importAudio = (audio, makeFile, { title, startSec }) => audio.run(title, makeFile, async (trackId) => {
    const next = await importTake({ trackId });
    const added = next?.lanes?.at(-1);
    if (startSec > 0 && added?.clips[0]) {
      edit((current) => mapClip(current, added.id, added.clips[0].id, (c) => moveClip(c, startSec)));
    }
    if (added) selectAndFocus({ laneId: added.id, clipId: null, synthTrack: null });
  });

  const addLane = (nextLane, { focusPanel = 'inspector' } = {}) => {
    edit((current) => ({ ...current, lanes: [...current.lanes, nextLane] }));
    setSelection({ laneId: nextLane.id, clipId: null, synthTrack: null });
    dock.focusPanel(focusPanel);
  };

  const handleAddCodeLane = (language) => {
    if (session.lanes.length >= 32) {
      toast.error('A project holds up to 32 lanes.');
      return;
    }
    addLane(newCodeLane(language, session.bpm), { focusPanel: 'code' });
  };

  const handleStartDemo = (demo) => {
    const demoLane = newLane('synth', demo.title, { synthSource: demo.song });
    if (session.lanes.length >= 32) {
      toast.error('A project holds up to 32 lanes.');
      return;
    }
    addLane(demoLane, { focusPanel: 'code' });
  };

  const handleLoadCodeTake = ({ language, code, title }) => {
    if (!code?.trim()) return;
    const kind = ['synth', 'supercollider', 'tonejs', 'strudel'].includes(language) ? language : 'synth';
    const field = laneCodeField(kind);
    const existing = session.lanes.find((item) => item.kind === kind);
    if (existing) {
      edit((current) => mapLane(current, existing.id, () => ({ [field]: code, ...(kind === 'synth' && { synthMix: undefined }) })));
      openCodeForLane(existing.id);
    } else if (session.lanes.length < 32) {
      addLane(newLane(kind, (title || kind).slice(0, 200), { [field]: code }), { focusPanel: 'code' });
    } else {
      toast.error('A project holds up to 32 lanes.');
    }
  };

  const handleOpenMidiInDaw = async ({ title, midi }) => {
    if (!midi) return;
    try {
      const { lanes, dropped } = midiSynthLanes(await fetchTrackMidiBytes(midi), {
        title: title || session?.title || 'MIDI',
        bpm: midi.bpm || session?.bpm || 120,
        mapper: clipTimeMapper(null),
      });
      if (!lanes.length) throw new Error('The MIDI transcription has no notes that fit a Synth lane.');
      if (session.lanes.length + lanes.length > 32) {
        toast.error('Remove lanes to make room for the MIDI tracks.');
        return;
      }
      edit((current) => ({ ...current, lanes: [...current.lanes, ...lanes] }));
      openCodeForLane(lanes[0].id);
      const lost = dropped.notes || dropped.lanes ? ` ${dropped.notes} notes outside limits were omitted.` : '';
      toast.success(`Added ${lanes.length} editable Synth lane${lanes.length === 1 ? '' : 's'}.${lost}`);
    } catch (err) {
      toast.error(err?.message || 'Could not import MIDI into the DAW');
    }
  };

  const laneFull = (session?.lanes.length ?? 0) >= 32;
  const laneEngines = [{
    id: 'record',
    label: 'Record or upload',
    render: ({ busy, add, onHold }) => (
      <DawRecordUpload busy={busy} full={laneFull} add={add} onHold={onHold} decode={(bytes) => engine.decode(bytes)} playhead={() => engine?.position() ?? 0} onAudio={importAudio} />
    ),
  }, {
    id: 'synth',
    label: 'PortOS Synth',
    render: ({ busy, add }) => (
      <div className="space-y-2 text-sm text-port-text">
        <p>A PortOS Synth song written as code, expanded into all its tracks on the session clock at {session?.bpm ?? 120} BPM.</p>
        <button
          type="button"
          className={PRIMARY_BTN}
          disabled={busy || laneFull}
          onClick={() => add(async () => addLane(newLane('synth', 'Synth', { synthSource: synthStarter(session?.bpm ?? 120) }), { focusPanel: 'code' }))}
        >
          <Plus className="h-4 w-4" /> Add Synth lane
        </button>
      </div>
    ),
  }, {
    id: 'tonejs',
    label: 'Tone.js',
    render: ({ busy, add }) => (
      <div className="space-y-2 text-sm text-port-text">
        <p>Tone.js Web Audio code edited, auditioned, and recorded to the timeline inside the DAW Code panel.</p>
        <button
          type="button"
          className={PRIMARY_BTN}
          disabled={busy || laneFull}
          onClick={() => add(async () => addLane(newLane('tonejs', 'Tone.js', { codeSource: tonejsStarter(session?.bpm ?? 120) }), { focusPanel: 'code' }))}
        >
          <Plus className="h-4 w-4" /> Add Tone.js lane
        </button>
      </div>
    ),
  }, {
    id: 'supercollider',
    label: 'SuperCollider',
    render: ({ busy, add }) => (
      <div className="space-y-2 text-sm text-port-text">
        <p>SuperCollider code rendered in the contained runtime at the session tempo.</p>
        <button
          type="button"
          className={PRIMARY_BTN}
          disabled={busy || laneFull}
          onClick={() => add(async () => addLane(newLane('supercollider', 'SuperCollider', { scSource: SUPERCOLLIDER_STARTER }), { focusPanel: 'code' }))}
        >
          <Plus className="h-4 w-4" /> Add SuperCollider lane
        </button>
      </div>
    ),
  }, {
    id: 'strudel',
    label: 'Strudel',
    render: ({ busy, add }) => (
      <div className="space-y-2 text-sm text-port-text">
        <p>Strudel live-coding patterns edited, auditioned, and recorded to the timeline inside the DAW Code panel.</p>
        <button
          type="button"
          className={PRIMARY_BTN}
          disabled={busy || laneFull}
          onClick={() => add(async () => addLane(newLane('strudel', 'Strudel', { codeSource: strudelStarter(session?.bpm ?? 120) }), { focusPanel: 'code' }))}
        >
          <Plus className="h-4 w-4" /> Add Strudel lane
        </button>
      </div>
    ),
  }, {
    id: 'ai',
    label: 'AI generator',
    render: ({ busy, add }) => (
      <div className="space-y-2 text-sm text-port-text">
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

  const placeTakeOnLane = (laneId, take) => importTake({ ...take, laneId });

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
      if (mod && !event.altKey && !event.shiftKey && key === 'd' && timeSelection) {
        if (!event.repeat) duplicateSelection();
        return true;
      }
      if (mod && !event.altKey && !event.shiftKey && key === 'l' && (timeSelection || auditionLoop)) {
        if (!event.repeat) toggleAudition();
        return true;
      }
      if (key === 'escape' && (timeSelection || auditionLoop)) {
        setTimeSelection(null);
        changeAuditionLoop(null);
        return true;
      }
      if (mod || event.altKey) return false;
      if (key === 'a') {
        setAutomationMode((on) => !on);
        return true;
      }
      const focused = focusedClip();
      const target = focused ?? (clip && { lane, clip });
      if (!target) return false;
      if (key === 's') {
        splitAtPlayhead(target);
        return true;
      }
      if (key === 'd') {
        const copy = duplicate(target);
        if (focused && copy) setCopyToFocus(copy.id);
        return true;
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        if (focused) focusGroup(document.activeElement.closest('[data-daw-lane]'));
        edit((current) => mapLane(current, target.lane.id, (l) => ({ clips: l.clips.filter((c) => c.id !== target.clip.id) })));
        setSelection({ laneId: target.lane.id, clipId: null, synthTrack: null });
        return true;
      }
      return false;
    },
  });

  if (daw.load.status === 'missing') {
    return (
      <div className="p-6 text-sm text-port-text">
        This DAW project no longer exists.{' '}
        <button type="button" className="text-port-accent hover:underline" onClick={() => navigate('/music/daw')}>
          Back to DAW
        </button>
      </div>
    );
  }
  if (daw.load.status === 'error') {
    return <LoadFailedState title="Could not load the DAW project" hint={daw.load.error} onRetry={daw.reload} />;
  }
  if (!session) return <p role="status" className="p-6 text-sm text-port-text-muted">Loading project…</p>;

  const setField = (fields) => edit((current) => ({ ...current, ...fields }));
  const prefix = `daw-${session.id}`;
  const codeLaneCount = session.lanes.filter(isCodeLane).length;

  // Order sets the mobile single-column tab sequence (desktop positions come from DAW_ARRANGE_LAYOUT).
  const panels = [
    {
      id: 'arrangement',
      title: 'Arrangement',
      icon: AudioWaveform,
      badge: session.lanes.length,
      padless: true,
      content: (
        <div className="min-h-0 flex-1 overflow-auto [--port-sticky-top-offset:3rem]">
          <DawIntelTimeline
            flush
            session={session}
            seconds={seconds}
            sources={sources}
            live={live}
            engine={engine}
            playing={transport.playing}
            positionRevision={positionRevision}
            pxPerSec={pxPerSec}
            snap={snap}
            selection={selection}
            timeSelection={timeSelection}
            onTimeSelection={selectTimeRange}
            auditionLoop={auditionLoop}
            onDuplicateSelection={duplicateSelection}
            onToggleAudition={toggleAudition}
            onCommitAuditionLoop={commitAuditionLoop}
            onClearRange={clearRange}
            follow={follow}
            onFollowChange={setFollow}
            onPxPerSecChange={handlePxPerSecChange}
            scrollContainerRef={timelineRef}
            onSelect={selectAndFocus}
            onOpenCode={openCodeForLane}
            onEdit={edit}
            onSeek={seek}
            automationMode={automationMode}
          />
        </div>
      ),
    },
    {
      id: 'code',
      title: 'Code',
      icon: Code2,
      badge: codeLaneCount || null,
      content: (
        <DawCodePanel
          session={session}
          selectedLane={lane}
          focusTrack={selection?.synthTrack ?? null}
          live={live}
          engine={engine}
          playing={transport.playing}
          onEdit={edit}
          onPlaceTake={placeTakeOnLane}
          onSelectLane={(laneId, synthTrack = null) => setSelection({ laneId, clipId: null, synthTrack })}
          onAddCodeLane={handleAddCodeLane}
          onStartDemo={handleStartDemo}
          onOpenTrack={openTrackPanel}
        />
      ),
    },
    {
      id: 'track',
      title: 'Track',
      icon: FileText,
      content: (
        <DawTrackDetailsPanel
          trackId={activeTrackId}
          sessionTitle={session?.title || ''}
          onLinkTrack={(newTrackId) => {
            setTrackOverrideId(newTrackId);
            if (session) edit((current) => ({ ...current, trackId: newTrackId }));
          }}
          onDeletedTrack={(deletedId) => {
            if (trackOverrideId === deletedId) setTrackOverrideId(null);
            if (session?.trackId === deletedId) edit((current) => ({ ...current, trackId: null }));
          }}
          onImportTake={session ? importTake : null}
          onMergeTrack={mergeInto}
          onLoadCodeTake={session ? handleLoadCodeTake : null}
          onOpenMidiInDaw={handleOpenMidiInDaw}
        />
      ),
    },
    {
      id: 'inspector',
      title: 'Inspector',
      icon: SlidersHorizontal,
      content: clip ? (
        <ClipInspector ref={inspectorRef} lane={lane} clip={clip} sourceSeconds={sources[clip.audioFilename]?.seconds ?? null} onSplit={() => splitAtPlayhead({ lane, clip })} onDuplicate={() => duplicate({ lane, clip })} onEdit={edit} onSelect={setSelection} />
      ) : lane ? (
        <LaneInspector
          ref={inspectorRef}
          session={session}
          lane={lane}
          synthTrack={selection?.synthTrack ?? null}
          live={live[lane.id]}
          studio={{ engine, playing: transport.playing, onSeek: seek }}
          onEdit={edit}
          onPlaceTake={(take) => placeTakeOnLane(lane.id, take)}
          onOpenCode={() => openCodeForLane(lane.id, selection?.synthTrack ?? null)}
          onOpenTrack={openTrackPanel}
        />
      ) : (
        <div ref={inspectorRef} role="group" aria-label="Empty inspector" className="flex h-full flex-col items-center justify-center gap-2 p-3 text-center text-xs text-port-text-muted">
          <AudioLines size={18} className="opacity-50" aria-hidden="true" />
          <p>Select a lane, Synth track, or clip on the arrangement to inspect EQ, sidechain, fades, or Synth Studio.</p>
        </div>
      ),
    },
    {
      id: 'transport',
      title: 'Transport',
      icon: Play,
      content: (
        <StudioDeck
          compact
          hideLanes
          timeline={{ seconds: Math.max(1, seconds), bpm: session.bpm, bars: session.bars, lanes: [] }}
          playing={transport.playing}
          paused={transport.paused}
          canPlay={canPlay}
          error={playError}
          controls={deckControls ?? undefined}
          positionRevision={positionRevision}
          engineInfo="Web Audio clock · sidechain on bounce"
        />
      ),
    },
    {
      id: 'mixer',
      title: 'Mixer',
      icon: Sliders,
      badge: (session.groups.length + (session.returns?.length ?? 0)) || null,
      content: <DawMixerDrawer flush session={session} onEdit={edit} controls={controls} playing={transport.playing} />,
    },
    {
      id: 'intel',
      title: 'Audio Intel',
      icon: Sparkles,
      content: <DawIntelPanel flush />,
    },
  ];

  const workspace = (
    <DockWorkspace
      layout={dock.layout}
      onLayoutChange={dock.setLayout}
      panelRequest={dock.panelRequest}
      panels={panels}
      ariaLabel="DAW workspace"
      // In a short window (200% zoom) the panels keep this height and the studio bar scrolls away above them.
      className="flex-[1_0_min(100%,24rem)]"
    />
  );

  return (
    <div className="@container flex h-full min-h-0 flex-col overflow-y-auto" {...passPointerFocusProps}>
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
      <header className="port-studio-bar relative flex h-11 shrink-0 flex-nowrap items-center justify-between gap-1 overflow-x-auto border-b border-port-border bg-port-card/70 px-1.5 whitespace-nowrap pointer-coarse:h-auto pointer-coarse:min-h-13 pointer-coarse:py-1">
        {/* Left: unified inline-editable project title + browser trigger */}
        <div className="flex shrink-0 items-center">
          <ProjectTitleControl
            id={`${prefix}-title`}
            title={session.title}
            onCommit={(title) => setField({ title })}
            onOpenBrowser={() => setBrowserOpen(true)}
          />
        </div>

        {/* Center: inline transport, grid, zoom, and view toggles */}
        <div className="flex shrink-0 items-center gap-0.5">
          <CommitNumber inline id={`${prefix}-bpm`} label="BPM" value={session.bpm} min={30} max={300} onCommit={(bpm) => setField({ bpm })} className="w-[3.55rem] px-1" />
          <div className="inline-flex h-7 items-center gap-0.5 rounded border border-port-border bg-port-bg px-1 focus-within:border-port-accent">
            <CommitNumber inline id={`${prefix}-beats`} label="Meter" integer value={session.timeSignature[0]} min={1} max={32}
              onCommit={(beats) => setField({ timeSignature: [beats, session.timeSignature[1]] })} className="h-auto border-0 bg-transparent px-0" inputClassName="w-4 flex-none text-center" />
            <span className="text-[11px] text-port-text-muted" aria-hidden="true">/</span>
            <label htmlFor={`${prefix}-unit`} className="sr-only">Beat unit</label>
            <select id={`${prefix}-unit`} className="w-7 bg-transparent pl-0.5! pr-3.5! font-mono text-[11px] text-port-text focus:outline-hidden" value={session.timeSignature[1]}
              onChange={(event) => setField({ timeSignature: [session.timeSignature[0], Number(event.target.value)] })}>
              {DENOMINATORS.map((unit) => <option key={unit} value={unit}>{unit}</option>)}
            </select>
          </div>
          <CommitText inline id={`${prefix}-key`} label="Key" value={session.key ?? ''} maxLength={40} allowBlank onCommit={(key) => setField({ key: key || null })} className="w-[3.35rem] px-1" />
          <CommitNumber inline id={`${prefix}-bars`} label="Bars" integer value={session.bars} min={1} max={2048} onCommit={(bars) => setField({ bars })} className="w-[3.35rem] px-1" />
          <div className="inline-flex h-7 items-center gap-0.5 rounded border border-port-border bg-port-bg px-1 focus-within:border-port-accent">
            <label htmlFor={`${prefix}-snap`} className="shrink-0 text-[9px] font-medium uppercase tracking-wider text-port-text-muted">Snap</label>
            <select id={`${prefix}-snap`} className="w-[3.5rem] bg-transparent pl-0.5! pr-3.5! text-[11px] text-port-text focus:outline-hidden" value={snap} onChange={(event) => setSnap(event.target.value)}>
              {SNAP_MODES.map((mode) => <option key={mode.id} value={mode.id}>{mode.label}</option>)}
            </select>
          </div>
          <div className="inline-flex h-7 items-center gap-0.5 rounded border border-port-border bg-port-bg px-1">
            <label htmlFor={`${prefix}-zoom`} className="sr-only">Zoom</label>
            <ZoomIn className="h-3 w-3 shrink-0 text-port-text-muted" aria-hidden="true" />
            <input id={`${prefix}-zoom`} type="range" min={MIN_PX_PER_SEC} max={MAX_PX_PER_SEC} step={1} value={pxPerSec} onChange={(event) => handlePxPerSecChange(Number(event.target.value))} className="h-4 w-8 accent-port-accent" title="Timeline zoom (Alt/Ctrl + Wheel)" />
          </div>
          <button type="button" className="port-studio-btn h-7 px-1.5! text-[11px]" onClick={fitTimeline} title="Fit full arrangement into timeline">
            Fit
          </button>
          <button type="button" className="port-studio-btn h-7 px-1.5! text-[11px] aria-pressed:bg-port-accent aria-pressed:text-port-on-accent" aria-pressed={follow} onClick={() => setFollow((on) => !on)} title="Follow playhead during playback">
            Follow
          </button>
          <button type="button" className="port-studio-btn h-7 gap-1 px-1.5! text-[11px] aria-pressed:bg-port-accent aria-pressed:text-port-on-accent" aria-pressed={automationMode} onClick={() => setAutomationMode((on) => !on)} title="Toggle timeline automation (A)">
            <Activity className="h-3 w-3" aria-hidden="true" /> Automation
          </button>
        </div>

        {/* Right: history, save status, shortcuts, primary action, and grouped Tools & Layout menu */}
        <div className="flex shrink-0 items-center gap-0.5">
          <div className="inline-flex items-center">
            <button type="button" className="port-studio-btn h-7 w-6 justify-center rounded-r-none border-r-0 px-0! pointer-coarse:min-h-11 pointer-coarse:min-w-11" aria-disabled={!daw.canUndo} onClick={daw.undo} aria-label="Undo" title={`Undo (${modKey}+Z)`}>
              <Undo2 className="h-3 w-3" aria-hidden="true" />
            </button>
            <button type="button" className="port-studio-btn h-7 w-6 justify-center rounded-l-none px-0! pointer-coarse:min-h-11 pointer-coarse:min-w-11" aria-disabled={!daw.canRedo} onClick={daw.redo} aria-label="Redo" title={`Redo (${modKey}+Shift+Z)`}>
              <Undo2 className="h-3 w-3 -scale-x-100" aria-hidden="true" />
            </button>
          </div>
          <div ref={saveRef} role="group" aria-label="Save" className="flex items-center gap-1">
            <span role="status" className={`px-0.5 text-[10px] ${daw.save.status === 'error' ? 'text-port-error' : daw.save.status === 'conflict' ? 'text-port-warning' : 'text-port-text-muted'}`} title={daw.save.error}>
              {daw.save.status === 'saving' && <Loader2 className="mr-0.5 inline h-3 w-3 animate-spin" />}
              {SAVE_LABELS[daw.save.status]}
            </span>
            {daw.save.status === 'error' && <button type="button" className="port-studio-btn" onClick={daw.retrySave}>Retry save</button>}
          </div>
          {daw.lastExternalEdit && (
            <span
              className="rounded border border-port-border/80 bg-port-bg/80 px-1.5 py-0.5 text-[10px] text-port-text-muted"
              title={`Last external edit (${daw.lastExternalEdit.op}) · ${formatDateTime(daw.lastExternalEdit.at)}`}
            >
              Edited by {daw.lastExternalEdit.client}
            </span>
          )}
          <DawShortcutsPopover />
          {/* Not `disabled`: the dialog that adds the last lane gives the keyboard back to this button. */}
          <button type="button" className="port-studio-btn port-studio-btn-primary h-7 shrink-0 gap-0.5 px-1.5! text-[11px]" aria-disabled={laneFull} onClick={laneFull ? undefined : () => setAdding(true)}>
            <Plus className="h-3 w-3" aria-hidden="true" /> Add lane
          </button>
          <DawToolsMenu
            canExport={Boolean(session.lanes.length)}
            onBounce={() => setBouncing(true)}
            onSuno={() => setSunoOpen(true)}
            onVisualizer={() => setVisualizing(true)}
            presets={DAW_LAYOUT_PRESETS}
            activePresetId={dock.activePresetId}
            panels={DAW_PANEL_META}
            onApplyPreset={applyPreset}
            onFocusPanel={dock.showPanel}
            onResetLayout={resetLayout}
          />
        </div>
      </header>

      {daw.conflict && (
        <div
          role="alert"
          className="flex shrink-0 flex-wrap items-center gap-2 border-b border-port-warning/40 bg-port-warning/10 px-3 py-1.5 text-xs text-port-text"
        >
          <span className="mr-auto">
            {daw.conflict.lastExternalEdit
              ? `Updated by ${daw.conflict.lastExternalEdit.client} while you had unsaved edits.`
              : 'This project changed elsewhere while you had unsaved edits.'}
          </span>
          <button
            type="button"
            className="port-studio-btn"
            disabled={daw.conflict.resolving}
            onClick={() => { daw.loadLatest().catch(() => {}); }}
          >
            Load latest
          </button>
          <button
            type="button"
            className="port-studio-btn port-studio-btn-primary"
            disabled={daw.conflict.resolving}
            onClick={() => { daw.overwriteWithMine().catch(() => {}); }}
          >
            Overwrite with mine
          </button>
        </div>
      )}

      {pendingTake && !session.lanes.some((item) => item.clips.some((c) => c.sourceRenderId === pendingTake.renderId)) && (
        <div role="status" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-port-accent/40 bg-port-accent/10 px-3 py-1.5 text-xs text-port-text">
          <span className="mr-auto">New take of {pendingTake.title || session.title} is not in this project.</span>
          <button type="button" className="port-studio-btn port-studio-btn-primary" disabled={addingPendingTake} onClick={addPendingTake}>
            Add as a lane
          </button>
          <button type="button" className="port-studio-btn" disabled={addingPendingTake} onClick={onPendingTakeDone}>
            Dismiss
          </button>
        </div>
      )}

      {session.importedCodeInert && session.bundleImport && !daw.conflict && (
        <ImportedSourceTrustBanner recordId={session.id} className="mx-2 my-1 shrink-0" onTrust={trustSource}
          description="Review the lane code in the Code panel before trusting it. Trusting it compiles and draws the PortOS Synth lanes in this page at once, and permits later auditions, renders and bounces to run it on this installation." />
      )}

      <DawIntelScope target={intelTarget} session={session} edit={edit} importTake={importTake} sources={sources}>
        {workspace}
      </DawIntelScope>

      <DawProjectBrowser
        open={browserOpen}
        onClose={() => setBrowserOpen(false)}
        currentSessionId={session.id}
        onOpenSession={openSession}
        onAddTakeToSession={importTake}
        onCloseProject={(options) => {
          if (options?.deleted) daw.discard();
          navigate('/music/daw');
        }}
      />

      {session && (
        <>
          <DawAddLaneModal open={adding} onClose={() => setAdding(false)} onImportTake={importTake} engines={laneEngines} />
          {bouncing && (
            <DawBounceDialog open onClose={() => setBouncing(false)} session={session} live={live} flush={daw.flush}
              onBounceComplete={daw.syncFromServer}
              onOpenTrack={openTrackPanel} />
          )}
          {visualizing && (
            <DawVisualizer session={session} engine={engine} controls={controls} transport={transport} live={live} sources={sources}
              onClose={() => setVisualizing(false)} />
          )}
          <DawSunoDrawer open={sunoOpen} onClose={() => setSunoOpen(false)} session={session} live={live} flush={daw.flush} onSyncSession={daw.syncFromServer} onEdit={edit} onImportTake={importTake} openTrackId={activeTrackId} onMergeTrack={mergeInto} />
        </>
      )}
      <iframe {...compiler.frameProps} />
    </div>
  );
}
