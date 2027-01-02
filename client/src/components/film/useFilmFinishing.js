// Persist the active draft version's film look, frame, per-shot finishing effects and camera setups, one save at a time.

import { useCallback, useMemo, useRef, useState } from 'react';
import useDraftSlotSave from './useDraftSlotSave.js';
import { finishingState } from './draftSlotMerge.js';
import { fieldChanges, restoreChanges } from './undo/settingChanges.js';
import { restoreShots, shotChanges } from './undo/cutChanges.js';
import { isFilmLookNeutral, normalizeFilmLook } from '../../lib/filmLook.js';
import { applyShotPatch, pruneShotFinishing } from '../../../../server/lib/film/shotFinishing.js';
import { mergeShotFinishing } from '../../../../server/lib/film/shotMergeCarry.js';
import { splitShotFinishing } from '../../../../server/lib/film/shotSplitCarry.js';
import { rollShotFinishing } from '../../../../server/lib/film/retime/rolledCutPatch.js';
import { isDefaultFrame, normalizeFrame } from '../../../../server/lib/film/filmFrame.js';
import { saveWritersRoomFinishing } from '../../services/apiFilm';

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

  // What a split, a moved cut and a merge do to the shots is in server/lib/film (shotSplitCarry.js, retime/rolledCutPatch.js and
  // shotMergeCarry.js), which the shot-edits API uses too. Each of these returns the changed fields, for the undo entry of the script edit.
  const splitShot = useCallback((fromId, toId, firstSec, { video = false, lengthSec } = {}) => (
    editShots((current) => splitShotFinishing(current, { fromId, toId, firstSec, lengthSec, video }))
  ), [commit]);

  // `cuts` are `rolledCuts`. `lost` is what could not be kept.
  const rollCuts = useCallback((cuts) => {
    let lost = [];
    let changes = {};
    editShots((current) => {
      const rolled = rollShotFinishing(current, cuts);
      lost = rolled.lost;
      changes = shotChanges(current, rolled.shots, cuts);
      return rolled.shots;
    });
    return { changes, lost };
  }, [commit]);

  // `merge` is `filmShotMerge`. Returns what `mergeShotFinishing` says of it beside the `changes`.
  const mergeShot = useCallback((merge) => {
    let outcome = {};
    const changes = editShots((current) => {
      const { shots, ...said } = mergeShotFinishing(current, merge);
      outcome = said;
      return shots;
    });
    return { changes, ...outcome };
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
