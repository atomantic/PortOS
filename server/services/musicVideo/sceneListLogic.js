/** Music Video board edits, including scene order, shot timing, and lyric-word cuts. */
import { normalizeClipSound } from '../../lib/musicVideo/musicVideoClipSound.js';
import { assertMusicVideoMediaSelections } from '../../lib/musicVideo/musicVideoMediaPolicy.js';
import { randomUUID } from 'node:crypto';
import { ServerError } from '../../lib/errorHandler.js';
import { musicVideoSceneCreateSchema, musicVideoSceneUpdateSchema } from '../../lib/musicVideo/musicVideoValidation.js';
import { joinShotCode, keepCodeClipWithItsClip, normalizeShotCode } from '../../lib/musicVideo/musicVideoShotCode.js';
import { isPerformanceScene, planShotSplit, shotSplitLimit } from '../../lib/musicVideo/musicVideoShotTiming.js';
import { absorbSceneTakes, adoptReturnedClip, ensureSceneTakes, TAKE_SLOT } from './takes.js';
import { filmLookFromInput } from '../../lib/film/filmLook.js';
import { normalizeTemplateEffects } from '../../lib/musicVideo/musicVideoTemplateEffects.js';
import { stillMoveForCamera } from '../../lib/cameraMovements.js';
import { withOwnSpan } from '../../lib/musicVideo/musicVideoLayers.js';
import { plannedCutEffect, plannedTransitions } from '../../lib/musicVideo/musicVideoCutEffects.js';
import { isWholeShotSignal } from '../../lib/musicVideo/signalTuning.js';
import { MUSIC_VIDEO_SHOT_GLITCH_LIMIT } from '../../lib/musicVideo/musicVideoTransitions.js';
import { round3 } from '../../lib/primitives/roundNumber.js';
import { MUSIC_VIDEO_EDGED_WIPES, sceneWipe, varyWipes } from '../../lib/musicVideo/musicVideoWipes.js';
import { anchorShotsToSungLyrics, carryShotLocks, carryStoryboardApproval, dropStaleStoryboardRows, shotLocks } from './productionReview.js';
import { cuesSungWithin, lyricAnchorOnset, lyricWordCuts, sungLyricTextWithin } from '../../lib/musicVideo/musicVideoLyricAnchors.js';
import { normalizeShotSheet } from '../../lib/musicVideo/musicVideoShotSheet.js';
import { joinedOpening, openingPiece } from '../../lib/musicVideo/openingShotEdits.js';
import { coldOpenPlan, coldOpenScenes, isPreMusicShot, normalizePreMusic, PRE_MUSIC_DURATION_RANGE, songScenes, timedSongScenes } from '../../lib/musicVideo/musicVideoColdOpen.js';
import { fillSceneFromCameo, findMusicVideoCameo, cameoStillFor } from '../../lib/musicVideo/musicVideoCameos.js';
import { SCENE_SHOT_EDIT_FIELDS, replanCarry, splitSeedInput, splitSeedPatch } from '../../lib/musicVideo/sceneFieldRules.js';
import { resolveSourceTake } from '../../lib/musicVideo/musicVideoSourceTake.js';
import { touchProjectRecord } from './projects/projectRecordUpdate.js';

/** safeParse a scene payload, throwing a 400 ServerError with field detail on failure. */
function parseSceneOrThrow(schema, input) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new ServerError(
      `Scene validation failed: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(', ')}`,
      { status: 400, code: 'VALIDATION_ERROR' },
    );
  }
  return parsed.data;
}

/** Default runtime fields for a scene the director (or planner) didn't supply. */
function buildScene(input, { order }) {
  return {
    sceneId: `mvs-${randomUUID()}`,
    order,
    label: input.label ?? '',
    sectionLabel: input.sectionLabel ?? null,
    startSec: input.startSec ?? null,
    endSec: input.endSec ?? null,
    beatAligned: input.beatAligned ?? false,
    ...(input.beatNeedsReview ? { beatNeedsReview: true } : {}),
    ...(input.pacingCut ? { pacingCut: true } : {}),
    prompt: input.prompt ?? '',
    framePrompt: input.framePrompt ?? null,
    // #8964: a new shot never silently repeats its clip to fill a span — looping
    // is an explicit choice. (Pre-#8964 scenes carry no `loop` key and keep the
    // legacy loop-to-fill render; see render.js#sceneLoops.)
    loop: input.loop ?? false,
    sectionIndex: input.sectionIndex ?? null,
    lyricText: input.lyricText ?? null,
    ...(input.lyricAnchor ? { lyricAnchor: input.lyricAnchor } : {}),
    visualIntent: input.visualIntent ?? null,
    ...(input.voiceOverProposal ? { voiceOverProposal: input.voiceOverProposal } : {}),
    ...(input.frameReferenceIds ? { frameReferenceIds: input.frameReferenceIds } : {}),
    ...(input.clipReferenceIds ? { clipReferenceIds: input.clipReferenceIds } : {}),
    ...(input.omittedCatalogSubjectIds?.length ? { omittedCatalogSubjectIds: input.omittedCatalogSubjectIds } : {}),
    ...(input.researchReferences?.length ? { researchReferences: input.researchReferences } : {}),
    ...(input.setReference ? { setReference: input.setReference } : {}),
    ...(input.characterVariant ? { characterVariant: input.characterVariant } : {}),
    // #8985: what a composed render shows for this span (render.js#sceneLayer).
    visualLayer: input.visualLayer ?? 'footage',
    stillMove: input.stillMove ?? 'hold',
    // #10589: the planned camera move (absent on hand-added and pre-#10589 shots).
    ...(input.camera ? { camera: input.camera } : {}),
    cardText: input.cardText ?? null,
    ...(input.codeOverlay ? { codeOverlay: true } : {}),
    ...(input.codeClip ? { codeClip: true } : {}),
    ...(normalizeShotCode(input.code) ? { code: normalizeShotCode(input.code) } : {}),
    ...(input.frameFit ? { frameFit: input.frameFit } : {}),
    ...(input.speedFps ? { speedFps: input.speedFps } : {}),
    ...(input.offsetFrames ? { offsetFrames: input.offsetFrames } : {}),
    ...(input.clipLengthSec ? { clipLengthSec: input.clipLengthSec } : {}),
    ...(input.clipModelId ? { clipModelId: input.clipModelId } : {}),
    ...(input.reverse ? { reverse: true } : {}),
    ...(input.mirror ? { mirror: true } : {}),
    ...(input.screenTravel ? { screenTravel: input.screenTravel } : {}),
    ...(input.holdLastFrame ? { holdLastFrame: true } : {}),
    ...(input.filmLook ? { filmLook: filmLookFromInput(input.filmLook) } : {}),
    ...(input.templateEffects ? { templateEffects: normalizeTemplateEffects(input.templateEffects) } : {}),
    ...(input.transitionInPlacement ? { transitionInPlacement: input.transitionInPlacement } : {}),
    ...(input.transitionOutPlacement ? { transitionOutPlacement: input.transitionOutPlacement } : {}),
    ...(input.transitionIn ? { transitionIn: input.transitionIn } : {}),
    ...(input.transitionOut ? { transitionOut: input.transitionOut } : {}),
    ...(input.wipeIn ? { wipeIn: input.wipeIn } : {}),
    ...(input.wipeOut ? { wipeOut: input.wipeOut } : {}),
    ...(input.glitches?.length ? { glitches: input.glitches } : {}),
    ...(input.cutEffect ? { cutEffect: input.cutEffect } : {}),
    ...(input.imageEffect ? { imageEffect: input.imageEffect } : {}),
    ...(input.imageEffectSec ? { imageEffectSec: input.imageEffectSec } : {}),
    ...(input.photoSequence ? { photoSequence: input.photoSequence } : {}),
    ...(input.imageTreatments?.length ? { imageTreatments: input.imageTreatments } : {}),
    cardColor: input.cardColor ?? null,
    ...(input.textZone ? { textZone: input.textZone } : {}),
    ...(input.lyricRole ? { lyricRole: input.lyricRole } : {}),
    ...(input.lyricSize ? { lyricSize: input.lyricSize } : {}),
    ...(input.preMusic ? { preMusic: normalizePreMusic(input.preMusic) } : {}),
    ...(normalizeClipSound(input.clipSound) ? { clipSound: normalizeClipSound(input.clipSound) } : {}),
    // #8977: cutaway (any image-to-video lane) unless the director asks for a
    // lip-synced performance shot, which only a source-audio provider renders.
    shotMode: input.shotMode ?? 'cutaway',
    ...(input.performanceSpeaker ? { performanceSpeaker: input.performanceSpeaker } : {}),
    ...(input.performanceStyle === 'music' ? { performanceStyle: 'music' } : {}),
    ...(input.coverage === 'sequence' ? { coverage: 'sequence' } : {}),
    ...(input.sourceTake ? { sourceTake: input.sourceTake } : {}),
    ...(input.panelId ? { panelId: input.panelId, panelRev: input.panelRev ?? null, panelArt: input.panelArt ?? null } : {}),
    referenceImageId: null,
    videoHistoryId: null,
    // #8965 — immutable candidate takes; the two slot fields above are the
    // director's selection among them (see takes.js).
    takes: [],
  };
}

/**
 * Stored scene order is time order: the timed shots are stable-sorted by
 * startSec into the slots timed shots already occupy, untimed shots (a lead-in
 * or a not-yet-placed shot) keep their position, and `order` equals the index.
 * Returns the SAME array when it already holds that, so callers can detect a
 * no-op by identity.
 */
export function sceneListInTimeOrder(scenes) {
  const list = Array.isArray(scenes) ? scenes : [];
  // A shot moved into the opening may retain its old song times. They are dormant there.
  const hasSongStart = scene => !isPreMusicShot(scene) && Number.isFinite(scene?.startSec);
  const timed = list.filter(hasSongStart);
  const sortedTimed = timed.map((scene, i) => ({ scene, i })).sort((a, b) => a.scene.startSec - b.scene.startSec || a.i - b.i);
  let next = 0;
  const placed = list.map((scene) => (hasSongStart(scene) ? sortedTimed[next++].scene : scene));
  const inOrder = placed.every((scene, at) => scene === list[at] && scene.order === at);
  return inOrder ? list : placed.map((scene, at) => (scene.order === at ? scene : { ...scene, order: at }));
}

/**
 * `after` with every shot that returned to the clip of a shot no longer on the board (a delete, merge or re-plan)
 * still playing that clip. A return whose link names a removed return points at the clip's own shot instead.
 */
function keepReturnedClips(before, after) {
  const ids = new Set(after.map((scene) => scene.sceneId));
  return after.map((scene) => {
    if (!scene.sourceTake || resolveSourceTake(scene, after)) return scene;
    const prior = before.find((old) => old.sceneId === scene.sceneId);
    const played = resolveSourceTake({ ...scene, startSec: prior?.startSec, endSec: prior?.endSec }, before);
    if (!played) return scene;
    return ids.has(played.source.sceneId)
      ? { ...scene, sourceTake: { sceneId: played.source.sceneId, offsetSec: played.offsetSec } }
      : adoptReturnedClip(scene, played, played.offsetSec);
  });
}

/** Where a new scene goes: before the first timed scene that starts after it; untimed scenes go last. */
function insertByTime(scenes, scene) {
  const at = scene.startSec;
  const idx = typeof at === 'number' ? scenes.findIndex((s) => typeof s.startSec === 'number' && s.startSec > at) : -1;
  return idx < 0 ? [...scenes, scene] : [...scenes.slice(0, idx), scene, ...scenes.slice(idx)];
}

/**
 * Add a scene to the board at its time. Validates the input, assigns a sceneId and
 * renumbers order. Returns `{ project, scene }`. A thin single-item wrapper
 * over `addScenes` so the validate/build/order logic lives in exactly one
 * place.
 */
export function addScene(project, sceneInput) {
  const { project: next, scenes } = addScenes(project, [sceneInput]);
  return { project: next, scene: scenes[0] };
}

/**
 * Add several scenes to the board in one pass (the autonomous planner,
 * #1855) — a single `touch`/persist instead of N sequential addScene calls, so
 * a 10-section plan is one write (and one peer-sync emit) instead of ten.
 * A timed scene goes in at its time, so the board stays in song order; an
 * untimed one is appended. Returns `{ project, scenes }` (the newly-created
 * scenes, in input order).
 */
export function addScenes(project, sceneInputs) {
  const list = Array.isArray(sceneInputs) ? sceneInputs : [];
  let scenes = project.scenes || [];
  const ids = [];
  for (const input of list) {
    const data = parseSceneOrThrow(musicVideoSceneCreateSchema, input);
    const scene = buildScene(data, { order: 0 });
    ids.push(scene.sceneId);
    scenes = insertByTime(scenes, scene);
  }
  scenes = scenes.map((s, i) => (s.order === i ? s : { ...s, order: i }));
  const next = touchProjectRecord(project, { scenes });
  return { project: next, scenes: ids.map((id) => scenes.find((s) => s.sceneId === id)) };
}

// A rewrite of these fields makes a baked direction clause unsafe to send until
// the treatment is applied again. visualLayer defaults to footage when omitted.
const DIRECTION_STALE_FIELDS = ['prompt', 'framePrompt', 'visualIntent', 'visualLayer', 'shotSheet'];

const stableValue = (value) => {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
  return value ?? null;
};

const staleFieldValue = (field, value) => {
  if (field === 'visualLayer') return value || 'footage';
  if (field === 'shotSheet') return value && typeof value === 'object' ? stableValue(value) : null;
  if (typeof value === 'string') return value.trim() || null;
  return value ?? null;
};

function markDirectionStale(prior, next) {
  if (!next?.direction) return next;
  const changed = DIRECTION_STALE_FIELDS.some((field) => JSON.stringify(staleFieldValue(field, prior?.[field])) !== JSON.stringify(staleFieldValue(field, next[field])));
  if (!changed || next.direction.stale === true) return next;
  return { ...next, direction: { ...next.direction, stale: true } };
}

// A re-planned shot matches an old one when both edges agree within 10 ms.
const SPAN_EPS_SEC = 0.01;
const sameSpan = (a, b) => typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) < SPAN_EPS_SEC;

// What a shot replaced by a new plan keeps from the one it takes the place of: its id, picked media and finish.
function carryOver(prior, fresh) {
  return markDirectionStale(prior, { ...fresh, ...replanCarry(prior) });
}

/**
 * Replace the whole board with freshly planned scenes (AI Plan "Replace").
 * A new shot whose time span matches an old scene (within 10 ms) inherits that
 * scene's id, direction, reference frame, selected clip and takes, so the
 * generated work and treatment direction keyed to the id survive the re-plan.
 * Shots before the song (`preMusic`) match an old one by panel, else by place.
 * Returns `{ project, scenes, replaced }` (`replaced` = the old shots it replaced).
 */
export function replaceScenes(project, sceneInputs, { matchPanel = false } = {}) {
  const list = Array.isArray(sceneInputs) ? sceneInputs : [];
  // A plan covers the song. Shots before it come in front: from the plan when
  // it has some (a storyboard's opening beats), else the cold open stays,
  // minus any shot whose panel the plan now puts on the song.
  const parsed = list.map((input) => buildScene(parseSceneOrThrow(musicVideoSceneCreateSchema, input), { order: 0 }));
  const coldInputs = parsed.filter(isPreMusicShot);
  const songInputs = parsed.filter((scene) => !isPreMusicShot(scene));
  const priorCold = coldOpenScenes(project);
  const existing = songScenes(project);
  const songPanels = new Set(songInputs.map((scene) => scene.panelId).filter(Boolean));
  let coldOpen = priorCold.filter((scene) => !scene.panelId || !songPanels.has(scene.panelId));
  if (coldInputs.length) {
    const claimedCold = new Set();
    coldOpen = coldInputs.map((fresh, index) => {
      const prior = priorCold.find((old) => !claimedCold.has(old.sceneId) && old.panelId && old.panelId === fresh.panelId)
        || (!fresh.panelId && priorCold[index] && !claimedCold.has(priorCold[index].sceneId) ? priorCold[index] : null);
      if (!prior) return fresh;
      claimedCold.add(prior.sceneId);
      // The length is the plan's; the sound picked for the shot stays.
      return { ...carryOver(prior, fresh), preMusic: normalizePreMusic({ ...prior.preMusic, durationSec: fresh.preMusic.durationSec }) };
    });
  }
  const claimed = new Set();
  const scenes = songInputs.map((fresh) => {
    const prior = (matchPanel && fresh.panelId && existing.find((old) => !claimed.has(old.sceneId) && old.panelId === fresh.panelId))
      || existing.find((old) => !claimed.has(old.sceneId) && (!matchPanel || !old.panelId || old.panelId === fresh.panelId)
        && sameSpan(old.startSec, fresh.startSec) && sameSpan(old.endSec, fresh.endSec));
    if (!prior) return fresh;
    claimed.add(prior.sceneId);
    return carryOver(prior, fresh);
  });
  // Rows bound to shots the new plan dropped go with them.
  const board = keepReturnedClips(project.scenes || [], [...coldOpen, ...scenes])
    .map((scene, order) => (scene.order === order ? scene : { ...scene, order }));
  return {
    project: dropStaleStoryboardRows(touchProjectRecord(project, { scenes: board })),
    scenes: coldInputs.length ? board : board.slice(coldOpen.length),
    replaced: existing.length + (coldInputs.length ? priorCold.length : priorCold.length - coldOpen.length),
  };
}

/** Whether a timed song shot's midpoint lies inside one of `ranges` (`[{ startSec, endSec }]`, end exclusive). */
function shotInSections(scene, ranges) {
  if (isPreMusicShot(scene) || !Number.isFinite(scene?.startSec) || !(scene.endSec > scene.startSec)) return false;
  const mid = (scene.startSec + scene.endSec) / 2;
  return ranges.some((range) => mid >= range.startSec && mid < range.endSec);
}

const overlapsShot = (a, b) => a.startSec < b.endSec - SPAN_EPS_SEC && b.startSec < a.endSec - SPAN_EPS_SEC;

/** The shots in the chosen sections a section re-plan keeps as they are: those whose still is locked. */
export function lockedShotsInSections(project, ranges) {
  const locks = shotLocks(project) || {};
  return songScenes(project).filter((scene) => locks[scene.sceneId] === 'locked' && shotInSections(scene, ranges));
}

/** Planned shots that leave a kept (locked) shot alone: one overlapping it is dropped. */
export const plannedAroundShots = (planned, kept) => planned.filter((shot) => !kept.some((scene) => overlapsShot(shot, scene)));

/**
 * Re-plan only the chosen song sections (AI Plan "Replace" with sections, #24589).
 * The board shots whose midpoint lies in `ranges` are replaced by the planned
 * shots, a span match carrying its id and media over as `replaceScenes` does.
 * A locked shot in the range stays with its prompt and still, and planned shots
 * overlapping it are dropped. Every other shot is left as it was (only its
 * board `order` follows the new list). Returns `{ project, scenes, replaced }`.
 */
export function replaceSectionScenes(project, sceneInputs, { ranges }) {
  const kept = lockedShotsInSections(project, ranges);
  const keptIds = new Set(kept.map((scene) => scene.sceneId));
  const targets = songScenes(project).filter((scene) => !keptIds.has(scene.sceneId) && shotInSections(scene, ranges));
  const targetIds = new Set(targets.map((scene) => scene.sceneId));
  const planned = plannedAroundShots(Array.isArray(sceneInputs) ? sceneInputs : [], kept)
    .map((input) => buildScene(parseSceneOrThrow(musicVideoSceneCreateSchema, input), { order: 0 }));
  const claimed = new Set();
  const fresh = planned.map((scene) => {
    const prior = targets.find((old) => !claimed.has(old.sceneId) && sameSpan(old.startSec, scene.startSec) && sameSpan(old.endSec, scene.endSec));
    if (!prior) return scene;
    claimed.add(prior.sceneId);
    return carryOver(prior, scene);
  });
  let board = (project.scenes || []).filter((scene) => !targetIds.has(scene.sceneId));
  for (const scene of fresh) board = insertByTime(board, scene);
  board = keepReturnedClips(project.scenes || [], board).map((scene, order) => (scene.order === order ? scene : { ...scene, order }));
  const ids = new Set(fresh.map((scene) => scene.sceneId));
  // Shots locked before stay locked by their own lock, even one a whole-board approval covered.
  return {
    project: carryShotLocks(project, dropStaleStoryboardRows(touchProjectRecord(project, { scenes: board }))),
    scenes: board.filter((scene) => ids.has(scene.sceneId)),
    replaced: targets.length,
  };
}

/**
 * Apply a storyboard sync plan (lib/storyboardShotSync.js): each panel's shot
 * in board order, an existing one patched in place (so everything the shot
 * owns stays) and a new one built from the panel, then the shots the plan
 * removes dropped. A shot the plan could not remove stays where its time puts
 * it. The draft rows follow their shots' new spans and sung lines. Returns
 * `{ project, scenes, added, removed }`.
 */
export function applyStoryboardShotSync(project, plan) {
  const byId = new Map((project.scenes || []).map((scene) => [scene.sceneId, scene]));
  const added = [];
  const synced = plan.shots.map((shot) => {
    if (!shot.sceneId) {
      const fresh = buildScene(parseSceneOrThrow(musicVideoSceneCreateSchema, shot.input), { order: 0 });
      added.push(fresh.sceneId);
      return fresh;
    }
    const prior = byId.get(shot.sceneId);
    if (!prior) throw new ServerError('A shot changed since the sync was planned. Check it again.', { status: 409, code: 'SHOTS_CHANGED' });
    const patch = 'preMusic' in shot.patch ? { ...shot.patch, preMusic: normalizePreMusic(shot.patch.preMusic) } : shot.patch;
    return keepAnchorOnItsWord(prior, { ...prior, ...patch }, project.lyricCues);
  });
  const removing = new Set(plan.removed.filter((shot) => !shot.blocked).map((shot) => shot.sceneId));
  const kept = plan.removed.filter((shot) => shot.blocked).map((shot) => byId.get(shot.sceneId)).filter(Boolean);
  const cold = [...synced.filter(isPreMusicShot), ...kept.filter(isPreMusicShot)];
  const song = [...synced.filter((scene) => !isPreMusicShot(scene)), ...kept.filter((scene) => !isPreMusicShot(scene))]
    .map((scene, index) => ({ scene, index }))
    .sort((a, b) => (a.scene.startSec ?? Infinity) - (b.scene.startSec ?? Infinity) || a.index - b.index)
    .map(({ scene }) => scene);
  const scenes = keepReturnedClips(project.scenes || [], [...cold, ...song]).map((scene, order) => (scene.order === order ? scene : { ...scene, order }));
  const retimed = plan.shots.filter((shot) => shot.sceneId && shot.retimed).map((shot) => shot.sceneId);
  const next = dropStaleStoryboardRows(touchProjectRecord(project, { scenes }));
  return {
    project: retimed.length ? anchorShotsToSungLyrics(next, retimed) : next,
    scenes,
    added,
    removed: [...removing],
  };
}

/**
 * A shot linked to another roster cameo (or variant) trades the still it
 * inherited for the new cameo's; a shot with its own still keeps it (#14821).
 */
function linkSceneCameo(project, before, after) {
  const cameoId = after.cameoId || null;
  const cameo = findMusicVideoCameo(project, cameoId);
  if (cameoId && !cameo) throw new ServerError('Cameo not found', { status: 404, code: 'NOT_FOUND' });
  const variantId = cameo ? after.cameoVariantId || null : null;
  if (variantId && !(cameo.variants || []).some((v) => v.variantId === variantId)) {
    throw new ServerError('That variant is not on this cameo', { status: 400, code: 'VALIDATION_ERROR' });
  }
  const linked = { ...after, cameoId, cameoVariantId: variantId };
  if (!cameoId) { delete linked.cameoId; delete linked.cameoVariantId; delete linked.cameoLabel; }
  else if (!variantId) delete linked.cameoVariantId;
  const relinked = before.cameoId !== cameoId || (before.cameoVariantId || null) !== variantId;
  return relinked ? fillSceneFromCameo(linked, cameoStillFor(cameo, variantId)) : linked;
}

/**
 * Apply a patch to a single scene. Returns `{ project, updated }`. Throws if the
 * scene id is unknown.
 */
export function applySceneUpdate(project, sceneId, patch) {
  const parsed = parseSceneOrThrow(musicVideoSceneUpdateSchema, patch);
  const scenes = project.scenes || [];
  const idx = scenes.findIndex((s) => s.sceneId === sceneId);
  if (idx < 0) throw new ServerError('Scene not found', { status: 404, code: 'NOT_FOUND' });
  // Done is an independent marker. Its small patch must not replace another
  // tab's current direction, while full sheet rewrites and null still replace.
  const checkedOnly = parsed.shotSheet && Object.keys(parsed.shotSheet).length === 1 && typeof parsed.shotSheet.checked === 'boolean';
  const { shotSheetFields, ...fields } = parsed;
  const sheet = shotSheetFields || checkedOnly
    ? { ...scenes[idx].shotSheet, ...(shotSheetFields || fields.shotSheet) } : fields.shotSheet;
  const planned = shotSheetFields || 'shotSheet' in fields ? { ...fields, shotSheet: normalizeShotSheet(sheet) } : fields;
  // A shot's own look is stored complete; null returns it to the video's look.
  const looked = 'filmLook' in planned ? { ...planned, filmLook: planned.filmLook ? filmLookFromInput(planned.filmLook) : null } : planned;
  const finished = 'templateEffects' in looked ? { ...looked, templateEffects: normalizeTemplateEffects(looked.templateEffects) } : looked;
  const premused = 'preMusic' in finished ? { ...finished, preMusic: normalizePreMusic(finished.preMusic) } : finished;
  const sounded = 'clipSound' in premused ? { ...premused, clipSound: normalizeClipSound(premused.clipSound) } : premused;
  const data = 'code' in sounded ? { ...sounded, code: normalizeShotCode(sounded.code && { ...scenes[idx].code, ...sounded.code }) } : sounded;
  const patched = 'codeClip' in data ? { ...scenes[idx], ...data } : keepCodeClipWithItsClip(scenes[idx], { ...scenes[idx], ...data });
  const kept = keepAnchorOnItsWord(scenes[idx], patched, project.lyricCues);
  // A shot turning into a still takes the nearest move to its planned camera (#10589) unless
  // it already has one; from then on its Move picker owns how the still moves.
  const becomesStill = data.visualLayer === 'still' && scenes[idx].visualLayer !== 'still' && !('stillMove' in data) && (kept.stillMove ?? 'hold') === 'hold';
  const seeded = becomesStill ? stillMoveForCamera(kept.camera) : null;
  const merged = seeded ? { ...kept, stillMove: seeded } : kept;
  // Setting a slot directly (an older client, or a hand edit) still records the
  // asset as a take so the candidate list stays a superset of the selection.
  const touchesSlot = Object.values(TAKE_SLOT).some((field) => typeof data[field] === 'string');
  const slotted = touchesSlot ? { ...merged, takes: ensureSceneTakes(merged, undefined, 'manual') } : merged;
  const updated = ('cameoId' in data || 'cameoVariantId' in data) ? linkSceneCameo(project, scenes[idx], slotted) : slotted;
  // The partial-patch schema can't enforce endSec >= startSec (the paired value
  // may be unchanged on the record), so validate the merged range here.
  if (updated.startSec != null && updated.endSec != null && updated.endSec < updated.startSec) {
    throw new ServerError('endSec must be >= startSec', { status: 400, code: 'VALIDATION_ERROR' });
  }
  // A retimed shot shows, and anchors, the lyric lines now sung over it.
  const retimed = (('startSec' in data && data.startSec !== scenes[idx].startSec) || ('endSec' in data && data.endSec !== scenes[idx].endSec))
    && (project.lyricCues || []).some((cue) => typeof cue?.startSec === 'number');
  if (retimed && !('lyricText' in data)) {
    updated.lyricText = sungLyricTextWithin(project.lyricCues, updated.startSec, updated.endSec);
  }
  // A cut set by hand is the shot's own length, unless the edit says how it was placed (a timeline drag does).
  const cutByHand = (('startSec' in data && data.startSec !== scenes[idx].startSec) || ('endSec' in data && data.endSec !== scenes[idx].endSec)) && !('beatAligned' in data);
  const recorded = markDirectionStale(scenes[idx], cutByHand ? withOwnSpan(updated) : updated);
  assertMusicVideoMediaSelections({ ...project, scenes: [recorded], visualSpec: null });
  const patchedScenes = scenes.slice();
  patchedScenes[idx] = recorded;
  const nextScenes = 'startSec' in data ? sceneListInTimeOrder(patchedScenes) : patchedScenes;
  const next = retimed ? anchorShotsToSungLyrics(touchProjectRecord(project, { scenes: nextScenes }), [sceneId]) : touchProjectRecord(project, { scenes: nextScenes });
  // Retiming or rewording a shot, or picking another take, keeps the storyboard approval it was judged on.
  const shotEdit = Object.keys(data).every((key) => SCENE_SHOT_EDIT_FIELDS.includes(key));
  const saved = shotEdit ? carryStoryboardApproval(project, next, 'Edited a shot') : next;
  // The saved scene, after dependency presentation, so a prompt edit returns the frame's new stale state.
  return { project: saved, updated: saved.scenes.find((scene) => scene.sceneId === sceneId) || recorded };
}

export function varySceneWipes(project, { fromSceneId, count, styles, lengthSec = null, color = null, seed = 1 }) {
  const timed = (project.scenes || []).filter((scene) => Number.isFinite(scene?.startSec)).sort((a, b) => a.startSec - b.startSec);
  const start = timed.findIndex((scene) => scene.sceneId === fromSceneId);
  if (start < 0) throw new ServerError('Pick a timed shot to start from', { status: 404, code: 'NOT_FOUND' });
  const run = timed.slice(start, Math.min(timed.length - 1, start + count));
  if (!run.length) throw new ServerError('The last shot has no cut out to wipe', { status: 400, code: 'VALIDATION_ERROR' });
  const picks = varyWipes(run.length, { styles, previous: start > 0 ? sceneWipe(timed[start - 1], 'out')?.style ?? null : null, seed });
  let next = project;
  const scenes = run.map((scene, i) => {
    const wipeOut = {
      style: picks[i],
      ...(lengthSec ? { lengthSec } : {}),
      ...(color && MUSIC_VIDEO_EDGED_WIPES.includes(picks[i]) ? { color } : {}),
    };
    const outcome = applySceneUpdate(next, scene.sceneId, { wipeOut, transitionOut: null });
    next = outcome.project;
    return outcome.updated;
  });
  return { project: next, scenes };
}

/** Remove a scene and re-sequence the remaining scenes' `order`. Returns the next record. */
export function removeScene(project, sceneId) {
  const scenes = project.scenes || [];
  if (!scenes.some((s) => s.sceneId === sceneId)) {
    throw new ServerError('Scene not found', { status: 404, code: 'NOT_FOUND' });
  }
  const nextScenes = keepReturnedClips(scenes, scenes.filter((s) => s.sceneId !== sceneId))
    .map((s, i) => ({ ...s, order: i }));
  const extra = { scenes: nextScenes };
  // The removed shot's storyboard row goes with it, so the board has no row bound to a missing scene.
  const draft = project.productionReview?.draft;
  if (Array.isArray(draft?.storyboard) && draft.storyboardSource !== 'document') {
    extra.productionReview = { ...project.productionReview,
      draft: { ...draft, storyboard: draft.storyboard.filter((shot) => shot?.sceneId !== sceneId) } };
  }
  // Cutting a shot adds nothing the approval did not cover, so a current storyboard approval stays.
  return carryStoryboardApproval(project, touchProjectRecord(project, extra), 'Cut a shot');
}

// What a board position owns rather than the shot placed in it: the span of
// the song, its section, and the lyric sung there. A reorder leaves these on
// their positions and moves only the shot (prompts, frames, clips, takes,
// direction, camera), so swapping two shots keeps the song timing intact.
const SCENE_SLOT_FIELDS = ['startSec', 'endSec', 'beatAligned', 'sectionIndex', 'sectionLabel', 'lyricText', 'lyricAnchor', 'lyricRole', 'lyricSize'];

const DRAFT_SHOT_SLOT_FIELDS = ['startSec', 'endSec', 'lyricCueIds'];

const pickSlot = (record, fields) => Object.fromEntries(fields.filter((k) => k in record).map((k) => [k, record[k]]));

const withoutSlot = (record, fields) => Object.fromEntries(Object.entries(record).filter(([k]) => !fields.includes(k)));

/**
 * Reorder the board to the given sceneId order. `orderedIds` must be exactly the
 * project's current scene ids (a permutation) — a missing/extra/unknown id is a
 * 400 so a stale client can't silently drop scenes. Each board position keeps
 * its song slot (SCENE_SLOT_FIELDS) and the shots move between the slots; the
 * lyric-timed storyboard draft's shots follow their scenes into the new slots,
 * and a revised song's per-shot lyric verdicts stay with their slots.
 * The storyboard and proof approvals hash scene timing and content, so they go
 * stale on their own. Returns the next record.
 */
export function reorderScenes(project, orderedIds) {
  const scenes = project.scenes || [];
  const byId = new Map(scenes.map((s) => [s.sceneId, s]));
  if (orderedIds.length !== scenes.length || !orderedIds.every((id) => byId.has(id)) || new Set(orderedIds).size !== orderedIds.length) {
    throw new ServerError('Reorder must list each existing scene id exactly once', { status: 400, code: 'VALIDATION_ERROR' });
  }
  if (orderedIds.some((id, i) => isPreMusicShot(byId.get(id)) !== isPreMusicShot(scenes[i]))) {
    throw new ServerError('Reorder shots within the cold open or within the song. To change when a shot plays, edit its Before the song setting.', { status: 400, code: 'MUSIC_VIDEO_REORDER_PRE_MUSIC' });
  }
  // The scene whose slot each moved scene now fills.
  const slotOwner = new Map(orderedIds.map((id, i) => [id, scenes[i]]));
  const nextScenes = orderedIds.map((id, i) => ({
    ...(isPreMusicShot(scenes[i]) ? byId.get(id) : { ...withoutSlot(byId.get(id), SCENE_SLOT_FIELDS), ...pickSlot(scenes[i], SCENE_SLOT_FIELDS) }), order: i,
  }));
  const extra = { scenes: sceneListInTimeOrder(nextScenes) };
  // A revised song's verdicts are about the lyric in a slot, so they stay with it.
  const sceneReview = project.songRevision?.sceneReview;
  if (sceneReview && typeof sceneReview === 'object') {
    const holder = new Map(scenes.map((s, i) => [s.sceneId, isPreMusicShot(s) ? s.sceneId : orderedIds[i]]));
    extra.songRevision = { ...project.songRevision,
      sceneReview: Object.fromEntries(Object.entries(sceneReview).map(([id, verdict]) => [holder.get(id) ?? id, verdict])) };
  }
  const draft = project.productionReview?.draft;
  if (!Array.isArray(draft?.storyboard) || draft.storyboardSource === 'document') return touchProjectRecord(project, extra);
  const draftShots = new Map(draft.storyboard.filter((shot) => shot?.sceneId).map((shot) => [shot.sceneId, shot]));
  const storyboard = draft.storyboard.map((shot) => {
    const owner = shot?.sceneId && slotOwner.get(shot.sceneId);
    if (!owner || isPreMusicShot(owner) || owner.sceneId === shot.sceneId) return shot;
    // The owner's own draft shot carries that slot's lyric anchors; without one,
    // take the slot's timing and let the storyboard check ask for anchors.
    const slot = draftShots.get(owner.sceneId);
    return slot ? { ...shot, ...pickSlot(slot, DRAFT_SHOT_SLOT_FIELDS) }
      : { ...shot, startSec: owner.startSec ?? shot.startSec, endSec: owner.endSec ?? shot.endSec, lyricCueIds: [] };
  });
  return touchProjectRecord(project, { ...extra, productionReview: { ...project.productionReview, draft: { ...draft, storyboard } } });
}

// Label suffix budget: the scene label schema caps at 120 characters.
const SCENE_LABEL_MAX = 120;

/**
 * Split a shot longer than its backend can render in one take (#8977) into
 * contiguous scenes on musical boundaries (lib/musicVideo/musicVideoShotTiming.js
 * `planShotSplit`): a performance shot at its lip-sync provider's audio
 * window, a Grok cutaway at the longest Grok clip. `backend` is the lane the
 * director will render with ('' / null = the project's pinned backend).
 *
 * The original scene keeps its id and takes and becomes the first piece (a
 * performance's lip-synced clip selection is cleared — see below). Each later
 * piece is a new scene placed right after it, carrying the shot's direction
 * and the selected reference frame (as a take, so the frame is ready to
 * animate) but no clip — the old clip was generated for the whole span. Each
 * piece's `lyricText` is the timed lines sung inside it. `atSec` instead cuts
 * the shot in two at song time. Opening shots use film time, retain the
 * selected clip with a new in-point, and divide the shot's own sound.
 * Returns `{ project, scenes }` (all pieces in order).
 */
export function splitScene(project, sceneId, { backend = null, atSec = null } = {}) {
  const scenes = project.scenes || [];
  const idx = scenes.findIndex((s) => s.sceneId === sceneId);
  if (idx < 0) throw new ServerError('Scene not found', { status: 404, code: 'NOT_FOUND' });
  const scene = scenes[idx];
  const opening = isPreMusicShot(scene) ? coldOpenPlan(project).find(row => row.scene === scene) : null;
  const span = opening || scene;
  const minPieceSec = opening ? PRE_MUSIC_DURATION_RANGE.min : undefined;
  const plan = atSec != null ? splitAtTime(span, atSec, minPieceSec) : planShotSplit({
    startSec: span.startSec, endSec: span.endSec, minPieceSec,
    maxSec: splitLimitOrThrow(project, scene, backend),
    ...(!opening ? { lyricCues: project.lyricCues, phrases: project.phrases, beats: project.audioAnalysis?.beats } : {}),
  });
  if (!plan.ok) throw new ServerError(plan.message, { status: 400, code: plan.code });

  // Round the shared boundary once. Rounding each new length separately can drift the music cue.
  const time = project.storyboardSync && project.storyboardId ? t => Math.round(t * 100) / 100 : round3;
  const pieces = opening ? plan.pieces.map(piece => ({ startSec: time(piece.startSec), endSec: time(piece.endSec) })) : plan.pieces;
  return applySceneSplit(project, sceneId, pieces);
}

// The cut effect each shot's storyboard row plans, by scene id. A shot that never set its own plays it.
const plannedCutEffects = (project) => {
  const transitions = plannedTransitions(project.productionReview?.draft?.storyboard);
  return (scene) => plannedCutEffect(transitions.get(scene.sceneId));
};

/** What `scene` plays on the cut out of it, its row's planned effect made its own. */
const cutOutOf = (scene, planned) => ({ transitionOut: scene.transitionOut, transitionOutPlacement: scene.transitionOutPlacement, wipeOut: scene.wipeOut,
  cutEffect: scene.cutEffect === undefined ? planned : scene.cutEffect });

/** `shot` with `out` on the cut out of it (`{}` is a plain cut). A null cut effect stops the one its row plans. */
function withCutOut(shot, out, planned) {
  const { transitionOut: _transition, transitionOutPlacement: _placement, wipeOut: _wipe, cutEffect: _effect, ...rest } = shot;
  return { ...rest, ...(out.transitionOut ? { transitionOut: out.transitionOut } : {}), ...(out.wipeOut ? { wipeOut: out.wipeOut } : {}),
    ...(out.transitionOutPlacement ? { transitionOutPlacement: out.transitionOutPlacement } : {}),
    ...(out.cutEffect || planned ? { cutEffect: out.cutEffect || null } : {}) };
}

// The glitches of a shot that fall in `[startSec, endSec)` of the song, counted from `startSec`.
// Splits restart the whole-shot treatment on each piece. A join uses the retained
// shot's treatment once, just as it uses that shot's look.
const glitchesWithin = (scene, startSec, endSec, kept = scene) => (scene.glitches || []).flatMap(glitch => {
  if (isWholeShotSignal(glitch)) return scene === kept ? [glitch] : [];
  const atSec = round3((scene.startSec ?? 0) + glitch.atSec - startSec);
  return atSec >= 0 && atSec < endSec - startSec ? [{ ...glitch, atSec }] : [];
});

const withGlitches = ({ glitches: previous, ...shot }, glitches) => {
  if (glitches.length) return { ...shot, glitches: glitches.slice(0, MUSIC_VIDEO_SHOT_GLITCH_LIMIT) };
  // A retained camera must not switch its default treatment on when the last timed override moves away.
  return previous === null || (previous !== undefined && shot.shotSheet?.cameraId) ? { ...shot, glitches: null } : shot;
};

/** Apply a previously planned split, shared by the single-shot and pacing actions. */
export function applySceneSplit(project, sceneId, plannedPieces, { preserveClip = false, needsBeat = false } = {}) {
  const scenes = project.scenes || [];
  const idx = scenes.findIndex((s) => s.sceneId === sceneId);
  const scene = scenes[idx];
  const now = new Date().toISOString();
  const count = plannedPieces.length;
  const opening = isPreMusicShot(scene);
  const from = plannedPieces[0].startSec;
  // Re-splitting a piece numbers it afresh rather than stacking suffixes.
  const baseLabel = (scene.label || scene.sectionLabel || `Scene ${idx + 1}`).replace(/ · \d+\/\d+$/, '');
  const pieceLabel = (i) => {
    const suffix = ` · ${i + 1}/${count}`;
    return `${baseLabel.slice(0, SCENE_LABEL_MAX - suffix.length)}${suffix}`;
  };
  const hasTimedCues = (project.lyricCues || []).some((cue) => typeof cue?.startSec === 'number');
  const pieceLyrics = (piece) => (hasTimedCues ? sungLyricTextWithin(project.lyricCues, piece.startSec, piece.endSec) : scene.lyricText ?? null);

  const grid = [...(project.audioAnalysis?.beats || []), ...(project.audioAnalysis?.downbeats || [])];
  const onGrid = (t) => t === 0 || t === project.audioAnalysis?.durationSec
    || grid.some((beat) => Math.abs(beat - t) <= 0.005);
  const buildPiece = (piece, i) => {
    if (opening) {
      // An opening split is a cut through a playing take. Neither piece acquires song timing or lyrics.
      const view = openingPiece(scene, round3(piece.startSec - from), round3(piece.endSec - from));
      const seed = i === 0 ? scene : {
        ...withoutSlot(scene, ['finalApproval', 'transitionIn', 'transitionInPlacement', 'wipeIn', 'panelId', 'panelRev', 'panelArt', 'lyricAnchor', 'lastFailure']),
        sceneId: `mvs-${randomUUID()}`, startSec: null, endSec: null, lyricText: null,
        // Keep the selected media's provenance and tier without counting another paid generation.
        takes: (scene.takes || []).filter(take => take.assetId === scene[TAKE_SLOT[take.kind]])
          .map(take => ({ ...withoutSlot(take, ['costUsd', 'spendKind', 'costModelId', 'jobId', 'sequence', 'extend']), takeId: `mvt-${randomUUID()}`, source: 'reused' })),
      };
      return { ...seed, ...view, label: pieceLabel(i), takes: ensureSceneTakes(seed, now, i ? 'manual' : 'legacy') };
    }
    const timing = { label: pieceLabel(i), startSec: piece.startSec, endSec: piece.endSec, lyricText: pieceLyrics(piece),
      ...(needsBeat ? { pacingCut: true, beatAligned: onGrid(piece.startSec) && onGrid(piece.endSec) } : {}) };
    if (i === 0) {
      const takes = ensureSceneTakes(scene, now);
      // The ordinary backend split clears a performance selection and leaves
      // the take as a candidate. Pacing retains the start-aligned prefix:
      // performanceShot's playsInSync explicitly permits shortening only its end.
      // A cutaway clip also starts where the first piece does and is trimmed.
      return isPerformanceScene(scene) && !preserveClip
        ? { ...scene, ...timing, takes, videoHistoryId: null }
        : { ...scene, ...timing, takes };
    }
    const fresh = buildScene({
      ...parseSceneOrThrow(musicVideoSceneCreateSchema, {
        ...splitSeedInput(scene),
        ...timing,
      }),
    }, { order: 0 });
    const seeded = { ...fresh, ...splitSeedPatch(scene, { needsBeat }) };
    return { ...seeded, takes: ensureSceneTakes(seeded, now, 'manual') };
  };
  // The cut effect stays on the last piece and timed glitches stay at their moments in the song.
  const planned = plannedCutEffects(project)(scene);
  const source = opening ? { ...scene, startSec: from } : scene;
  const pieces = plannedPieces.map((piece, i) => {
    const cut = withCutOut(buildPiece(piece, i), i === count - 1 ? cutOutOf(scene, planned) : {}, planned);
    const shot = withGlitches(cut, glitchesWithin(source, piece.startSec, piece.endSec));
    return opening ? shot : withOwnSpan(shot);
  });

  const nextScenes = [...scenes.slice(0, idx), ...pieces, ...scenes.slice(idx + 1)]
    .map((s, i) => ({ ...s, order: i }));
  const extra = { scenes: nextScenes };
  // The shot's storyboard row follows its first piece; each later piece gets a
  // copy of the row's direction, all anchored to the lines sung over them.
  const draft = project.productionReview?.draft;
  const row = Array.isArray(draft?.storyboard) && draft.storyboardSource !== 'document'
    ? draft.storyboard.find((shot) => shot?.sceneId === sceneId) : null;
  if (row) {
    const anchored = (piece) => cuesSungWithin(project.lyricCues, piece.startSec, piece.endSec).map((cue) => cue.id);
    const span = (piece) => ('startSec' in row || 'endSec' in row ? { startSec: piece.startSec, endSec: piece.endSec } : {});
    const rows = pieces.map((piece, i) => ({ ...row, ...(i ? { id: `shot-${piece.sceneId}`, sceneId: piece.sceneId } : {}),
      ...(opening ? { lyricCueIds: [] } : { ...span(piece), lyricCueIds: anchored(piece) }) }));
    const storyboard = draft.storyboard.flatMap((shot) => (shot === row ? rows : [shot]));
    extra.productionReview = { ...project.productionReview, draft: { ...draft, storyboard } };
  }
  const next = carryStoryboardApproval(project, touchProjectRecord(project, extra), 'Split a shot');
  return { project: next, scenes: nextScenes.slice(idx, idx + count) };
}

const timedSec = (v) => typeof v === 'number' && Number.isFinite(v);

function splitLimitOrThrow(project, scene, backend) {
  const maxSec = shotSplitLimit(scene, backend || project.videoSettings?.backend || null, project.videoSettings);
  if (maxSec == null) {
    throw new ServerError('This backend renders the shot at any length — there is nothing to split.', { status: 400, code: 'MUSIC_VIDEO_SPLIT_NOT_NEEDED' });
  }
  return maxSec;
}

/** Shortest piece a split at a chosen time may leave. */
const MIN_SPLIT_PIECE_SEC = 0.1;

/** Two pieces cut at `atSec`, which must fall inside the timed shot. */
function splitAtTime(scene, atSec, minimum = MIN_SPLIT_PIECE_SEC) {
  const { startSec, endSec } = scene;
  if (!timedSec(startSec) || !timedSec(endSec)) {
    return { ok: false, code: 'MUSIC_VIDEO_SPLIT_UNTIMED', message: 'Give this shot a start and end time before splitting it.' };
  }
  if (!timedSec(atSec) || atSec < startSec + minimum - 1e-9 || atSec > endSec - minimum + 1e-9) {
    return { ok: false, code: 'MUSIC_VIDEO_SPLIT_OUT_OF_RANGE', message: `Split inside the shot, between ${round3(startSec + minimum)}s and ${round3(endSec - minimum)}s.` };
  }
  return { ok: true, pieces: [{ startSec, endSec: atSec }, { startSec: atSec, endSec }] };
}

// #14820: a word-anchored shot starts within half a 24 fps frame of its word.
const ANCHOR_TOLERANCE_SEC = 1 / 48;

const sameCut = (a, b) => Math.abs(a - b) < 1e-3;

/**
 * `next` without its word anchor when it was cleared (null) or its start was
 * moved by hand off its word (or while the word has no timing, so the next
 * alignment cannot pull it back). Other edits keep it, even on a shot whose
 * re-sync was blocked, so the storyboard check can still name it.
 */
function keepAnchorOnItsWord(prior, next, cues) {
  if (!('lyricAnchor' in next)) return next;
  if (next.lyricAnchor && next.startSec === prior.startSec) return next;
  const onset = next.lyricAnchor ? lyricAnchorOnset(cues, next.lyricAnchor) : null;
  if (next.lyricAnchor && onset && timedSec(next.startSec) && Math.abs(onset.startSec - next.startSec) <= ANCHOR_TOLERANCE_SEC) return next;
  return withoutSlot(next, ['lyricAnchor']);
}

const cutAnchor = (cut) => ({ cueId: cut.cueId, wordIndex: cut.wordIndex, wordCount: cut.wordCount });

/**
 * A board with no timed shots has nothing to split, so lay one shot per cut over
 * the chosen lines. Each runs to the next cut, which keeps them contiguous so a
 * re-alignment moves the shared cut, and the last ends with its last sung word.
 * Adds no storyboard row and carries no approval: these shots are new to the board.
 */
function layOutShotsOnCuts(project, cuts) {
  const kept = [];
  for (const cut of cuts) {
    if (!kept.length || cut.startSec - kept.at(-1).startSec >= MIN_SPLIT_PIECE_SEC) kept.push(cut);
  }
  const { project: next, scenes } = addScenes(project, kept.map((cut, i) => ({
    startSec: cut.startSec,
    endSec: kept[i + 1]?.startSec ?? Math.max(cut.endSec ?? 0, cut.startSec + MIN_SPLIT_PIECE_SEC),
    lyricText: cut.text,
    lyricAnchor: cutAnchor(cut),
  })));
  return { project: touchProjectRecord(next, { wordCutBoard: true }), scenes, skipped: cuts.length - kept.length, from: {}, laidOut: true };
}

/**
 * Cut the board on sung words (#14820): over the lyric lines `cueIds`, one shot
 * per phrase (`mode: 'phrase'`, split on commas and sentence marks) or per word,
 * each starting on its first word's onset and anchored to it (`lyricAnchor`,
 * with the phrase as its `lyricText`), so re-aligning the vocal moves it with
 * the word (`syncWordAnchoredScenes`). A word that lands near an existing cut
 * moves that cut onto it; one inside a shot splits the shot there
 * (`applySceneSplit`, so later pieces carry the shot's direction and frame).
 * Words outside every timed shot, or too close to another cut, are skipped. A
 * board with no timed shots gets its shots laid out over the lines instead
 * (`layOutShotsOnCuts`, `laidOut: true`). Refused only when the shot manifest owns
 * the storyboard: a document project can keep its shots on the Board (#14846).
 * Returns `{ project, scenes, skipped, from, laidOut }`: the anchored shots, how
 * many cut points were skipped, and each new piece's source shot (for shot locks).
 */
export function cutScenesOnLyricWords(project, { cueIds, mode = 'phrase' } = {}) {
  if (project.productionReview?.draft?.storyboardSource === 'document') {
    throw new ServerError("This video's shots come from its composition document — anchor them in the shot manifest instead.", { status: 400, code: 'MUSIC_VIDEO_LYRIC_CUT_DOCUMENT' });
  }
  const { cuts, untimed } = lyricWordCuts(project.lyricCues, cueIds, mode);
  if (untimed.length) {
    throw new ServerError(`Align the lyric words first: "${untimed[0].slice(0, 80)}" has no word timing.`, { status: 400, code: 'MUSIC_VIDEO_LYRIC_CUT_UNTIMED' });
  }
  if (!cuts.length) throw new ServerError('Choose lyric lines with sung words to cut on.', { status: 400, code: 'MUSIC_VIDEO_LYRIC_CUT_EMPTY' });
  if (!timedSongScenes(project).length) return layOutShotsOnCuts(project, cuts);
  let next = project;
  const anchors = new Map();
  const inside = new Map();
  let skipped = 0;
  // An existing cut a word lands near moves onto the word; the shot before it ends there.
  for (const cut of cuts) {
    const scenes = timedSongScenes(next);
    const at = scenes.findIndex((scene) => Math.abs(scene.startSec - cut.startSec) < MIN_SPLIT_PIECE_SEC);
    const scene = scenes[at];
    if (scene) {
      const prev = at > 0 && sameCut(scenes[at - 1].endSec, scene.startSec) ? scenes[at - 1] : null;
      const movable = !anchors.has(scene.sceneId) && cut.startSec < scene.endSec - MIN_SPLIT_PIECE_SEC
        && (prev ? cut.startSec > prev.startSec + MIN_SPLIT_PIECE_SEC : Math.abs(scene.startSec - cut.startSec) <= ANCHOR_TOLERANCE_SEC);
      if (!movable) { skipped += 1; continue; }
      if (!sameCut(scene.startSec, cut.startSec)) {
        next = applySceneUpdate(next, scene.sceneId, { startSec: cut.startSec }).project;
        if (prev) next = applySceneUpdate(next, prev.sceneId, { endSec: cut.startSec }).project;
      }
      anchors.set(scene.sceneId, cut);
      continue;
    }
    const host = scenes.find((s) => cut.startSec > s.startSec && cut.startSec < s.endSec);
    if (!host) { skipped += 1; continue; }
    inside.set(host.sceneId, [...(inside.get(host.sceneId) || []), cut]);
  }
  // Every word inside a shot splits it in one pass, so its pieces number 1/n…n/n.
  const from = {};
  for (const [sceneId, sceneCuts] of inside) {
    const scene = next.scenes.find((s) => s.sceneId === sceneId);
    const kept = [];
    for (const cut of sceneCuts) {
      const last = kept.at(-1)?.startSec ?? scene.startSec;
      if (cut.startSec - last >= MIN_SPLIT_PIECE_SEC && scene.endSec - cut.startSec >= MIN_SPLIT_PIECE_SEC) kept.push(cut); else skipped += 1;
    }
    if (!kept.length) continue;
    const bounds = [scene.startSec, ...kept.map((cut) => cut.startSec), scene.endSec];
    const split = applySceneSplit(next, sceneId, bounds.slice(0, -1).map((startSec, i) => ({ startSec, endSec: bounds[i + 1] })));
    next = split.project;
    split.scenes.slice(1).forEach((piece, i) => { anchors.set(piece.sceneId, kept[i]); from[piece.sceneId] = sceneId; });
  }
  // A board with word cuts renders every timed shot at its saved span (musicVideoLayers.wordTimedScenes).
  const scenes = next.scenes.map((scene) => {
    const cut = anchors.get(scene.sceneId);
    return cut ? { ...scene, lyricText: cut.text, lyricAnchor: cutAnchor(cut) } : scene;
  });
  next = carryStoryboardApproval(project, touchProjectRecord(next, { scenes, wordCutBoard: true }), 'Cut shots on lyric words');
  return { project: next, scenes: scenes.filter((scene) => anchors.has(scene.sceneId)), skipped, from, laidOut: false };
}

/**
 * After the lyric words move (#14820), each word-anchored shot starts on its
 * word's new onset and the shot before it ends there; its `lyricText` follows
 * the words. A shot whose word is gone keeps its time and is listed
 * `unresolved`; a move that would leave it or its neighbour under 0.1 s is
 * `blocked`. What happened is kept on `lyricAnchorSync` for the board to show.
 * `before` is the record the new lyric came from. Returns the next record.
 */
export function syncWordAnchoredScenes(before, project) {
  const order = timedSongScenes(project).map((scene) => ({ ...scene }));
  const targets = new Map(order.filter((scene) => scene.lyricAnchor)
    .map((scene) => [scene.sceneId, lyricAnchorOnset(project.lyricCues, scene.lyricAnchor)]));
  if (!targets.size) return project;
  const moved = [];
  const unresolved = [];
  const blocked = [];
  const retimed = new Set();
  // Which shots meet the one before them, on the timing before any move.
  const meets = order.map((scene, i) => i > 0 && sameCut(order[i - 1].endSec, scene.startSec));
  const proposed = new Map();
  order.forEach((scene, i) => {
    if (!targets.has(scene.sceneId)) return;
    const onset = targets.get(scene.sceneId);
    if (!onset) { unresolved.push(scene.sceneId); return; }
    if (scene.lyricText !== onset.text) { scene.lyricText = onset.text; retimed.add(scene.sceneId); }
    if (!sameCut(onset.startSec, scene.startSec)) proposed.set(i, onset.startSec);
  });
  // Moves depend on their neighbours' moves, so drop any that would leave a shot
  // under 0.1 s (or overlapping) given the others, until the rest all fit.
  for (let dropped = true; dropped;) {
    dropped = false;
    for (const [i, at] of proposed) {
      const end = meets[i + 1] && proposed.has(i + 1) ? proposed.get(i + 1) : order[i].endSec;
      const prevStart = i > 0 ? proposed.get(i - 1) ?? order[i - 1].startSec : null;
      const fitsBefore = meets[i] ? at >= prevStart + MIN_SPLIT_PIECE_SEC : i === 0 || at >= order[i - 1].endSec;
      if (at > end - MIN_SPLIT_PIECE_SEC || !fitsBefore) {
        proposed.delete(i);
        blocked.push(order[i].sceneId);
        dropped = true;
      }
    }
  }
  for (const [i, at] of proposed) {
    const scene = order[i];
    moved.push({ sceneId: scene.sceneId, fromSec: scene.startSec, toSec: at });
    scene.startSec = at;
    retimed.add(scene.sceneId);
    if (meets[i]) {
      const prev = order[i - 1];
      prev.endSec = at;
      if (!prev.lyricAnchor) prev.lyricText = sungLyricTextWithin(project.lyricCues, prev.startSec, prev.endSec);
      retimed.add(prev.sceneId);
    }
  }
  if (!retimed.size && !unresolved.length && !blocked.length) return project;
  const byId = new Map(order.map((scene) => [scene.sceneId, scene]));
  const scenes = (project.scenes || []).map((scene) => byId.get(scene.sceneId) || scene);
  const lyricAnchorSync = moved.length || unresolved.length || blocked.length
    ? { at: new Date().toISOString(), moved, unresolved, blocked } : project.lyricAnchorSync ?? null;
  const next = anchorShotsToSungLyrics(touchProjectRecord(project, { scenes, lyricAnchorSync }), [...retimed]);
  return carryStoryboardApproval(before, next, 'Shots followed their lyric words');
}

/**
 * Join a scene with the one after it — the inverse of `splitScene`. The first
 * scene keeps its id, takes and selections and stretches to the next scene's
 * end; the lyric lines are joined; the next scene is removed and `order`
 * renumbered; a board-sourced storyboard draft merges the matching shots.
 * A selected clip survives (the director's cut was one continuous clip), but a
 * performance's lip-synced clip was generated for the old interval, so its
 * selection is cleared as in a split. The removed scene's frame and clip takes
 * move onto the kept one (`absorbSceneTakes`), so the joined shot keeps both
 * histories without changing its selection. Refuses when
 * the joined span exceeds the backend's longest take (`shotSplitLimit`) and for
 * a document composition, whose shot order lives in the shot manifest.
 * Returns `{ project, scene }`.
 */
export function mergeNextScene(project, sceneId, { backend = null } = {}) {
  const scenes = mergeOrder(project);
  const idx = scenes.findIndex((s) => s.sceneId === sceneId);
  if (idx < 0) throw new ServerError('Scene not found', { status: 404, code: 'NOT_FOUND' });
  if (!scenes[idx + 1]) throw new ServerError('This is the last scene — there is no next scene to merge.', { status: 400, code: 'MUSIC_VIDEO_MERGE_NO_NEXT' });
  return joinScenes(project, scenes[idx], scenes[idx + 1], { keep: 'first', backend });
}

/**
 * Merge a scene over the one before it, the mirror of `mergeNextScene`: this
 * scene keeps its id, takes and selections and starts where the previous scene
 * started, and the previous scene is removed. Same refusals and clip rules.
 * Returns `{ project, scene }`.
 */
export function mergePreviousScene(project, sceneId, { backend = null } = {}) {
  const scenes = mergeOrder(project);
  const idx = scenes.findIndex((s) => s.sceneId === sceneId);
  if (idx < 0) throw new ServerError('Scene not found', { status: 404, code: 'NOT_FOUND' });
  if (idx === 0) throw new ServerError('This is the first scene — there is no previous scene to merge over.', { status: 400, code: 'MUSIC_VIDEO_MERGE_NO_PREVIOUS' });
  return joinScenes(project, scenes[idx - 1], scenes[idx], { keep: 'second', backend });
}

// An older project can store openings between song shots. Merge neighbours in playback order
// without moving any other shot out of its board slot.
const mergeOrder = project => [...coldOpenScenes(project), ...songScenes(project)];

/** Join adjacent scenes into one spanning both, keeping the `first` or `second` scene's id and media. */
function joinScenes(project, first, second, { keep, backend }) {
  const scenes = project.scenes;
  const [kept, removed] = keep === 'first' ? [first, second] : [second, first];
  const opening = isPreMusicShot(first);
  if (opening !== isPreMusicShot(second)) {
    throw new ServerError('Merge shots on the same side of the music start.', { status: 400, code: 'MUSIC_VIDEO_MERGE_PRE_MUSIC' });
  }
  // Only a manifest-sourced storyboard owns the shot order; a Board-sourced document project merges here.
  if (project.composition?.mode === 'document' && project.productionReview?.draft?.storyboardSource === 'document') {
    throw new ServerError("This video's shot order comes from its composition document — merge the shots in the shot manifest instead.", { status: 400, code: 'MUSIC_VIDEO_MERGE_DOCUMENT' });
  }
  const lane = backend || project.videoSettings?.backend || null;
  const startSec = opening ? kept.startSec : first.startSec;
  const endSec = opening ? kept.endSec : timedSec(second.endSec) ? second.endSec : first.endSec;
  if (!opening && timedSec(startSec) && timedSec(endSec) && (endSec <= startSec || (timedSec(first.endSec) && endSec < first.endSec))) {
    throw new ServerError('The next scene ends before this one does — put the scenes in song order before merging them.', { status: 400, code: 'MUSIC_VIDEO_MERGE_OUT_OF_ORDER' });
  }
  const maxSec = opening ? null : shotSplitLimit(kept, lane, project.videoSettings);
  if (maxSec != null) {
    if (!timedSec(startSec) || !timedSec(endSec)) {
      throw new ServerError('Both scenes need a start and end time before they can be merged on this backend.', { status: 400, code: 'MUSIC_VIDEO_MERGE_UNTIMED' });
    }
    if (endSec - startSec > maxSec + 1e-6) {
      throw new ServerError(`The merged shot would run ${(endSec - startSec).toFixed(2)}s, longer than this backend renders in one take (${maxSec.toFixed(2)}s).`, { status: 400, code: 'MUSIC_VIDEO_MERGE_TOO_LONG' });
    }
  }

  const now = new Date().toISOString();
  const takes = absorbSceneTakes(kept, removed, now);
  const lyricText = [first.lyricText, second.lyricText].filter((t) => typeof t === 'string' && t.trim()).join(' / ').slice(0, 2000) || null;
  const planned = plannedCutEffects(project);
  // The joined shot is cut in as the first was and out as the second was; the cut between them is gone.
  const cut = { ...withoutSlot(withCutOut(kept, cutOutOf(second, planned(second)), planned(kept)), ['transitionIn', 'transitionInPlacement', 'wipeIn']), ...pickSlot(first, ['transitionIn', 'transitionInPlacement', 'wipeIn']) };
  const playback = opening ? joinedOpening(first, second, kept) : isPerformanceScene(kept) ? { videoHistoryId: null } : {};
  const timed = opening ? [{ ...first, startSec: 0 }, { ...second, startSec: normalizePreMusic(first.preMusic).durationSec }] : [first, second];
  const glitchStart = opening ? 0 : startSec;
  const glitchEnd = opening ? playback.preMusic.durationSec : endSec;
  const keptShot = timed[keep === 'first' ? 0 : 1];
  const glitches = timed.flatMap(scene => glitchesWithin(scene, glitchStart, glitchEnd, keptShot));
  const merged = withoutSlot({
    ...(timedSec(glitchStart) && timedSec(glitchEnd) ? withGlitches(cut, glitches) : cut), startSec, endSec, lyricText, takes, ...playback,
    ...(removed.code ? { code: joinShotCode(first.code, second.code) } : {}),
  }, ['lyricAnchor']);
  // The joined shot starts where the first did, so it is cut on the first one's word, if any.
  if (first.lyricAnchor) merged.lyricAnchor = first.lyricAnchor;

  const joined = scenes.filter(scene => scene !== removed).map(scene => scene === kept ? merged : scene);
  const nextScenes = keepReturnedClips(scenes, joined).map((s, i) => ({ ...s, order: i }));
  const extra = { scenes: nextScenes };
  const sceneReview = project.songRevision?.sceneReview;
  if (sceneReview && typeof sceneReview === 'object' && removed.sceneId in sceneReview) {
    extra.songRevision = { ...project.songRevision,
      sceneReview: Object.fromEntries(Object.entries(sceneReview).filter(([id]) => id !== removed.sceneId)) };
  }
  const draft = project.productionReview?.draft;
  if (Array.isArray(draft?.storyboard) && draft.storyboardSource !== 'document') {
    const rowOf = (scene) => draft.storyboard.find((shot) => shot?.sceneId === scene.sceneId);
    const [firstRow, secondRow] = [rowOf(first), rowOf(second)];
    const gone = rowOf(removed);
    const storyboard = draft.storyboard
      .filter((shot) => shot?.sceneId !== removed.sceneId)
      .map((shot) => {
        if (shot?.sceneId !== kept.sceneId || opening) return shot;
        const cueIds = [...new Set([...(firstRow?.lyricCueIds || []), ...(secondRow?.lyricCueIds || [])])];
        return { ...shot,
          ...(keep === 'second' ? { startSec: timedSec(gone?.startSec) ? gone.startSec : startSec ?? shot.startSec } : {}),
          endSec: timedSec(secondRow?.endSec) ? secondRow.endSec : endSec ?? shot.endSec, lyricCueIds: cueIds };
      });
    extra.productionReview = { ...project.productionReview, draft: { ...draft, storyboard } };
  }
  // Joining two shots keeps their prompts and lyrics, so a current storyboard approval stays.
  return { project: carryStoryboardApproval(project, touchProjectRecord(project, extra), 'Merged two shots'), scene: nextScenes.find(scene => scene.sceneId === kept.sceneId) };
}
