/**
 * World scene (#25621): the World Project's environment as a Code Animation
 * film made from the `world` starter (services/film/py/world/), so it renders,
 * opens in Blender and is shot like any other film.
 *
 * Making the scene copies each built concept's published model into
 * src/models/<slug>.glb (the film-model copy, which later surfaces
 * `updateAvailable` when the model is published again) and writes
 * src/world.json: the room, every asset with its real-world size, where each
 * one stands and the named anchors (lib/worldBuilder/sceneLayout.js). Adding
 * models built since keeps every placement, anchor and room edit already made.
 * The project records the film's id under `scene`.
 *
 * Explicit actions only; machine-local, like the film and its models.
 */
import { createHash } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { viewImages } from '../../lib/catalog/catalogSurfaceMaps.js';
import {
  DEFAULT_CAMERA, DEFAULT_ROOM, WORLD_SCENE_FPS, WORLD_SCENE_SCHEMA, WORLD_SCENE_SECONDS, anchorsSchema, autoPlace, catalogSize, checkAnchors, checkSceneLayout,
  heldByHand, placeByHand, samePlace, upright, worldSceneSchema,
} from '../../lib/worldBuilder/sceneLayout.js';
import { beatsSchema, hurriedBeats, planBeats } from '../../lib/worldBuilder/sceneBeats.js';
import { sceneShots } from '../../lib/worldBuilder/sceneCut.js';
import { checkDirection, directionSchema } from '../../lib/worldBuilder/sceneDirection.js';
import { shotsSeconds } from '../../lib/worldBuilder/sceneLength.js';
import { createRecordWriteQueue } from '../../lib/fileWriteQueue.js';
import { getIngredient } from '../catalogDB/ingredients.js';
import { listMediaForIngredient } from '../catalogDB/media.js';
import { getWorldProject, mutateWorldProject } from './store.js';
import { editedWorldStarterFiles, updateWorldStarter } from './worldStarter.js';

const WORLD_JSON = 'world.json';
// world.json is read, changed and written back: one change per project at a time.
const queueSceneWrite = createRecordWriteQueue();

async function requireProject(id) {
  const project = await getWorldProject(id);
  if (!project) throw new ServerError('World Project not found', { status: 404, code: 'NOT_FOUND' });
  return project;
}

const film = () => import('../codeAnimation/films.js');
const filmModels = () => import('../film/models.js');
const filmSources = () => import('../film/sources.js');

/** The concepts with a published model, each with its catalog item, model id and real-world size. */
async function builtConcepts(project) {
  const [{ requireBlenderModel }, { readBuildReport }] = await Promise.all([
    import('../blenderModels/models.js'), import('../blenderModels/review.js'),
  ]);
  const out = [];
  for (const concept of project.concepts) {
    if (!concept.blenderModelId) continue;
    const [item, model] = await Promise.all([
      getIngredient(concept.catalogId), requireBlenderModel(concept.blenderModelId).catch(() => null),
    ]);
    if (!item || !model?.publishedBuildId) continue;
    const report = await readBuildReport(model.id, model.publishedBuildId).catch(() => null);
    // The catalog's measured size is the real one; the build's declared box stands in without it.
    const sizeMeters = catalogSize(item.payload?.dimensions) || report?.describe?.sizeMeters || null;
    if (!sizeMeters) continue;
    // What its rig can play (#25622): the actions the published build evaluated.
    const actions = (report?.checks?.motion?.actions || []).filter((a) => !a.error).map((a) => a.id);
    out.push({ concept, item, modelId: model.id, sizeMeters: { x: sizeMeters.x, y: sizeMeters.y, z: sizeMeters.z }, actions });
  }
  return out;
}

/** The room from the world's first environment concept: its size, and its front view's camera height and field of view. */
async function roomFor(built, project, shellSlug) {
  const place = built.find((b) => b.item.type === 'place') || null;
  const placeConcept = place?.concept || project.concepts.find((c) => c.type === 'place');
  const item = place?.item || (placeConcept ? await getIngredient(placeConcept.catalogId) : null);
  const size = catalogSize(item?.payload?.dimensions) || (place ? place.sizeMeters : null);
  const front = item ? viewImages(await listMediaForIngredient(item.id)).front : null;
  const view = front?.library?.view || {};
  return {
    widthM: size?.x ?? DEFAULT_ROOM.widthM,
    depthM: size?.y ?? DEFAULT_ROOM.depthM,
    heightM: size?.z ?? DEFAULT_ROOM.heightM,
    cameraHeightM: view.cameraHeightM ?? DEFAULT_CAMERA.cameraHeightM,
    fovDeg: view.fovDeg ?? DEFAULT_CAMERA.fovDeg,
    shell: place ? shellSlug : null,
  };
}

/**
 * Copy each built concept not in the film yet; returns `[{ built, slug, current }]` for every built
 * concept. `current` is false for a copy older than the model's published build (it waits for Update),
 * whose size and actions in world.json stay those of the copy.
 */
async function copyModels(owner, built, existing) {
  const { addFilmModel, listFilmModels } = await filmModels();
  const copies = (await listFilmModels(owner)).models;
  const bySlug = new Map(copies.map((m) => [m.slug, m]));
  // Every slug an asset of the scene stands under: one item never takes another's, even when both use one model.
  const taken = new Set(existing.map((a) => a.slug));
  const out = [];
  for (const entry of built) {
    // By the concept's own id: a catalog merge changes which item it reads as, never which asset it is.
    let known = existing.find((a) => a.catalogId === entry.concept.catalogId)?.slug;
    // A copy no asset claims yet (world.json was replaced) is this item's when it is of its model.
    known ||= copies.find((m) => m.kind === 'blender-model' && m.sourceId === entry.modelId && !taken.has(m.slug))?.slug;
    const slug = known || (await addFilmModel(owner, { kind: 'blender-model', id: entry.modelId })).model.slug;
    taken.add(slug);
    // A copy of another model than the item's (its model was changed, #25624) waits for Update like a republished one.
    const copy = bySlug.get(slug);
    out.push({ built: entry, slug, current: !known || (!copy?.updateAvailable && copy?.sourceId === entry.modelId) });
  }
  return out;
}

/** Whether a copy is behind its item: its model was published again, or the item now uses another model. */
const copyBehind = (copy, modelId) => copy?.updateAvailable === true || Boolean(copy && modelId && copy.sourceId !== modelId);

/**
 * The room's shell once the scene's assets change. A shell whose asset left
 * the scene gives way to another environment asset, or to the plain walls; an
 * environment model new to the scene becomes the shell when the room had none.
 * A shell cleared by hand while its environment stays in the scene stays cleared.
 */
function reconcileShell(previous, assets) {
  const places = assets.filter((a) => a.type === 'place');
  const { shell } = previous.room;
  if (shell) return assets.some((a) => a.slug === shell) ? shell : places[0]?.slug ?? null;
  return places.find((a) => !previous.assets.some((b) => b.slug === a.slug))?.slug ?? null;
}

/** The room once the scene's assets change: a newly chosen shell gives it its size, and whether it is outdoors is open again; else the room stays as it is. */
function reconcileRoom(previous, assets) {
  const shell = reconcileShell(previous, assets);
  const size = shell && shell !== previous.room.shell ? assets.find((a) => a.slug === shell).sizeMeters : null;
  return { ...previous.room, shell, ...(size ? { widthM: size.x, depthM: size.y, heightM: size.z, outdoors: undefined } : {}) };
}

/** world.json's `takenOut` with these last places, and no such field when nothing is out. */
const stillOut = (places) => ({ takenOut: places.length ? places : undefined });

/** world.json for these assets, keeping the room, placements and anchors of `previous`. */
async function worldData(project, copies, previous, { dropRemoved = false } = {}) {
  const assets = copies.map(({ built, slug, current }) => {
    // A copy not yet updated is still the model it was: keep what world.json said of it, and
    // claim no actions for one it never described.
    const was = !current && previous?.assets.find((a) => a.slug === slug);
    if (was) return was;
    return {
      slug, catalogId: built.concept.catalogId, name: String(built.item.name).slice(0, 200), type: built.item.type, sizeMeters: built.sizeMeters,
      ...(current && built.actions.length ? { actions: built.actions } : {}),
    };
  });
  const shell = copies.find(({ built }) => built.item.type === 'place')?.slug ?? null;
  // An earlier asset stays, even when its concept left the world, so a publish or a model update for
  // another item never takes it out. Only Update the scene (`dropRemoved`) takes out one whose concept
  // left the world; its copy stays among the film's files either way.
  const earlier = (previous?.assets || []).filter((a) => !assets.some((b) => b.slug === a.slug)
    && (!dropRemoved || project.concepts.some((c) => c.catalogId === a.catalogId)));
  const kept = [...earlier, ...assets];
  const room = previous ? reconcileRoom(previous, kept) : await roomFor(copies.map((c) => c.built), project, shell);
  const anchors = previous?.anchors || [];
  // What a person took out of the scene stays out, unless it is the room itself now.
  const takenOut = ({ slug }) => slug !== room.shell && previous?.assets.some((a) => a.slug === slug) && !previous.placements.some((p) => p.slug === slug);
  return {
    schema: WORLD_SCENE_SCHEMA,
    title: `${project.name} scene`.slice(0, 200),
    room,
    assets: kept,
    // A newly chosen shell stands at the center, wherever it stood as an ordinary asset.
    placements: autoPlace(room, kept.filter((a) => !takenOut(a)), (previous?.placements || []).filter((p) => p.slug !== room.shell || room.shell === previous.room.shell)),
    ...stillOut((previous?.takenOut || []).filter((p) => kept.some((a) => a.slug === p.slug && takenOut(a)))),
    anchors,
    // What the cast does and how the scene is shot and lit stay through model changes; the checks flag what they lose.
    ...(previous?.beats ? { beats: previous.beats } : {}),
    ...(previous?.direction ? { direction: previous.direction } : {}),
  };
}

/**
 * The world.json in the film as `{ data, revision }`: `data` checked, null when
 * it is missing or not the current shape; `revision` a hash of its text (null
 * when missing), so a write can tell the file changed since it was read.
 */
async function readWorldFile(owner) {
  const { readBlenderFile } = await filmSources();
  const file = await readBlenderFile(owner, WORLD_JSON).catch((error) => {
    if (error?.status === 404) return null;
    throw error;
  });
  const text = file?.content;
  if (typeof text !== 'string') return { data: null, revision: null };
  const revision = revisionOf(text);
  try {
    const parsed = worldSceneSchema.safeParse(JSON.parse(text));
    return { data: parsed.success ? parsed.data : null, revision };
  } catch {
    return { data: null, revision };
  }
}

const revisionOf = (text) => createHash('sha256').update(text).digest('hex');
const readWorldData = async (owner) => (await readWorldFile(owner)).data;

/** Write world.json; returns the written file's revision. */
async function writeWorldData(owner, data) {
  const { writeBlenderFile } = await filmSources();
  const text = `${JSON.stringify(worldSceneSchema.parse(data), null, 2)}\n`;
  await writeBlenderFile(owner, WORLD_JSON, text);
  return revisionOf(text);
}

/** Make the world's scene film. A world that still has one, or has no built model yet, is refused. */
export async function createWorldScene(projectId) {
  const project = await requireProject(projectId);
  if (await sceneFilmOwner(project)) throw new ServerError('This world already has a scene. Choose Update the scene on its Scene tab instead.', { status: 409, code: 'WORLD_SCENE_EXISTS' });
  const built = await builtConcepts(project);
  if (!built.length) {
    throw new ServerError('Make at least one model in Assets first.', { status: 409, code: 'WORLD_SCENE_NO_MODELS' });
  }
  const { createFilmProject, codeAnimationFilmOwner } = await film();
  const record = await createFilmProject({ title: `${project.name} scene`.slice(0, 200), timeline: { durationSec: WORLD_SCENE_SECONDS, fps: WORLD_SCENE_FPS } });
  let owner;
  try {
    owner = await codeAnimationFilmOwner(record.id);
    const { scaffoldBlenderWorkspace } = await filmSources();
    await scaffoldBlenderWorkspace(owner, 'world');
    const copies = await copyModels(owner, built, []);
    await writeWorldData(owner, await worldData(project, copies, null));
    const next = await mutateWorldProject(projectId, (current) => {
      if (current.scene?.filmId !== project.scene?.filmId) throw new ServerError('This world already has a scene.', { status: 409, code: 'WORLD_SCENE_EXISTS' });
      return { ...current, scene: { filmId: record.id, createdAt: new Date().toISOString() } };
    });
    console.log(`🌍 Made the scene film ${record.id.slice(0, 8)} for World Project ${projectId.slice(0, 14)} with ${copies.length} model(s)`);
    return next;
  } catch (error) {
    const { deleteProjectRecord } = await import('../codeAnimation/projectStore.js');
    await Promise.all([
      deleteProjectRecord(record.id).catch((err) => console.log(`⚠️ Rollback could not delete the scene film record ${record.id.slice(0, 8)}: ${err.message}`)),
      owner ? rm(owner.workspaceDir, { recursive: true, force: true }).catch((err) => console.log(`⚠️ Rollback could not remove the scene film workspace ${owner.workspaceLabel}: ${err.message}`)) : Promise.resolve(),
    ]);
    throw error;
  }
}

/** The scene film's workspace owner; null when the world has no scene or its film was deleted. */
async function sceneFilmOwner(project) {
  if (!project.scene?.filmId) return null;
  const { codeAnimationFilmOwner } = await film();
  return codeAnimationFilmOwner(project.scene.filmId).catch((error) => {
    if (error?.status === 404) return null;
    throw error;
  });
}

async function requireScene(project) {
  if (!project.scene?.filmId) throw new ServerError('This world has no scene yet. Make it first.', { status: 409, code: 'WORLD_SCENE_MISSING' });
  const owner = await sceneFilmOwner(project);
  if (!owner) throw new ServerError('The scene film was deleted. Make the scene again.', { status: 409, code: 'WORLD_SCENE_FILM_MISSING' });
  return owner;
}

/**
 * Bring the scene's assets up to the world's concepts: copy in newly built models and take out
 * assets whose concept left the world. Placements, anchors and room edits stay.
 */
export const addNewWorldSceneModels = (projectId) => queueSceneWrite(projectId, async () => {
  const project = await requireProject(projectId);
  const owner = await requireScene(project);
  // A starter copy still as an earlier PortOS shipped it learns what world.json can now hold.
  await updateWorldStarter(owner);
  const previous = await readWorldData(owner);
  if (!previous) {
    throw new ServerError('The scene\'s world.json is missing or not valid. Fix it in the film\'s Files tab.', { status: 409, code: 'WORLD_SCENE_DATA_INVALID' });
  }
  const copies = await copyModels(owner, await builtConcepts(project), previous.assets);
  await writeWorldData(owner, await worldData(project, copies, previous, { dropRemoved: true }));
  return getWorldScene(projectId);
});

/** Copy the model an asset's item uses now over the scene's copy of it, and take in what it can play. */
async function recopyModel(project, owner, previous, slug) {
  const { addFilmModel, listFilmModels, updateFilmModel } = await filmModels();
  // When the copy is of another model than the item's, it is relinked.
  const catalogId = previous?.assets.find((a) => a.slug === slug)?.catalogId;
  const modelId = project.concepts.find((c) => c.catalogId === catalogId)?.blenderModelId;
  const copy = (await listFilmModels(owner)).models.find((m) => m.slug === slug);
  if (copy && modelId && copy.sourceId !== modelId) await addFilmModel(owner, { kind: 'blender-model', id: modelId, slug, replace: true });
  else await updateFilmModel(owner, slug);
  if (!previous) return;
  // An item the scene does not have yet joins only when the person adds it (`addNewWorldSceneModels`).
  const built = (await builtConcepts(project)).filter(({ concept }) => previous.assets.some((a) => a.catalogId === concept.catalogId));
  await writeWorldData(owner, await worldData(project, await copyModels(owner, built, previous.assets), previous));
}

/** Re-copy one asset whose model was published again. An asset whose item left the world is refused: it is offered no update. */
export const updateWorldSceneModel = (projectId, slug) => queueSceneWrite(projectId, async () => {
  const project = await requireProject(projectId);
  const owner = await requireScene(project);
  const previous = await readWorldData(owner);
  const asset = previous?.assets.find((a) => a.slug === slug);
  if (asset && !project.concepts.some((c) => c.catalogId === asset.catalogId)) {
    throw new ServerError('This item is no longer in the world, so its model cannot be used. Add the item to the world again first.', { status: 409, code: 'WORLD_SCENE_ITEM_REMOVED' });
  }
  await recopyModel(project, owner, previous, slug);
  return getWorldScene(projectId);
});

/** The scene, if it has this item, shows the model a run just published for it: `blenderModelId`, which the item may not name yet. */
export const showModelInScene = (projectId, catalogId, blenderModelId) => queueSceneWrite(projectId, async () => {
  const project = await requireProject(projectId);
  const owner = await sceneFilmOwner(project);
  const previous = owner && await readWorldData(owner);
  const slug = previous?.assets.find((a) => a.catalogId === catalogId)?.slug;
  if (!slug || !project.concepts.some((c) => c.catalogId === catalogId)) return;
  const concepts = project.concepts.map((c) => (c.catalogId === catalogId ? { ...c, blenderModelId } : c));
  await recopyModel({ ...project, concepts }, owner, previous, slug);
});

/** The finding for a list (of beats or anchors) world.json cannot hold: which entry, counted after the first `before`, and what about it. */
const notHeld = (code, noun, { issues: [{ path: [at, ...field], message }] }, before = 0) => ({
  severity: 'error', code, target: `${noun.toLowerCase()}s`,
  message: `${typeof at === 'number' ? `${noun} ${at - before + 1}` : `The ${noun.toLowerCase()}s`} cannot be saved: ${field.length ? `${field.join('.')}: ` : ''}${message}.`,
});

/**
 * Fit the scene film's timeline to what a save writes. A soundtrack fixes the length: `soundtrackSec`,
 * else null, which the caller must not write past. `grow()`, called after the write, makes an unfixed
 * timeline `neededSec` long, never shorter.
 */
async function fitSceneTimeline(project, neededSec) {
  const { timeline, audio } = await sceneFilmTiming(project);
  const soundtrackSec = audio?.filename ? timeline.durationSec : null;
  return {
    soundtrackSec,
    grow: async () => {
      if (!timeline || soundtrackSec !== null || neededSec <= timeline.durationSec) return;
      const { patchFilmProject } = await film();
      await patchFilmProject(project.scene.filmId, { timeline: { ...timeline, durationSec: neededSec } });
    },
  };
}

/** The finding that the last beat ends after the soundtrack (`soundtrackSec`, null without one), as a list. */
const beatsPastSoundtrack = (end, soundtrackSec, severity) => (soundtrackSec === null || end <= soundtrackSec ? [] : [{
  severity, code: 'BEATS_PAST_SOUNDTRACK', target: 'beats',
  message: `The beats end at ${Number(end.toFixed(2))} s, after the scene's soundtrack ends (${Number(soundtrackSec.toFixed(2))} s).`,
}]);

/**
 * Save the scene's beats (#25622; the Animator writes them, the person edits them) when they parse and play: every actor and
 * prop placed and rigged with the actions its beats need, anchors present,
 * no beat starting before the same actor's last one ends. The film's timeline
 * grows to hold them (one second after the last beat ends), never shrinks; with a soundtrack
 * its length is fixed, and beats that end after it are refused.
 * Returns `{ saved, changed, findings, end, revision }`; nothing is written when any finding
 * is an error, or when `signal` (a stopped run) aborted while the write waited its turn. With
 * `expectedRevision` (the world.json an agent's answer was made from) nothing is written when the
 * file has moved on since (`changed`), so an edit made meanwhile is never replaced unseen.
 * `anchors` are added to the scene's; the ones whose id is in `replaceable` may be given again, and go when no beat names them.
 */
export const saveWorldBeats = (projectId, beats, { signal, expectedRevision, anchors = [], replaceable = new Set() } = {}) => queueSceneWrite(projectId, async () => {
  signal?.throwIfAborted();
  const project = await requireProject(projectId);
  const owner = await requireScene(project);
  const { data, revision: before } = await readWorldFile(owner);
  if (!data) {
    throw new ServerError('The scene\'s world.json is missing or not valid. Fix it in the film\'s Files tab.', { status: 409, code: 'WORLD_SCENE_DATA_INVALID' });
  }
  if (expectedRevision !== undefined && before !== expectedRevision) return { saved: false, changed: true, findings: [], end: 0, revision: before };
  const refused = (findings, end = 0) => ({ saved: false, changed: false, findings, end, revision: null });
  const parsed = beatsSchema.safeParse(beats);
  if (!parsed.success) return refused([notHeld('BEATS_INVALID', 'Beat', parsed.error)]);
  const given = new Set(anchors.map((anchor) => anchor?.id));
  const named = new Set(parsed.data.map((beat) => beat.anchor));
  const kept = data.anchors.filter(({ id }) => !replaceable.has(id) || (named.has(id) && !given.has(id)));
  const all = anchorsSchema.safeParse([...kept, ...anchors]);
  if (!all.success) return refused([notHeld('ANCHORS_INVALID', 'Anchor', all.error, kept.length)]);
  const next = { ...data, anchors: all.data, beats: parsed.data };
  const plan = planBeats(next);
  const findings = [...checkAnchors(next).filter((finding) => given.has(finding.target)), ...hurriedBeats(parsed.data), ...plan.findings];
  if (findings.some((f) => f.severity === 'error')) return refused(findings, plan.end);
  const { soundtrackSec, grow } = await fitSceneTimeline(project, Math.ceil(plan.end + 1));
  const past = beatsPastSoundtrack(plan.end, soundtrackSec, 'error');
  if (past.length) return refused(past, plan.end);
  signal?.throwIfAborted();
  const revision = await writeWorldData(owner, next);
  await grow();
  return { saved: true, changed: false, findings, end: plan.end, revision };
});

/**
 * The newest still of each of the scene film's shots, in shot order:
 * `[{ shotId, label, path, stale }]` (`path` under renders/, for the film's media route;
 * `stale` when the scene has changed since).
 */
async function sceneStills(owner) {
  const [{ readBlenderManifest }, { blenderMediaPath, blenderShotDir }, { blenderStillsFile }, hashing] = await Promise.all([
    import('../film/manifest.js'), import('../film/workspace.js'), import('../film/renderIndex.js'), import('../film/hashing.js'),
  ]);
  const manifest = await readBlenderManifest(owner).catch(() => null);
  if (!manifest) return [];
  const [{ files }, closures] = await Promise.all([hashing.hashBlenderSources(owner), hashing.codeModuleClosures(owner, manifest.shots)]);
  const stills = [];
  for (const shot of manifest.shots) {
    let listed;
    try {
      listed = JSON.parse(await readFile(blenderStillsFile(owner, shot.id), 'utf8'));
    } catch {
      continue;
    }
    // The newest still is first.
    const newest = Array.isArray(listed) ? listed[0] : null;
    if (typeof newest?.file !== 'string' || !/^t(?:m\d{9,}|\d{9,})\.png$/.test(newest.file)) continue;
    const path = blenderMediaPath(owner, join(blenderShotDir(owner, shot.id, 'stills'), newest.file));
    const stale = newest.srcHash !== hashing.blenderShotHash(shot, files, { closures }) || hashing.blenderImportsChanged(newest.imports, files);
    stills.push({ shotId: shot.id, label: shot.label || shot.id, path, stale });
  }
  return stills;
}

/**
 * Bring the film's starter code up to the one that plays everything world.json can hold, so what is
 * saved is never ignored by a starter an earlier PortOS shipped. A starter someone edited is left
 * as it is, and the save is refused until they refresh it on the Scene tab.
 */
async function requirePlayingStarter(owner) {
  const { edited } = await updateWorldStarter(owner);
  if (edited.length) {
    throw new ServerError(`The scene film's own code was edited (${edited.join(', ')}), so it may not film or light the scene as you set it. Choose PortOS's version on the Scene tab first.`,
      { status: 409, code: 'WORLD_SCENE_STARTER_EDITED' });
  }
}

/**
 * Set how the scene is shot and lit (#25623): world.json's `direction`, or none (null), which gives the
 * scene back the film's own shots and its first lights. Nothing else in the file changes, so no
 * model is rebuilt. The film's timeline grows to show the last shot, never shrinks; with a soundtrack
 * a shot that starts after its end is refused. Returns `{ saved, changed, findings, revision }`: nothing is written when the
 * direction is not in its shape or a finding about it is an error, when `signal` (a stopped run) aborted,
 * or when world.json is no longer at `expectedRevision` (`changed`: an edit made meanwhile is never replaced unseen).
 */
export const applyWorldDirection = (projectId, direction, { expectedRevision, signal } = {}) => queueSceneWrite(projectId, async () => {
  signal?.throwIfAborted();
  const project = await requireProject(projectId);
  const owner = await requireScene(project);
  // Upgrade first, so the revision checked below is the last read before the write.
  await requirePlayingStarter(owner);
  const { data, revision } = await readWorldFile(owner);
  if (!data) {
    throw new ServerError('The scene\'s world.json is missing or not valid. Fix it in the film\'s Files tab.', { status: 409, code: 'WORLD_SCENE_DATA_INVALID' });
  }
  if (expectedRevision !== undefined && revision !== expectedRevision) return { saved: false, changed: true, findings: [], revision };
  let parsed = null;
  if (direction !== null) {
    const result = directionSchema.safeParse(direction);
    if (!result.success) {
      const issue = result.error.issues[0];
      return { saved: false, changed: false, revision: null, findings: [{ severity: 'error', code: 'DIRECTION_INVALID', target: 'direction',
        message: `The direction is not in world.json's shape${issue ? ` (${issue.path.join('.') || 'direction'}: ${issue.message})` : ''}.` }] };
    }
    parsed = result.data;
  }
  const { direction: _previous, ...rest } = data;
  const next = parsed ? { ...rest, direction: parsed } : rest;
  const findings = checkDirection(next);
  const shots = parsed?.shots ?? [];
  const { soundtrackSec, grow } = await fitSceneTimeline(project, shotsSeconds(shots));
  // The film leaves out a shot that starts at or after its end.
  shots.forEach((shot, i) => {
    if (soundtrackSec === null || shot.start < soundtrackSec) return;
    findings.push({ severity: 'error', code: 'DIRECTION_PAST_SOUNDTRACK', target: `shot ${shot.label || i + 1}`,
      message: `Shot ${i + 1} starts at ${Number(shot.start.toFixed(2))} s, after the soundtrack ends (${Number(soundtrackSec.toFixed(2))} s).` });
  });
  if (findings.some((f) => f.severity === 'error')) return { saved: false, changed: false, findings, revision: null };
  signal?.throwIfAborted();
  const written = await writeWorldData(owner, next);
  await grow();
  return { saved: true, changed: false, findings, revision: written };
});

/** The answer to a person's own edit of the scene: `{ saved, findings, scene }`, or a refusal when they made it on an older one. */
async function answerEdit(projectId, { saved, changed, findings }) {
  if (changed) {
    throw new ServerError('The scene changed since it was opened. Look at it again and redo the change.', { status: 409, code: 'WORLD_SCENE_CHANGED' });
  }
  return { saved, findings, scene: await getWorldScene(projectId) };
}

/** The person's edit of the direction (`applyWorldDirection`), saved onto the world.json `expectedRevision` they read. */
export const editWorldDirection = async (projectId, direction, { expectedRevision } = {}) =>
  answerEdit(projectId, await applyWorldDirection(projectId, direction, { expectedRevision }));

/** The person's edit of what happens (`saveWorldBeats`), saved onto the world.json `expectedRevision` they read. */
export async function editWorldBeats(projectId, beats, { expectedRevision } = {}) {
  // An unedited starter from an earlier PortOS may not play every beat yet.
  await readySceneStarter(projectId);
  return answerEdit(projectId, await saveWorldBeats(projectId, beats, { expectedRevision }));
}

/**
 * The person's edit of where things stand (#28677), saved onto the world.json `expectedRevision` they read. An asset
 * that `placements` leaves out is not placed. What is wrong with a place they chose is a finding, not a refusal.
 */
export async function editWorldPlacements(projectId, placements, { expectedRevision } = {}) {
  const { data, revision } = await readWorldScene(projectId);
  return answerEdit(projectId, await applyWorldLayout(projectId, placeByHand(data, placements), { expectedRevision: expectedRevision ?? revision, byHand: true }));
}

/** Set whether the scene is outdoors (world.json's `room.outdoors`); answers the scene. */
export const setWorldSceneOutdoors = (projectId, outdoors) => queueSceneWrite(projectId, async () => {
  const { owner, data } = await readWorldScene(projectId);
  await requirePlayingStarter(owner);
  await writeWorldData(owner, { ...data, room: { ...data.room, outdoors } });
  return getWorldScene(projectId);
});

/**
 * The scene film's stills at song times `times` (seconds), as rendered by a still job asking
 * for those times: `[{ time, shotId, label, absolute }]` in the order asked, a time with no
 * still left out. Each is read from the shot that holds that time now: a shot also keeps the
 * stills of moments it held before a cut moved.
 */
export async function sceneStillsAt(owner, times) {
  const [{ readBlenderManifest }, { blenderShotDir }, { blenderStillsFile }, { blenderStillFrames, blenderStillName }] = await Promise.all([
    import('../film/manifest.js'), import('../film/workspace.js'), import('../film/renderIndex.js'), import('../film/renderJob.js'),
  ]);
  const manifest = await readBlenderManifest(owner).catch(() => null);
  if (!manifest) return [];
  const listed = new Map();
  for (const shot of manifest.shots) {
    const stills = await readFile(blenderStillsFile(owner, shot.id), 'utf8').then(JSON.parse).catch(() => null);
    listed.set(shot.id, new Set((Array.isArray(stills) ? stills : []).map((still) => still?.file)));
  }
  return times.flatMap((time) => {
    const shot = manifest.shots.find((candidate) => blenderStillFrames(candidate, manifest.fps, [time]).length);
    const file = blenderStillName(Math.round(time * manifest.fps), manifest.fps);
    if (!shot || !listed.get(shot.id).has(file)) return [];
    return [{ time, shotId: shot.id, label: shot.label || shot.id, absolute: join(blenderShotDir(owner, shot.id, 'stills'), file) }];
  });
}

/** The scene for the Scene tab: its film, each asset with its copy's state, the layout's anchors and its checks. */
export async function getWorldScene(projectId) {
  const project = await requireProject(projectId);
  if (!project.scene?.filmId) return { filmId: null, assets: [], anchors: [], room: null, findings: [], renders: [], dataValid: null };
  return sceneOf(project, await requireScene(project));
}

async function sceneOf(project, owner) {
  const [{ listFilmModels }, { data, revision }] = await Promise.all([filmModels(), readWorldFile(owner)]);
  const copies = new Map((await listFilmModels(owner)).models.map((m) => [m.slug, m]));
  if (!data) return { filmId: project.scene.filmId, assets: [], anchors: [], room: null, findings: [], renders: [], dataValid: false };
  const placed = new Map(data.placements.map((p) => [p.slug, p]));
  const out = new Map((data.takenOut || []).map((p) => [p.slug, p]));
  const plan = data.beats ? planBeats(data) : { beats: [], end: 0 };
  const { timeline, audio } = await sceneFilmTiming(project);
  const durationSec = timeline?.durationSec ?? 0;
  return {
    filmId: project.scene.filmId,
    dataValid: true,
    // How long the film is, and whether a soundtrack fixes that length.
    durationSec,
    soundtrack: Boolean(audio?.filename),
    room: data.room,
    assets: data.assets.map((asset) => {
      const concept = project.concepts.find((c) => c.catalogId === asset.catalogId);
      return {
        ...asset,
        placement: placed.get(asset.slug) || null,
        lastPlacement: out.get(asset.slug) || null,
        inWorld: Boolean(concept),
        copied: copies.has(asset.slug),
        // An item that left the world is offered no update: its model is not used until it is added again.
        updateAvailable: Boolean(concept) && copyBehind(copies.get(asset.slug), concept.blenderModelId),
        sourceProblem: copies.get(asset.slug)?.sourceProblem ?? null,
        sourceProblemMessage: copies.get(asset.slug)?.sourceProblemMessage ?? null,
      };
    }),
    anchors: data.anchors,
    beats: plan.beats,
    direction: data.direction ?? null,
    // The world.json this answer read, for an edit to be saved onto.
    revision,
    findings: [...checkSceneLayout(data), ...beatsPastSoundtrack(plan.end, audio?.filename ? durationSec : null, 'warning')],
    shots: sceneShots(data, durationSec).map(({ label, framing, subject, start, end }) => ({ label, framing, subject, start, end })),
    renders: await sceneStills(owner),
    // Starter files someone edited, so the film may not build all of world.json.
    starter: { edited: await editedWorldStarterFiles(owner) },
  };
}

/** The scene film's `{ timeline, audio }`. */
async function sceneFilmTiming(project) {
  const { requireFilmProject } = await film();
  return (await requireFilmProject(project.scene.filmId)).film ?? {};
}

/** How long the scene's film is. */
export async function sceneSeconds(project) {
  return (await sceneFilmTiming(project)).timeline?.durationSec ?? 0;
}

/** The scene's film owner, its checked world.json and that file's revision, for the assembler. */
export async function readWorldScene(projectId) {
  const project = await requireProject(projectId);
  const owner = await requireScene(project);
  const { data, revision } = await readWorldFile(owner);
  if (!data) {
    throw new ServerError('The scene\'s world.json is missing or not valid. Fix it in the film\'s Files tab.', { status: 409, code: 'WORLD_SCENE_DATA_INVALID' });
  }
  return { project, owner, data, revision };
}

// What no film can be made from. Any other place is a person's to choose, and the Scene page says what is wrong with it.
const UNBUILDABLE = new Set(['UNKNOWN_ASSET', 'PLACED_TWICE', 'SHELL_MOVED']);
const unbuildable = ({ shell }) => ({ code, target }) => UNBUILDABLE.has(code) || (code === 'NOT_PLACED' && target === shell);

/**
 * Whether a finding was in the scene before it is arranged again and is not the assembler's to fix: it is only about what
 * a person `held` there by hand or its anchors, or about the beats or the shots. Of two things in each other's way the
 * assembler can move the one that is not held.
 */
function leftAsItWas(data, held) {
  const partsOf = ({ target }) => target.split('+').sort();
  const nameOf = (finding) => `${finding.code} ${partsOf(finding).join('+')}`;
  const before = new Set(checkSceneLayout(data).map(nameOf));
  const isHeld = (name) => held.has(name) || held.has(data.anchors.find(({ id }) => id === name)?.slug);
  return (finding) => before.has(nameOf(finding)) && (/^(BEAT|DIRECTION)_/.test(finding.code) || partsOf(finding).every(isHeld));
}

// The assembler reads places to the centimeter, so an answer may repeat one that far off.
const REPEATED_OFF = 0.01;
/** What an answer does to things a person placed or took out (`held`) without saying so, as findings. */
const movedUnsaid = (data, held, placements) => placements.flatMap((place) => {
  const was = data.placements.find(({ slug }) => slug === place.slug);
  if (!held.has(place.slug) || (was && samePlace(was, place, REPEATED_OFF))) return [];
  const { name } = data.assets.find(({ slug }) => slug === place.slug);
  return [{ severity: 'error', code: 'PLACED_BY_HAND', target: place.slug, message: was
    ? `The answer moves ${name}, which the person placed by hand, without naming it in "moved".`
    : `The answer places ${name}, which the person took out of the scene, without naming it in "moved".` }];
});

/**
 * Lay the scene out as the assembler answered: its placements and anchors, and
 * the wide camera, whether it is outdoors, and the doors, windows and ceiling
 * when it gave them. The room's size, shell and assets stay, and so does what a
 * person placed or took out by hand. Their brief may change it: `layout.moved`
 * then holds the slugs it changes, which stay theirs, and moving another one is
 * a finding. Without `moved` the answer cannot.
 * `byHand` is such a person's own layout: saved as they gave it, whatever the
 * checks find, unless no film could be made from it.
 * Saved only when world.json is still at `expectedRevision` (the one the
 * answer was made from) and the layout passes every check. Returns
 * `{ saved, changed, findings, revision }`: `changed` when the file moved on
 * (an edit, or models added) and nothing was written. A stopped run (`signal`)
 * writes nothing, even after waiting behind another scene change. The film gets
 * longer when somebody has farther to walk than before.
 */
export const applyWorldLayout = (projectId, layout, { expectedRevision, signal, byHand = false }) => queueSceneWrite(projectId, async () => {
  signal?.throwIfAborted();
  const { project, owner, data, revision } = await readWorldScene(projectId);
  if (revision !== expectedRevision) return { saved: false, changed: true, findings: [], revision };
  const held = byHand ? new Set() : heldByHand(data);
  const moved = new Set((layout.moved || []).filter((slug) => held.delete(slug)));
  const placements = [
    ...layout.placements.filter((p) => !held.has(p.slug)).map((p) => ({ ...upright(p), ...(moved.has(p.slug) ? { byHand: true } : {}) })),
    ...data.placements.filter((p) => held.has(p.slug)),
  ];
  const parsed = worldSceneSchema.safeParse({
    ...data,
    room: {
      ...data.room, ...(layout.camera || {}), ...(layout.outdoors !== undefined ? { outdoors: layout.outdoors } : {}),
      ...(layout.openings ? { openings: layout.openings } : {}), ...(layout.ceiling !== undefined ? { ceiling: layout.ceiling } : {}),
    },
    placements,
    ...stillOut([...(data.takenOut || []), ...data.placements].filter(({ slug }) => !placements.some((p) => p.slug === slug))),
    anchors: layout.anchors,
  });
  if (!parsed.success) {
    return { saved: false, changed: false, revision, findings: [{ severity: 'error', code: 'LAYOUT_INVALID', target: 'layout', message: 'The layout is not in world.json\'s shape.' }] };
  }
  const left = byHand ? () => false : leftAsItWas(data, held);
  const { end } = planBeats(parsed.data);
  const { soundtrackSec, grow } = await fitSceneTimeline(project, Math.ceil(end + 1));
  const findings = [
    ...(layout.moved ? movedUnsaid(data, held, layout.placements) : []),
    ...checkSceneLayout(parsed.data).filter((f) => !left(f)),
    ...beatsPastSoundtrack(end, soundtrackSec, 'warning'),
  ];
  if (findings.some(byHand ? unbuildable(data.room) : (f) => f.severity === 'error')) return { saved: false, changed: false, findings, revision };
  signal?.throwIfAborted();
  // Nothing but the write itself lies between the revision read above and the new file. A film
  // Files-tab edit is not queued here, so it can only race those few milliseconds.
  const written = await writeWorldData(owner, parsed.data);
  if (end > planBeats(data).end) await grow();
  return { saved: true, changed: false, findings, revision: written };
});

/**
 * Before an assembly: bring unedited starter files up to date, and return the
 * edited ones, which may not build everything world.json now holds.
 */
export async function readySceneStarter(projectId) {
  const owner = await requireScene(await requireProject(projectId));
  return (await updateWorldStarter(owner)).edited;
}

/** The person's refresh: replace every starter file in the scene film with the current starter, edited ones included. */
export async function refreshWorldSceneStarter(projectId) {
  const owner = await requireScene(await requireProject(projectId));
  await updateWorldStarter(owner, { replaceEdited: true });
  return getWorldScene(projectId);
}
