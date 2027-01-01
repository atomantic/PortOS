// Current check-in items resolve from catalog identities. Generated stage media
// remains historical evidence and is never an input to this projection.
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { createHash } from 'node:crypto';
import { musicVideoAllowsMedia } from '../../lib/musicVideo/musicVideoMediaPolicy.js';
import { ServerError } from '../../lib/errorHandler.js';
import { characterSheetReferenceCandidates } from '../../lib/characterSheetReferences.js';
import { listPickableImages, pickGuideMedia } from '../../lib/catalog/catalogMediaLibrary.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { resolveGalleryImageAsync, resolveImageRefAsync } from '../../lib/pathSafety.js';
import { musicVideoCatalogPickPlans, musicVideoCatalogReferenceId } from '../../lib/musicVideo/musicVideoConditioning.js';
import { shotNumbers } from '../../lib/musicVideo/musicVideoColdOpen.js';
import { musicVideoShotReferenceChecks } from './shots/shotReferenceCheck.js';
import { songTakeRef } from '../../lib/musicVideo/musicVideoSongSource.js';

export const isCatalogCheckin = project => project?.castAndSets?.source === 'catalog';
const TYPES = new Set(['character', 'place', 'object']);
const EXISTENCE_CONCURRENCY = 16;
const EXISTS_READS_KEY = Symbol('catalogCheckinExistsReads');
const existsOnDisk = async (filename) => Boolean(await resolveGalleryImageAsync(filename) || await resolveImageRefAsync(filename));

function createConcurrencyLimiter(limit) {
  let active = 0;
  let head = 0;
  const queue = [];
  const drain = () => {
    while (active < limit && head < queue.length) {
      const task = queue[head];
      queue[head] = undefined;
      head += 1;
      if (head === queue.length) {
        queue.length = 0;
        head = 0;
      }
      active += 1;
      Promise.resolve()
        .then(task.fn)
        .then(task.resolve, task.reject)
        .finally(() => {
          active -= 1;
          drain();
        });
    }
  };
  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    drain();
  });
}

// Kept apart from `problems`, which refuse every render and empty the catalog
// choices: one shot's pick must not stop the others. Outside `basis` too, so
// editing a shot's references never invalidates approval or a prepared render.
function shotReferenceReport(project, items, problems) {
  if (!isCatalogCheckin(project)) return { shotReferenceProblems: [], movableShotReferences: 0 };
  const plans = musicVideoCatalogPickPlans({ ...project, castAndSets: { ...project.castAndSets, catalogCheckin: { items, problems } } });
  const scenes = project.scenes || [];
  const numbers = shotNumbers(project);
  return {
    movableShotReferences: plans.reduce((total, plan) => total + plan.moved, 0),
    shotReferenceProblems: plans.filter(plan => plan.unmapped.length).map(({ sceneId, unmapped }) => {
      const shot = numbers.get(sceneId) ?? scenes.findIndex(scene => scene.sceneId === sceneId) + 1;
      const label = scenes.find(scene => scene.sceneId === sceneId)?.label;
      const references = [...new Set(unmapped.map(ref => ref.label || ref.role || 'a saved reference'))];
      const them = references.length === 1 ? 'it' : 'them';
      return { sceneId, shot, references,
        message: `Shot ${shot}${label && label !== `Shot ${shot}` ? ` · ${label}` : ''}: the catalog check-in does not offer ${references.join(', ')}, so new renders cannot send ${them}. Offer ${them} on the catalog record, or pick a replacement on the shot.` };
    }),
  };
}

/** Move each shot's saved generated sheets to the catalog id for the same image. Needs a resolved check-in. */
export function remapCatalogShotReferences(project) {
  const plans = new Map(musicVideoCatalogPickPlans(project).filter(plan => plan.moved).map(plan => [plan.sceneId, plan]));
  if (!plans.size) return { project, moved: 0 };
  const scenes = project.scenes.map((scene) => {
    const plan = plans.get(scene.sceneId);
    if (!plan) return scene;
    return { ...scene, ...(plan.frameReferenceIds ? { frameReferenceIds: plan.frameReferenceIds } : {}), ...(plan.clipReferenceIds ? { clipReferenceIds: plan.clipReferenceIds } : {}) };
  });
  return { project: { ...project, scenes }, moved: [...plans.values()].reduce((total, plan) => total + plan.moved, 0) };
}

/**
 * Clear shot picks of catalog images that can never render again, in the same
 * write: every pick of a subject `next` removes, and, when the check-in resolved
 * cleanly, any catalog pick its records no longer hold at all (a deleted image,
 * or a subject removed before). Images still on a record but not offered stay
 * picked, so their warning names them. `current` carries the resolved check-in.
 */
export function dropStaleCatalogPicks(current, next) {
  const checkin = current?.castAndSets?.catalogCheckin;
  if (!isCatalogCheckin(next) || !checkin?.items || !Array.isArray(next?.scenes) || !musicVideoAllowsMedia(current, 'image')) return next;
  const kept = new Set((next.concept?.subjects || []).map(subject => subject?.id));
  const ids = items => new Set(items.flatMap(item => [...(item.images || []), ...(item.pickableImages || []), ...(item.retiredImages || [])]
    .map(filename => musicVideoCatalogReferenceId(item.subjectId, filename))));
  const held = ids(checkin.items.filter(item => kept.has(item.subjectId)));
  const removed = ids(checkin.items.filter(item => !kept.has(item.subjectId)));
  const clean = !checkin.problems?.length;
  const stale = id => typeof id === 'string' && id.startsWith('mvr-catalog-') && !held.has(id) && (clean || removed.has(id));
  let changed = false;
  const prune = ids => {
    if (!Array.isArray(ids) || !ids.some(stale)) return ids;
    changed = true;
    return ids.filter(id => !stale(id));
  };
  const scenes = next.scenes.map(scene => {
    const frameReferenceIds = prune(scene?.frameReferenceIds);
    const clipReferenceIds = prune(scene?.clipReferenceIds);
    if (frameReferenceIds === scene?.frameReferenceIds && clipReferenceIds === scene?.clipReferenceIds) return scene;
    return { ...scene, ...(Array.isArray(frameReferenceIds) ? { frameReferenceIds } : {}), ...(Array.isArray(clipReferenceIds) ? { clipReferenceIds } : {}) };
  });
  return changed ? { ...next, scenes } : next;
}

/**
 * One request's catalog reads, shared by every check-in it resolves (`reads` below): a read
 * route that resolves the light check-in and then the full one reads each linked record once.
 * Never share one across a write that may change catalog records.
 */
export const createCatalogReads = () => new Map();

// The shot editor re-reads this only when client/src/lib/musicVideoCatalogCheckinInputs.js changes: keep the project
// fields read here listed there.
export async function resolveCatalogCheckin(project, {
  catalog, exists = existsOnDisk, client, includeShotChecks = true, includeRepairPatches = false, reads = null,
} = {}) {
  const allowsImages = musicVideoAllowsMedia(project, 'image');
  const subjects = (project?.concept?.subjects || []).filter(subject => TYPES.has(subject?.kind));
  const items = [];
  const problems = [];
  const shotMedia = Object.create(null);
  const db = catalog || (subjects.some(subject => subject.ingredientId) ? await import('../catalog/catalogDB.js') : null);
  // Keyed by the catalog that answered, so a test double never serves another catalog's rows.
  const records = reads ? (reads.get(db) || reads.set(db, new Map()).get(db)) : new Map();
  // Per-request existence lookup memoization and admission control:
  // - `byExists` isolates caches by `exists` callback so injected doubles never cross-pollinate.
  // - `runExistence` caps simultaneous actual existence callbacks across every concurrent
  //   `resolveCatalogCheckin` sharing `reads` (e.g. `Promise.all` over full project lists).
  let existenceCache;
  let runExistence;
  if (reads) {
    let existsContext = reads.get(EXISTS_READS_KEY);
    if (!existsContext) {
      existsContext = {
        byExists: new Map(),
        runExistence: createConcurrencyLimiter(EXISTENCE_CONCURRENCY),
      };
      reads.set(EXISTS_READS_KEY, existsContext);
    }
    runExistence = existsContext.runExistence;
    existenceCache = existsContext.byExists.get(exists);
    if (!existenceCache) {
      existenceCache = new Map();
      existsContext.byExists.set(exists, existenceCache);
    }
  } else {
    existenceCache = new Map();
    runExistence = createConcurrencyLimiter(EXISTENCE_CONCURRENCY);
  }
  const checkExists = (filename) => {
    if (typeof filename !== 'string' || !filename) return Promise.resolve(false);
    let pending = existenceCache.get(filename);
    if (!pending) {
      // Store the in-flight promise immediately so concurrent projects sharing `reads` check each file once,
      // while routing the actual callback through the request-owned bounded queue.
      pending = runExistence(() => exists(filename)).then(Boolean);
      existenceCache.set(filename, pending);
    }
    return pending;
  };
  const mediaKey = allowsImages ? 'media' : 'none';
  // Every linked record is requested up front so the reads overlap (#16210): one round trip
  // per subject in turn made a 24-subject check-in wait on 24 database replies in a row.
  // A transaction `client` is ONE connection: overlapping queries on it trip pg's "client is already
  // executing a query" deprecation (removed in pg@9), so with a client the reads queue on a chain instead.
  const queueClientRead = createFileWriteQueue();
  for (const ingredientId of new Set(subjects.map(subject => subject.ingredientId).filter(Boolean))) {
    const key = `${mediaKey}:${ingredientId}`;
    if (!records.has(key)) {
      const read = async () => {
        if (!client) return Promise.all([db.getIngredient(ingredientId), allowsImages ? db.listMediaForIngredient(ingredientId) : []]);
        const record = await db.getIngredient(ingredientId, { client });
        return [record, allowsImages ? await db.listMediaForIngredient(ingredientId, { client }) : []];
      };
      const pending = client ? queueClientRead(read) : read();
      records.set(key, pending.catch(() => null));
    }
  }
  const entries = [];
  for (const subject of subjects) {
    const item = { subjectId: subject.id, ingredientId: subject.ingredientId || null, formId: subject.castForm?.id || null, formLabel: null,
      kind: subject.kind, name: subject.name || '', description: '', images: [], pickableImages: [], retiredImages: [] };
    items.push(item);
    const entry = { subject, item, problem: null, payload: null, media: null, rows: null, candidates: null };
    entries.push(entry);
    const setProblem = (code, message) => { entry.problem = { subjectId: subject.id, code, message }; };
    if (!subject.ingredientId) { setProblem('CATALOG_LINK_REQUIRED', `Link ${item.name || 'this subject'} to a catalog record.`); continue; }
    const loaded = await records.get(`${mediaKey}:${subject.ingredientId}`);
    if (!loaded) { setProblem('CATALOG_UNAVAILABLE', `The catalog for ${item.name} could not be read. Try again when it is available.`); continue; }
    const [record, media] = loaded;
    if (!record || record.deleted || record.type !== subject.kind) { setProblem('CATALOG_RECORD_MISSING', `Restore or relink the catalog record for ${item.name}.`); continue; }
    item.ingredientId = record.id;
    item.name = record.name || item.name;
    const payload = record.payload || {};
    const form = item.formId ? (payload.forms || []).find(candidate => candidate.id === item.formId) : null;
    if (item.formId && !form) { setProblem('CATALOG_FORM_MISSING', `Choose an existing catalog look for ${item.name}.`); continue; }
    item.formLabel = form?.label || null;
    item.description = String(form ? form.description || '' : payload[subject.kind === 'character' ? 'physicalDescription' : 'description'] || payload.description || '');
    entry.payload = payload;
    entry.media = media || [];
  }
  const mediaKeys = new Set();
  for (const entry of entries) {
    if (entry.problem || !entry.media) continue;
    for (const row of entry.media) {
      if (!row.deleted && typeof row.mediaKey === 'string' && row.mediaKey) mediaKeys.add(row.mediaKey);
    }
  }
  const mediaExists = new Map();
  if (mediaKeys.size) {
    const uniqueMediaKeys = [...mediaKeys];
    const resolvedFlags = await mapWithConcurrency(uniqueMediaKeys, EXISTENCE_CONCURRENCY, checkExists);
    for (let i = 0; i < uniqueMediaKeys.length; i++) mediaExists.set(uniqueMediaKeys[i], resolvedFlags[i]);
  }
  const extraCandidates = new Set();
  for (const entry of entries) {
    if (entry.problem) continue;
    const { subject, item, payload, media } = entry;
    const rows = media.filter(row => !row.deleted && mediaExists.get(row.mediaKey));
    shotMedia[subject.ingredientId] = rows;
    shotMedia[item.ingredientId] = rows;
    // Scope before guide precedence: an unrelated canonical guide must not hide
    // a valid image belonging to the explicitly selected age or look.
    const scopedRows = item.formId ? rows.filter(row => row.library?.variant?.formId === item.formId) : rows;
    const candidates = !allowsImages ? [] : subject.kind === 'character'
      ? characterSheetReferenceCandidates(payload, scopedRows, item.formId ? { formId: item.formId } : {}).filter(candidate => !candidate.leftOut && (!item.formId || candidate.scope === 'form')).map(candidate => candidate.filename)
      : pickGuideMedia(rows).map(row => row.mediaKey);
    entry.rows = rows;
    entry.candidates = candidates;
    if (allowsImages) {
      for (const key of candidates) {
        if (typeof key === 'string' && key && !mediaExists.has(key)) extraCandidates.add(key);
      }
      if (subject.kind !== 'character') {
        for (const row of listPickableImages(media)) {
          if (typeof row.mediaKey === 'string' && row.mediaKey && !mediaExists.has(row.mediaKey)) extraCandidates.add(row.mediaKey);
        }
      }
    }
  }
  if (extraCandidates.size) {
    const extraKeys = [...extraCandidates];
    const extraFlags = await mapWithConcurrency(extraKeys, EXISTENCE_CONCURRENCY, checkExists);
    for (let i = 0; i < extraKeys.length; i++) mediaExists.set(extraKeys[i], extraFlags[i]);
  }
  for (const entry of entries) {
    if (entry.problem) {
      problems.push(entry.problem);
      continue;
    }
    const { subject, item, media, rows, candidates } = entry;
    item.images = allowsImages ? [...new Set(candidates.filter(key => mediaExists.get(key)))] : [];
    // Environments and objects: every other usable image stays choosable for an explicit shot pick,
    // but Auto only conditions on `images` (the 4-image budget). Character picks keep form scoping.
    item.pickableImages = allowsImages && subject.kind !== 'character'
      ? [...new Set(listPickableImages(media).map(row => row.mediaKey).filter(key => mediaExists.get(key) && !item.images.includes(key)))] : [];
    // A place's look-around angle plates (#16145) carry their angle label and shared-geometry lineage to the shot picker.
    const offered = new Set([...item.images, ...item.pickableImages]);
    const angles = subject.kind === 'place' ? rows.filter(row => row.library?.angle && offered.has(row.mediaKey)) : [];
    if (angles.length) item.angles = Object.fromEntries(angles.map(row => [row.mediaKey, { label: row.library.variant?.label || '', ...row.library.angle }]));
    // Still on the record (even a file missing on disk) but not offered: a stale pick names it and is not cleared.
    item.retiredImages = allowsImages ? [...new Set(media.filter(row => !row.deleted).map(row => row.mediaKey).filter(key => typeof key === 'string' && !item.images.includes(key) && !item.pickableImages.includes(key)))] : [];
    if (allowsImages && !item.images.length) {
      problems.push({ subjectId: subject.id, code: 'CATALOG_IMAGES_REQUIRED', message: `Add a usable image to ${item.name}${item.formId ? "'s selected catalog look" : ' in the catalog'}.` });
    }
  }
  if (!items.length) problems.push({ subjectId: null, code: 'CATALOG_SUBJECTS_REQUIRED', message: 'Add cast, environments or objects from the catalog before approving.' });
  // `retiredImages`, `pickableImages` and `angles` stay out of the basis: they widen or label the choice list for
  // explicit shot picks without changing the Auto set, so adding an image never stales an approval.
  const basis = createHash('sha256').update(JSON.stringify({ items: items.map(({ retiredImages: _retired, pickableImages: _pickable, angles: _angles, ...item }) => item), problems, concept: project?.concept?.prompt || '',
    song: [project?.trackId || null, project?.uploadedAudioFilename || null, ...Object.values(songTakeRef(project))] })).digest('hex');
  const report = shotReferenceReport(project, items, problems);
  if (includeShotChecks && isCatalogCheckin(project) && allowsImages) {
    const resolved = { ...project, castAndSets: { ...project.castAndSets, catalogCheckin: { items, problems } } };
    const subjectPlans = Object.create(null);
    const checks = await musicVideoShotReferenceChecks(resolved, shotMedia, includeRepairPatches ? null : subjectPlans);
    report.shotReferenceSubjects = subjectPlans;
    const present = ({ patch: _patch, omit, review, ...row }) => ({
      ...row,
      ...(omit ? { omit: { id: omit.id, label: omit.label } } : {}),
      ...(review ? { review: { id: review.id } } : {}),
    });
    report.shotReferenceProblems.push(...checks.filter(row => includeRepairPatches || !row.review?.dismissed).map(row => includeRepairPatches ? row : present(row)));
    report.dismissedShotReferenceProblems = checks.filter(row => row.review?.dismissed).map(present);
  }
  return { items, problems, basis, approved: isCatalogCheckin(project) && project.castAndSets.status === 'approved'
    && !problems.length && project.castAndSets.catalogApprovedBasis === basis, ...report };
}

/** Read-time only. Never persist the resolved media or presentation fields. `options.reads`: see `createCatalogReads`. */
export async function withCatalogCheckin(project, options) {
  if (!isCatalogCheckin(project)) return project;
  return { ...project, castAndSets: { ...project.castAndSets, catalogCheckin: await resolveCatalogCheckin(project, { includeShotChecks: false, ...options }) } };
}

export function assertCatalogCheckinReady(checkin) {
  if (!checkin || checkin.problems.length) throw new ServerError(checkin?.problems.map(problem => problem.message).join(' ') || 'Reload the catalog check-in before approving.',
    { status: 409, code: 'CAST_SETS_CATALOG_UNRESOLVED', context: { problems: checkin?.problems || [] } });
}

export function assertLegacyCheckin(project) {
  if (isCatalogCheckin(project)) throw new ServerError('This check-in links directly to the catalog. Edit its cast, environments and objects in the catalog.', { status: 409, code: 'CAST_SETS_CATALOG_ONLY' });
}
