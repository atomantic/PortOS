// Persist the active draft version's film look, frame, per-shot finishing effects and camera setups, one save at a time.

import { useCallback, useMemo, useRef, useState } from 'react';
import useDraftSlotSave from './useDraftSlotSave.js';
import { fieldChanges, restoreChanges } from './undo/settingChanges.js';
import { isFilmLookNeutral, normalizeFilmLook } from '../../lib/filmLook.js';
import { mergeShotEffects, splitShotEffects } from '../../../../server/lib/film/shotText.js';
import { applyShotPatch, pruneShotFinishing } from '../../../../server/lib/film/shotFinishing.js';
import { rolledEndPatch, rolledStartPatch } from '../../../../server/lib/film/retime/rolledCutPatch.js';
import { isDefaultFrame, normalizeFrame } from '../../../../server/lib/film/filmFrame.js';
import { clipSpeedRate } from '../../../../server/lib/musicVideo/musicVideoLayers.js';
import { saveWritersRoomFinishing } from '../../services/apiFilm';

const EMPTY_SHOTS = {};

const applyShotPatches = (shots, patches) => Object.entries(patches ?? {})
  .reduce((next, [sceneId, patch]) => applyShotPatch(next, sceneId, patch), shots);

/** A version's stored slot as the edits below take it. */
const storedState = (stored) => ({
  filmLook: stored?.filmLook ?? null,
  frame: normalizeFrame(stored?.frame),
  shots: stored?.shots && typeof stored.shots === 'object' ? stored.shots : EMPTY_SHOTS,
  cameras: stored?.cameras ?? null,
});

export default function useFilmFinishing({ work, onChange, onConflict }) {
  const draftId = work.activeDraftVersionId;
  const stored = work.drafts?.find((draft) => draft.id === draftId)?.finishing;
  const server = storedState(stored);
  const { filmLook: serverLook, frame: serverFrame, shots: serverShots, cameras: serverCameras } = server;

  // `liveLook` updates on every slider drag; `pending` holds the latest committed payload in flight.
  const [liveLook, setLiveLook] = useState(undefined);
  // Only what a slider drag changed, `{ [sceneId]: patch }`, so a change to another shot that arrives during the drag is kept.
  // `liveShotsRef` mirrors it for handlers that run between renders.
  const [liveShots, setLiveShots] = useState(null);
  const liveShotsRef = useRef(null);
  const { pending, inFlight, commit: commitSlot, whenStored, retry, error } = useDraftSlotSave({
    work, draftId, slot: 'finishing', baseRevision: stored?.revision, label: 'Finishing', onChange, onConflict,
    onSettled: () => setLiveLook(undefined),
    save: ({ draftId: id, body, baseRevision }) => saveWritersRoomFinishing(
      work.id, id, { filmLook: body.filmLook, frame: isDefaultFrame(body.frame) ? undefined : body.frame, shots: body.shots, cameras: body.cameras ?? undefined, baseRevision }, { silent: true },
    ),
  });

  const commit = (transform, version) => {
    setLiveLook(undefined);
    commitSlot(transform, { base: version ? storedState(version.finishing) : server, version });
  };

  const setFilmLookLocal = useCallback((nextLook) => {
    const normalized = nextLook ? normalizeFilmLook(nextLook) : null;
    setLiveLook(normalized && !isFilmLookNeutral(normalized) ? normalized : null);
  }, []);

  const saveFilmLook = useCallback((nextLook) => {
    const normalized = nextLook ? normalizeFilmLook(nextLook) : null;
    const cleaned = normalized && !isFilmLookNeutral(normalized) ? normalized : null;
    commit((state) => ({ ...state, filmLook: cleaned }));
  }, [commit]);

  const saveFrame = useCallback((nextFrame) => {
    const frame = normalizeFrame(nextFrame);
    // The first request can still land after the user switches back to the stored frame.
    commit((state) => (isDefaultFrame(state.frame) && isDefaultFrame(frame) ? state : { ...state, frame, frameEdited: true }));
  }, [commit]);

  // Edits the shots in one save and returns the fields that changed, for the undo entry of a script edit (undo/settingChanges.js).
  // `version` is another draft of the work to edit instead of the open one (useDraftSlotSave.js).
  const editShots = (edit, version) => {
    let changes = {};
    commit((state) => {
      const shots = edit(state.shots);
      if (shots === state.shots) return state;
      changes = fieldChanges(state.shots, shots);
      return { ...state, shots };
    }, version);
    return changes;
  };

  const patchShot = useCallback((sceneId, patch) => editShots((shots) => applyShotPatch(shots, sceneId, patch)), [commit]);

  // Puts the fields a script edit changed back ('undo') or makes them again ('redo') in one save, and keeps a later change by hand.
  const restoreFields = useCallback((changes, direction) => {
    editShots((shots) => restoreChanges(shots, changes, direction));
  }, [commit]);

  // One camera edit (filmCameraEdits.js) on `{ cameras, shots }`, saved with the rest of the slot so grade, frame and other shot settings stay as they are.
  const editCameras = useCallback((edit) => {
    commit((state) => {
      const next = edit(state);
      return next.cameras === state.cameras && next.shots === state.shots ? state : { ...state, cameras: next.cameras, shots: next.shots };
    });
  }, [commit]);

  // Ticks Hold last frame on every shot in `ids` in one save. False when they all hold already, so nothing was saved.
  const holdShots = useCallback((ids) => {
    const current = pending ? pending.shots : serverShots;
    if (!ids.some((id) => !current[id]?.holdLastFrame)) return false;
    commit((state) => ({ ...state, shots: ids.reduce((shots, id) => applyShotPatch(shots, id, { holdLastFrame: true }), state.shots) }));
    return true;
  }, [commit, pending, serverShots]);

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
      const shots = applyShotPatch(current, fromId, {
        ...firstEffects,
        // The picture the shot ends on is now the second half's.
        endFrame: null, endFramePrompt: null,
        ...(video && reverse ? { clipStartSec: laterStart(lengthSec - firstSec) } : {}),
      });
      return applyShotPatch(shots, toId, {
        filmLook, clipVolume, prompt, motionMode, motionPrompt, frameReferences, clipReferences, endFrame, endFramePrompt, startFrameLayout, speedFps, reverse, holdLastFrame, screenTravel, mirror, framing, camera, ...secondEffects,
        ...(video ? { clipStartSec: reverse ? clipStartSec : laterStart(firstSec) } : {}),
      });
    })
  ), [commit]);

  // The cut into `shotId` moves `delta` seconds and both pictures stay where they are in film time. `previous` is the
  // shot before the cut. Returns the changed fields, for the undo entry of the script edit, and what could not be kept.
  const rollShotStart = useCallback((shotId, delta, { previous, ...later } = {}) => {
    let lost = [];
    const changes = editShots((current) => {
      const sides = [{ shotId, ...rolledStartPatch(current[shotId], delta, later) }];
      if (previous) sides.push({ shotId: previous.shotId, ...rolledEndPatch(current[previous.shotId], delta, previous) });
      lost = sides.flatMap((side) => side.lost.map((kind) => ({ shotId: side.shotId, kind })));
      const shots = sides.reduce((next, side) => applyShotPatch(next, side.shotId, side.patch), current);
      return Object.keys(fieldChanges(current, shots)).length ? shots : current;
    });
    return { changes, lost };
  }, [commit]);

  // The opposite of `splitShot`: `keptId` now runs `firstSec + secondSec`, with `removedId` on `side` of it. Everything
  // not merged here stays the kept shot's, and the removed shot's own settings stay for Undo. Returns the `changes` for
  // Undo, the `droppedGlitches`, and `heldSec`: how far the kept clip moves in the film for lack of footage (`video`).
  const mergeShot = useCallback(({ keptId, removedId, side, firstSec, secondSec, video = false }) => {
    let droppedGlitches = 0;
    let heldSec = 0;
    const changes = editShots((current) => {
      const kept = current[keptId] ?? {};
      const removed = current[removedId] ?? {};
      const [first, second] = side === 'next' ? [kept, removed] : [removed, kept];
      // The kept clip must play at the same film time. Forward it moves when the shot gains time before it; reversed,
      // when the shot gains time after it.
      const addedSec = kept.reverse ? (side === 'next' ? secondSec : 0) : (side === 'previous' ? firstSec : 0);
      const rate = clipSpeedRate(kept);
      const wanted = Math.round(((kept.clipStartSec ?? 0) - addedSec * rate) * 1000) / 1000;
      if (video && wanted < 0) heldSec = Math.round((-wanted / rate) * 1000) / 1000;
      if (!current[keptId] && !current[removedId]) return current;
      const { droppedGlitches: dropped = 0, ...effects } = mergeShotEffects(first, second, firstSec, { keepSecond: side === 'previous' });
      droppedGlitches = dropped;
      return applyShotPatch(current, keptId, {
        ...effects,
        endFrame: second.endFrame, endFramePrompt: second.endFramePrompt, keptStart: kept.keptStart ?? removed.keptStart,
        ...(addedSec ? { clipStartSec: Math.max(0, wanted) } : {}),
      });
    });
    return { changes, droppedGlitches, heldSec };
  }, [commit]);

  // Drops the settings of shots no longer in the script; only ever called from an explicit click, so undoing a deletion keeps them.
  const pruneShots = useCallback((liveIds) => {
    commit((state) => {
      const shots = pruneShotFinishing(state.shots, liveIds);
      return shots === state.shots ? state : { ...state, shots };
    });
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
    commit((state) => ({ ...state, shots: applyShotPatches(state.shots, next) }));
  }, [commit]);

  const shots = useMemo(() => applyShotPatches(shownShots, liveShots), [shownShots, liveShots]);

  const frame = normalizeFrame(pending ? pending.frame : serverFrame);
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
    restoreFields,
    editCameras,
    holdShots,
    splitShot,
    rollShotStart,
    mergeShot,
    pruneShots,
    previewShot,
    settleShot,
    editShots,
    whenStored,
  };
}
