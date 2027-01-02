/**
 * Film 3D previz: a draft version's shot blocking (`draft.previz`) built, repaired and played through
 * the Music Video previz evaluator on the Film clock.
 *
 * Browser-safe and pure; nothing here needs a song, an analysis, a provider or a generated asset.
 *
 * The stored document is keyed by stable shot ID (`[[SHOT id …]]`) and times every key as a
 * fraction of its shot (0 = first frame, 1 = the cut), so reordering shots carries the blocking
 * along. An edit that moves a shot's start or end rewrites the fractions, so the keys keep their film
 * time (`retimeFilmPrevizShot`). `cast` lists instances: several may stand in for one Catalog character, and
 * each carries its own figure scale and pawn color. A shot picks a set (a built-in floor, room or
 * plaza, or a linked Catalog place's greybox and one of its saved cameras), keys its people
 * (position, facing, pose and a head turn relative to the body), optionally keys its own camera,
 * and may ride one instance's eyes as a point-of-view.
 *
 * At the boundary each shot becomes one previz cut on its own synthetic set, so no shot's
 * blocking can leak into another's even when they share a place.
 */
import { GREYBOX_STARTERS } from '../greybox/greyboxStarters.js';
import { previzFrameAt, sampleCameraKeys, samplePrevizTrack } from '../musicVideo/musicVideoPreviz.js';
import { escapeRegExp } from '../textUtils.js';
import { normalizeFrame } from './filmFrame.js';
import { isProvisionalFilmShotId, stableFilmShotIds } from './filmScript.js';
import { FILM_PREVIZ_DEFAULT_SET, FILM_PREVIZ_LIMITS, FILM_PREVIZ_SETS } from './filmPrevizVocabulary.js';

const round = (n) => Math.round(n * 1000) / 1000;
const BUILTIN_KEY = (id) => `film-builtin:${id}`;
const SET_SUBJECT = (shotId) => `film-set:${shotId}`;
// Two keys closer than this on the shot's own 0-1 scale are the same key.
export const KEY_EPSILON = 0.002;
const FIGURE_SPACING = 0.9;

const NEUTRAL_FLOOR = Object.freeze({
  version: 1,
  source: 'spec',
  parts: [{ id: 'floor', label: 'Floor', type: 'box', size: [40, 0.1, 40], position: [0, -0.05, 0], rotationDegrees: [0, 0, 0], zone: 'floor' }],
  zones: [{ id: 'floor', label: 'Floor', color: '#8d939b' }],
  landmarks: [],
  anchors: [],
  shots: [
    { id: 'floor-medium', label: 'Medium', position: [0, 1.6, 5], target: [0, 1.3, 0], focalLengthMm: 35, aspect: '16:9', figures: [] },
    { id: 'floor-wide', label: 'Wide', position: [0, 3, 11], target: [0, 1, 0], focalLengthMm: 28, aspect: '16:9', figures: [] },
  ],
});
const starter = (id) => GREYBOX_STARTERS.find((entry) => entry.id === id)?.scene;

/** The built-in sets: a neutral floor and two simple starters, each with saved cameras. */
export const FILM_PREVIZ_BUILTIN_SETS = Object.freeze({
  floor: { label: 'Neutral floor', greybox: NEUTRAL_FLOOR, view: 'floor-medium' },
  room: { label: 'Plain room', greybox: starter('plain-room'), view: 'room-medium' },
  plaza: { label: 'Outdoor plaza', greybox: starter('outdoor-plaza'), view: 'fountain-view' },
});

// Versions saved before previz have none.
/** A version with no blocking yet. */
export const EMPTY_FILM_PREVIZ = Object.freeze({ cast: [], shots: {} });
const catalogGreybox = (entry) => (entry?.ingredient?.type === 'place' && entry.ingredient.payload?.greybox && typeof entry.ingredient.payload.greybox === 'object'
  ? entry.ingredient.payload.greybox : null);

/**
 * Where a shot is blocked: `{ key, greybox, label, status }`. `status` is 'ready', 'loading' (a Catalog
 * place still being read), or why a Catalog place cannot be drawn ('unlinked', 'missing', 'no-greybox'),
 * in which case the neutral floor stands in so rehearsal never stops.
 */
export function filmPrevizSet(shot, catalog) {
  const set = shot?.set;
  if (set?.kind === 'catalog') {
    const linked = (catalog?.placeIds || []).includes(set.ingredientId);
    const entry = catalog?.places?.[set.ingredientId];
    const label = entry?.ingredient?.name || catalog?.placeNames?.[set.ingredientId] || 'Catalog place';
    if (entry === undefined && linked) return { key: set.ingredientId, greybox: null, label, status: 'loading' };
    const greybox = catalogGreybox(entry);
    if (greybox && linked) return { key: set.ingredientId, greybox, label, status: 'ready', catalog: true };
    const status = !linked ? 'unlinked' : entry === null ? 'missing' : 'no-greybox';
    return { key: BUILTIN_KEY(FILM_PREVIZ_DEFAULT_SET), greybox: NEUTRAL_FLOOR, label, status, fallback: true };
  }
  const id = set?.kind === 'builtin' && FILM_PREVIZ_SETS.includes(set.id) ? set.id : FILM_PREVIZ_DEFAULT_SET;
  return { key: BUILTIN_KEY(id), greybox: FILM_PREVIZ_BUILTIN_SETS[id].greybox, label: FILM_PREVIZ_BUILTIN_SETS[id].label, status: 'ready', builtin: id };
}

/** Each instance's display name, `{ [id]: name }`: a repeated name gets its count ("Mara 2"), as the evaluator keeps one figure per name. */
export function filmPrevizInstanceNames(cast) {
  const seen = new Map();
  return Object.fromEntries(cast.map((instance) => {
    const count = (seen.get(instance.name) || 0) + 1;
    seen.set(instance.name, count);
    return [instance.id, count > 1 ? `${instance.name} ${count}` : instance.name];
  }));
}

function castSubjects(cast, characters) {
  const names = filmPrevizInstanceNames(cast);
  const linked = new Set(characters.map((character) => character.id));
  return cast.map((instance) => ({
    id: instance.id, kind: 'character', name: names[instance.id],
    ...(linked.has(instance.ingredientId) ? { ingredientId: instance.ingredientId } : {}),
  }));
}

const toTime = (scene, at) => round(scene.startSec + at * (scene.endSec - scene.startSec));

/**
 * The Film draft as the previz evaluator reads it: `{ project, places }`, one cut per blocked,
 * timed shot on its own set, with shot-fraction keys turned into Film seconds. `scenes` are the
 * timed shots (filmScript.js); `catalog` is `{ placeIds, places }`, the work's
 * linked Catalog places and their loaded records by ingredient id.
 */
export function filmPrevizProject(previz, scenes, catalog = {}) {
  const doc = previz || EMPTY_FILM_PREVIZ;
  const cast = doc.cast || [];
  const byId = new Map(cast.map((instance) => [instance.id, instance]));
  const subjects = castSubjects(cast, catalog.characters || []);
  const places = Object.fromEntries(FILM_PREVIZ_SETS.map((id) => [BUILTIN_KEY(id),
    { ingredient: { type: 'place', name: FILM_PREVIZ_BUILTIN_SETS[id].label, payload: { greybox: FILM_PREVIZ_BUILTIN_SETS[id].greybox } }, media: [] }]));
  const cuts = [];
  const tracks = [];
  const stableIds = stableFilmShotIds(scenes || []);
  for (const scene of scenes || []) {
    if (!stableIds.has(scene.sceneId)) continue;
    const shot = doc.shots?.[scene.sceneId];
    if (!shot || !(scene.endSec > scene.startSec)) continue;
    const set = filmPrevizSet(shot, catalog);
    const placeSubjectId = SET_SUBJECT(scene.sceneId);
    subjects.push({ id: placeSubjectId, kind: 'place', name: set.label, ingredientId: set.key });
    if (set.catalog) places[set.key] = catalog.places[set.key];
    const known = (id) => (id && byId.has(id) ? id : null);
    const holderSubjectId = known(shot.holderId);
    const builtinView = set.builtin && !shot.camera?.length ? FILM_PREVIZ_BUILTIN_SETS[set.builtin].view : null;
    cuts.push({
      id: `cut-${scene.sceneId}`.slice(0, 64), sceneId: scene.sceneId, startSec: scene.startSec, endSec: scene.endSec, placeSubjectId,
      // A point-of-view sits at the holder's eyes (seated or standing), not at a saved camera's height.
      viewShotId: holderSubjectId ? null : set.fallback ? FILM_PREVIZ_BUILTIN_SETS[FILM_PREVIZ_DEFAULT_SET].view : shot.viewShotId || builtinView,
      holderSubjectId,
      visibleSubjectIds: Array.isArray(shot.visibleIds) ? shot.visibleIds.filter((id) => byId.has(id)) : null,
      aimSubjectId: known(shot.aimId),
      ...(shot.camera?.length ? { cameraKeys: shot.camera.map(({ at, ...key }) => ({ ...key, timeSec: toTime(scene, at) })) } : {}),
    });
    for (const track of shot.blocking || []) {
      const instance = byId.get(track.instanceId);
      if (!instance) continue;
      tracks.push({
        subjectId: instance.id, placeSubjectId, scale: instance.scale ?? 1, gaze: !!track.gaze,
        keys: track.keys.map(({ at, ...key }) => ({ ...key, timeSec: toTime(scene, at) })),
      });
    }
  }
  const pawnColors = Object.fromEntries(cast.filter((instance) => instance.color).map((instance) => [instance.id, { figure: instance.color }]));
  return { project: { concept: { subjects }, scenes: scenes || [], previz: { cuts, tracks, pawnColors } }, places };
}

/**
 * The previz frame at Film time `t` (lib/musicVideo/musicVideoPreviz.js `previzFrameAt`), with the
 * shot's set status. The playhead parked at the end of the film shows the last cut's final frame.
 * `aspect` is the film's output shape (16:9 when it has none). A film has one shape, so it wins over the shape stored with a
 * saved set camera. The lens angle is vertical, so a narrower shape shows less at the sides, as a crop does.
 */
export function filmPrevizFrameAt(model, t, duration, aspect) {
  const end = Number.isFinite(duration) && duration > 0 ? duration : Infinity;
  const at = Math.max(0, Math.min(t, end - 1e-4));
  const frame = previzFrameAt(model.project, model.places, at);
  return frame && { ...frame, camera: { ...frame.camera, aspect: normalizeFrame({ aspect }).aspect } };
}

const nameMatcher = (name) => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(name)}(?![\\p{L}\\p{N}])`, 'iu');

/** The instances a shot names on screen (its speakers and action), else the whole cast. */
function shotCastIds(scene, cast) {
  const speakers = (scene.dialogue || []).map((line) => line.name.replace(/\(.*?\)/g, '').trim());
  const text = [scene.action || '', ...speakers].join('\n');
  const named = cast.filter((instance) => instance.name && nameMatcher(instance.name).test(text)).map((instance) => instance.id);
  return named.length ? named : cast.map((instance) => instance.id);
}

/** A fresh shot: the neutral floor, its people in a row facing the camera, held for the whole shot. */
export function defaultFilmPrevizShot(scene, cast) {
  const ids = shotCastIds(scene, cast).slice(0, FILM_PREVIZ_LIMITS.blocking);
  return {
    set: { kind: 'builtin', id: FILM_PREVIZ_DEFAULT_SET },
    viewShotId: null, holderId: null, visibleIds: null, aimId: null,
    blocking: ids.map((instanceId, i) => ({
      instanceId,
      keys: [{ at: 0, position: [round((i - (ids.length - 1) / 2) * FIGURE_SPACING), 0, 0], facingDegrees: 0, pose: 'stand' }],
    })),
  };
}

const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'cast';

/** A new cast instance id not already in `cast` (`ana`, `ana-2`, …). */
export function newFilmPrevizInstanceId(cast, name) {
  const base = `i-${slug(name)}`;
  const taken = new Set(cast.map((instance) => instance.id));
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

/**
 * Build cuts for every timed shot that has none: shots already blocked keep every manual
 * pick, key and camera; shots that left the draft keep their blocking until repaired. An
 * empty cast is filled with one instance per linked Catalog character
 * (`catalog.characters`, `[{ id, name }]`). Returns `{ previz, added }` (the shot IDs filled).
 */
export function buildFilmPreviz(previz, scenes, catalog = {}) {
  const doc = previz || EMPTY_FILM_PREVIZ;
  let cast = [...(doc.cast || [])];
  if (!cast.length) {
    for (const character of (catalog.characters || []).slice(0, FILM_PREVIZ_LIMITS.cast)) {
      cast.push({ id: newFilmPrevizInstanceId(cast, character.name), name: character.name, ingredientId: character.id });
    }
  }
  const shots = { ...(doc.shots || {}) };
  const added = [];
  const stableIds = stableFilmShotIds(scenes || []);
  for (const scene of scenes || []) {
    if (!stableIds.has(scene.sceneId) || Object.hasOwn(shots, scene.sceneId) || Object.keys(shots).length >= FILM_PREVIZ_LIMITS.shots) continue;
    shots[scene.sceneId] = defaultFilmPrevizShot(scene, cast);
    added.push(scene.sceneId);
  }
  cast = cast.slice(0, FILM_PREVIZ_LIMITS.cast);
  return { previz: { ...doc, cast, shots }, added };
}

/**
 * What needs repair before the blocking reads true, as lists: blocking for shot IDs the draft
 * no longer has, provisional (unnoted) shot IDs that move when the script changes, shots with no
 * blocking yet, sets that are not drawn as picked, missing saved cameras, and cast instances
 * whose Catalog character is no longer linked.
 */
export function filmPrevizProblems(previz, scenes, catalog = {}) {
  const doc = previz || EMPTY_FILM_PREVIZ;
  const ids = new Set((scenes || []).map((scene) => scene.sceneId));
  const stableIds = stableFilmShotIds(scenes || []);
  const characterIds = new Set((catalog.characters || []).map((character) => character.id));
  const missingSets = [];
  const missingViews = [];
  for (const scene of scenes || []) {
    if (!stableIds.has(scene.sceneId)) continue;
    const shot = doc.shots?.[scene.sceneId];
    if (!shot) continue;
    const set = filmPrevizSet(shot, catalog);
    if (set.fallback) missingSets.push({ shotId: scene.sceneId, name: set.label, status: set.status });
    else if (shot.viewShotId && set.greybox && !(set.greybox.shots || []).some((view) => view.id === shot.viewShotId)) {
      missingViews.push({ shotId: scene.sceneId, viewShotId: shot.viewShotId });
    }
  }
  return {
    removedShotIds: Object.keys(doc.shots || {}).filter((id) => !ids.has(id) && !isProvisionalFilmShotId(id)),
    unresolvedShotIds: Object.keys(doc.shots || {}).filter((id) => !stableIds.has(id)),
    provisionalShotIds: [...new Set((scenes || []).filter((scene) => !stableIds.has(scene.sceneId)).map((scene) => scene.sceneId))],
    unblockedShotIds: [...stableIds].filter((id) => !Object.hasOwn(doc.shots || {}, id)),
    missingSets,
    missingViews,
    unresolvedCast: (doc.cast || []).filter((instance) => instance.ingredientId && !characterIds.has(instance.ingredientId))
      .map((instance) => ({ id: instance.id, name: instance.name })),
  };
}

/** The previz with blocking for shots the draft no longer has removed. */
export function pruneFilmPrevizShots(previz, scenes) {
  const ids = new Set((scenes || []).map((scene) => scene.sceneId));
  return { ...previz, shots: Object.fromEntries(Object.entries(previz.shots || {}).filter(([id]) => ids.has(id) || isProvisionalFilmShotId(id))) };
}

/** Move saved, unassigned blocking only to a selected, empty, stable shot. */
export function relinkFilmPrevizShot(previz, scenes, from, to) {
  const stableIds = stableFilmShotIds(scenes || []);
  if (stableIds.has(from) || !stableIds.has(to) || !Object.hasOwn(previz.shots, from) || Object.hasOwn(previz.shots, to)) return previz;
  const { [from]: entry, ...remaining } = previz.shots;
  return { ...previz, shots: { ...remaining, [to]: entry } };
}

// The fields that say who is in a shot and on which set.
const PEOPLE_FIELDS = ['set', 'blocking', 'visibleIds'];

// A person's marks as one mark where they end up, for the next shot of the same moment.
const heldAtEnd = (track) => ({ ...track, keys: [{ at: 0, ...sampleFilmBlocking(track, 1) }] });

// `to` (undefined for a shot without blocking) with the people, the camera or both of `from`. Camera and people count on each
// other: a saved camera belongs to its set, and a point of view or a person kept in frame must be among the shot's people.
function copiedShot(from, to, { people, camera, hold }) {
  const next = { ...(to ?? { viewShotId: null, holderId: null, aimId: null }) };
  if (people) {
    for (const field of PEOPLE_FIELDS) {
      if (from[field] === undefined) delete next[field];
      else next[field] = from[field];
    }
    if (hold && next.blocking) next.blocking = next.blocking.map(heldAtEnd);
    if (next.viewShotId && blockedSet(next) !== blockedSet(to ?? {})) next.viewShotId = null;
  }
  if (camera) {
    // Copied keys keep their fraction of the shot, as marks do: the same movement over a shot of another length.
    if (from.camera === undefined) delete next.camera;
    else next.camera = from.camera;
    next.holderId = from.holderId ?? null;
    next.aimId = from.aimId ?? null;
    next.viewShotId = blockedSet(next) === blockedSet(from) ? from.viewShotId ?? null : null;
  }
  const present = new Set((next.blocking ?? []).map((track) => track.instanceId));
  for (const field of ['holderId', 'aimId']) if (next[field] && !present.has(next[field])) next[field] = null;
  // Whoever held the camera was left off a hand-picked "in frame" list. Where they no longer hold it, they are in the picture.
  const wasHolder = (people ? from : to)?.holderId;
  if (Array.isArray(next.visibleIds) && wasHolder && wasHolder !== next.holderId && present.has(wasHolder) && !next.visibleIds.includes(wasHolder)) {
    next.visibleIds = [...next.visibleIds, wasHolder];
  }
  return next;
}

function copiedPreviz(previz, fromId, toIds, { people = false, camera = false, hold = false } = {}) {
  const from = previz?.shots?.[fromId];
  if (!from || !(people || camera)) return previz;
  // A camera alone goes only to a blocked shot: without people and a set there is nothing for it to look at.
  const targets = toIds.filter((id) => id !== fromId && (people || Object.hasOwn(previz.shots, id)));
  if (!targets.length) return previz;
  const shots = { ...previz.shots };
  for (const id of targets) shots[id] = copiedShot(from, previz.shots[id], { people, camera, hold });
  return { ...previz, shots };
}

function refusalOf({ shots }) {
  const entries = Object.values(shots);
  if (entries.length > FILM_PREVIZ_LIMITS.shots) return `A version can have at most ${FILM_PREVIZ_LIMITS.shots} blocked shots. Choose fewer shots.`;
  const keys = entries.reduce((sum, shot) => sum + (shot.camera?.length ?? 0) + (shot.blocking ?? []).reduce((count, track) => count + track.keys.length, 0), 0);
  const most = FILM_PREVIZ_LIMITS.totalKeys.toLocaleString('en-US');
  return keys > FILM_PREVIZ_LIMITS.totalKeys
    ? `A version can hold at most ${most} marks and camera keys, and this copy would make ${keys.toLocaleString('en-US')}. Choose fewer shots.` : null;
}

/** Why `copyFilmPrevizShot` with the same arguments would change nothing for being over a limit, in words, else null. */
export function filmPrevizCopyRefusal(previz, fromId, toIds, options) {
  const next = copiedPreviz(previz, fromId, toIds, options);
  return next === previz ? null : refusalOf(next);
}

/**
 * Shot `fromId`'s blocking copied to the shots `toIds`. `people` takes the set, who is in the shot, their marks, poses,
 * eyelines and who is in frame; `camera` takes the saved view, camera keys, point of view and who is kept in frame; `hold`
 * takes each person only where they are at the end of `fromId`. What is not taken stays, except a saved view of another set
 * and a point of view or kept-in-frame person who is not among the shot's people. Returns `previz` unchanged when there is
 * nothing to copy or the result would be over a limit (`filmPrevizCopyRefusal`).
 */
export function copyFilmPrevizShot(previz, fromId, toIds, options) {
  const next = copiedPreviz(previz, fromId, toIds, options);
  return next !== previz && refusalOf(next) ? previz : next;
}

/** An instance's sampled blocking at shot fraction `at` (`{ position, facingDegrees, head, pose, hands? }`), or null. */
export function sampleFilmBlocking(track, at) {
  const sample = samplePrevizTrack({ keys: (track?.keys || []).map((key) => ({ ...key, timeSec: key.at })) }, at);
  if (!sample) return sample;
  // A hand still more than half raised counts as raised, so a key inserted mid-lowering holds the gesture rather than a half-weight one.
  const hands = Object.fromEntries(Object.entries(sample.hands || {}).filter(([, hand]) => hand.weight >= 0.5).map(([side, hand]) => [side, hand.target.map(round)]));
  return {
    position: sample.position.map(round), facingDegrees: round(sample.facingDegrees), head: sample.head, pose: sample.pose || 'stand',
    ...(Object.keys(hands).length ? { hands } : {}),
  };
}

/** Keys with `patch` merged into the key at `at`, inserting one (from `base`) when none is that close. */
function upsertKey(keys, at, patch, base) {
  const index = keys.findIndex((key) => Math.abs(key.at - at) < KEY_EPSILON);
  if (index >= 0) return keys.map((key, i) => (i === index ? { ...key, ...patch } : key));
  if (keys.length >= FILM_PREVIZ_LIMITS.keys) return keys;
  return [...keys, { ...base, ...patch, at: round(at) }].sort((a, b) => a.at - b.at);
}

const clampAt = (at) => Math.max(0, Math.min(1, Number.isFinite(at) ? at : 0));

/**
 * Key one instance's blocking in a shot at fraction `at`: merge `patch` (position, facingDegrees,
 * pose, head, hands) into the key there, or add a key holding where they are at that moment.
 */
export function keyFilmBlocking(shot, instanceId, at, patch) {
  const when = clampAt(at);
  const blocking = shot.blocking || [];
  const track = blocking.find((entry) => entry.instanceId === instanceId);
  if (!track) {
    if (blocking.length >= FILM_PREVIZ_LIMITS.blocking) return shot;
    const first = { at: 0, position: [0, 0, 0], facingDegrees: 0, pose: 'stand', ...patch };
    const keys = when > KEY_EPSILON ? [first, { ...first, at: round(when) }] : [first];
    return { ...shot, blocking: [...blocking, { instanceId, keys }] };
  }
  const base = sampleFilmBlocking(track, when);
  return { ...shot, blocking: blocking.map((entry) => (entry === track ? { ...entry, keys: upsertKey(entry.keys, when, patch, base) } : entry)) };
}

/** A shot's camera at fraction `at` from its keys (`{ position, target, focalLengthMm }`), else null. */
export function sampleFilmCamera(shot, at) {
  return sampleCameraKeys({ cameraKeys: (shot?.camera || []).map((key) => ({ ...key, timeSec: key.at })) }, at);
}

/** Key the shot's camera at fraction `at` from `camera` (`{ position, target, focalLengthMm }`). */
export function keyFilmCamera(shot, at, camera) {
  const when = clampAt(at);
  const value = { position: camera.position.map(round), target: camera.target.map(round), focalLengthMm: round(camera.focalLengthMm) };
  const keys = shot.camera || [];
  if (keys.length >= FILM_PREVIZ_LIMITS.cameraKeys && !keys.some((key) => Math.abs(key.at - when) < KEY_EPSILON)) return shot;
  return { ...shot, camera: upsertKey(keys, when, value, value) };
}

/** Drop the key at exactly `at` (a chip's own timestamp; keys closer than KEY_EPSILON can coexist) from one actor's track; the sole remaining key is kept (a track needs at least one). */
export function removeFilmBlockingKey(shot, instanceId, at) {
  const track = (shot.blocking || []).find((entry) => entry.instanceId === instanceId);
  if (!track || track.keys.length <= 1) return shot;
  const keys = track.keys.filter((key) => key.at !== at);
  if (keys.length === track.keys.length || !keys.length) return shot;
  return { ...shot, blocking: shot.blocking.map((entry) => (entry === track ? { ...entry, keys } : entry)) };
}

/** Drop the camera key at `at`; removing the last one clears the camera track. */
export function removeFilmCameraKey(shot, at) {
  const keys = shot.camera || [];
  const kept = keys.filter((key) => key.at !== at);
  return kept.length === keys.length ? shot : { ...shot, camera: kept };
}

// One half of a keyed track cut at fraction `f`: the keys on that side rescaled onto 0..1, plus a key holding the value at the cut.
function splitKeys(keys, f, sampleAt, side, limit) {
  // Two keys at the cut are a jump, as a merge leaves where the two shots met. Each half then holds its own side of it.
  const atCut = keys.filter((key) => Math.abs(key.at - f) <= KEY_EPSILON);
  const held = { ...sampleAt((side === 'first' ? atCut[0] : atCut.at(-1))?.at ?? f), at: side === 'first' ? 1 : 0 };
  const kept = keys.filter((key) => (side === 'first' ? key.at < f - KEY_EPSILON : key.at > f + KEY_EPSILON))
    .map((key) => ({ ...key, at: round(side === 'first' ? key.at / f : (key.at - f) / (1 - f)) }));
  // A half with no key of its own just holds the value at the cut.
  if (side === 'first' && !kept.length) return [{ ...held, at: 0 }];
  // Over the key limit the held key replaces the outermost key rather than growing the list.
  return side === 'first' ? [...kept.slice(0, limit - 1), held] : [held, ...kept.slice(0, limit - 1)];
}

/**
 * Split shot `fromId`'s blocking at shot fraction `fraction` into itself and `toId`, so every key keeps its film
 * time: keys before the cut are rescaled onto the first half, keys after it onto the second, and each half
 * gets a key holding the value at the cut. The new shot keeps the same set, view, holder and visibility.
 * Returns `previz` unchanged when `fromId` has no blocking, `toId` already has some, or `fraction` is not inside 0..1.
 */
export function splitFilmPrevizShot(previz, fromId, toId, fraction) {
  const shot = previz?.shots?.[fromId];
  if (!shot || Object.hasOwn(previz.shots, toId) || !(fraction > 0 && fraction < 1)) return previz;
  const cut = (side) => {
    const half = { ...shot };
    if (shot.blocking) {
      half.blocking = shot.blocking.map((track) => ({ ...track, keys: splitKeys(track.keys, fraction, (f) => sampleFilmBlocking(track, f), side, FILM_PREVIZ_LIMITS.keys) }));
    }
    if (shot.camera?.length) half.camera = splitKeys(shot.camera, fraction, (f) => sampleFilmCamera(shot, f), side, FILM_PREVIZ_LIMITS.cameraKeys);
    return half;
  };
  return { ...previz, shots: { ...previz.shots, [fromId]: cut('first'), [toId]: cut('second') } };
}

/** Whether two samples, or two lists of keys, draw the same: numbers within the rounding that a split or a moved cut leaves behind. */
export const sameSample = (a, b) => (typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) <= 0.002
  : a && b && typeof a === 'object' ? Object.keys({ ...a, ...b }).every((key) => sameSample(a[key], b[key])) : a === b);

// The finest step between two key times: a split scales times up, so keys this far apart stay distinct through it.
const KEY_STEP = 0.001;

// Saved key times must strictly increase, and scaling two shots into one can round keys onto each other. The earlier one
// moves back, so its value still holds until the later one; dropping it would slide the movement across the whole part.
function apart(keys) {
  const times = keys.map((key) => key.at);
  for (let i = times.length - 2; i >= 0; i -= 1) if (times[i] >= times[i + 1]) times[i] = round(times[i + 1] - KEY_STEP);
  // Keys pushed below the shot's first frame go forward again.
  for (let i = 0; i < times.length; i += 1) times[i] = Math.max(times[i], i ? round(times[i - 1] + KEY_STEP) : 0);
  return keys.map((key, i) => (key.at === times[i] ? key : { ...key, at: times[i] }));
}

// A keyed track of a shot whose start, end or both moved, each key at its film time. The keys outside the new shot become one key at
// that edge, which holds the value at that moment. One key holds for the whole shot, whatever its length.
function retimeKeys(keys, { startDelta, oldLengthSec, newLengthSec }, sampleAt) {
  if (keys.length < 2) return keys;
  const moved = keys.map((key) => ({ ...key, at: round((key.at * oldLengthSec - startDelta) / newLengthSec) || 0 })); // never -0
  const edge = (at) => ({ ...sampleAt((at * newLengthSec + startDelta) / oldLengthSec), at });
  const inside = moved.filter((key) => key.at >= 0 && key.at <= 1);
  const next = [
    ...(moved[0].at < 0 && inside[0]?.at !== 0 ? [edge(0)] : []),
    ...inside,
    ...(moved.at(-1).at > 1 && inside.at(-1)?.at !== 1 ? [edge(1)] : []),
  ];
  return next.length === 1 ? [{ ...next[0], at: 0 }] : apart(next);
}

/**
 * Keep shot `shotId`'s marks and camera keys at their film time when the shot itself changes: it starts `startDelta` seconds later
 * (negative is earlier) and lasts `newLengthSec` instead of `oldLengthSec`. Returns `previz` unchanged when nothing in it moves.
 */
export function retimeFilmPrevizShot(previz, shotId, retime) {
  const shot = previz?.shots?.[shotId];
  if (!shot || !(retime.oldLengthSec > 0 && retime.newLengthSec > 0)) return previz;
  const blocking = shot.blocking?.map((track) => {
    const keys = retimeKeys(track.keys, retime, (f) => sampleFilmBlocking(track, f));
    return keys === track.keys ? track : { ...track, keys };
  });
  const camera = shot.camera && retimeKeys(shot.camera, retime, (f) => sampleFilmCamera(shot, f));
  if (camera === shot.camera && (blocking ?? []).every((track, i) => track === shot.blocking[i])) return previz;
  return { ...previz, shots: { ...previz.shots, [shotId]: { ...shot, ...(blocking && { blocking }), ...(camera && { camera }) } } };
}

/** `retimeFilmPrevizShot` for every shot of `retimes`, the answer of `blockingRetimes` (retime/rolledCutPatch.js). */
export const retimeFilmPreviz = (previz, retimes) => (
  retimes.reduce((state, { shotId, ...retime }) => retimeFilmPrevizShot(state, shotId, retime), previz)
);

// The two halves of a keyed track joined at fraction `cut` of the new shot, each key at its film time. The value changes
// at the cut as it did between the two shots, and a key there that changes nothing (a split's held key) is left out.
function joinKeys(first, second, cut, sample, limit) {
  const a = first?.map((key) => ({ ...key, at: round(key.at * cut) }));
  const b = second?.map((key) => ({ ...key, at: round(cut + key.at * (1 - cut)) }));
  if (!a || !b) return apart((a ?? b).slice(0, limit));
  const end = { ...sample(first, 1), at: round(cut - KEY_STEP) };
  const start = { ...sample(second, 0), at: round(cut) };
  const earlier = a.filter((key) => key.at < cut - KEY_EPSILON);
  const later = b.filter((key) => key.at > cut + KEY_EPSILON);
  let keys;
  if (sameSample(sample(first, 1), sample(second, 0))) {
    keys = [...earlier, start, ...later];
    const without = [...earlier, ...later];
    if (without.length && sameSample(sample(without, cut), sample(keys, cut))) keys = without;
  } else {
    keys = [...a.filter((key) => key.at < end.at), ...(end.at >= 0 ? [end] : []), start, ...later];
  }
  return apart(keys.length > limit ? [...keys.slice(0, limit - 1), keys.at(-1)] : keys);
}

const blockedSet = (shot) => JSON.stringify(shot.set ?? { kind: 'builtin', id: FILM_PREVIZ_DEFAULT_SET });

/**
 * The opposite of `splitFilmPrevizShot`: `keptId`'s blocking over both shots, with `removedId` on `side` of it and
 * `fraction` the earlier shot's share of the joined length. Marks and camera keys keep their film time. The kept shot's
 * set, view, point of view and aim stay; a removed shot blocked on another set gives no marks, as its positions mean
 * nothing there. A kept shot framed by its saved view takes no camera keys, which would override that view.
 * `removedId`'s own entry stays. Returns `previz` unchanged when neither shot has blocking.
 */
export function joinFilmPrevizShot(previz, { keptId, removedId, side, fraction }) {
  const kept = previz?.shots?.[keptId];
  const removed = previz?.shots?.[removedId];
  if ((!kept && !removed) || !(fraction > 0 && fraction < 1)) return previz;
  const other = !kept || (removed && blockedSet(removed) === blockedSet(kept)) ? removed : undefined;
  const [first, second] = side === 'next' ? [kept, other] : [other, kept];
  const base = kept ?? removed;
  const joined = { ...base };
  // With one half only, its marks move to its own part of the new shot and hold over the other.
  const span = (a, b, sample, limit) => (a?.length || b?.length
    ? joinKeys(a?.length ? a : undefined, b?.length ? b : undefined, fraction, sample, limit) : undefined);
  const ids = [...new Set([...(base.blocking ?? []), ...(other?.blocking ?? [])].map((track) => track.instanceId))].slice(0, FILM_PREVIZ_LIMITS.blocking);
  const trackOf = (shot, id) => shot?.blocking?.find((track) => track.instanceId === id);
  if (base.blocking || other?.blocking) {
    joined.blocking = ids.map((id) => ({
      ...(trackOf(base, id) ?? trackOf(other, id)),
      keys: span(trackOf(first, id)?.keys, trackOf(second, id)?.keys, (keys, f) => sampleFilmBlocking({ keys }, f), FILM_PREVIZ_LIMITS.keys),
    }));
  }
  const camera = kept && !kept.camera?.length ? undefined
    : span(first?.camera, second?.camera, (keys, f) => sampleFilmCamera({ camera: keys }, f), FILM_PREVIZ_LIMITS.cameraKeys);
  if (camera) joined.camera = camera;
  if (kept && other && Array.isArray(kept.visibleIds)) {
    const added = (other.blocking ?? []).map((track) => track.instanceId)
      .filter((id) => !trackOf(kept, id) && (other.visibleIds?.includes(id) ?? true));
    joined.visibleIds = [...new Set([...kept.visibleIds, ...added])].slice(0, FILM_PREVIZ_LIMITS.blocking);
  }
  return { ...previz, shots: { ...previz.shots, [keptId]: joined } };
}
