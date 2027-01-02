// Saves a music video's cast, sets and props to the catalog so Casting,
// Environments and Objects hold them for reuse.
//
// Three callers share it: approving Cast & Sets saves the check-in's new cast automatically, the
// importer (dry run, review, commit) backfills videos made before the catalog link, and Save to
// catalog creates one subject's record from Manage catalog links.
//
// A subject is saved by stamping `ingredientId` on it; catalogLinks.js then
// keeps the music-video ref in step. `localOnly` marks a subject the director
// keeps in this video only, so only an explicit Save to catalog saves it.
//
// Catalog ids are deterministic per (project, subject), like the universe canon
// promotion, so two machines saving the same synced video converge on one row.

import { randomUUID } from 'node:crypto';
import { isFileBackend } from '../../lib/pgFileFacade.js';
import { trimTo } from '../../lib/textUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { createKeyCachedQueue } from '../../lib/createKeyCachedQueue.js';
import { MUSIC_VIDEO_SUBJECT_DESCRIPTION_MAX as SUBJECT_DESCRIPTION_MAX } from '../../lib/musicVideo/musicVideoSubjectLimits.js';
import { CAST_SETS_SUBJECT_PREFIX } from './cast/castAndSetsPlan.js';
import { leadingAge, musicVideoCastIngredientId, subjectNameParts } from './cast/castAndSetsDirection.js';

const TYPE_PREFIX = { character: 'chr', place: 'plc', object: 'obj' };
const PRIMARY_KEY = { character: 'physicalDescription', place: 'description', object: 'description' };
const UNIVERSE_FIELD = { character: 'characters', place: 'places', object: 'objects' };
const REFERENCE_ROLE = { character: 'character', place: 'set', object: 'prop' };
const MAX_VIDEO_SUBJECTS = 24;
const queueCheckinSave = createKeyCachedQueue();

// The Cast & Sets image behind each check-in subject: the protagonist's
// character sheet, a supporting cast sheet, or a set plate.
function checkinImageKeys(stage) {
  const out = new Map([[`${CAST_SETS_SUBJECT_PREFIX}protagonist`, 'character']]);
  for (const c of stage.direction?.cast || []) out.set(`${CAST_SETS_SUBJECT_PREFIX}cast-${c.id}`.slice(0, 64), `cast:${c.id}`);
  for (const set of stage.direction?.sets || []) out.set(`${CAST_SETS_SUBJECT_PREFIX}set-${set.id}`.slice(0, 64), `set:${set.id}`);
  return out;
}

function checkinImages(project, selectedKey = null) {
  const stage = project?.castAndSets;
  if (!stage || (!selectedKey && stage.status !== 'approved')) return new Map();
  return new Map([...checkinImageKeys(stage)].map(([subjectId, key]) => {
    const image = stage.images?.[key];
    return [subjectId, image?.status === 'done' ? image.imageId || null : null];
  }));
}

// A director-cast subject's image: the look reference pulled for it by name.
function referenceImage(project, subject) {
  const ref = (project?.visualSpec?.references || [])
    .find((r) => r.imageId && r.role === REFERENCE_ROLE[subject.kind] && String(r.label || '').trim().toLowerCase() === subject.name.trim().toLowerCase());
  return ref?.imageId || null;
}

/**
 * The subjects of a project not yet in the catalog, with the image that shows
 * each. `checkinOnly` limits it to the ones Cast & Sets created; `includeLocal`
 * adds the subjects kept in this video, for an explicit save of one.
 */
function catalogCastCandidates(project, { checkinOnly = false, includeLocal = false } = {}) {
  if (!project || project.deleted) return [];
  const sheets = checkinImages(project);
  return (project.concept?.subjects || [])
    .filter((s) => s?.id && s.name && TYPE_PREFIX[s.kind] && !s.ingredientId && (includeLocal || !s.localOnly))
    .filter((s) => !checkinOnly || s.id.startsWith(CAST_SETS_SUBJECT_PREFIX))
    .map((s) => ({
      subjectId: s.id,
      kind: s.kind,
      name: s.name,
      description: s.description || '',
      canonId: s.canonId || null,
      imageId: sheets.get(s.id) || referenceImage(project, s),
    }));
}

async function projectUniverse(project, getUniverse) {
  const id = project.concept?.universeId;
  if (!id) return null;
  return getUniverse(id).catch((error) => {
    if (error?.code === 'NOT_FOUND' || error?.code === 'UNIVERSE_NOT_FOUND') return null;
    throw error;
  });
}

/**
 * Reuse the exact canon pointer or this subject's deterministic identity. The
 * importer passes `suggest`, which proposes an existing record by name for the
 * director to review; approving Cast & Sets passes none, so names alone never
 * link a subject without review.
 */
async function planCatalogCast(project, candidates, deps, suggest = null, { universe, prefetched } = {}) {
  const { catalogDB, getUniverse } = deps;
  const resolvedUniverse = universe !== undefined ? universe : await projectUniverse(project, getUniverse);
  const prepared = candidates.map((candidate) => {
    const canon = candidate.canonId && resolvedUniverse
      ? (resolvedUniverse[UNIVERSE_FIELD[candidate.kind]] || []).find((e) => e.id === candidate.canonId && e.ingredientId)
      : null;
    const ownId = musicVideoCastIngredientId(project.id, { id: candidate.subjectId, kind: candidate.kind });
    return { candidate, canon, ownId };
  });
  let records = prefetched;
  if (!records) {
    const ids = [];
    for (const { canon, ownId } of prepared) {
      if (canon) ids.push(canon.ingredientId);
      ids.push(ownId);
    }
    records = ids.length ? await catalogDB.getIngredientsByRequestedIds(ids) : new Map();
  }
  const plan = [];
  for (const { candidate, canon, ownId } of prepared) {
    // A canon entry keeps its ingredientId after its record is deleted.
    const canonLive = canon ? records.get(canon.ingredientId) || null : null;
    const target = canonLive?.type === candidate.kind ? canonLive : records.get(ownId) || null;
    const suggestion = !target && suggest ? await suggest(candidate, ownId) : null;
    if (target) {
      plan.push({ ...candidate, action: 'link', ingredientId: target.id, ingredientName: target.name, match: target === canonLive ? 'canon' : 'saved' });
    } else if (suggestion) {
      plan.push({ ...candidate, action: 'link', ...suggestion });
    } else {
      plan.push({ ...candidate, action: 'create', ingredientId: ownId });
    }
  }
  return plan;
}

const nameKey = (name) => String(name || '').trim().toLowerCase();
const firstWordOf = (key) => key.split(/\s+/)[0] || '';

// The names a candidate may be matched by: as written, without an age or look
// qualifier ("Ada (17)" → "ada"), and for a character, the first name.
function candidateKeys(candidate) {
  const exact = nameKey(candidate.name);
  const { base, qualifier } = subjectNameParts(candidate.name);
  const baseKey = nameKey(base);
  return { exact, baseKey, qualifier, first: candidate.kind === 'character' ? firstWordOf(baseKey) : '' };
}

const recordKeys = (record) => [record.name, ...(Array.isArray(record.payload?.aliases) ? record.payload.aliases : [])]
  .map(nameKey).filter(Boolean);

function pushTo(map, key, value) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
}

/**
 * The importer's name index over the whole catalog, read once per preview:
 * live records by name or alias, characters by first name, and the records
 * other subjects with the same name are already linked to. Tombstoned records
 * are never read, so a deleted record is never suggested.
 */
async function buildNameIndex(projects, d) {
  const exactKeys = new Map();
  const firstKeys = new Map();
  for (const project of projects) {
    for (const candidate of catalogCastCandidates(project)) {
      const k = candidateKeys(candidate);
      if (!exactKeys.has(candidate.kind)) exactKeys.set(candidate.kind, new Set());
      for (const key of [k.exact, k.baseKey, k.first]) if (key) exactKeys.get(candidate.kind).add(key);
      if (k.first && k.first === k.baseKey) {
        if (!firstKeys.has(candidate.kind)) firstKeys.set(candidate.kind, new Set());
        firstKeys.get(candidate.kind).add(k.first);
      }
    }
  }
  const byName = new Map();
  const byFirst = new Map();
  const rows = new Map();
  for (const [kind, keys] of exactKeys) {
    for (const record of await d.catalogDB.findIngredientsByName(kind, [...keys])) {
      rows.set(record.id, record);
      for (const key of new Set(recordKeys(record))) if (keys.has(key)) pushTo(byName, `${kind}:${key}`, record.id);
    }
  }
  for (const [kind, words] of firstKeys) {
    for (const record of await d.catalogDB.findIngredientsByName(kind, [...words], { firstWord: true })) {
      rows.set(record.id, record);
      for (const word of new Set(recordKeys(record).map(firstWordOf))) if (words.has(word)) pushTo(byFirst, `${kind}:${word}`, record.id);
    }
  }
  const linked = new Map();
  for (const project of projects) {
    for (const s of project.concept?.subjects || []) {
      if (!s?.ingredientId || !TYPE_PREFIX[s.kind]) continue;
      for (const key of new Set([nameKey(s.name), nameKey(subjectNameParts(s.name).base)])) {
        if (key && !linked.has(`${s.kind}:${key}`)) linked.set(`${s.kind}:${key}`, s.ingredientId);
      }
    }
  }
  const ids = [...new Set([...rows.keys(), ...linked.values()])];
  // Keyed by the id asked for: live records only, with their owning universe.
  const cards = new Map((ids.length ? await d.catalogDB.getIngredientCards(ids) : []).map((card) => [card.id, card]));
  return { byName, byFirst, linked, rows, cards };
}

/**
 * The importer's suggestion for one video's candidates, strongest first: a
 * record with the same name or alias, the record another video's same-named
 * subject is linked to, then the similar names (without the age qualifier, or
 * the first name), which must point at one record. A record owned by another
 * universe is never suggested, and the video's own universe is preferred.
 * `claimed` makes a name shared by videos of one world be added once.
 */
async function nameSuggester(project, index, d, claimed, { members: cachedMembers, prefetched } = {}) {
  const universeId = project.concept?.universeId || null;
  const members = cachedMembers || new Set(universeId
    ? (await d.catalogDB.listIngredientsForRef('universe', universeId)).map(({ ingredient }) => ingredient?.id).filter(Boolean)
    : []);
  const pick = (kind, ids, { unique = false } = {}) => {
    const seen = new Set();
    const eligible = [];
    for (const id of ids) {
      const card = index.cards.get(id);
      const recordId = card?.canonicalId || card?.id;
      if (!card || card.type !== kind || seen.has(recordId)) continue;
      const owner = card.owningUniverse?.id || null;
      if (universeId && owner && owner !== universeId) continue;
      seen.add(recordId);
      eligible.push({ id: recordId, name: card.name });
    }
    const own = eligible.filter((r) => members.has(r.id));
    const pool = own.length ? own : eligible;
    return pool.length && (!unique || pool.length === 1) ? pool[0] : null;
  };
  return async (candidate, ownId) => {
    const { kind } = candidate;
    const k = candidateKeys(candidate);
    const named = (key) => (key ? index.byName.get(`${kind}:${key}`) || [] : []);
    const linkedTo = (key) => (key && index.linked.has(`${kind}:${key}`) ? [index.linked.get(`${kind}:${key}`)] : []);
    const similar = k.baseKey !== k.exact;
    const firstName = !k.first ? [] : k.first === k.baseKey ? index.byFirst.get(`${kind}:${k.first}`) || [] : named(k.first);
    const tiers = [
      ['name', pick(kind, named(k.exact))],
      ['linked', pick(kind, linkedTo(k.exact))],
      ['base', similar ? pick(kind, [...named(k.baseKey), ...linkedTo(k.baseKey)]) : null],
      ['first-name', pick(kind, firstName.filter((id) => !named(k.baseKey).includes(id)), { unique: true })],
    ];
    const [match, record] = tiers.find(([, r]) => r) || [];
    if (record) {
      const full = k.qualifier
        ? index.rows.get(record.id) || prefetched?.get(record.id) || (prefetched ? null : await d.catalogDB.getIngredient(record.id))
        : null;
      const form = full ? formForQualifier(full, k.qualifier) : null;
      return { ingredientId: record.id, ingredientName: record.name, match, ...(form ? { formId: form.id, formLabel: form.label || String(form.age || '') } : {}) };
    }
    const claimKey = `${universeId || ''}:${kind}:${k.exact}`;
    if (claimed.has(claimKey)) return { ...claimed.get(claimKey), match: 'import' };
    claimed.set(claimKey, { ingredientId: ownId, ingredientName: candidate.name });
    return null;
  };
}

// Creates the record and attaches its image. Returns the live record (newly
// created or recovered on duplicate-key), or null when a row already sits at
// the id but was deleted: the director removed it, so it is not brought back.
async function createRecord(project, item, deps, { universe } = {}) {
  const { catalogDB, getUniverse, createOwnedPrimitive } = deps;
  const payload = item.description ? { [PRIMARY_KEY[item.kind]]: trimTo(item.description, 4000) } : {};
  const tags = project.name ? [trimTo(project.name, 60)] : [];
  const input = { id: item.ingredientId, type: item.kind, name: item.name, payload, tags };
  const resolvedUniverse = universe !== undefined ? universe : await projectUniverse(project, getUniverse);
  // Only new records inherit the project's explicitly selected, live world.
  // Existing identities (including duplicate-key recovery) keep their owner.
  const record = await (resolvedUniverse ? createOwnedPrimitive(input, resolvedUniverse.id) : catalogDB.createIngredient(input))
    .then((created) => created || { id: item.ingredientId, type: item.kind, name: item.name, payload })
    .catch(async (err) => {
      if (err?.code !== '23505') throw err;
      // A synced machine saved the same subject first: same deterministic id.
      return (await catalogDB.getIngredient(item.ingredientId)) || null;
    });
  if (record && item.imageId) {
    await catalogDB.attachMedia(item.ingredientId, item.imageId, 'reference', {
      caption: `From ${trimTo(project.name || 'a music video', 100)}`,
      ...(checkinImages(project).get(item.subjectId) === item.imageId
        ? { metadata: { musicVideoCast: { projectId: project.id, subjectId: item.subjectId } } } : {}),
    });
  }
  return record || null;
}

/**
 * Apply decisions to one project. `create` makes the catalog record (with its
 * image), `link` reuses one, and `local` keeps the subject in this video only.
 * Stamps the subjects in one write and returns the saved project.
 */
async function commitCatalogCast(projectId, decisions, deps) {
  const { catalogDB, getProject, getUniverse, mutateProjectRecord, queueProjectCatalogLinkSync } = deps;
  const project = await getProject(projectId);
  if (!project || project.deleted || !decisions.length) return { project, created: 0, linked: 0, kept: 0 };
  const subjectsById = new Map((project.concept?.subjects || []).map((s) => [s.id, s]));
  const images = new Map(catalogCastCandidates(project, { includeLocal: true }).map((c) => [c.subjectId, c.imageId]));
  const linkIds = [...new Set(decisions
    .filter((d) => {
      const subject = subjectsById.get(d.subjectId);
      return subject && !subject.ingredientId && d.action === 'link' && d.ingredientId;
    })
    .map((d) => d.ingredientId))];
  const linkTargets = linkIds.length ? await catalogDB.getIngredientsByRequestedIds(linkIds) : new Map();
  const cacheTarget = (requestedId, record) => {
    linkTargets.set(requestedId, record);
    if (record.id && record.id !== requestedId) linkTargets.set(record.id, record);
  };
  let universePromise = null;
  const loadProjectUniverse = () => {
    if (!universePromise) universePromise = projectUniverse(project, getUniverse);
    return universePromise;
  };
  const stamps = new Map();
  const stats = { created: 0, linked: 0, kept: 0 };
  for (const d of decisions) {
    const subject = subjectsById.get(d.subjectId);
    if (!subject || subject.ingredientId) continue;
    if (d.action === 'local') {
      stamps.set(subject.id, { localOnly: true });
      stats.kept++;
      continue;
    }
    if (d.action === 'link' && d.ingredientId) {
      const target = linkTargets.get(d.ingredientId) || null;
      if (target) {
        if (target.type !== subject.kind) continue;
        const form = d.formId ? (target.payload?.forms || []).find((f) => f?.id === d.formId) : null;
        const castForm = castFormSnapshot(form);
        stamps.set(subject.id, { ingredientId: target.id, ...(castForm ? { castForm } : {}) });
        stats.linked++;
        continue;
      }
      // A retry may create this exact subject's deterministic row. A missing
      // reviewed target belonging to another subject stays missing.
      if (d.ingredientId !== musicVideoCastIngredientId(projectId, subject)) continue;
      const item = { subjectId: subject.id, kind: subject.kind, name: subject.name, description: subject.description || '', imageId: images.get(subject.id) || null, ingredientId: d.ingredientId };
      const created = await createRecord(project, item, deps, { universe: await loadProjectUniverse() });
      if (created) {
        cacheTarget(item.ingredientId, created);
        stamps.set(subject.id, { ingredientId: item.ingredientId });
        stats.created++;
      } else {
        linkTargets.delete(item.ingredientId);
      }
      continue;
    }
    if (d.action !== 'create') continue;
    const item = { subjectId: subject.id, kind: subject.kind, name: subject.name, description: subject.description || '', imageId: images.get(subject.id) || null, ingredientId: musicVideoCastIngredientId(projectId, subject) };
    const created = await createRecord(project, item, deps, { universe: await loadProjectUniverse() });
    if (created) {
      cacheTarget(item.ingredientId, created);
      stamps.set(subject.id, { ingredientId: item.ingredientId });
      stats.created++;
    } else {
      linkTargets.delete(item.ingredientId);
      stamps.set(subject.id, { localOnly: true });
      stats.kept++;
    }
  }
  if (!stamps.size) return { project, ...stats };
  const { project: saved } = await mutateProjectRecord(projectId, (current) => ({
    project: {
      ...current,
      concept: {
        ...(current.concept || {}),
        subjects: (current.concept?.subjects || []).map((s) => {
          if (!stamps.has(s.id) || s.ingredientId) return s;
          const { localOnly: _localOnly, ...rest } = s;
          return { ...rest, ...stamps.get(s.id) };
        }),
      },
    },
  }));
  // Awaited so the catalog's story filter shows the change when this returns.
  await queueProjectCatalogLinkSync(projectId);
  return { project: saved, ...stats };
}

async function defaultDeps() {
  const [catalogDB, projects, { getUniverse }, { queueProjectCatalogLinkSync }, { createOwnedPrimitive }] = await Promise.all([
    import('../catalog/catalogDB.js'),
    import('./projects/projects.js'),
    import('../universeBuilder.js'),
    import('./catalogLinks.js'),
    import('../catalog/catalogPrimitives.js'),
  ]);
  return { catalogDB, getUniverse, createOwnedPrimitive, getProject: projects.getProject, getStoredProject: projects.getStoredProject, listProjectFields: projects.listProjectFields, mutateProjectRecord: projects.mutateProjectRecord,
    queueProjectCatalogLinkSync: (projectId) => queueProjectCatalogLinkSync(projectId, { getProject: projects.getProject }) };
}

async function refreshCheckinRecords(project, catalogDB, selectedKey = null) {
  if (!project?.castAndSets || project.castAndSets.source === 'catalog' || (!selectedKey && project.castAndSets.status !== 'approved')) return;
  const sheets = checkinImages(project, selectedKey);
  const keys = checkinImageKeys(project.castAndSets);
  const eligible = (project.concept?.subjects || []).filter((subject) => (
    (!selectedKey || keys.get(subject.id) === selectedKey)
    && subject.id?.startsWith(CAST_SETS_SUBJECT_PREFIX)
    && !subject.localOnly
    && TYPE_PREFIX[subject.kind]
    && subject.ingredientId === musicVideoCastIngredientId(project.id, subject)
  ));
  if (!eligible.length) return;
  const records = await catalogDB.getIngredientsByRequestedIds(eligible.map((subject) => subject.ingredientId));
  // Consolidated identities and hand-linked records are no longer ours to refresh.
  const owned = eligible
    .map((subject) => ({ subject, record: records.get(subject.ingredientId) || null }))
    .filter(({ subject, record }) => record && record.id === subject.ingredientId && record.type === subject.kind);
  if (!owned.length) return;
  const mediaIds = owned.filter(({ subject }) => sheets.get(subject.id)).map(({ record }) => record.id);
  const mediaByIngredient = mediaIds.length ? await catalogDB.listMediaForIngredients(mediaIds) : new Map();
  for (const { subject, record } of owned) {
    await catalogDB.updateIngredientPayloadKeys(record.id, () => ({
      [PRIMARY_KEY[subject.kind]]: trimTo(subject.description || '', 4000),
    }), { source: 'sync' });
    const imageId = sheets.get(subject.id);
    if (!imageId) continue;
    const media = mediaByIngredient.get(record.id) || [];
    const current = media.find((image) => image.kind === 'reference' && image.mediaKey === imageId);
    // Attach first: a failed replacement must leave the previous reference available.
    if (!current) {
      await catalogDB.attachMedia(record.id, imageId, 'reference', {
        caption: `From ${trimTo(project.name || 'a music video', 100)}`,
        metadata: { musicVideoCast: { projectId: project.id, subjectId: subject.id } },
      });
    } else if (!current.metadata?.musicVideoCast) {
      // A pre-existing manual reference stays unowned, including when this
      // filename later appears in the subject's generated-image history.
      await catalogDB.attachMedia(record.id, imageId, 'reference', {
        caption: current.caption, role: current.role,
        metadata: { ...current.metadata, musicVideoCast: { projectId: project.id, subjectId: subject.id, managed: false } },
      });
    }
    for (const image of media) {
      const origin = image.metadata?.musicVideoCast;
      const ours = origin?.projectId === project.id && origin.subjectId === subject.id && origin.managed !== false;
      // Neither a filename in render history nor a matching caption proves who
      // attached a legacy reference. Preserve it unless ownership is recorded.
      if (image.kind === 'reference' && image.mediaKey !== imageId && ours) {
        await catalogDB.detachMedia(record.id, image.mediaKey, image.kind);
      }
    }
  }
}

/**
 * After Cast & Sets is approved: save the check-in's new cast, sets and their
 * sheets to the catalog, reusing exact universe canon pointers. No
 * provider calls; Postgres backend only.
 */
export async function saveCheckinCastToCatalog(projectId, deps = null) {
  if (isFileBackend()) return null;
  return queueCheckinSave(projectId, async () => {
    const d = deps || await defaultDeps();
    const project = await d.getProject(projectId);
    if (!project || project.deleted || project.castAndSets?.source === 'catalog' || project.castAndSets?.status !== 'approved') return null;
    const candidates = catalogCastCandidates(project, { checkinOnly: true });
    const plan = candidates.length ? await planCatalogCast(project, candidates, d) : [];
    const result = await commitCatalogCast(projectId, plan.map(({ subjectId, action, ingredientId }) => ({ subjectId, action, ingredientId })), d);
    await refreshCheckinRecords(result.project, d.catalogDB);
    return result;
  });
}

/** Refresh only an adopted slot's already-owned catalog record, even before re-approval. */
export async function syncCheckinImageToCatalog(projectId, key, deps = null) {
  if (isFileBackend()) return;
  return queueCheckinSave(projectId, async () => {
    const d = deps || await defaultDeps();
    const project = await d.getProject(projectId);
    if (!project || project.deleted) return;
    await refreshCheckinRecords(project, d.catalogDB, key);
  });
}

/** The importer's dry run: every live video's uncatalogued subjects, decided. */
export async function previewCatalogCastImport(deps = null) {
  const d = deps || await defaultDeps();
  const projects = (await d.listProjectFields('castCandidates')).filter((p) => p && !p.deleted);
  const projectWork = projects
    .map((project) => ({ project, candidates: catalogCastCandidates(project) }))
    .filter(({ candidates }) => candidates.length > 0);
  const index = await buildNameIndex(projects, d);
  const universeIds = [...new Set(projectWork.map(({ project }) => project.concept?.universeId).filter(Boolean))];
  const [universeEntries, memberEntries] = await Promise.all([
    Promise.all(universeIds.map(async (id) => [id, await projectUniverse({ concept: { universeId: id } }, d.getUniverse)])),
    Promise.all(universeIds.map(async (id) => [
      id,
      new Set((await d.catalogDB.listIngredientsForRef('universe', id)).map(({ ingredient }) => ingredient?.id).filter(Boolean)),
    ])),
  ]);
  const universes = new Map(universeEntries);
  const membersByUniverse = new Map(memberEntries);
  const prefetchedIds = new Set();
  let hasQualifier = false;
  for (const { project, candidates } of projectWork) {
    const universe = project.concept?.universeId ? universes.get(project.concept.universeId) || null : null;
    for (const candidate of candidates) {
      if (candidate.canonId && universe) {
        const canon = (universe[UNIVERSE_FIELD[candidate.kind]] || []).find((e) => e.id === candidate.canonId && e.ingredientId);
        if (canon) prefetchedIds.add(canon.ingredientId);
      }
      prefetchedIds.add(musicVideoCastIngredientId(project.id, { id: candidate.subjectId, kind: candidate.kind }));
      if (!hasQualifier && candidateKeys(candidate).qualifier) hasQualifier = true;
    }
  }
  if (hasQualifier) {
    for (const card of index.cards.values()) {
      const recordId = card.canonicalId || card.id;
      if (recordId && !index.rows.has(recordId)) prefetchedIds.add(recordId);
    }
  }
  const prefetched = prefetchedIds.size ? await d.catalogDB.getIngredientsByRequestedIds([...prefetchedIds]) : new Map();
  const claimed = new Map();
  const out = [];
  for (const { project, candidates } of projectWork) {
    const universeId = project.concept?.universeId || null;
    const universe = universeId ? universes.get(universeId) || null : null;
    const members = universeId ? membersByUniverse.get(universeId) : new Set();
    const suggest = await nameSuggester(project, index, d, claimed, { members, prefetched });
    out.push({
      projectId: project.id,
      name: project.name || 'Untitled',
      items: await planCatalogCast(project, candidates, d, suggest, { universe, prefetched }),
    });
  }
  return { projects: out, projectCount: projects.length };
}

/** The importer's commit: the reviewed decisions, grouped by project. */
export async function commitCatalogCastImport(selections, deps = null) {
  const d = deps || await defaultDeps();
  const byProject = new Map();
  for (const s of selections) byProject.set(s.projectId, [...(byProject.get(s.projectId) || []), s]);
  const totals = { projects: 0, created: 0, linked: 0, kept: 0 };
  for (const [projectId, decisions] of byProject) {
    const result = await commitCatalogCast(projectId, decisions, d);
    if (result.created + result.linked + result.kept) totals.projects++;
    totals.created += result.created;
    totals.linked += result.linked;
    totals.kept += result.kept;
  }
  console.log(`🎭 Music video cast import: ${totals.created} created, ${totals.linked} linked, ${totals.kept} kept in their videos (${totals.projects} videos)`);
  return totals;
}

// The record's age form a qualifier names: "17" matches a form aged 17, a word
// matches a form whose label or age carries it. None: the record's own form.
function formForQualifier(record, qualifier) {
  const forms = Array.isArray(record?.payload?.forms) ? record.payload.forms : [];
  const q = String(qualifier || '').trim().toLowerCase();
  if (!q || !forms.length) return null;
  const age = /^\d{1,3}$/.test(q) ? Number(q) : null;
  return forms.find((f) => (age !== null ? leadingAge(f.age) === age : `${f.label} ${f.age || ''}`.toLowerCase().includes(q))) || null;
}

const formOptions = (record) => (Array.isArray(record?.payload?.forms) ? record.payload.forms : [])
  .filter((f) => f?.id).map((f) => ({ id: f.id, label: f.label || f.age || f.id }));

// The catalog's appearance text for what a subject shows: its linked age
// form's description when it shows one, else the record's own.
function catalogAppearance(record, formId) {
  const payload = record?.payload || {};
  const form = formId ? (Array.isArray(payload.forms) ? payload.forms : []).find((f) => f?.id === formId) : null;
  if (form) return { field: 'form', formId: form.id, text: String(form.description || '') };
  return { field: 'record', text: String(payload[PRIMARY_KEY[record?.type]] || payload.description || '') };
}

// The subject's snapshot of the age form it shows; `age` is a whole number only when the form states one.
function castFormSnapshot(form) {
  if (!form?.id) return undefined;
  const age = leadingAge(form.age);
  return { id: form.id, label: trimTo(form.label, 80), ...(age !== null && age <= 150 ? { age } : {}) };
}

const loadVideo = async (projectId, d) => {
  const project = await d.getProject(projectId);
  if (!project || project.deleted) throw new ServerError('That music video no longer exists.', { status: 404, code: 'NOT_FOUND' });
  return project;
};

/**
 * A video's subjects of one kind with the catalog record each is linked to,
 * and for an unlinked one, the record its name points at (same name, the
 * video's universe first) with the age form its qualifier names.
 */
export async function listVideoSubjectLinks(projectId, { type } = {}, deps = null) {
  const d = deps || await defaultDeps();
  const project = d.getStoredProject ? await loadVideo(projectId, { ...d, getProject: d.getStoredProject }) : await loadVideo(projectId, d);
  const universeId = project.concept?.universeId || null;
  const subjects = (project.concept?.subjects || []).filter((s) => s?.id && TYPE_PREFIX[s.kind] && (!type || s.kind === type));
  const linkedIds = [...new Set(subjects.map((s) => s.ingredientId).filter(Boolean))];
  const nameRequests = new Map();
  const unlinkedParts = new Map();
  for (const subject of subjects) {
    if (subject.ingredientId) continue;
    const parts = subjectNameParts(subject.name);
    const base = parts.base.trim();
    const baseKey = nameKey(base);
    unlinkedParts.set(subject.id, { baseKey, qualifier: parts.qualifier });
    if (!baseKey) continue;
    const requestKey = `${subject.kind}:${baseKey}`;
    if (!nameRequests.has(requestKey)) nameRequests.set(requestKey, { id: requestKey, type: subject.kind, name: base });
  }
  const [records, exactByKey] = await Promise.all([
    linkedIds.length ? d.catalogDB.getIngredientsByRequestedIds(linkedIds) : Promise.resolve(new Map()),
    nameRequests.size
      ? d.catalogDB.findExactIngredientsByRequestedNames([...nameRequests.values()], { limit: 20 })
      : Promise.resolve(new Map()),
  ]);
  const ambiguousIds = universeId
    ? [...new Set([...exactByKey.values()].filter((items) => items.length > 1).flatMap((items) => items.map((item) => item.id)))]
    : [];
  const ownersById = ambiguousIds.length
    ? new Map((await d.catalogDB.getIngredientCards(ambiguousIds)).map((card) => [card.id, card.owningUniverse?.id || null]))
    : new Map();
  const byName = new Map();
  for (const [key, exact] of exactByKey) {
    byName.set(key, (universeId ? exact.find((item) => ownersById.get(item.id) === universeId) : null) || exact[0] || null);
  }
  const out = [];
  for (const subject of subjects) {
    if (subject.ingredientId) {
      const record = records.get(subject.ingredientId) || null;
      out.push({ ...subject, linked: record && !record.deleted ? { id: record.id, name: record.name, forms: formOptions(record), appearance: catalogAppearance(record, subject.castForm?.id) } : null, suggestion: null });
      continue;
    }
    const { baseKey, qualifier } = unlinkedParts.get(subject.id) || { baseKey: '', qualifier: '' };
    const match = baseKey ? byName.get(`${subject.kind}:${baseKey}`) || null : null;
    const form = match ? formForQualifier(match, qualifier) : null;
    out.push({ ...subject, linked: null, suggestion: match ? { ingredientId: match.id, name: match.name, forms: formOptions(match), ...(form ? { formId: form.id, formLabel: form.label } : {}) } : null });
  }
  return { projectId, name: project.name || 'Untitled', subjects: out };
}

/**
 * Link (or with `ingredientId: null`, unlink) subjects to catalog records of
 * their kind, with an optional age form. The subject keeps its own name and
 * description; only the link and the form snapshot change, which approvals
 * ignore. One write; the video's catalog refs follow.
 */
export async function linkVideoSubjects(projectId, links, deps = null) {
  const d = deps || await defaultDeps();
  const project = await loadVideo(projectId, d);
  const subjects = new Map((project.concept?.subjects || []).map((s) => [s.id, s]));
  const ingredientIds = [...new Set(links.map((link) => link.ingredientId).filter(Boolean))];
  const records = ingredientIds.length ? await d.catalogDB.getIngredientsByRequestedIds(ingredientIds) : new Map();
  const stamps = new Map();
  for (const link of links) {
    const subject = subjects.get(link.subjectId);
    if (!subject) throw new ServerError(`This video has no subject ${link.subjectId}.`, { status: 404, code: 'NOT_FOUND' });
    if (!link.ingredientId) { stamps.set(subject.id, null); continue; }
    const record = records.get(link.ingredientId) || null;
    if (!record || record.deleted) throw new ServerError('That catalog record no longer exists.', { status: 404, code: 'NOT_FOUND' });
    if (record.type !== subject.kind) throw new ServerError(`${record.name} is a ${record.type}, not a ${subject.kind}.`, { status: 400, code: 'SUBJECT_KIND_MISMATCH' });
    const form = link.formId ? (record.payload?.forms || []).find((f) => f.id === link.formId) : null;
    if (link.formId && !form) throw new ServerError(`${record.name} has no such age or look.`, { status: 400, code: 'FORM_NOT_FOUND' });
    // "Use catalog": the subject's description becomes the catalog's, refused rather than cut when too long.
    let description;
    if (link.useCatalogText) {
      description = catalogAppearance(record, form?.id).text.trim();
      if (description.length > SUBJECT_DESCRIPTION_MAX) {
        throw new ServerError(`${record.name}'s catalog description is ${description.length} characters; a video subject holds ${SUBJECT_DESCRIPTION_MAX}. Shorten it in the catalog first.`, { status: 400, code: 'DESCRIPTION_TOO_LONG' });
      }
    }
    stamps.set(subject.id, { ingredientId: record.id, castForm: castFormSnapshot(form), description });
  }
  if (!stamps.size) return { project, linked: 0, unlinked: 0 };
  const { project: saved } = await d.mutateProjectRecord(projectId, (current) => ({
    project: {
      ...current,
      concept: {
        ...(current.concept || {}),
        subjects: (current.concept?.subjects || []).map((s) => {
          if (!stamps.has(s.id)) return s;
          const { ingredientId: _ingredientId, castForm: _castForm, localOnly: _localOnly, ...rest } = s;
          const stamp = stamps.get(s.id);
          if (!stamp) return rest;
          return { ...rest, ...(stamp.description !== undefined ? { description: stamp.description } : {}), ingredientId: stamp.ingredientId, ...(stamp.castForm ? { castForm: stamp.castForm } : {}) };
        }),
      },
    },
  }), { commitSubjectIds: [...stamps].filter(([, stamp]) => stamp?.description !== undefined).map(([subjectId]) => subjectId) });
  // Awaited so the catalog's story filter shows the change when this returns.
  await d.queueProjectCatalogLinkSync(projectId);
  const linked = [...stamps.values()].filter(Boolean).length;
  console.log(`🎭 Music video ${String(projectId).slice(0, 11)}: ${linked} subject(s) linked, ${stamps.size - linked} unlinked`);
  return { project: saved, linked, unlinked: stamps.size - linked };
}

/**
 * "Save to catalog" for one subject: create and link its deterministic record
 * with the importer's logic. A director's explicit save overrides `localOnly`.
 * `kept: 1` means that record was deleted, so it is not brought back.
 */
export async function saveVideoSubjectToCatalog(projectId, subjectId, deps = null) {
  const d = deps || await defaultDeps();
  const project = await loadVideo(projectId, d);
  if (!(project.concept?.subjects || []).some((s) => s.id === subjectId)) {
    throw new ServerError(`This video has no subject ${subjectId}.`, { status: 404, code: 'NOT_FOUND' });
  }
  const { project: saved, created, kept } = await commitCatalogCast(projectId, [{ subjectId, action: 'create' }], d);
  console.log(`🎭 Music video ${String(projectId).slice(0, 11)}: subject save to catalog, ${created} created, ${kept} kept in the video`);
  return { project: saved, created, kept };
}

/** Restore a reviewed legacy video snapshot to its linked catalog look. */
export async function restoreVideoSubjectDescription(projectId, input, deps = null) {
  const d = deps || await defaultDeps();
  const descriptions = await import('./subjectDescriptionSync.js');
  const { project } = await d.mutateProjectRecord(projectId, async (current, { client, storedProject } = {}) => {
    const raw = (storedProject?.concept?.subjects || []).find((subject) => subject.id === input.subjectId);
    const subject = (current.concept?.subjects || []).find((item) => item.id === input.subjectId);
    if (!client || !raw || !subject || raw.ingredientId !== input.ingredientId || subject.ingredientId !== input.ingredientId
      || raw.kind !== subject.kind || (raw.castForm?.id || '') !== (input.formId || '')
      || (subject.castForm?.id || '') !== (input.formId || '') || (raw.description || '') !== input.videoDescription) {
      throw new ServerError('The video or its catalog link changed. Review the latest descriptions first.', { status: 409, code: 'CATALOG_DESCRIPTION_CONFLICT' });
    }
    const before = { concept: { subjects: [{ ...subject, description: input.catalogDescription }] } };
    const after = { concept: { subjects: [{ ...subject, description: input.videoDescription }] } };
    const result = await descriptions.syncEditedSubjectDescriptions(before, after, {
      client, bases: [{ subjectId: subject.id, description: input.catalogDescription }], catalogDB: d.catalogDB,
    });
    return {
      project: { ...current, concept: { ...current.concept, subjects: current.concept.subjects.map((item) => item.id === subject.id ? { ...item, description: input.videoDescription } : item) } },
      catalogRecords: result.records,
    };
  }, { skipDescriptionSync: true, commitSubjectIds: [input.subjectId] });
  return { project };
}

/**
 * Cast a catalog record in a video from the catalog side: an unlinked subject
 * already named for it is linked; otherwise it joins as a new subject.
 */
export async function addCatalogRecordToVideo(projectId, ingredientId, deps = null) {
  const d = deps || await defaultDeps();
  const project = await loadVideo(projectId, d);
  const record = await d.catalogDB.getIngredient(ingredientId);
  if (!record || record.deleted) throw new ServerError('That catalog record no longer exists.', { status: 404, code: 'NOT_FOUND' });
  if (!TYPE_PREFIX[record.type]) throw new ServerError('Only cast, environments and objects can join a music video.', { status: 400, code: 'SUBJECT_KIND_MISMATCH' });
  const subjects = project.concept?.subjects || [];
  if (subjects.some((s) => s.ingredientId === record.id)) return { project, added: false, linked: 0 };
  const key = record.name.trim().toLowerCase();
  const named = subjects.find((s) => !s.ingredientId && s.kind === record.type && subjectNameParts(s.name).base.toLowerCase() === key);
  if (named) {
    const { project: saved, linked } = await linkVideoSubjects(projectId, [{ subjectId: named.id, ingredientId: record.id }], d);
    return { project: saved, added: false, linked };
  }
  if (subjects.length >= MAX_VIDEO_SUBJECTS) throw new ServerError(`A music video holds at most ${MAX_VIDEO_SUBJECTS} cast, sets and props.`, { status: 409, code: 'SUBJECT_LIMIT' });
  const appearance = catalogAppearance(record).text.trim();
  const subject = {
    id: `mvc-${randomUUID()}`, kind: record.type, name: trimTo(record.name, 120),
    // Copied only when it fits; a longer one is never cut, the link shows it differs.
    description: appearance.length <= SUBJECT_DESCRIPTION_MAX ? appearance : '',
    ...(record.type === 'character' ? { role: subjects.some((s) => s.kind === 'character') ? 'supporting' : 'protagonist' } : {}),
    ingredientId: record.id,
  };
  const { project: saved } = await d.mutateProjectRecord(projectId, (current) => ({
    project: { ...current, concept: { ...(current.concept || {}), subjects: [...(current.concept?.subjects || []), subject] } },
  }));
  // Awaited so the catalog's story filter shows the change when this returns.
  await d.queueProjectCatalogLinkSync(projectId);
  console.log(`🎭 Music video ${String(projectId).slice(0, 11)}: cast ${record.id} as a new subject`);
  return { project: saved, added: true, linked: 0 };
}
