import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import useVideoAudioTrackLimit from '../hooks/useVideoAudioTrackLimit.js';
import { audioTrackLimitMessage, MAX_SEGMENTS, MAX_OVERLAYS, MAX_AUDIO_TRACK_SEC, TRACK_LABEL_MAX } from '../../../server/lib/video/videoTimelineConstraints.js';
import toast from '../components/ui/Toast';
import { getTimelineProject, getVideoHistoryByIds, getGalleryImages, updateTimelineProject } from '../services/apiImageVideo.js';
import { listMusicLibrary } from '../services/apiTracks.js';
import { useGalleryPage } from '../hooks/useGalleryPage';
import useMediaCollectionList from '../hooks/useMediaCollectionList';
import useUrlParams from '../hooks/useUrlParams';
import { useSocketEvent } from '../hooks/useSocketEvent.js';
import useSingleFlight from '../hooks/useSingleFlight.js';
import useUndoStack from '../hooks/useUndoStack.js';
import useUnsavedChangesGuard from '../hooks/useUnsavedChangesGuard';
import useTimelineSourceEdit from '../components/media/useTimelineSourceEdit.js';
import { arrayMove } from '../lib/dnd/sortable.js';
import { libraryAudioName } from '../lib/formatters';
import { historySourceDuration, imageLabel, laneKey, segmentName, shortName, timelinePatch, withKeys } from '../lib/videoTimelineModel';
import { showBoardUndoToast } from '../components/ui/BoardUndoToast.jsx';
import { uuidv4 } from '../lib/uuid.js';
import useAttachmentEdits from '../components/media/useAttachmentEdits.js';
import { withPlacementIds } from '../../../server/lib/video/videoTimelineAttachments.js';

const EMPTY_LANES = { segments: [], overlays: [], audio: { clipVolume: 1, tracks: [] } };
// Default lengths for a newly-added still/overlay/bed. The bed length is for a
// file whose length the library does not know; the server clamps it down to the
// real duration at render time.
const DEFAULT_STILL_SEC = 3;
const DEFAULT_OVERLAY_SEC = 3;
const DEFAULT_BED_SEC = 10;
const LANE_CAPS = {
  segment: { max: MAX_SEGMENTS, label: 'Video lane' },
  overlay: { max: MAX_OVERLAYS, label: 'Overlay lane' },
};
const LANE_ENTRY = { segment: 'Clip', overlay: 'Overlay', audio: 'Audio track' };

// One accessor per lane, so adding a lane doesn't mean a fourth branch in
// every ternary chain that needs "the entries for this lane".
const laneEntries = (lanes, lane) => {
  if (lane === 'overlay') return lanes.overlays;
  if (lane === 'audio') return lanes.audio.tracks;
  if (lane === 'segment') return lanes.segments;
  return null;
};

const withLaneEntries = (lanes, lane, next) => {
  if (lane === 'overlay') return { ...lanes, overlays: next };
  if (lane === 'audio') return { ...lanes, audio: { ...lanes.audio, tracks: next } };
  return { ...lanes, segments: next };
};

// The page's lanes of a saved project. One from before placement ids gets them here, so that every undo step has the
// same ones. The first save keeps them. `finishing` (the Film Look) travels with the lanes, so one undo entry and one
// save hold both; it is sent only when it differs from the saved one.
const lanesOf = (project) => withPlacementIds({
  finishing: project.finishing ?? null,
  segments: withKeys(project.segments, 'seg'),
  overlays: withKeys(project.overlays, 'ov'),
  audio: {
    clipVolume: project.audio?.clipVolume == null ? 1 : project.audio.clipVolume,
    tracks: withKeys(project.audio?.tracks, 'bed'),
  },
}, uuidv4);

// The size and rate stored with the cut, null for one that its clips still give. The server stores them with the first save
// that has a clip.
const frameOf = ({ canvas = null, fps = null }) => ({ canvas, fps });

const hasEntry = (lanes, selection) => !!selection && laneEntries(lanes, selection.lane).some((e) => e._key === selection.key);

// Where an added entry starts. Within 0.1 s of the cut's end (or past it),
// playback has nothing left to play, so the entry starts at 0 as Play does.
// The epsilon keeps that boundary inclusive when float subtraction lands just
// above total - 0.1.
const ENTRY_END_MARGIN_SEC = 0.1;
const entryStartSec = (playhead, total) => (
  !(total > 0) || total - playhead <= ENTRY_END_MARGIN_SEC + 1e-9 ? 0 : playhead
);

const MUSIC_LOAD_ERROR = "Couldn't load the shared music library.";

export function useTimelineProjectData(projectId) {
  const audioLimit = useVideoAudioTrackLimit();
  const [project, setProject] = useState(null);
  const [clipMetadata, setClipMetadata] = useState(() => new Map());
  const [checkedClipIds, setCheckedClipIds] = useState(() => new Set());
  const [clipsStatus, setClipsStatus] = useState({ error: null, retrying: false });
  const [images, setImages] = useState([]);
  const [checkedImageNames, setCheckedImageNames] = useState(new Set());
  const [clipQuery, setClipQuery] = useState('');
  const [imageQuery, setImageQuery] = useState('');
  const [musicTracks, setMusicTracks] = useState([]);
  const [musicLoaded, setMusicLoaded] = useState(false);
  const [musicStatus, setMusicStatus] = useState({ loadFailure: null, pending: false });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  // The three lanes live in ONE state object so a save always ships a
  // consistent snapshot — three separate useStates would let a debounced PATCH
  // read a half-updated timeline.
  const [lanes, setLanes] = useState(EMPTY_LANES);
  // The newest lanes, for edits that follow each other before the page renders again.
  const lanesRef = useRef(EMPTY_LANES);
  const showLanes = useCallback((next) => {
    lanesRef.current = next;
    setLanes(next);
  }, []);
  // { lane: 'segment' | 'overlay' | 'audio', key } — null when nothing is selected.
  const [selection, setSelection] = useState(null);
  // Track the current selection by its STABLE position so a refresh — which
  // regenerates every entry's random _key — can re-derive it instead of
  // collapsing the inspector to its empty hint. Read from a ref so refresh
  // needn't depend on lanes/selection (which would re-trigger the load-on-mount loop).
  const selectionRef = useRef({ lane: null, index: -1 });
  const selectionNowRef = useRef(null);
  selectionNowRef.current = selection;
  // The lanes before each edit. An undo or redo is one more edit of the lanes, so it saves like one.
  const { record: recordUndo, clear: clearUndo, forgetRedo, ...history } = useUndoStack({
    capture: () => ({ lanes: lanesRef.current, select: selectionNowRef.current }),
    restore: ({ lanes: restored, select }, _label, redone) => {
      showLanes(restored);
      queueSave(restored);
      setSelection((sel) => {
        // A redo puts back the selection the undo captured; an undo keeps a clip the user has picked since the edit.
        if (!redone && hasEntry(restored, sel) && sel.key !== select?.key) return sel;
        // A new object, so the preview follows a moved clip. A redo is pressed away from the lanes, so the page stays put.
        return select ? { ...select, ...(redone && { inPlace: true }) } : null;
      });
    },
  });
  const { undo } = history;
  const [libraryTab, setLibraryTab] = useState('clips');
  const [searchParams, updateParams] = useUrlParams();
  const { collections, collectionId } = useMediaCollectionList(searchParams.get('collection') || '');
  const setCollectionId = useCallback((id) => updateParams({ collection: id }, { replace: true }), [updateParams]);
  const clips = useGalleryPage(
    { kind: 'video', hidden: false, compact: true, excludeTimelineRenders: true, q: clipQuery.trim(), collectionId: collectionId || undefined },
    { media: true, enabled: libraryTab === 'clips' },
  );
  const stills = useGalleryPage({ q: imageQuery, hidden: false, collectionId: collectionId || undefined }, { enabled: libraryTab === 'stills' });
  // Local input draft. Editing the canonical state on every keystroke makes the
  // rename onBlur-vs-canonical comparison always-equal.
  const [nameDraft, setNameDraft] = useState('');

  // `updatedAt` is the only field the save path reads off `project`; holding it
  // in a ref keeps the whole updateLanes → patchLane callback chain stable
  // across the setProject that every successful save performs.
  const updatedAtRef = useRef(null);
  // True while the saved cut is known to be newer than this page's, so the next save would be refused.
  const outdatedRef = useRef(false);
  // The saved Film Look, as the very object the lanes hold while it is unchanged.
  const savedFinishingRef = useRef(null);
  // The cut's own size and rate (also in `project`), and the saved ones. They differ once the user chose others here. Those
  // are in `lanes.frame`, so that Undo covers them: lanes without one have the cut's own.
  const cutFrameRef = useRef(null);
  const savedFrameRef = useRef(null);

  // Each instance owns one project; cleanup also invalidates reads during
  // StrictMode's setup/cleanup cycle and any late conflict-triggered reload.
  const activeRef = useRef(false);
  const refreshGenerationRef = useRef(0);
  const musicGenerationRef = useRef(0);
  const refresh = useCallback(async () => {
    if (!activeRef.current) return;
    const generation = ++refreshGenerationRef.current;
    const isCurrent = () => activeRef.current && refreshGenerationRef.current === generation;
    setLoading(true);
    setError(null);
    // `null` = the request FAILED; `[]` = a genuinely empty library. Collapsing
    // the two would wipe a populated list on a transient error and then mark
    // every segment, overlay and bed drawing on it as "missing" — sources the
    // server can still render perfectly well.
    const [proj, library] = await Promise.all([
      getTimelineProject(projectId, { silent: true }).catch((err) => {
        if (isCurrent()) setError(err);
        return null;
      }),
      listMusicLibrary({ silent: true }).catch(() => null),
    ]);
    if (!isCurrent()) return;
    const imageRefs = [...(proj?.segments || []), ...(proj?.overlays || [])].filter(item => item.assetKind === 'images').map(item => item.assetFile);
    const clipIds = [...new Set((proj?.segments || []).filter(item => item.type === 'clip').map(item => item.clipId))];
    const [gallery, referencedClips] = proj ? await Promise.all([
      getGalleryImages(imageRefs, { silent: true }).catch(() => null),
      getVideoHistoryByIds(clipIds, { silent: true }).catch(err => err),
    ]) : [];
    if (!isCurrent()) return;
    setClipsStatus({ error: referencedClips instanceof Error ? referencedClips : null, retrying: false });
    if (Array.isArray(gallery)) {
      setImages(gallery);
      setCheckedImageNames(new Set(imageRefs));
    }
    if (Array.isArray(referencedClips)) {
      setClipMetadata(new Map(referencedClips.map(clip => [clip.id, clip])));
      setCheckedClipIds(new Set(clipIds));
    }
    if (proj) {
      const nextLanes = lanesOf(proj);
      setProject(proj);
      updatedAtRef.current = proj.updatedAt;
      outdatedRef.current = false;
      savedFinishingRef.current = nextLanes.finishing;
      cutFrameRef.current = frameOf(proj);
      savedFrameRef.current = cutFrameRef.current;
      showLanes(nextLanes);
      clearUndo();
      // Re-derive selection from its lane + prior position so a refresh — e.g. a
      // CONFLICT reload mid-edit — doesn't leave `selection` pointing at a
      // now-regenerated _key and collapse the inspector.
      const { lane, index } = selectionRef.current;
      const entries = laneEntries(nextLanes, lane);
      setSelection(entries?.[index] ? { lane, key: entries[index]._key } : null);
    }
    // A refresh supersedes an earlier music-library retry.
    musicGenerationRef.current += 1;
    if (library) {
      setMusicTracks(Array.isArray(library.tracks) ? library.tracks : []);
      setMusicLoaded(true);
    }
    setMusicStatus({ loadFailure: library ? null : MUSIC_LOAD_ERROR, pending: false });
    setLoading(false);
  }, [projectId, showLanes, clearUndo]);

  // Reads only the clips' records, so edits that are not saved yet stay.
  const retryClips = useCallback(async () => {
    const generation = refreshGenerationRef.current;
    setClipsStatus((prev) => ({ ...prev, retrying: true }));
    const ids = [...new Set(lanesRef.current.segments.filter(item => item.type === 'clip').map(item => item.clipId))];
    const rows = await getVideoHistoryByIds(ids, { silent: true }).catch(err => err);
    if (!activeRef.current || refreshGenerationRef.current !== generation) return;
    setClipsStatus({ error: rows instanceof Error ? rows : null, retrying: false });
    if (!Array.isArray(rows)) return;
    setClipMetadata(previous => new Map([...previous, ...rows.map(clip => [clip.id, clip])]));
    setCheckedClipIds(new Set(ids));
  }, []);

  const retryMusic = useCallback(async () => {
    const generation = ++musicGenerationRef.current;
    setMusicStatus((prev) => ({ ...prev, pending: true }));
    const library = await listMusicLibrary({ silent: true }).catch(() => null);
    if (!activeRef.current || musicGenerationRef.current !== generation) return;
    if (library) {
      setMusicTracks(Array.isArray(library.tracks) ? library.tracks : []);
      setMusicLoaded(true);
    }
    setMusicStatus({ loadFailure: library ? null : MUSIC_LOAD_ERROR, pending: false });
  }, []);

  // Keep the stable-position mirror of the current selection current so refresh()
  // can reattach it after it regenerates lane _keys.
  useEffect(() => {
    const entries = selection && laneEntries(lanes, selection.lane);
    const idx = entries ? entries.findIndex((e) => e._key === selection.key) : -1;
    selectionRef.current = idx >= 0 ? { lane: selection.lane, index: idx } : { lane: null, index: -1 };
  }, [selection, lanes]);

  useEffect(() => {
    activeRef.current = true;
    refresh();
    return () => {
      activeRef.current = false;
      refreshGenerationRef.current += 1;
    };
  }, [refresh]);

  // Sync the rename draft to the saved name when the project (re)loads or is renamed elsewhere. A name the user has
  // typed and not saved stays.
  const savedNameRef = useRef(null);
  useEffect(() => {
    if (!project?.name) return;
    const previous = savedNameRef.current;
    savedNameRef.current = project.name;
    setNameDraft((draft) => (previous == null || draft === previous ? project.name : draft));
  }, [project?.id, project?.name]);
  const nameUnsaved = !!project?.name && !!nameDraft.trim() && nameDraft.trim() !== project.name;

  // Clip lookups are shared by the playback, lanes and inspector.
  const metaFor = useCallback((clipId) => clipMetadata.get(clipId), [clipMetadata]);

  const imageNames = useMemo(() => new Set([...images, ...stills.items].map((i) => i.filename)), [images, stills.items]);
  const musicTitles = useMemo(() => new Map(musicTracks.map((m) => [m.filename, libraryAudioName(m)])), [musicTracks]);
  const imageRecords = useMemo(() => new Map([...images, ...stills.items].map((i) => [i.filename, i])), [images, stills.items]);
  const imageFor = useCallback((filename) => imageRecords.get(filename), [imageRecords]);

  // A lane entry is "missing" when its source is gone from the catalogue it
  // came from — the render would 404, so the editor flags it up front.
  //
  // Only `images`, `music` and the video history have a client-side catalogue.
  // For an asset kind we cannot enumerate — or a catalogue whose fetch failed —
  // "absent from the list" is NOT evidence of absence on disk, so say nothing
  // and let the render's MISSING_CLIPS report be the authority.
  const knownAbsent = useCallback((kind, file) => {
    if (kind === 'images') return checkedImageNames.has(file) && !imageNames.has(file);
    if (kind === 'music') return musicLoaded && !musicTitles.has(file);
    return false; // 'video-thumbnails' / 'audio' — no catalogue to check against
  }, [musicLoaded, imageNames, musicTitles, checkedImageNames]);

  const isSegmentMissing = useCallback((seg) => (seg.type === 'still'
    ? knownAbsent(seg.assetKind, seg.assetFile)
    : checkedClipIds.has(seg.clipId) && !clipMetadata.has(seg.clipId)), [knownAbsent, checkedClipIds, clipMetadata]);
  const isOverlayMissing = useCallback((ov) => knownAbsent(ov.assetKind, ov.assetFile), [knownAbsent]);
  const bedName = useCallback(
    (track) => track.label || (track.assetKind === 'music' && musicTitles.get(track.assetFile)) || track.assetFile,
    [musicTitles],
  );
  const isBedMissing = useCallback((tr) => knownAbsent(tr.assetKind, tr.assetFile), [knownAbsent]);

  // Save the whole timeline (debounced via the caller). The server validates
  // and returns the canonical project; we only update updatedAt and preserve
  // local _keys to avoid blowing away the dnd identity.
  // Every PATCH from this editor — a lane save, a rename — chains onto one
  // tail. All of them assert `expectedUpdatedAt`, so two in flight together
  // means the second is guaranteed a 409 even though nothing outside the
  // editor changed; if the loser is a lane save, its reload discards the edit
  // the user just made. Serializing here mirrors the server's own single-tail
  // write queue and leaves 409 meaning what it should: someone ELSE wrote.
  const writeTailRef = useRef(Promise.resolve());
  const queueWrite = useCallback((fn) => {
    const next = writeTailRef.current.then(fn, fn);
    writeTailRef.current = next.catch(() => {});
    return next;
  }, []);

  // Every write of this page, called inside the queue. A refusal means the cut changed outside the page.
  const writeProject = useCallback(async (patch) => {
    const updated = await updateTimelineProject(projectId, {
      ...patch, expectedUpdatedAt: updatedAtRef.current,
    }, { silent: true }).catch((err) => {
      if (err.code === 'CONFLICT') {
        outdatedRef.current = true;
        clearUndo();
      }
      throw err;
    });
    updatedAtRef.current = updated.updatedAt;
    outdatedRef.current = false;
    return updated;
  }, [projectId, clearUndo]);

  // Read behind this page's own writes: the announcement of a save can arrive before the answer to it.
  useSocketEvent('video-timeline:changed', ({ id, updatedAt }) => {
    if (id === projectId) queueWrite(async () => {
      if (!(updatedAt > updatedAtRef.current)) return;
      outdatedRef.current = true;
      clearUndo();
    });
  });

  const pendingLanesRef = useRef(null);
  const [pendingLanes, setPendingLanes] = useState(null);
  const [saveError, setSaveError] = useState(null);
  // Set while the server has refused our edits as stale; holds the revision it
  // reported so "Keep my version" can assert THAT one instead of the stale
  // revision a plain retry would resend forever. `{ current: null }` means the
  // server named no revision and it is fetched on demand.
  const [conflict, setConflict] = useState(null);
  const [savePending, setSavePending] = useState(false);
  const saveTimeline = useCallback((next) => queueWrite(async () => {
    if (updatedAtRef.current == null) return false;
    setSavePending(true);
    setSaveError(null);
    setConflict(null);
    // Compared inside the queue, after the write before this one has recorded what it saved.
    const { finishing: look, frame = cutFrameRef.current } = next;
    const updated = await writeProject({
      ...timelinePatch(next), ...(look !== savedFinishingRef.current && { finishing: look }), ...(frame !== savedFrameRef.current && frame),
    }).catch((err) => {
      if (err.code === 'CONFLICT') {
        if (pendingLanesRef.current) {
          setSaveError('Project was modified elsewhere. Your edits are retained. Keep my version overwrites the other changes with yours; Load saved version discards your unsaved edits.');
          setConflict({ current: typeof err.context?.current === 'string' ? err.context.current : null });
        } else {
          toast.error('Project was modified elsewhere — reloading');
          refresh();
        }
        return null;
      }
      setSaveError(`Save failed: ${err.message}`);
      toast.error(`Save failed: ${err.message}`);
      return null;
    });
    setSavePending(false);
    if (!updated) return false;
    savedFinishingRef.current = look;
    if (!next.frame) cutFrameRef.current = frameOf(updated);
    savedFrameRef.current = next.frame ?? cutFrameRef.current;
    const cutFrame = cutFrameRef.current;
    // `source`: the first edit of a cut that Film managed makes it independent.
    setProject((p) => ({ ...p, ...cutFrame, source: updated.source ?? p.source, updatedAt: updated.updatedAt, cutEditedAt: updated.updatedAt }));
    return true;
  }).then((saved) => {
    if (saved && pendingLanesRef.current === next) {
      pendingLanesRef.current = null;
      setPendingLanes(null);
    }
    return saved;
  }), [writeProject, refresh, queueWrite]);

  // Debounced save: trim/fade edits fire many PATCHes per drag if we don't
  // batch them. 400ms gives the user time to stop fiddling before we hit the
  // server.
  const saveTimerRef = useRef(null);
  const queueSave = useCallback((next) => {
    clearTimeout(saveTimerRef.current);
    pendingLanesRef.current = next;
    setPendingLanes(next);
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      saveTimeline(next);
    }, 400);
  }, [saveTimeline]);

  // Both router navigation and tab close remain guarded until the latest
  // snapshot succeeds. A failure must not turn an in-memory edit into "saved".
  const routeGuard = useUnsavedChangesGuard(pendingLanes !== null || nameUnsaved);
  const retrySave = () => {
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
    if (pendingLanesRef.current) saveTimeline(pendingLanesRef.current);
  };
  // Resolve a conflict in favour of the local edits: assert the revision the
  // server reported, so the write lands instead of replaying the stale one.
  const keepMyVersion = async () => {
    if (!pendingLanesRef.current || !conflict) return;
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
    let current = conflict.current;
    if (current == null) {
      const latest = await getTimelineProject(projectId, { silent: true }).catch(() => null);
      current = latest?.updatedAt ?? null;
    }
    if (current == null || !pendingLanesRef.current) {
      setSaveError("Couldn't read the saved version. Try again.");
      return;
    }
    updatedAtRef.current = current;
    // The other writer can have replaced the frame that was chosen and saved here. Send it again.
    if (savedFrameRef.current !== cutFrameRef.current) savedFrameRef.current = null;
    saveTimeline(pendingLanesRef.current);
  };
  // Resolve a conflict in favour of the saved project: drop local edits and
  // reload, which also clears the unsaved-changes guard.
  const loadSavedVersion = async () => {
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
    pendingLanesRef.current = null;
    setPendingLanes(null);
    setSaveError(null);
    setConflict(null);
    await refresh();
  };
  const discardAndExit = () => {
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
    pendingLanesRef.current = null;
    setPendingLanes(null);
    routeGuard.proceed();
  };

  // Navigation can unmount the editor before the debounce fires. Flush the
  // latest lanes so the final edit is persisted instead of silently dropped.
  useEffect(() => () => {
    if (saveTimerRef.current == null) return;
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
    if (pendingLanesRef.current != null) saveTimeline(pendingLanesRef.current);
  }, [saveTimeline]);

  /**
   * Applies an edit of the lanes. `label` names it on the Undo button, and the id of its undo entry is returned. An edit that
   * changes nothing is neither saved nor undoable. `select` is what its undo selects, for a removed or moved clip.
   * `held` marks the repeats of a held key: they belong to the edit that the first press made.
   */
  const commitLanes = useCallback((updater, label, { select, held = false } = {}) => {
    const before = lanesRef.current;
    const next = updater(before);
    if (JSON.stringify(next) === JSON.stringify(before)) return null;
    showLanes(next);
    queueSave(next);
    if (!held) return recordUndo(label, { lanes: before, select });
    forgetRedo();
    return null;
  }, [showLanes, queueSave, recordUndo, forgetRedo]);

  // The Undo button of a toast takes back only the edit it names.
  const undoFromToast = useCallback(async (id) => {
    if (undo(id)) return true;
    toast("This is no longer the last change, so it can't be undone here.");
    return false;
  }, [undo]);

  // Every edit of the lanes goes through this, so attached overlays and sounds move with their clip in the same undo step.
  const sourceDurationFor = useCallback((clipId) => historySourceDuration(metaFor(clipId)), [metaFor]);
  const { updateLanes, pending: attachmentEdit, applyPending: applyAttachmentEdit, cancelPending: cancelAttachmentEdit } = useAttachmentEdits({
    lanesRef, lanes, sourceDurationFor, commit: commitLanes,
  });

  // Names in messages (Undo, Remove) are cut at a word; the timeline blocks keep the full text.
  const entryName = useCallback((lane, entry, record) => {
    if (lane === 'segment') return segmentName(entry, record ?? metaFor(entry.clipId), entry.type === 'still' ? imageFor(entry.assetFile) : null);
    if (lane === 'overlay') return shortName(imageLabel(imageFor(entry.assetFile), entry.assetFile));
    return lane === 'audio' ? bedName(entry) : entry.assetFile;
  }, [metaFor, bedName, imageFor]);

  // One patcher for every lane — `patch(entry)` returns the fields to merge, `what` names the edit.
  const patchLane = useCallback((lane, key, patch, what, options) => {
    const entry = laneEntries(lanesRef.current, lane).find((e) => e._key === key);
    if (!entry) return;
    updateLanes((prev) => withLaneEntries(
      prev,
      lane,
      laneEntries(prev, lane).map((e) => (e === entry ? { ...e, ...patch(e) } : e)),
    ), `${what} of ${entryName(lane, entry)}`, options);
  }, [updateLanes, entryName]);

  const moveSegment = useCallback((from, to, options) => {
    const { segments } = lanesRef.current;
    if (!segments[from] || !segments[to]) return false;
    return updateLanes((prev) => ({ ...prev, segments: arrayMove(prev.segments, from, to) }), `move of ${entryName('segment', segments[from])}`, options);
  }, [updateLanes, entryName]);

  // Puts `clips` (from `cutClip`) in the place of one segment and selects the last, the one under the playhead.
  const cutSegment = useCallback((key, clips, what, onApplied) => {
    const entry = lanesRef.current.segments.find((e) => e._key === key);
    if (!entry) return;
    updateLanes(
      (prev) => ({ ...prev, segments: prev.segments.flatMap((e) => (e === entry ? clips : [e])) }),
      `${what} of ${entryName('segment', entry)}`,
      {
        select: { lane: 'segment', key, inPlace: true },
        onApplied: () => {
          setSelection({ lane: 'segment', key: clips.at(-1)._key, inPlace: true });
          onApplied?.();
        },
      },
    );
  }, [updateLanes, entryName]);

  // A clip or still goes after the selected clip, so a run of adds keeps its order. Anything else goes to the end of its lane.
  // An over-limit addition would block every subsequent debounced save.
  const addToLane = useCallback((lane, entry, name = entryName(lane, entry)) => {
    const entries = laneEntries(lanesRef.current, lane);
    const limit = lane === 'audio' ? audioLimit : LANE_CAPS[lane].max;
    if (limit != null && entries.length >= limit) {
      toast.error(lane === 'audio' ? audioTrackLimitMessage(limit) : `${LANE_CAPS[lane].label} limit reached (${limit}) — remove one first`);
      return false;
    }
    const selected = selectionRef.current;
    const after = lane === 'segment' && selected.lane === 'segment' ? entries[selected.index] : null;
    const next = entries.toSpliced(after ? selected.index + 1 : entries.length, 0, entry);
    const id = updateLanes((prev) => withLaneEntries(prev, lane, next), `adding ${name}`, {
      // Undo goes back to the clip it was added after, so the next add lands there too.
      select: after ? { lane, key: after._key, show: true, inPlace: true } : undefined,
    });
    // `inPlace`: the add is pressed in the library, so the page stays where the user is. The lanes and the preview still follow `show`.
    setSelection({ lane, key: entry._key, show: true, inPlace: true });
    // Same confirmation a removal gets, so the add is visible without the inspector scrolling into view.
    showBoardUndoToast(`${LANE_ENTRY[lane]} added`, () => undoFromToast(id));
    return true;
  }, [audioLimit, updateLanes, entryName, undoFromToast]);

  const removeFromLane = useCallback((lane, key) => {
    const removed = laneEntries(lanesRef.current, lane).find((entry) => entry._key === key);
    if (!removed) return false;
    return updateLanes(
      (prev) => withLaneEntries(prev, lane, laneEntries(prev, lane).filter((e) => e !== removed)),
      `removal of ${entryName(lane, removed)}`,
      {
        select: { lane, key, inPlace: true },
        onApplied: (id) => {
          setSelection((sel) => (sel && sel.key === key ? null : sel));
          showBoardUndoToast(`${LANE_ENTRY[lane]} removed`, () => undoFromToast(id));
        },
      },
    );
  }, [updateLanes, entryName, undoFromToast]);

  // Keep the metadata for placed clips across searches and tab changes.
  const keepClip = useCallback((clip) => {
    setClipMetadata(previous => previous.has(clip.id) ? previous : new Map(previous).set(clip.id, clip));
  }, []);
  const { canvas: storedCanvas, fps: storedFps } = frameOf(lanes.frame ?? project ?? {});
  const sourceEdit = useTimelineSourceEdit({ lanesRef, outdatedRef, metaFor, storedFps, entryName, updateLanes, setSelection, keepClip });

  const addClip = useCallback((clip) => {
    const fullDur = historySourceDuration(clip) ?? 4;
    const added = addToLane('segment', {
      _key: laneKey(clip.id, 0),
      type: 'clip',
      clipId: clip.id,
      inSec: 0,
      outSec: fullDur,
      fadeInSec: 0,
      fadeOutSec: 0,
      volume: 1,
    }, segmentName({ type: 'clip' }, clip));
    if (added) keepClip(clip);
  }, [addToLane, keepClip]);

  const addStill = useCallback((image) => {
    setImages(previous => [...previous.filter(item => item.filename !== image.filename), image]);
    addToLane('segment', {
      _key: laneKey('still', 0),
      type: 'still',
      assetKind: 'images',
      assetFile: image.filename,
      durationSec: DEFAULT_STILL_SEC,
      fadeInSec: 0,
      fadeOutSec: 0,
    }, shortName(imageLabel(image)));
  }, [addToLane]);

  // Free-lane entries land where the editor is currently parked.
  const addOverlay = useCallback((image, playhead, total) => {
    setImages(previous => [...previous.filter(item => item.filename !== image.filename), image]);
    addToLane('overlay', {
      _key: laneKey('ov', 0),
      type: 'image',
      assetKind: 'images',
      assetFile: image.filename,
      startSec: entryStartSec(playhead, total),
      durationSec: DEFAULT_OVERLAY_SEC,
      x: 0.05,
      y: 0.05,
      width: 0.25,
      opacity: 1,
      fadeInSec: 0,
      fadeOutSec: 0,
    }, shortName(imageLabel(image)));
  }, [addToLane]);

  const addBed = useCallback((track, playhead, total) => {
    // An unnamed file keeps no label, so the lane shows the library's current name for it.
    const label = (track.title || '').trim().slice(0, TRACK_LABEL_MAX);
    const startSec = entryStartSec(playhead, total);
    const lengthSec = track.durationSec > 0
      ? Math.min(track.durationSec, total ? total - startSec : Infinity, MAX_AUDIO_TRACK_SEC)
      : Math.min(DEFAULT_BED_SEC, total || DEFAULT_BED_SEC);
    addToLane('audio', {
      _key: laneKey('bed', 0),
      assetKind: 'music',
      assetFile: track.filename,
      ...(label ? { label } : {}),
      startSec,
      offsetSec: 0,
      durationSec: Math.max(1, lengthSec),
      volume: 0.6,
      fadeInSec: 0,
      fadeOutSec: 0,
    });
  }, [addToLane]);

  const usedClipIds = useMemo(
    () => new Set(lanes.segments.filter((s) => s.type === 'clip').map((s) => s.clipId)),
    [lanes.segments],
  );

  const renameProject = useSingleFlight(async (name) => {
      const trimmed = name.trim();
      if (!trimmed || trimmed === project.name) { setNameDraft(project.name); return; }
      // Through the same tail as the lane saves — see queueWrite. The
      // expectedUpdatedAt read has to happen INSIDE the queued fn, or
      // it captures a value the preceding write has already replaced.
      await queueWrite(async () => {
        // The unsaved-changes question waits for a name that is being saved.
        setSavePending(true);
        const updated = await writeProject({ name: trimmed }).catch((err) => {
          toast.error(`Rename failed: ${err.message}`);
          // The typed name stays. A reload gets the newer revision, so that saving it again can succeed.
          if (err.code === 'CONFLICT' && !pendingLanesRef.current) refresh();
          return null;
        });
        setSavePending(false);
        if (updated) {
          setProject((p) => ({ ...p, name: updated.name, source: updated.source ?? p.source, updatedAt: updated.updatedAt }));
          setNameDraft((draft) => (draft.trim() === trimmed ? updated.name : draft));
        }
      });
  }, (name) => name.trim());

  // The Film cut's look (Writers Room → Prepare cut), removed from this timeline only. An edit like any other.
  const removeFinishing = () => commitLanes((prev) => ({ ...prev, finishing: null }), 'removal of the Film Look');

  const changeFrame = (frame) => commitLanes((prev) => ({ ...prev, frame }), 'frame change');

  const flushForRender = () => {
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = null;
    // Read the ref, not the render-closure `lanes`: an inspector field's onBlur
    // updates it synchronously, before React re-renders with the new lanes.
    if (conflict !== null) return Promise.resolve(false);
    // A name still being saved belongs to this render too, and its save must not land after the server's answer.
    if (!pendingLanesRef.current && !saveError) return writeTailRef.current.then(() => true);
    return saveTimeline(pendingLanesRef.current ?? lanes);
  };

  // The revision to ask for suggested edits of, with every edit of this page in it. Null when one could not be saved.
  const savedRevision = async () => ((await flushForRender()) ? updatedAtRef.current : null);

  /**
   * Shows the suggested edits that the user accepted, as one undoable edit. `accept(expectedUpdatedAt)` applies them on
   * the server and returns the saved project. Resolves false, without calling it, while this page has an unsaved edit.
   */
  const applySuggestedEdits = (accept) => queueWrite(async () => {
    if (pendingLanesRef.current) return false;
    const before = lanesRef.current;
    const saved = await accept(updatedAtRef.current);
    // An edit made meanwhile keeps the old revision, so its save reports the conflict instead of overwriting these.
    if (lanesRef.current !== before) return true;
    updatedAtRef.current = saved.updatedAt;
    setProject((p) => ({ ...p, updatedAt: saved.updatedAt, cutEditedAt: saved.updatedAt }));
    // All lanes: the save also moved the overlays and sounds attached to an edited clip.
    const savedLanes = { ...lanesOf(saved), frame: before.frame };
    savedFinishingRef.current = savedLanes.finishing;
    showLanes(savedLanes);
    setSelection(null);
    const id = recordUndo('suggested edits', { lanes: before });
    showBoardUndoToast('Suggested edits applied', () => undoFromToast(id));
    return true;
  });

  const selected = selection ? laneEntries(lanes, selection.lane)?.find((entry) => entry._key === selection.key) : null;

  return {
    project,
    loading,
    error,
    refresh,
    lanes,
    selection,
    selected,
    setSelection,
    updateLanes,
    attachmentEdit: { pending: attachmentEdit, apply: applyAttachmentEdit, cancel: cancelAttachmentEdit },
    entryName,
    patchLane,
    moveSegment,
    cutSegment,
    removeFromLane,
    sourceEdit,
    undoList: history,
    nameDraft,
    setNameDraft,
    renameProject,
    removeFinishing,
    storedCanvas,
    storedFps,
    changeFrame,
    metaFor,
    imageFor,
    clipsStatus,
    retryClips,
    isSegmentMissing,
    isOverlayMissing,
    isBedMissing,
    bedName,
    library: {
      libraryTab, setLibraryTab, collections, collectionId, setCollectionId, clipQuery, setClipQuery, clips, imageQuery, setImageQuery, stills,
      usedClipIds, musicTracks, musicStatus, retryMusic,
      addClip, addStill, addOverlay, addBed,
    },
    save: {
      saveError, hasConflict: conflict !== null, unsaved: pendingLanes !== null, savePending, routeGuard, retrySave, keepMyVersion, loadSavedVersion, discardAndExit, flushForRender,
      savedRevision, applySuggestedEdits,
    },
  };
}
