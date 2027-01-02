// Persist the active draft version's film look, frame, per-shot finishing effects and camera setups, one save at a time.

import { useCallback, useMemo, useRef, useState } from 'react';
import useDraftSlotSave from './useDraftSlotSave.js';
import { finishingState } from './draftSlotMerge.js';
import { fieldChanges, restoreChanges } from './undo/settingChanges.js';
import { restoreShots, shotChanges } from './undo/cutChanges.js';
import { isFilmLookNeutral, normalizeFilmLook } from '../../lib/filmLook.js';
import { mergeShotEffects, splitShotEffects } from '../../../../server/lib/film/shotText.js';
import { applyShotPatch, pruneShotFinishing } from '../../../../server/lib/film/shotFinishing.js';
import { rolledEndPatch, rolledStartPatch } from '../../../../server/lib/film/retime/rolledCutPatch.js';
import { isDefaultFrame, joinFraming, normalizeFrame, rolledFramings, splitFraming } from '../../../../server/lib/film/filmFrame.js';
import { clipSpeedRate } from '../../../../server/lib/musicVideo/musicVideoLayers.js';
import { saveWritersRoomFinishing } from '../../services/apiFilm';

// The settings that say how a take plays, as against those of the shot it is in.
const CLIP_FIELDS = ['clipStartSec', 'clipVolume', 'speedFps', 'reverse', 'holdLastFrame', 'mirror', 'framing', 'screenTravel'];

const applyShotPatches = (shots, patches) => Object.entries(patches ?? {})
  .reduce((next, [sceneId, patch]) => applyShotPatch(next, sceneId, patch), shots);

// Text fields, and the references picked with them: a prompt has its own undo while it is typed, so saving one is no undo step.
const TYPED_FIELDS = new Set(['prompt', 'motionPrompt', 'endFramePrompt', 'frameReferences', 'clipReferences']);
const withoutTyped = (values) => Object.fromEntries(Object.entries(values).filter(([field]) => !TYPED_FIELDS.has(field)));

/** What one commit changed, for an undo entry: `{ finishing, film }`, each only when it has a field (undo/settingChanges.js). */
function undoableChanges(before, after) {
  const shots = Object.entries(fieldChanges(before.shots, after.shots))
    .map(([id, change]) => [id, { before: withoutTyped(change.before), after: withoutTyped(change.after) }])
    .filter(([, change]) => Object.keys(change.after).length);
  const filmFields = ({ filmLook, frame, cameras }) => ({ film: { filmLook, frame, cameras } });
  return {
    ...(shots.length ? { finishing: Object.fromEntries(shots) } : {}),
    ...fieldChanges(filmFields(before), filmFields(after)),
  };
}

const withoutCamera = ({ before: { camera: _before, ...before }, after: { camera: _after, ...after } }) => ({ before, after });

/**
 * `state` with the recorded fields put back or made again; the same object when none of them has the recorded value.
 * A step that changed the camera setups and the shots' cameras is one change: when the setups were changed since, the
 * shots' cameras stay too, or a shot would point to a setup that is not there. `step` is for restoreShots().
 */
function restoreSlot(state, { finishing = {}, film }, direction, step) {
  const current = { film: { filmLook: state.filmLook, frame: state.frame, cameras: state.cameras } };
  const restored = film ? restoreChanges(current, { film }, direction) : current;
  const wanted = film?.[direction === 'redo' ? 'after' : 'before'];
  const setupsKept = wanted && 'cameras' in wanted && restored.film.cameras !== wanted.cameras;
  const shots = restoreShots(state.shots, setupsKept
    ? Object.fromEntries(Object.entries(finishing).map(([id, change]) => [id, withoutCamera(change)]))
    : finishing, direction, step);
  if (shots === state.shots && restored === current) return state;
  return { ...state, ...restored.film, shots, ...(restored.film.frame === state.frame ? {} : { frameEdited: true }) };
}

/**
 * `onRecord({ finishing, film })` runs once for each edit by hand that changed a setting, for the page's undo list. An edit that
 * is to show its own Undo has `announce: true` with them. `onPrune(ids)` runs when the settings of shots that left the script are
 * dropped for good.
 */
export default function useFilmFinishing({ work, onChange, ownSave, onConflict, onRecord, onPrune }) {
  const draftId = work.activeDraftVersionId;
  const stored = work.drafts?.find((draft) => draft.id === draftId)?.finishing;
  const server = finishingState(stored);
  const { filmLook: serverLook, frame: serverFrame, shots: serverShots, cameras: serverCameras } = server;

  // `liveLook` updates on every slider drag; `pending` holds the latest committed payload in flight.
  const [liveLook, setLiveLook] = useState(undefined);
  // Only what a slider drag changed, `{ [sceneId]: patch }`, so a change to another shot that arrives during the drag is kept.
  // `liveShotsRef` mirrors it for handlers that run between renders.
  const [liveShots, setLiveShots] = useState(null);
  const liveShotsRef = useRef(null);
  const { pending, inFlight, commit: commitSlot, saveStored, whenStored, retry, error } = useDraftSlotSave({
    work, draftId, slot: 'finishing', baseRevision: stored?.revision, label: 'Finishing', onChange, ownSave, onConflict,
    onSettled: () => setLiveLook(undefined),
    save: ({ draftId: id, body, baseRevision, options }) => saveWritersRoomFinishing(
      work.id, id, { filmLook: body.filmLook, frame: isDefaultFrame(body.frame) ? undefined : body.frame, shots: body.shots, cameras: body.cameras ?? undefined, baseRevision }, options,
    ),
  });

  const commit = (transform, version) => {
    setLiveLook(undefined);
    commitSlot(transform, { base: version ? finishingState(version.finishing) : server, version });
  };

  // An edit by hand: one commit, and one undo step when it changed something.
  const commitStep = (transform, { announce = false } = {}) => {
    let changes = {};
    commit((state) => {
      const next = transform(state);
      if (next !== state) changes = undoableChanges(state, next);
      return next;
    });
    if (changes.finishing || changes.film) onRecord?.(announce ? { ...changes, announce } : changes);
  };

  const setFilmLookLocal = useCallback((nextLook) => {
    const normalized = nextLook ? normalizeFilmLook(nextLook) : null;
    setLiveLook(normalized && !isFilmLookNeutral(normalized) ? normalized : null);
  }, []);

  const saveFilmLook = useCallback((nextLook) => {
    const normalized = nextLook ? normalizeFilmLook(nextLook) : null;
    const cleaned = normalized && !isFilmLookNeutral(normalized) ? normalized : null;
    commitStep((state) => ({ ...state, filmLook: cleaned }));
  }, [commit]);

  const saveFrame = useCallback((nextFrame) => {
    const frame = normalizeFrame(nextFrame);
    // The first request can still land after the user switches back to the stored frame.
    commitStep((state) => (isDefaultFrame(state.frame) && isDefaultFrame(frame) ? state : { ...state, frame, frameEdited: true }));
  }, [commit]);

  const withShots = (edit, onChanges) => (state) => {
    const shots = edit(state.shots);
    const changes = fieldChanges(state.shots, shots);
    if (!Object.keys(changes).length) return state;
    onChanges?.(changes);
    return { ...state, shots };
  };
  // Edits the shots in one save and returns the fields that changed, for the undo entry of a script edit (undo/settingChanges.js).
  const editShots = (edit, version) => {
    let changes = {};
    commit(withShots(edit, (made) => { changes = made; }), version);
    return changes;
  };
  // For settings that move between the drafts of the work with their script (undo/useUnsavedSettings.js): the saved entries of
  // one, an edit of the one on screen or about to be, and an edit of another one (useDraftSlotSave.js).
  const versions = {
    entriesOf: (version) => finishingState(version.finishing).shots,
    edit: editShots,
    editStored: (version, edit) => saveStored(version, withShots(edit), finishingState(version.finishing)),
    whenStored,
  };

  const patchShot = useCallback((sceneId, patch) => {
    commitStep((state) => ({ ...state, shots: applyShotPatch(state.shots, sceneId, patch) }));
  }, [commit]);

  // The same change as part of a script edit: it makes no undo step of its own, and its fields go on the script edit's entry.
  const patchShotWithScript = useCallback((sceneId, patch) => editShots((shots) => applyShotPatch(shots, sceneId, patch)), [commit]);

  // Puts the fields an edit changed back ('undo') or makes them again ('redo') in one save, and keeps a later change by hand.
  // `film` is the same for the film's own settings: `{ before, after }`. `step` says which cuts the edit moved (undo/cutChanges.js).
  // Returns the shot fields that changed.
  const restoreFields = useCallback((finishing, direction, film, step) => {
    let changes = {};
    commit((state) => {
      const next = restoreSlot(state, { finishing, film }, direction, step);
      changes = shotChanges(state.shots, next.shots, step?.cuts);
      return next;
    });
    return changes;
  }, [commit]);

  // One camera edit (filmCameraEdits.js) on `{ cameras, shots }`, saved with the rest of the slot so grade, frame and other shot settings stay as they are.
  const editCameras = useCallback((edit) => {
    commitStep((state) => {
      const next = edit(state);
      return next.cameras === state.cameras && next.shots === state.shots ? state : { ...state, cameras: next.cameras, shots: next.shots };
    });
  }, [commit]);

  // Ticks Hold last frame on every shot in `ids` in one save. False when they all hold already, so nothing was saved.
  const holdShots = useCallback((ids) => {
    const current = pending ? pending.shots : serverShots;
    if (!ids.some((id) => !current[id]?.holdLastFrame)) return false;
    commitStep((state) => ({ ...state, shots: ids.reduce((shots, id) => applyShotPatch(shots, id, { holdLastFrame: true }), state.shots) }));
    return true;
  }, [commit, pending, serverShots]);

  // Changes several shots in one save and one undo step, which offers its Undo at once. `patches` is `{ [sceneId]: patch }`, as what
  // one shot can take differs from the next (apply/shotSettingGroups.js).
  const applyToShots = useCallback((patches) => {
    commitStep(withShots((shots) => applyShotPatches(shots, patches)), { announce: true });
  }, [commit]);

  // Splitting a shot at `firstSec` moves what belonged to its end onto `toId` and copies what belonged to the whole shot.
  // A video take's source window is `[clipStartSec, clipStartSec + lengthSec × rate]`, read backwards when reversed,
  // so each half takes its own part of it and the picture does not jump at the cut.
  const splitShot = useCallback((fromId, toId, firstSec, { video = false, lengthSec } = {}) => (
    editShots((current) => {
      // A video shot with no saved finishing still needs the second half's clip start.
      if (!current[fromId] && !video) return current;
      const from = current[fromId] ?? {};
      const [firstEffects, secondEffects] = splitShotEffects(from, firstSec);
      const { filmLook, clipVolume, prompt, motionMode, motionPrompt, frameReferences, clipReferences, endFrame, endFramePrompt, startFrameLayout, clipStartSec, speedFps, reverse, holdLastFrame, screenTravel, mirror, framing, camera } = from;
      // Forward, the second half starts after the source the first one played. Reversed, the first half plays the
      // later part of the source, so its start moves and the second half keeps the original one.
      const laterStart = (sec) => Math.round(((clipStartSec ?? 0) + sec * clipSpeedRate({ speedFps })) * 1000) / 1000;
      const [firstFraming, secondFraming] = splitFraming(framing, firstSec / lengthSec);
      const shots = applyShotPatch(current, fromId, {
        ...firstEffects,
        framing: firstFraming,
        // The picture the shot ends on is now the second half's.
        endFrame: null, endFramePrompt: null,
        ...(video && reverse ? { clipStartSec: laterStart(lengthSec - firstSec) } : {}),
      });
      return applyShotPatch(shots, toId, {
        filmLook, clipVolume, prompt, motionMode, motionPrompt, frameReferences, clipReferences, endFrame, endFramePrompt, startFrameLayout, speedFps, reverse, holdLastFrame, screenTravel, mirror, framing: secondFraming, camera, ...secondEffects,
        ...(video ? { clipStartSec: reverse ? clipStartSec : laterStart(firstSec) } : {}),
      });
    })
  ), [commit]);

  // Each of `cuts` moves and both pictures stay where they are in film time. A cut is `{ shotId, delta, lengthSec, video, takeSec, previous }`:
  // shot `shotId` starts `delta` seconds later, now lasts `lengthSec` and plays a clip of `takeSec` seconds if `video`, and
  // `previous` is the same for the shot before it. Returns the changed fields, for the undo entry of the script edit, and what could not be kept.
  const rollCuts = useCallback((cuts) => {
    let lost = [];
    let changes = {};
    editShots((current) => {
      const sides = cuts.flatMap(({ previous, ...later }) => [
        { shotId: later.shotId, ...rolledStartPatch(current[later.shotId], later.delta, later) },
        { shotId: previous.shotId, ...rolledEndPatch(current[previous.shotId], later.delta, previous) },
      ]);
      lost = sides.flatMap((side) => side.lost.map((kind) => ({ shotId: side.shotId, kind })));
      const shots = rolledFramings(sides.reduce((next, side) => applyShotPatch(next, side.shotId, side.patch), current), cuts);
      changes = shotChanges(current, shots, cuts);
      return shots;
    });
    return { changes, lost };
  }, [commit]);

  // The opposite of `splitShot`: `keptId` now runs `firstSec + secondSec`, with `removedId` on `side` of it. Everything
  // not merged here stays the kept shot's, and the removed shot's own settings stay for Undo. `removedClip` says the
  // merged shot plays the removed shot's take, so the settings of that clip come with it. Returns the `changes` for Undo,
  // the `droppedGlitches`, whether the clip is `reversed`, and `heldSec`: how far it moves in the film for lack of
  // footage (`video`).
  const mergeShot = useCallback(({ keptId, removedId, side, firstSec, secondSec, video = false, removedClip = false }) => {
    let droppedGlitches = 0;
    let heldSec = 0;
    let reversed = false;
    const changes = editShots((current) => {
      const kept = current[keptId] ?? {};
      const removed = current[removedId] ?? {};
      const [first, second] = side === 'next' ? [kept, removed] : [removed, kept];
      const clip = removedClip ? removed : kept;
      const clipIsSecond = removedClip === (side === 'next');
      reversed = Boolean(clip.reverse);
      // The clip must play at the same film time. Forward it moves when the shot gains time before it; reversed,
      // when the shot gains time after it.
      const addedSec = clip.reverse ? (clipIsSecond ? 0 : secondSec) : (clipIsSecond ? firstSec : 0);
      const rate = clipSpeedRate(clip);
      const wanted = Math.round(((clip.clipStartSec ?? 0) - addedSec * rate) * 1000) / 1000;
      if (video && wanted < 0) heldSec = Math.round((-wanted / rate) * 1000) / 1000;
      if (!current[keptId] && !current[removedId]) return current;
      const { droppedGlitches: dropped = 0, ...effects } = mergeShotEffects(first, second, firstSec, { keepSecond: side === 'previous' });
      droppedGlitches = dropped;
      const framing = joinFraming(first.framing, second.framing);
      return applyShotPatch(current, keptId, {
        ...effects,
        endFrame: second.endFrame, endFramePrompt: second.endFramePrompt, keptStart: kept.keptStart ?? removed.keptStart,
        ...(removedClip ? Object.fromEntries(CLIP_FIELDS.map((field) => [field, removed[field]])) : {}),
        // One move for both when they are one, else the move of the shot whose clip plays.
        ...(framing ? { framing } : {}),
        ...(addedSec ? { clipStartSec: Math.max(0, wanted) } : {}),
      });
    });
    return { changes, droppedGlitches, heldSec, reversed };
  }, [commit]);

  // Drops the settings of shots no longer in the script; only ever called from an explicit click, so undoing a deletion keeps them.
  const pruneShots = useCallback((liveIds) => {
    const pruned = Object.keys(editShots((shots) => pruneShotFinishing(shots, liveIds)));
    if (pruned.length) onPrune?.(pruned);
  }, [commit]);

  const activeLook = liveLook !== undefined ? liveLook : (pending ? pending.filmLook : serverLook);
  const shownShots = pending ? pending.shots : serverShots;

  // A slider drag previews here (playback follows it) and commits once in `settleShot`.
  const previewShot = useCallback((sceneId, patch) => {
    const live = liveShotsRef.current;
    const before = live?.[sceneId];
    const next = { ...live, [sceneId]: { ...before, ...patch, ...(patch.textFields ? { textFields: { ...before?.textFields, ...patch.textFields } } : {}) } };
    liveShotsRef.current = next;
    setLiveShots(next);
  }, []);

  const settleShot = useCallback(() => {
    const next = liveShotsRef.current;
    if (!next) return;
    liveShotsRef.current = null;
    setLiveShots(null);
    commitStep((state) => ({ ...state, shots: applyShotPatches(state.shots, next) }));
  }, [commit]);

  const shots = useMemo(() => applyShotPatches(shownShots, liveShots), [shownShots, liveShots]);

  const frame = normalizeFrame(pending ? pending.frame : serverFrame);
  // Whether an undo entry can still change something. A slider drag in progress does not count, as it is not committed yet.
  const canRestore = (changes, direction) => {
    const state = pending ?? server;
    return restoreSlot(state, changes, direction) !== state;
  };
  return {
    filmLook: activeLook,
    shots,
    cameras: pending ? pending.cameras : serverCameras,
    frame,
    framePending: !!pending?.frameEdited,
    available: Boolean(draftId),
    // The saved slot's revision: Develop look refuses a plan previewed against an older one.
    revision: stored?.revision ?? null,
    busy: pending !== null,
    inFlight,
    error,
    retry,
    setFilmLookLocal,
    saveFilmLook,
    saveFrame,
    patchShot,
    patchShotWithScript,
    restoreFields,
    canRestore,
    editCameras,
    holdShots,
    applyToShots,
    splitShot,
    rollCuts,
    mergeShot,
    pruneShots,
    previewShot,
    settleShot,
    versions,
  };
}
