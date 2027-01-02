/**
 * DawIntelProvider — the audio intelligence of the library take the DAW selection stands for.
 *
 * Mount it with `key={intelTargetKey(target)}` so each take starts clean. It reads the take's cached
 * analysis, stems, MIDI transcription and synced lyrics once, follows the long jobs over their SSE
 * streams (re-attaching to one already running), and turns their results into session edits: synced
 * tempo and sections, aligned stem lanes, Synth sampler/vocoder lanes and editable MIDI Synth lanes.
 * Nothing here is measured again when the service already holds the result.
 */

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import toast from '../../ui/Toast';
import useAsyncAction from '../../../hooks/useAsyncAction.js';
import useCoalescedRead from '../../../hooks/useCoalescedRead.js';
import useMidiTranscription from '../../../hooks/useMidiTranscription.js';
import { useSocketEvent } from '../../../hooks/useSocketEvent';
import useSseJobSlot from '../../../hooks/useSseJobSlot.js';
import { downloadBlob } from '../../../lib/downloadBlob';
import { DEFAULT_MUSCRIPTOR_MODEL } from '../../../lib/muscriptorModels.js';
import { cancelTrackMidiTranscription, fetchTrackMidiBytes, getTrackMidi, trackMidiEventsUrl, transcribeTrackMidi } from '../../../services/apiTrackMidi.js';
import {
  analyzeTrack, cancelTrackLyricAlign, checkTrackMix, cancelTrackStems, getTrack, getTrackIntel, getTrackLyricCues, listTrackStems,
  saveTrackLyricLine, separateTrackStems, startTrackLyricAlign, trackLyricAlignEventsUrl, trackStemEventsUrl,
} from '../../../services/apiTracks.js';
import { alignStemLanes, clipTimeMapper, intelTargetKey, midiSynthLanes, samplerLane, sessionSyncPatch } from './dawIntel.js';

const DawIntelContext = createContext(null);
const DawIntelStoreContext = createContext(null);

export function useDawIntel() {
  const direct = useContext(DawIntelContext);
  const store = useContext(DawIntelStoreContext);
  const snapshot = useSyncExternalStore(
    store ? store.subscribe : noopSubscribe,
    store ? store.getSnapshot : noopSnapshot,
  );
  return direct ?? snapshot;
}

const noopSubscribe = () => () => {};
const noopSnapshot = () => null;

function DawIntelRelay({ store }) {
  const value = useContext(DawIntelContext);
  useLayoutEffect(() => {
    store.publish(value);
  }, [store, value]);
  return null;
}

/**
 * Keeps workspace children mounted across take switches while remounting only
 * the stateful `DawIntelProvider` controller per target key.
 */
export function DawIntelScope({ target, session, edit, importTake, sources, children }) {
  const storeRef = useRef(null);
  if (!storeRef.current) {
    let current = null;
    const listeners = new Set();
    storeRef.current = {
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getSnapshot: () => current,
      publish: (next) => {
        if (current === next) return;
        current = next;
        for (const listener of listeners) listener();
      },
    };
  }
  return (
    <DawIntelStoreContext value={storeRef.current}>
      <DawIntelProvider
        key={intelTargetKey(target)}
        target={target}
        session={session}
        edit={edit}
        importTake={importTake}
        sources={sources}
      >
        <DawIntelRelay store={storeRef.current} />
      </DawIntelProvider>
      {children}
    </DawIntelStoreContext>
  );
}

const MAX_LANES = 32;
const quiet = { silent: true };
const safeName = (title) => (String(title || '').trim().replace(/[^a-z0-9 _-]+/gi, '').trim().replace(/\s+/g, '-') || 'transcription').slice(0, 80);

export default function DawIntelProvider({ target, session, edit, importTake, sources, children }) {
  const [remote, setRemote] = useState({ status: target ? 'loading' : 'none', error: null });
  const [data, setData] = useState({ track: null, intel: null, modes: {}, midi: null, lyricCues: null });
  const [attempt, setAttempt] = useState(0);
  const [model, setModel] = useState(DEFAULT_MUSCRIPTOR_MODEL);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const trackId = target?.trackId;
  const renderId = target?.renderId ?? null;
  const renderQuery = renderId ?? undefined;
  const patchData = (fields) => setData((current) => ({ ...current, ...fields }));
  const placement = () => ({ laneId: target.laneId, clipId: target.clipId });

  const capacityFor = (count) => {
    if (sessionRef.current.lanes.length + count <= MAX_LANES) return true;
    toast.error(`A session holds up to ${MAX_LANES} lanes. Remove ${sessionRef.current.lanes.length + count - MAX_LANES} to make room.`);
    return false;
  };

  const addLanes = (lanes) => {
    edit((current) => ({ ...current, lanes: [...current.lanes, ...lanes] }));
  };

  const addStemLanes = async (stems, where) => {
    const entries = Object.entries(stems ?? {});
    if (!entries.length || !capacityFor(entries.length)) return;
    const known = new Set(sessionRef.current.lanes.map((lane) => lane.id));
    try {
      const next = await importTake({
        trackId,
        stems: entries.map(([stemRole, audioFilename]) => ({ audioFilename, stemRole, ...(renderId && { sourceRenderId: renderId }) })),
      });
      const added = next.lanes.filter((lane) => !known.has(lane.id)).map((lane) => lane.id);
      edit((current) => alignStemLanes(current, where, added));
      toast.success(`Added ${added.length} stem lane${added.length === 1 ? '' : 's'} and muted the full mix`);
    } catch (err) {
      toast.error(err?.message || 'Could not add the stems to the session');
    }
  };

  const [runAnalyze, analyzing] = useAsyncAction(async () => {
    const intel = await analyzeTrack(trackId, renderQuery, { refresh: !!data.intel?.audioAnalysis }, quiet);
    patchData({ intel });
    toast.success('Track analyzed');
  }, { errorMessage: 'Could not analyze the track' });

  // The report belongs to one take: a check that finishes after the selection moved is dropped.
  const targetKey = intelTargetKey(target);
  const [runMixCheck, checkingMix] = useAsyncAction(async () => {
    const key = targetKey;
    const { bpm, timeSignature } = sessionRef.current;
    const report = await checkTrackMix(trackId, renderQuery, { bpm, beats: timeSignature[0] * (4 / timeSignature[1]) }, quiet);
    setData((current) => ({ ...current, mixCheck: { key, report } }));
    toast.success('Mix checked');
  }, { errorMessage: 'Could not check the mix' });

  const split = useSseJobSlot({
    startRequest: ({ mode }) => separateTrackStems(trackId, { mode, ...(renderId && { renderId }) }, quiet),
    eventsUrl: trackStemEventsUrl,
    cancelRequest: cancelTrackStems,
    onComplete: async ({ mode, stems }, where) => {
      setData((current) => ({ ...current, modes: { ...current.modes, [mode]: stems } }));
      await addStemLanes(stems, where);
    },
    canceledMessage: 'Stem separation canceled',
    lostConnectionMessage: 'Lost connection to stem separation',
    startErrorFallback: 'Could not start stem separation',
  });

  const transcribe = useMidiTranscription({
    startRequest: () => transcribeTrackMidi(trackId, { model, ...(renderId && { renderId }) }, quiet),
    eventsUrl: trackMidiEventsUrl,
    cancelRequest: cancelTrackMidiTranscription,
    onComplete: (frame) => {
      if (!frame.midiTranscription) return;
      patchData({ midi: frame.midiTranscription });
      toast.success('MIDI transcription ready');
    },
  });

  const align = useSseJobSlot({
    startRequest: () => startTrackLyricAlign(trackId, renderId ? { renderId } : {}, quiet),
    eventsUrl: trackLyricAlignEventsUrl,
    cancelRequest: cancelTrackLyricAlign,
    onComplete: (frame) => patchData({ lyricCues: frame.lyricCues }),
    successToast: () => 'Lyrics aligned',
    errorFallback: 'Lyric alignment failed',
    canceledMessage: 'Lyric alignment cancelled',
    lostConnectionMessage: 'Lost connection to the lyric alignment',
    startErrorFallback: 'Failed to start lyric alignment',
  });

  useEffect(() => {
    if (!trackId) return undefined;
    let live = true;
    setRemote({ status: 'loading', error: null });
    Promise.all([
      getTrack(trackId, quiet), getTrackIntel(trackId, renderQuery, quiet), listTrackStems(trackId, renderQuery, quiet),
      getTrackMidi(trackId, renderQuery, quiet), getTrackLyricCues(trackId, renderQuery, quiet),
    ]).then(([track, intel, stems, midi, cues]) => {
      if (!live) return;
      setData({ track, intel, modes: stems.modes ?? {}, midi: midi.midiTranscription, lyricCues: cues.lyricCues });
      setRemote({ status: 'ready', error: null });
      const running = stems.active?.[0];
      if (running) split.attach(running.jobId, { mode: running.mode, ...placement() });
      if (midi.jobId) transcribe.attach(midi.jobId, trackId);
    }).catch((error) => {
      if (live) setRemote({ status: 'error', error });
    });
    return () => { live = false; };
  }, [trackId, renderId, attempt]);

  // The Track panel edits the same lines. A failed re-read keeps the lines on screen.
  const rereadCues = useCallback(() => getTrackLyricCues(trackId, renderQuery, quiet)
    .then(({ lyricCues }) => setData((current) => ({ ...current, lyricCues })))
    .catch(() => {}), [trackId, renderQuery]);
  const refreshCues = useCoalescedRead(rereadCues);
  useSocketEvent('track:changed', ({ id }) => { if (id === trackId) refreshCues(); }, {
    enabled: remote.status === 'ready', reconcile: refreshCues,
  });

  const mapper = useMemo(() => clipTimeMapper(target?.clip), [target?.clip]);
  const analysis = data.intel?.audioAnalysis ?? null;

  const value = {
    target, state: remote, data, mapper, analysis, model, setModel,
    // The project's song (a bounce moves it), which can differ from the clip the panel works on.
    songTrackId: session?.trackId || trackId,
    reload: () => setAttempt((n) => n + 1),
    analyzing, analyze: runAnalyze,
    checkingMix, checkMix: runMixCheck,
    mixCheck: data.mixCheck?.key === targetKey ? data.mixCheck.report : null,
    canSync: !!analysis && (analysis.bpm > 0 || !!analysis.sections?.length),
    syncSession: () => {
      edit((current) => sessionSyncPatch(current, analysis, mapper));
      toast.success('Session tempo, key and sections now follow the analysis');
    },
    split, transcribe, align,
    splitStems: (mode) => split.start({ mode }, { mode, ...placement() }),
    addCachedStems: (mode) => addStemLanes(data.modes[mode], placement()),
    routeToSynth: (clip, vocoder) => {
      if (!capacityFor(1)) return;
      try {
        addLanes([samplerLane(clip, { bpm: sessionRef.current.bpm, fileSeconds: sources[clip.audioFilename]?.seconds, vocoder })]);
        toast.success(`Added a Synth ${vocoder ? 'vocoder' : 'sampler'} lane for ${clip.label}`);
      } catch (err) {
        toast.error(err?.message || 'Could not route the clip to the Synth');
      }
    },
    addMidiLanes: async () => {
      try {
        const { lanes, dropped } = midiSynthLanes(await fetchTrackMidiBytes(data.midi), {
          title: data.track?.title ?? '', bpm: data.midi.bpm || sessionRef.current.bpm, mapper,
        });
        if (!lanes.length) throw new Error('The transcription has no notes that fit a Synth lane.');
        if (!capacityFor(lanes.length)) return;
        addLanes(lanes);
        const lost = dropped.notes || dropped.lanes ? ` ${dropped.notes} notes outside the Synth lane limits were left out.` : '';
        toast.success(`Added ${lanes.length} editable Synth lane${lanes.length === 1 ? '' : 's'}.${lost}`);
      } catch (err) {
        toast.error(err?.message || 'Could not turn the MIDI into Synth lanes');
      }
    },
    downloadMidi: async () => {
      try {
        downloadBlob(new Uint8Array(await fetchTrackMidiBytes(data.midi)), `${safeName(data.track?.title)}.mid`, 'audio/midi');
      } catch (err) {
        toast.error(err?.message || 'Could not download the MIDI file');
      }
    },
    saveLine: async (line) => {
      try {
        const saved = await saveTrackLyricLine(trackId, renderQuery, line, quiet);
        patchData({ lyricCues: saved.lyricCues });
      } catch (err) {
        // The line can be gone after a newer alignment: show the current ones.
        refreshCues();
        throw err;
      }
    },
  };
  return <DawIntelContext value={value}>{children}</DawIntelContext>;
}
