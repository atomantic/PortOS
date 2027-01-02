import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../lib/pgFileFacade.js', () => ({ isFileBackend: () => false }));

import { createHash } from 'node:crypto';

import { PROJECTIONS } from './projects/projectFieldProjections.js';
const { syncCheckinImageToCatalog, saveCheckinCastToCatalog, previewCatalogCastImport, commitCatalogCastImport, saveVideoSubjectToCatalog, listVideoSubjectLinks, linkVideoSubjects } = await import('./catalogCast.js');
const { resolveCatalogCheckin } = await import('./catalogCheckin.js');

// The deterministic catalog id two synced machines both derive for a subject.
const PREFIX = { character: 'chr', place: 'plc', object: 'obj' };
const musicVideoCastIngredientId = (projectId, { id, kind }) =>
  `cat-${PREFIX[kind]}-mv-${createHash('sha256').update(`music-video:${projectId}:${kind}:${id}`).digest('hex').slice(0, 32)}`;

// In-memory catalog + project store behind the injected deps.
function makeDeps({ projects, universes = {}, rows = [], universeLinks = {}, canonicalMap = {} }) {
  const ingredients = new Map(rows.map((r) => [r.id, { deleted: false, ...r }]));
  const media = [];
  const owners = [];
  const resolveCanonical = (id) => {
    const targetId = canonicalMap[id] || id;
    const r = ingredients.get(targetId);
    return r && !r.deleted ? r : null;
  };
  const catalogDB = {
    getIngredient: vi.fn(async (id) => resolveCanonical(id)),
    getIngredientsByRequestedIds: vi.fn(async (ids) => {
      const out = new Map();
      for (const id of new Set((ids || []).filter(Boolean))) {
        const r = resolveCanonical(id);
        if (r) out.set(id, r);
      }
      return out;
    }),
    createIngredient: vi.fn(async (input) => {
      if (ingredients.has(input.id)) throw Object.assign(new Error('duplicate key'), { code: '23505' });
      ingredients.set(input.id, { ...input, deleted: false });
      return input;
    }),
    attachMedia: vi.fn(async (id, key, kind, opts) => {
      const prior = media.findIndex((row) => row.id === id && row.key === key && row.kind === kind);
      const row = { id, key, kind, caption: opts?.caption, ...(opts?.metadata ? { metadata: opts.metadata } : {}) };
      if (prior < 0) media.push(row);
      else media[prior] = row;
    }),
    listMediaForIngredient: vi.fn(async (id) => media.filter((row) => row.id === id)
      .map(({ key, ...row }) => ({ ...row, mediaKey: key }))),
    listMediaForIngredients: vi.fn(async (ids) => {
      const unique = [...new Set(ids || [])];
      return new Map(unique.map((id) => [
        id,
        media.filter((row) => row.id === id).map(({ key, ...row }) => ({ ...row, mediaKey: key })),
      ]));
    }),
    detachMedia: vi.fn(async (id, key, kind) => {
      const index = media.findIndex((row) => row.id === id && row.key === key && row.kind === kind);
      if (index >= 0) media.splice(index, 1);
    }),
    updateIngredientPayloadKeys: vi.fn(async (id, update) => {
      const row = ingredients.get(id);
      row.payload = { ...row.payload, ...update(row.payload || {}) };
      return { ingredient: row };
    }),
    listIngredients: vi.fn(async () => { throw new Error('use batched findExactIngredientsByRequestedNames instead of listIngredients'); }),
    listIngredientsForRef: vi.fn(async (kind, refId) => (universeLinks[refId] || []).map((id) => ({ ingredient: ingredients.get(id), role: 'cast' }))),
    findIngredientsByName: vi.fn(async (type, names, { firstWord = false } = {}) => {
      const keys = names.map((n) => n.trim().toLowerCase());
      const key = (n) => (firstWord ? n.trim().toLowerCase().split(/\s+/)[0] : n.trim().toLowerCase());
      return [...ingredients.values()].filter((r) => !r.deleted && r.type === type
        && [r.name, ...(r.payload?.aliases || [])].some((n) => keys.includes(key(n))));
    }),
    findExactIngredientsByRequestedNames: vi.fn(async (requests, { limit = 20 } = {}) => {
      const out = new Map();
      for (const req of requests || []) {
        const trimmed = String(req?.name || '').trim().toLowerCase();
        if (!req?.id || !req?.type || !trimmed || out.has(req.id)) continue;
        const matched = [...ingredients.values()]
          .filter((r) => !r.deleted && !canonicalMap[r.id] && r.type === req.type && String(r.name || '').trim().toLowerCase() === trimmed)
          .sort((a, b) => (b.rank ?? 0) - (a.rank ?? 0)
            || Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0)
            || a.id.localeCompare(b.id))
          .slice(0, limit);
        out.set(req.id, matched);
      }
      return out;
    }),
    getIngredientCards: vi.fn(async (ids) => ids.map((id) => {
      const r = resolveCanonical(id);
      return r ? { id, canonicalId: r.id, type: r.type, name: r.name, owningUniverse: r.owner ? { id: r.owner } : null } : null;
    }).filter(Boolean)),
  };
  const deps = {
    catalogDB,
    getUniverse: vi.fn(async (id) => { if (!universes[id]) throw Object.assign(new Error('Universe not found'), { code: 'NOT_FOUND' }); return universes[id]; }),
    getProject: vi.fn(async (id) => projects.find((p) => p.id === id) || null),
    listProjects: vi.fn(async () => { throw new Error('the importer must not read whole project records'); }),
    listProjectFields: vi.fn(async (name) => projects.filter((p) => !p.deleted).map(PROJECTIONS[name].pick)),
    mutateProjectRecord: vi.fn(async (id, transform) => {
      const i = projects.findIndex((p) => p.id === id);
      const { project } = transform(projects[i]);
      projects[i] = project;
      return { project };
    }),
    queueProjectCatalogLinkSync: vi.fn(),
    createOwnedPrimitive: vi.fn(async (input, universeId) => {
      const ingredient = await catalogDB.createIngredient(input);
      owners.push({ ingredientId: ingredient.id, universeId });
      return ingredient;
    }),
  };
  return { deps, ingredients, media, owners };
}

const approvedStage = {
  status: 'approved',
  direction: { protagonist: { name: 'Ada' }, cast: [{ id: 'bo', name: 'Bo' }], sets: [{ id: 'diner', name: 'Night diner' }] },
  images: {
    character: { status: 'done', imageId: 'ada-sheet.png' },
    'cast:bo': { status: 'failed', imageId: null },
    'set:diner': { status: 'done', imageId: 'diner-plate.png' },
  },
};

const videoProject = () => ({
  id: 'mv-1',
  name: 'Example Video',
  castAndSets: approvedStage,
  visualSpec: { references: [{ id: 'r1', imageId: 'guitar.png', role: 'prop', label: 'Glass guitar' }] },
  concept: {
    universeId: 'u-1',
    subjects: [
      { id: 'cs-protagonist', kind: 'character', name: 'Ada', description: 'Red scarf' },
      { id: 'cs-cast-bo', kind: 'character', name: 'Bo' },
      { id: 'cs-set-diner', kind: 'place', name: 'Night diner', description: 'Chrome booths' },
      { id: 'mvc-1', kind: 'object', name: 'Glass guitar' },
      { id: 'mvc-2', kind: 'character', name: 'Cal', canonId: 'c-cal' },
      { id: 'mvc-3', kind: 'place', name: 'Linked', ingredientId: 'cat-plc-9' },
      { id: 'mvc-4', kind: 'object', name: 'Private', localOnly: true },
    ],
  },
});

describe('which subjects are offered', () => {
  it('offers uncatalogued subjects with their sheet, plate or pulled reference image, and saves only check-in ones on approval', async () => {
    const projects = [videoProject()];
    const { deps } = makeDeps({ projects });
    const { projects: [preview] } = await previewCatalogCastImport(deps);
    expect(preview.items.map((i) => [i.subjectId, i.imageId])).toEqual([
      ['cs-protagonist', 'ada-sheet.png'],
      ['cs-cast-bo', null],
      ['cs-set-diner', 'diner-plate.png'],
      ['mvc-1', 'guitar.png'],
      ['mvc-2', null],
    ]);
    expect(deps.listProjectFields).toHaveBeenCalledWith('castCandidates');
    expect(deps.listProjects).not.toHaveBeenCalled();
    await saveCheckinCastToCatalog('mv-1', deps);
    expect(projects[0].concept.subjects.filter((s) => s.ingredientId && s.id !== 'mvc-3').map((s) => s.id)).toEqual(['cs-protagonist', 'cs-cast-bo', 'cs-set-diner']);
  });
});

describe('saving approved Cast & Sets cast', () => {
  let projects;
  beforeEach(() => { projects = [videoProject()]; });

  it('creates distinct check-in identities even when a universe record has the same name, with explicit ownership and images', async () => {
    const { deps, ingredients, media, owners } = makeDeps({
      projects,
      universes: { 'u-1': { id: 'u-1', characters: [] } },
      rows: [{ id: 'cat-chr-bo', type: 'character', name: 'bo' }],
      universeLinks: { 'u-1': ['cat-chr-bo'] },
    });

    const result = await saveCheckinCastToCatalog('mv-1', deps);

    expect(result).toMatchObject({ created: 3, linked: 0, kept: 0 });
    const leadId = musicVideoCastIngredientId('mv-1', { id: 'cs-protagonist', kind: 'character' });
    expect(leadId).toMatch(/^cat-chr-mv-[0-9a-f]{32}$/);
    expect(ingredients.get(leadId)).toMatchObject({ type: 'character', name: 'Ada', payload: { physicalDescription: 'Red scarf' }, tags: ['Example Video'] });
    expect(media).toEqual([
      expect.objectContaining({ id: leadId, key: 'ada-sheet.png', kind: 'reference', caption: 'From Example Video' }),
      expect.objectContaining({ key: 'diner-plate.png', kind: 'reference' }),
    ]);
    const subjects = projects[0].concept.subjects;
    expect(subjects.find((s) => s.id === 'cs-protagonist').ingredientId).toBe(leadId);
    expect(subjects.find((s) => s.id === 'cs-cast-bo').ingredientId).not.toBe('cat-chr-bo');
    expect(subjects.find((s) => s.id === 'mvc-1').ingredientId).toBeUndefined();
    expect(deps.queueProjectCatalogLinkSync).toHaveBeenCalledWith('mv-1');
    expect(owners).toEqual(expect.arrayContaining([{ ingredientId: leadId, universeId: 'u-1' }]));
    expect(owners).toHaveLength(3);
    expect(deps.catalogDB.findIngredientsByName).not.toHaveBeenCalled();
    expect(ingredients.get('cat-chr-bo')).toEqual({ deleted: false, id: 'cat-chr-bo', type: 'character', name: 'bo' });
  });

  it('links to the row a synced machine already saved, and leaves a subject whose record was deleted in the video', async () => {
    const leadId = musicVideoCastIngredientId('mv-1', { id: 'cs-protagonist', kind: 'character' });
    const dinerId = musicVideoCastIngredientId('mv-1', { id: 'cs-set-diner', kind: 'place' });
    const { deps, owners } = makeDeps({
      projects,
      rows: [{ id: leadId, type: 'character', name: 'Ada' }, { id: dinerId, type: 'place', name: 'Night diner', deleted: true }],
    });

    const result = await saveCheckinCastToCatalog('mv-1', deps);

    expect(result).toMatchObject({ created: 1, linked: 1, kept: 1 });
    const subjects = projects[0].concept.subjects;
    expect(subjects.find((s) => s.id === 'cs-protagonist').ingredientId).toBe(leadId);
    expect(subjects.find((s) => s.id === 'cs-set-diner')).toMatchObject({ localOnly: true });
    expect(subjects.find((s) => s.id === 'cs-set-diner').ingredientId).toBeUndefined();
    expect(owners).toEqual([]);
    expect(deps.createOwnedPrimitive).not.toHaveBeenCalled();
  });

  it('surfaces a failed world lookup rather than creating ownerless records from a failed read', async () => {
    const { deps, ingredients } = makeDeps({ projects });
    deps.getUniverse.mockRejectedValue(new Error('Universe store unavailable'));
    await expect(saveCheckinCastToCatalog('mv-1', deps)).rejects.toThrow('Universe store unavailable');
    expect(ingredients.size).toBe(0);
    expect(deps.mutateProjectRecord).not.toHaveBeenCalled();
  });
});

describe('music video cast import', () => {
  it('previews every video with a proposal, then applies the reviewed decisions', async () => {
    const projects = [videoProject(), { id: 'mv-2', name: 'Done', concept: { subjects: [{ id: 'a', kind: 'place', name: 'X', ingredientId: 'cat-plc-1' }] } }];
    const { deps, ingredients } = makeDeps({
      projects,
      universes: { 'u-1': { id: 'u-1', characters: [{ id: 'c-cal', name: 'Cal', ingredientId: 'cat-chr-cal' }] } },
      rows: [{ id: 'cat-chr-cal', type: 'character', name: 'Cal' }],
    });

    const { projects: preview } = await previewCatalogCastImport(deps);
    expect(preview).toHaveLength(1);
    expect(preview[0]).toMatchObject({ projectId: 'mv-1', name: 'Example Video' });
    expect(preview[0].items.find((i) => i.subjectId === 'mvc-2')).toMatchObject({ action: 'link', ingredientId: 'cat-chr-cal', ingredientName: 'Cal' });
    expect(preview[0].items.find((i) => i.subjectId === 'mvc-1')).toMatchObject({ action: 'create' });

    const totals = await commitCatalogCastImport([
      { projectId: 'mv-1', subjectId: 'mvc-2', action: 'link', ingredientId: 'cat-chr-cal' },
      { projectId: 'mv-1', subjectId: 'mvc-1', action: 'create' },
      { projectId: 'mv-1', subjectId: 'cs-cast-bo', action: 'local' },
      { projectId: 'mv-1', subjectId: 'cs-set-diner', action: 'link', ingredientId: 'cat-chr-cal' },
    ], deps);

    expect(totals).toEqual({ projects: 1, created: 1, linked: 1, kept: 1 });
    const subjects = projects[0].concept.subjects;
    expect(subjects.find((s) => s.id === 'mvc-2').ingredientId).toBe('cat-chr-cal');
    expect(ingredients.get(subjects.find((s) => s.id === 'mvc-1').ingredientId)).toMatchObject({ type: 'object', name: 'Glass guitar' });
    expect(subjects.find((s) => s.id === 'cs-cast-bo').localOnly).toBe(true);
    // A link to a record of another type is refused.
    expect(subjects.find((s) => s.id === 'cs-set-diner').ingredientId).toBeUndefined();

    // Committing again changes nothing.
    expect(await commitCatalogCastImport([{ projectId: 'mv-1', subjectId: 'mvc-1', action: 'create' }], deps)).toEqual({ projects: 0, created: 0, linked: 0, kept: 0 });
  });
});

describe('saving one video subject to the catalog', () => {
  const localSubject = { id: 'mvc-5', kind: 'place', name: 'Rooftop', description: 'City lights', localOnly: true };
  const project = () => {
    const video = videoProject();
    video.concept.subjects.push(localSubject);
    video.visualSpec.references.push({ id: 'r2', imageId: 'rooftop.png', role: 'set', label: 'rooftop' });
    return video;
  };

  const linkProblem = async (video, deps) => (await resolveCatalogCheckin(video, { catalog: deps.catalogDB, exists: () => true }))
    .problems.find((p) => p.subjectId === 'mvc-1' && p.code === 'CATALOG_LINK_REQUIRED');

  // Uniquely catches the subject not linking to its deterministic record, a save losing its same-named reference, a repeat duplicating either, or the check-in still asking for a link.
  it('creates and links the deterministic record with its image, then repeats as a no-op', async () => {
    const projects = [project()];
    const { deps, ingredients, media } = makeDeps({ projects, universes: { 'u-1': { id: 'u-1' } } });
    const id = musicVideoCastIngredientId('mv-1', { id: 'mvc-1', kind: 'object' });
    expect(await linkProblem(projects[0], deps)).toBeTruthy();

    await expect(saveVideoSubjectToCatalog('mv-1', 'mvc-1', deps)).resolves.toMatchObject({ created: 1, kept: 0 });
    const subject = () => projects[0].concept.subjects.find((s) => s.id === 'mvc-1');
    expect(subject().ingredientId).toBe(id);
    expect(ingredients.get(id)).toMatchObject({ type: 'object', name: 'Glass guitar' });
    expect(media).toEqual([expect.objectContaining({ id, key: 'guitar.png', kind: 'reference' })]);
    expect(deps.queueProjectCatalogLinkSync).toHaveBeenCalledWith('mv-1');
    expect(await linkProblem(projects[0], deps)).toBeUndefined();

    const count = ingredients.size;
    await expect(saveVideoSubjectToCatalog('mv-1', 'mvc-1', deps)).resolves.toMatchObject({ created: 0, kept: 0 });
    expect(ingredients.size).toBe(count);
    expect(media).toHaveLength(1);
    expect(subject().ingredientId).toBe(id);
  });

  // Uniquely catches an explicit save leaving a kept-in-this-video mark on a linked subject, or dropping its image.
  it('saves a subject marked as kept in this video when asked', async () => {
    const projects = [project()];
    const { deps, media } = makeDeps({ projects, universes: { 'u-1': { id: 'u-1' } } });
    await saveVideoSubjectToCatalog('mv-1', 'mvc-5', deps);
    const saved = projects[0].concept.subjects.find((s) => s.id === 'mvc-5');
    expect(saved.localOnly).toBeUndefined();
    expect(saved.ingredientId).toBe(musicVideoCastIngredientId('mv-1', localSubject));
    expect(media).toEqual([expect.objectContaining({ key: 'rooftop.png', kind: 'reference' })]);
  });

  // Uniquely catches a save bringing back a record the director deleted, or reporting it as saved.
  it('does not bring back a deleted record', async () => {
    const projects = [project()];
    const id = musicVideoCastIngredientId('mv-1', { id: 'mvc-1', kind: 'object' });
    const { deps } = makeDeps({ projects, universes: { 'u-1': { id: 'u-1' } }, rows: [{ id, type: 'object', name: 'Glass guitar', deleted: true }] });
    await expect(saveVideoSubjectToCatalog('mv-1', 'mvc-1', deps)).resolves.toMatchObject({ created: 0, kept: 1 });
    expect(projects[0].concept.subjects.find((s) => s.id === 'mvc-1').ingredientId).toBeUndefined();
  });

  // Uniquely catches a stale row answering success when its subject is gone.
  it('refuses a subject the video no longer has', async () => {
    const { deps } = makeDeps({ projects: [project()] });
    await expect(saveVideoSubjectToCatalog('mv-1', 'mvc-missing', deps)).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });
});

describe('re-approving Cast & Sets', () => {
  it('syncs an adopted slot before re-approval without refreshing other slots or taking over manual media', async () => {
    const projects = [videoProject()];
    const { deps, media } = makeDeps({ projects });
    await saveCheckinCastToCatalog('mv-1', deps);
    const leadId = projects[0].concept.subjects[0].ingredientId;
    const setId = projects[0].concept.subjects.find((subject) => subject.id === 'cs-set-diner').ingredientId;
    await deps.catalogDB.attachMedia(leadId, 'manual.png', 'reference', { caption: 'Director reference' });
    projects[0] = { ...projects[0], castAndSets: { ...approvedStage, status: 'imaging', images: {
      ...approvedStage.images,
      character: { status: 'done', imageId: 'chosen.png', history: ['ada-sheet.png'] },
      'set:diner': { status: 'done', imageId: 'other.png', history: ['diner-plate.png'] },
    } } };
    await syncCheckinImageToCatalog('mv-1', 'character', deps);
    expect(media.filter((row) => row.id === leadId).map((row) => row.key)).toEqual(['manual.png', 'chosen.png']);
    expect(media.filter((row) => row.id === setId).map((row) => row.key)).toEqual(['diner-plate.png']);
    await syncCheckinImageToCatalog('mv-1', 'set:diner', deps);
    expect(media.filter((row) => row.id === setId).map((row) => row.key)).toEqual(['other.png']);
    expect(deps.catalogDB.createIngredient).toHaveBeenCalledTimes(3);
  });

  it('refreshes owned text and sheets while preserving hand-linked records and unrelated media', async () => {
    const { castAndSetsSubjects } = await import('./cast/castAndSetsPlan.js');
    const projects = [videoProject()];
    projects[0].concept.subjects.push({ id: 'cs-prop-lantern', kind: 'object', name: 'Lantern', description: 'Old metal' });
    const { deps, ingredients, media } = makeDeps({ projects });
    await saveCheckinCastToCatalog('mv-1', deps);
    const propId = projects[0].concept.subjects.find((s) => s.id === 'cs-prop-lantern').ingredientId;
    const leadId = projects[0].concept.subjects[0].ingredientId;
    const dinerId = projects[0].concept.subjects.find((s) => s.id === 'cs-set-diner').ingredientId;
    const supporting = projects[0].concept.subjects.find((s) => s.id === 'cs-cast-bo');
    supporting.ingredientId = 'cat-chr-manual';
    ingredients.set('cat-chr-manual', { id: 'cat-chr-manual', type: 'character', payload: { physicalDescription: 'Director-owned text' } });
    ingredients.get(leadId).payload.aliases = ['The lead'];
    // Legacy references have no ownership evidence, even when their filenames
    // happen to appear in this subject's render history.
    media.find((row) => row.id === dinerId).metadata = undefined;
    await deps.catalogDB.attachMedia(leadId, 'manual-reference.png', 'reference', { caption: 'From Example Video' });
    await deps.catalogDB.attachMedia(leadId, 'manual-history.png', 'reference', { caption: 'Director reference' });
    await deps.catalogDB.attachMedia(leadId, 'diner-plate.png', 'reference', { caption: 'Director reference to another subject' });
    const stage = {
      ...approvedStage,
      direction: { protagonist: { name: 'Ada', face: 'Freckles', hair: 'Short hair' }, props: [{ id: 'lantern', name: 'Lantern', description: 'New blue glass' }], cast: [{ id: 'bo', name: 'Bo', description: 'New supporting direction' }], sets: [{ id: 'diner', name: 'Night diner', description: 'New blue booths' }] },
      images: {
        character: { status: 'done', imageId: 'ada-new.png', history: ['ada-sheet.png', 'manual-history.png'] },
        'cast:bo': { status: 'done', imageId: 'bo-new.png' },
        'set:diner': { status: 'done', imageId: 'diner-new.png', history: ['diner-plate.png'] },
      },
    };
    projects[0] = { ...projects[0], castAndSets: stage, concept: { ...projects[0].concept, subjects: castAndSetsSubjects(projects[0], stage) } };

    await saveCheckinCastToCatalog('mv-1', deps);
    await saveCheckinCastToCatalog('mv-1', deps);

    expect(ingredients.get(leadId).payload).toMatchObject({ physicalDescription: 'Freckles; Short hair', aliases: ['The lead'] });
    expect(ingredients.get(dinerId).payload.description).toBe('New blue booths');
    expect(ingredients.get(propId).payload.description).toBe('New blue glass');
    expect(media.filter((row) => row.id === leadId).map((row) => row.key)).toEqual(['manual-reference.png', 'manual-history.png', 'diner-plate.png', 'ada-new.png']);
    expect(media.filter((row) => row.id === dinerId).map((row) => row.key)).toEqual(['diner-plate.png', 'diner-new.png']);
    expect(ingredients.get('cat-chr-manual').payload.physicalDescription).toBe('Director-owned text');
    expect(media.some((row) => row.id === 'cat-chr-manual')).toBe(false);
  });

  it('does not claim an existing manual attachment when a generated sheet uses the same image', async () => {
    const projects = [videoProject()];
    const { deps, media } = makeDeps({ projects });
    await saveCheckinCastToCatalog('mv-1', deps);
    const leadId = projects[0].concept.subjects[0].ingredientId;
    await deps.catalogDB.attachMedia(leadId, 'manual-current.png', 'reference', { caption: 'Director selection', metadata: { prompt: 'Original prompt' } });
    const changeSheet = (imageId, history) => {
      projects[0] = { ...projects[0], castAndSets: { ...approvedStage, images: { character: { status: 'done', imageId, history } } } };
    };
    changeSheet('manual-current.png', ['ada-sheet.png']);
    await saveCheckinCastToCatalog('mv-1', deps);
    changeSheet('new-final.png', ['ada-sheet.png', 'manual-current.png']);
    await saveCheckinCastToCatalog('mv-1', deps);
    expect(media.filter((row) => row.id === leadId).map((row) => row.key)).toEqual(['manual-current.png', 'new-final.png']);
    expect(media.find((row) => row.key === 'manual-current.png')).toMatchObject({ caption: 'Director selection', metadata: { prompt: 'Original prompt', musicVideoCast: { managed: false } } });
  });

  it('keeps the previous reference when replacement attachment fails and skips unapproved stages', async () => {
    const projects = [videoProject()];
    const { deps, media } = makeDeps({ projects });
    await saveCheckinCastToCatalog('mv-1', deps);
    projects[0] = { ...projects[0], castAndSets: { ...approvedStage, images: { character: { status: 'done', imageId: 'ada-new.png', history: ['ada-sheet.png'] } } } };
    deps.catalogDB.attachMedia.mockRejectedValueOnce(new Error('Media unavailable'));
    await expect(saveCheckinCastToCatalog('mv-1', deps)).rejects.toThrow('Media unavailable');
    expect(media.some((row) => row.key === 'ada-sheet.png')).toBe(true);
    expect(deps.catalogDB.detachMedia).not.toHaveBeenCalled();
    projects[0].castAndSets.status = 'review';
    deps.catalogDB.updateIngredientPayloadKeys.mockClear();
    expect(await saveCheckinCastToCatalog('mv-1', deps)).toBeNull();
    expect(deps.catalogDB.updateIngredientPayloadKeys).not.toHaveBeenCalled();
  });

  it('keeps each regenerated subject\'s catalog link and keep-local choice', async () => {
    const { castAndSetsSubjects } = await import('./cast/castAndSetsPlan.js');
    const project = { concept: { subjects: [
      { id: 'cs-protagonist', kind: 'character', name: 'Ada', ingredientId: 'cat-chr-ada' },
      { id: 'cs-set-diner', kind: 'place', name: 'Night diner', localOnly: true },
    ] } };
    const stage = { direction: { protagonist: { name: 'Ada', face: 'Freckles' }, sets: [{ id: 'diner', name: 'Night diner' }, { id: 'roof', name: 'Rooftop' }] } };
    expect(castAndSetsSubjects(project, stage)).toEqual([
      expect.objectContaining({ id: 'cs-protagonist', description: 'Freckles', ingredientId: 'cat-chr-ada' }),
      expect.objectContaining({ id: 'cs-set-diner', localOnly: true }),
      expect.not.objectContaining({ ingredientId: expect.anything() }),
    ]);
  });
});

describe('matching before creating', () => {
  const twoVideos = () => [
    { id: 'mv-a', name: 'First', concept: { subjects: [{ id: 'mvc-1', kind: 'place', name: 'Tattoo Parlor' }, { id: 'mvc-2', kind: 'place', name: 'night diner' }] } },
    { id: 'mv-b', name: 'Second', concept: { subjects: [{ id: 'mvc-9', kind: 'place', name: 'tattoo parlor ' }] } },
  ];

  it('suggests the existing same-named record and adds a name shared by two videos once', async () => {
    const projects = twoVideos();
    const { deps, ingredients } = makeDeps({ projects, rows: [{ id: 'cat-plc-bible-1', type: 'place', name: 'Night Diner' }] });

    const { projects: preview } = await previewCatalogCastImport(deps);
    const firstId = musicVideoCastIngredientId('mv-a', { id: 'mvc-1', kind: 'place' });
    expect(preview[0].items.map((i) => [i.subjectId, i.action, i.ingredientId, i.match])).toEqual([
      ['mvc-1', 'create', firstId, undefined],
      ['mvc-2', 'link', 'cat-plc-bible-1', 'name'],
    ]);
    expect(preview[1].items[0]).toMatchObject({ action: 'link', ingredientId: firstId, ingredientName: 'Tattoo Parlor', match: 'import' });

    const selections = preview.flatMap((p) => p.items.map((i) => ({ projectId: p.projectId, subjectId: i.subjectId, action: i.action, ingredientId: i.ingredientId })));
    expect(await commitCatalogCastImport(selections, deps)).toEqual({ projects: 2, created: 1, linked: 2, kept: 0 });
    expect([...ingredients.keys()]).toEqual(['cat-plc-bible-1', firstId]);
    expect(projects[1].concept.subjects[0].ingredientId).toBe(firstId);
  });

  it('preserves explicitly reviewed links but never fabricates a missing record belonging to another subject', async () => {
    const projects = [...twoVideos(), { id: 'mv-c', name: 'Third', concept: { subjects: [{ id: 'mvc-5', kind: 'place', name: 'Tattoo parlor' }] } }];
    const { deps, ingredients } = makeDeps({ projects });
    const { projects: preview } = await previewCatalogCastImport(deps);
    const sharedId = preview[0].items[0].ingredientId;
    expect(preview.slice(1).map((p) => p.items[0])).toEqual([
      expect.objectContaining({ action: 'link', ingredientId: sharedId, match: 'import' }),
      expect.objectContaining({ action: 'link', ingredientId: sharedId, match: 'import' }),
    ]);

    const totals = await commitCatalogCastImport([
      { projectId: 'mv-a', subjectId: 'mvc-1', action: 'local' },
      { projectId: 'mv-b', subjectId: 'mvc-9', action: 'link', ingredientId: sharedId },
      { projectId: 'mv-c', subjectId: 'mvc-5', action: 'link', ingredientId: sharedId },
    ], deps);

    expect(totals).toMatchObject({ created: 0, linked: 0, kept: 1 });
    expect(ingredients.size).toBe(0);
    const liveId = musicVideoCastIngredientId('mv-b', { id: 'mvc-9', kind: 'place' });
    await commitCatalogCastImport([{ projectId: 'mv-b', subjectId: 'mvc-9', action: 'create' }], deps);
    expect(await commitCatalogCastImport([{ projectId: 'mv-c', subjectId: 'mvc-5', action: 'link', ingredientId: liveId }], deps))
      .toMatchObject({ created: 0, linked: 1 });
    expect(projects[2].concept.subjects[0].ingredientId).toBe(liveId);
  });

  it('never brings back a record the director deleted', async () => {
    const projects = [{ id: 'mv-a', name: 'First', concept: { universeId: 'u-1', subjects: [
      { id: 'mvc-1', kind: 'character', name: 'Example Lead', canonId: 'c1' },
      { id: 'mvc-2', kind: 'character', name: 'Example Extra' },
    ] } }];
    const pickedId = musicVideoCastIngredientId('mv-z', { id: 'x', kind: 'character' });
    const { deps, ingredients } = makeDeps({
      projects,
      universes: { 'u-1': { id: 'u-1', characters: [{ id: 'c1', name: 'Example Lead', ingredientId: 'cat-chr-canon' }] } },
      rows: [{ id: 'cat-chr-canon', type: 'character', name: 'Example Lead', deleted: true }, { id: pickedId, type: 'character', name: 'Gone', deleted: true }],
    });

    // The deleted canon record is not proposed.
    const { projects: [preview] } = await previewCatalogCastImport(deps);
    expect(preview.items[0]).toMatchObject({ action: 'create' });

    const totals = await commitCatalogCastImport([
      { projectId: 'mv-a', subjectId: 'mvc-1', action: 'link', ingredientId: 'cat-chr-canon' },
      { projectId: 'mv-a', subjectId: 'mvc-2', action: 'link', ingredientId: pickedId },
    ], deps);

    expect(totals).toEqual({ projects: 0, created: 0, linked: 0, kept: 0 });
    expect(ingredients.size).toBe(2);
    expect(projects[0].concept.subjects.every((s) => !s.ingredientId)).toBe(true);
  });
});

describe('suggesting existing records by name', () => {
  const video = (subjects, universeId = null) => ({ id: 'mv-a', name: 'First', concept: { ...(universeId ? { universeId } : {}), subjects } });
  const ada = { id: 'cat-chr-ada', type: 'character', name: 'Ada', payload: { forms: [{ id: 'f-young', label: 'Young', age: '17' }, { id: 'f-old', label: 'Older', age: '40' }] } };

  it('links an aged subject to the record and its age form, an aliased place by alias, and creates an unmatched name', async () => {
    const projects = [video([
      { id: 'mvc-1', kind: 'character', name: 'Ada (17)' },
      { id: 'mvc-2', kind: 'place', name: 'Night diner' },
      { id: 'mvc-3', kind: 'character', name: 'Zed' },
    ])];
    const { deps } = makeDeps({ projects, rows: [ada, { id: 'cat-plc-1', type: 'place', name: 'Corner Diner', payload: { aliases: ['night diner'] } }] });

    const { projects: [preview] } = await previewCatalogCastImport(deps);
    expect(preview.items.map((i) => [i.subjectId, i.action, i.ingredientId, i.match, i.formId])).toEqual([
      ['mvc-1', 'link', 'cat-chr-ada', 'base', 'f-young'],
      ['mvc-2', 'link', 'cat-plc-1', 'name', undefined],
      ['mvc-3', 'create', musicVideoCastIngredientId('mv-a', { id: 'mvc-3', kind: 'character' }), undefined, undefined],
    ]);

    const selections = preview.items.map((i) => ({ projectId: 'mv-a', subjectId: i.subjectId, action: i.action, ingredientId: i.ingredientId, ...(i.formId ? { formId: i.formId } : {}) }));
    expect(await commitCatalogCastImport(selections, deps)).toMatchObject({ created: 1, linked: 2 });
    expect(projects[0].concept.subjects[0]).toMatchObject({ ingredientId: 'cat-chr-ada', castForm: { id: 'f-young', label: 'Young', age: 17 } });
  });

  it('suggests the record a same-named subject is already linked to, and never offers the linked subject again', async () => {
    const projects = [
      video([{ id: 'mvc-1', kind: 'character', name: 'Bo, 17', ingredientId: 'cat-chr-bo-2' }]),
      { id: 'mv-b', name: 'Second', concept: { subjects: [{ id: 'mvc-9', kind: 'character', name: 'Bo, 17' }, { id: 'mvc-8', kind: 'character', name: 'Bo (30)' }] } },
    ];
    const { deps, ingredients } = makeDeps({ projects, rows: [{ id: 'cat-chr-bo-2', type: 'character', name: 'Bo Example' }] });

    const { projects: preview, projectCount } = await previewCatalogCastImport(deps);
    expect(projectCount).toBe(2);
    expect(preview.map((p) => p.projectId)).toEqual(['mv-b']);
    expect(preview[0].items.map((i) => [i.subjectId, i.action, i.ingredientId, i.match])).toEqual([
      ['mvc-9', 'link', 'cat-chr-bo-2', 'linked'],
      ['mvc-8', 'link', 'cat-chr-bo-2', 'base'],
    ]);
    expect(await commitCatalogCastImport([{ projectId: 'mv-a', subjectId: 'mvc-1', action: 'create' }], deps)).toMatchObject({ created: 0, linked: 0 });
    expect(ingredients.size).toBe(1);
  });

  it('matches one character by first name, but not an ambiguous one, a deleted record, or another universe\'s record', async () => {
    const projects = [video([
      { id: 'mvc-1', kind: 'character', name: 'Ada Example' },
      { id: 'mvc-2', kind: 'character', name: 'Bo' },
      { id: 'mvc-3', kind: 'character', name: 'Cal' },
      { id: 'mvc-4', kind: 'character', name: 'Dee' },
      { id: 'mvc-5', kind: 'place', name: 'Night' },
    ], 'u-1')];
    const { deps } = makeDeps({
      projects,
      universes: { 'u-1': { id: 'u-1', characters: [] } },
      rows: [
        { ...ada, owner: 'u-1' },
        { id: 'cat-chr-bo-1', type: 'character', name: 'Bo Example' },
        { id: 'cat-chr-bo-2', type: 'character', name: 'Bo Other' },
        { id: 'cat-chr-cal', type: 'character', name: 'Cal', deleted: true },
        { id: 'cat-chr-dee', type: 'character', name: 'Dee', owner: 'u-other' },
        { id: 'cat-plc-night', type: 'place', name: 'Night diner' },
      ],
    });

    const { projects: [preview] } = await previewCatalogCastImport(deps);
    expect(preview.items.map((i) => [i.subjectId, i.action, i.match ?? null])).toEqual([
      ['mvc-1', 'link', 'first-name'],
      ['mvc-2', 'create', null],
      ['mvc-3', 'create', null],
      ['mvc-4', 'create', null],
      ['mvc-5', 'create', null],
    ]);
    expect(preview.items[0]).toMatchObject({ ingredientId: 'cat-chr-ada', ingredientName: 'Ada' });
  });
});

describe('batched read query counts and edge cases', () => {
  it('batches listVideoSubjectLinks reads, excludes alias-only hits, and prefers the video universe', async () => {
    const subjects = [
      { id: 's-linked-1', kind: 'character', name: 'Lead', ingredientId: 'cat-chr-old' },
      { id: 's-linked-2', kind: 'character', name: 'Deleted', ingredientId: 'cat-chr-gone' },
      { id: 's-unlinked-1', kind: 'character', name: 'Ada (17)' },
      { id: 's-unlinked-2', kind: 'character', name: 'Alias Only' },
      ...Array.from({ length: 16 }, (_, i) => ({ id: `s-extra-${i}`, kind: 'character', name: `Extra ${i}` })),
    ];
    const projects = [{ id: 'mv-links', name: 'Links Video', concept: { universeId: 'u-1', subjects } }];
    const rows = [
      { id: 'cat-chr-canon', type: 'character', name: 'Canonical Lead', payload: { physicalDescription: 'Tall' } },
      { id: 'cat-chr-gone', type: 'character', name: 'Deleted Lead', deleted: true },
      { id: 'cat-chr-ada-other', type: 'character', name: 'Ada', owner: 'u-other', payload: { forms: [{ id: 'f-other', label: 'Teen', age: '17' }] } },
      { id: 'cat-chr-ada-own', type: 'character', name: 'Ada', owner: 'u-1', payload: { forms: [{ id: 'f-own', label: 'Young Ada', age: '17' }] } },
      { id: 'cat-chr-alias', type: 'character', name: 'Real Name', payload: { aliases: ['Alias Only'] } },
      ...Array.from({ length: 16 }, (_, i) => ({ id: `cat-chr-extra-${i}`, type: 'character', name: `Extra ${i}`, owner: 'u-1', payload: {} })),
    ];
    const { deps } = makeDeps({ projects, rows, canonicalMap: { 'cat-chr-old': 'cat-chr-canon' } });

    const result = await listVideoSubjectLinks('mv-links', { type: 'character' }, deps);

    expect(result.subjects).toHaveLength(20);
    // Consolidated linked record resolves to canonical identity; deleted resolves to null.
    expect(result.subjects[0].linked).toMatchObject({ id: 'cat-chr-canon', name: 'Canonical Lead' });
    expect(result.subjects[1].linked).toBeNull();
    // Prefers video universe when multiple exact matches exist, with qualifier form.
    expect(result.subjects[2].suggestion).toMatchObject({ ingredientId: 'cat-chr-ada-own', name: 'Ada', formId: 'f-own', formLabel: 'Young Ada' });
    // Alias-only hit is excluded from listVideoSubjectLinks suggestions.
    expect(result.subjects[3].suggestion).toBeNull();
    // Bounded batched queries: 1 linked batch + 1 exact-name batch + 1 card batch for ambiguous Ada.
    expect(deps.catalogDB.getIngredientsByRequestedIds).toHaveBeenCalledTimes(1);
    expect(deps.catalogDB.findExactIngredientsByRequestedNames).toHaveBeenCalledTimes(1);
    expect(deps.catalogDB.findIngredientsByName).not.toHaveBeenCalled();
    expect(deps.catalogDB.getIngredientCards).toHaveBeenCalledTimes(1);
    expect(deps.catalogDB.getIngredient).not.toHaveBeenCalled();
    expect(deps.catalogDB.listIngredients).not.toHaveBeenCalled();
  });

  it('preserves listIngredients exact-name ranking (rank DESC, createdAt DESC, id), limit 20, and universe precedence for duplicates', async () => {
    const subjects = [
      { id: 's-unowned', kind: 'character', name: 'Echo' },
      { id: 's-ranked', kind: 'character', name: 'Nova' },
      { id: 's-owned', kind: 'character', name: 'Ada' },
      { id: 's-limit', kind: 'place', name: 'Tower' },
    ];
    const projects = [{ id: 'mv-dupes', name: 'Dupes Video', concept: { universeId: 'u-1', subjects } }];
    const rows = [
      // Equal rank, no matching universe owner: newest must win over oldest.
      { id: 'cat-chr-echo-old', type: 'character', name: 'Echo', owner: 'u-other', createdAt: '2025-01-01T00:00:00.000Z', payload: {} },
      { id: 'cat-chr-echo-new', type: 'character', name: 'Echo', owner: 'u-other', createdAt: '2026-01-01T00:00:00.000Z', payload: {} },
      // Higher FTS rank beats newer createdAt when neither is owned by u-1.
      { id: 'cat-chr-nova-ranked', type: 'character', name: 'Nova', rank: 0.9, createdAt: '2025-01-01T00:00:00.000Z', payload: {} },
      { id: 'cat-chr-nova-newer', type: 'character', name: 'Nova', rank: 0.2, createdAt: '2026-01-01T00:00:00.000Z', payload: {} },
      // Multiple exact matches owned by u-1: newest among u-1 owned wins over older u-1 owned and newer unowned.
      { id: 'cat-chr-ada-own-old', type: 'character', name: 'Ada', owner: 'u-1', createdAt: '2025-01-01T00:00:00.000Z', payload: {} },
      { id: 'cat-chr-ada-own-new', type: 'character', name: 'Ada', owner: 'u-1', createdAt: '2025-06-01T00:00:00.000Z', payload: {} },
      { id: 'cat-chr-ada-other-newest', type: 'character', name: 'Ada', owner: 'u-other', createdAt: '2026-01-01T00:00:00.000Z', payload: {} },
      // 20 newer unowned records push the 21st owned record past limit: 20.
      ...Array.from({ length: 20 }, (_, i) => ({
        id: `cat-plc-tower-${String(i).padStart(2, '0')}`,
        type: 'place',
        name: 'Tower',
        createdAt: `2026-01-${String(i + 2).padStart(2, '0')}T00:00:00.000Z`,
        payload: {},
      })),
      { id: 'cat-plc-tower-owned-21', type: 'place', name: 'Tower', owner: 'u-1', createdAt: '2025-01-01T00:00:00.000Z', payload: {} },
    ];
    const { deps } = makeDeps({ projects, rows });

    const result = await listVideoSubjectLinks('mv-dupes', {}, deps);

    expect(result.subjects.find((s) => s.id === 's-unowned').suggestion.ingredientId).toBe('cat-chr-echo-new');
    expect(result.subjects.find((s) => s.id === 's-ranked').suggestion.ingredientId).toBe('cat-chr-nova-ranked');
    expect(result.subjects.find((s) => s.id === 's-owned').suggestion.ingredientId).toBe('cat-chr-ada-own-new');
    expect(result.subjects.find((s) => s.id === 's-limit').suggestion.ingredientId).toBe('cat-plc-tower-19');
    expect(deps.catalogDB.findExactIngredientsByRequestedNames).toHaveBeenCalledTimes(1);
    expect(deps.catalogDB.findExactIngredientsByRequestedNames).toHaveBeenCalledWith(expect.any(Array), { limit: 20 });
  });

  it('batches linkVideoSubjects pre-fetch and preserves exact validation order', async () => {
    const subjects = [
      { id: 's-1', kind: 'character', name: 'Ada' },
      { id: 's-2', kind: 'character', name: 'Bo' },
      { id: 's-3', kind: 'place', name: 'Diner' },
      { id: 's-4', kind: 'character', name: 'Cal', ingredientId: 'cat-chr-old' },
    ];
    const projects = [{ id: 'mv-link', name: 'Link Video', concept: { subjects } }];
    const rows = [
      { id: 'cat-chr-1', type: 'character', name: 'Ada', payload: { physicalDescription: 'Red scarf', forms: [{ id: 'f-1', label: 'Teen', age: '17', description: 'Short hair' }] } },
      { id: 'cat-chr-2', type: 'character', name: 'Bo', payload: { physicalDescription: 'x'.repeat(1001) } },
      { id: 'cat-plc-1', type: 'place', name: 'Diner', payload: { description: 'Neon' } },
      { id: 'cat-chr-del', type: 'character', name: 'Gone', deleted: true },
    ];
    const { deps } = makeDeps({ projects, rows });

    // Validation order: missing subject fires before later deleted record / kind mismatch.
    await expect(linkVideoSubjects('mv-link', [
      { subjectId: 's-missing', ingredientId: 'cat-chr-1' },
      { subjectId: 's-1', ingredientId: 'cat-chr-del' },
    ], deps)).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });

    // Deleted record fires before later kind mismatch.
    await expect(linkVideoSubjects('mv-link', [
      { subjectId: 's-1', ingredientId: 'cat-chr-del' },
      { subjectId: 's-3', ingredientId: 'cat-chr-1' },
    ], deps)).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });

    // Kind mismatch fires before later form not found.
    await expect(linkVideoSubjects('mv-link', [
      { subjectId: 's-3', ingredientId: 'cat-chr-1' },
      { subjectId: 's-1', ingredientId: 'cat-chr-1', formId: 'f-missing' },
    ], deps)).rejects.toMatchObject({ status: 400, code: 'SUBJECT_KIND_MISMATCH' });

    // Form not found fires before later description too long.
    await expect(linkVideoSubjects('mv-link', [
      { subjectId: 's-1', ingredientId: 'cat-chr-1', formId: 'f-missing' },
      { subjectId: 's-2', ingredientId: 'cat-chr-2', useCatalogText: true },
    ], deps)).rejects.toMatchObject({ status: 400, code: 'FORM_NOT_FOUND' });

    // Description too long.
    await expect(linkVideoSubjects('mv-link', [
      { subjectId: 's-2', ingredientId: 'cat-chr-2', useCatalogText: true },
    ], deps)).rejects.toMatchObject({ status: 400, code: 'DESCRIPTION_TOO_LONG' });

    // Successful batch link + unlink uses exactly 1 getIngredientsByRequestedIds call and 0 getIngredient calls.
    deps.catalogDB.getIngredientsByRequestedIds.mockClear();
    deps.catalogDB.getIngredient.mockClear();
    const res = await linkVideoSubjects('mv-link', [
      { subjectId: 's-1', ingredientId: 'cat-chr-1', formId: 'f-1', useCatalogText: true },
      { subjectId: 's-3', ingredientId: 'cat-plc-1' },
      { subjectId: 's-4', ingredientId: null },
    ], deps);

    expect(res).toMatchObject({ linked: 2, unlinked: 1 });
    expect(deps.catalogDB.getIngredientsByRequestedIds).toHaveBeenCalledTimes(1);
    expect(deps.catalogDB.getIngredient).not.toHaveBeenCalled();
  });

  it('batches previewCatalogCastImport across many projects and resolves linked qualifiers without getIngredient', async () => {
    const projects = [
      { id: 'mv-linked-src', name: 'Source', concept: { universeId: 'u-1', subjects: [
        { id: 'src-1', kind: 'character', name: 'Mentor', ingredientId: 'cat-chr-mentor-old' },
      ] } },
      ...Array.from({ length: 10 }, (_, p) => ({
        id: `mv-${p}`,
        name: `Video ${p}`,
        concept: {
          universeId: p < 7 ? 'u-1' : 'u-2',
          subjects: [
            { id: 'sub-canon', kind: 'character', name: 'Hero', canonId: 'c-hero' },
            { id: 'sub-del-canon', kind: 'character', name: 'Ghost', canonId: 'c-ghost' },
            { id: 'sub-linked', kind: 'character', name: 'Mentor (50)' },
            { id: 'sub-shared', kind: 'character', name: 'Shared Extra' },
          ],
        },
      })),
    ];
    const rows = [
      { id: 'cat-chr-hero-canon', type: 'character', name: 'Hero', owner: 'u-1' },
      { id: 'cat-chr-ghost', type: 'character', name: 'Ghost', deleted: true },
      { id: 'cat-chr-mentor-canon', type: 'character', name: 'Old Master', payload: { forms: [{ id: 'f-50', label: 'Elder', age: '50' }] } },
    ];
    const { deps } = makeDeps({
      projects,
      universes: {
        'u-1': { id: 'u-1', characters: [{ id: 'c-hero', ingredientId: 'cat-chr-hero-old' }, { id: 'c-ghost', ingredientId: 'cat-chr-ghost' }] },
        'u-2': { id: 'u-2', characters: [] },
      },
      rows,
      universeLinks: { 'u-1': ['cat-chr-hero-canon'], 'u-2': [] },
      canonicalMap: { 'cat-chr-hero-old': 'cat-chr-hero-canon', 'cat-chr-mentor-old': 'cat-chr-mentor-canon' },
    });

    const { projects: preview } = await previewCatalogCastImport(deps);

    expect(preview).toHaveLength(10);
    // Consolidated canon resolves to canonical hero.
    expect(preview[0].items.find((i) => i.subjectId === 'sub-canon')).toMatchObject({ action: 'link', ingredientId: 'cat-chr-hero-canon', match: 'canon' });
    // Deleted canon falls through to create.
    expect(preview[0].items.find((i) => i.subjectId === 'sub-del-canon')).toMatchObject({ action: 'create' });
    // Linked record with age-form qualifier resolves form without calling getIngredient.
    expect(preview[0].items.find((i) => i.subjectId === 'sub-linked')).toMatchObject({ action: 'link', ingredientId: 'cat-chr-mentor-canon', formId: 'f-50', formLabel: 'Elder' });
    // Shared name across videos in u-1 claims mv-0's deterministic ID.
    const sharedId = musicVideoCastIngredientId('mv-0', { id: 'sub-shared', kind: 'character' });
    expect(preview[0].items.find((i) => i.subjectId === 'sub-shared')).toMatchObject({ action: 'create', ingredientId: sharedId });
    expect(preview[1].items.find((i) => i.subjectId === 'sub-shared')).toMatchObject({ action: 'link', ingredientId: sharedId, match: 'import' });

    // Bounded query counts: 1 per distinct universe (2), 1 getIngredientsByRequestedIds total, 0 getIngredient.
    expect(deps.getUniverse).toHaveBeenCalledTimes(2);
    expect(deps.catalogDB.listIngredientsForRef).toHaveBeenCalledTimes(2);
    expect(deps.catalogDB.getIngredientsByRequestedIds).toHaveBeenCalledTimes(1);
    expect(deps.catalogDB.getIngredient).not.toHaveBeenCalled();
  });

  it('propagates failed getUniverse lookup in previewCatalogCastImport', async () => {
    const projects = [{ id: 'mv-err', name: 'Err', concept: { universeId: 'u-bad', subjects: [{ id: 's-1', kind: 'character', name: 'Ada' }] } }];
    const { deps } = makeDeps({ projects });
    deps.getUniverse.mockRejectedValueOnce(new Error('Universe DB down'));
    await expect(previewCatalogCastImport(deps)).rejects.toThrow('Universe DB down');
  });

  it('batches commitCatalogCast link reads and caches getUniverse once per project while preserving cross- and intra-project visibility', async () => {
    const projects = [
      { id: 'mv-1', name: 'First', concept: { universeId: 'u-1', subjects: [
        { id: 's-a', kind: 'character', name: 'New Lead' },
        { id: 's-b', kind: 'character', name: 'New Lead' },
        { id: 's-c', kind: 'character', name: 'Second New' },
        { id: 's-d', kind: 'place', name: 'Existing Diner' },
        { id: 's-e', kind: 'object', name: 'Existing Prop' },
      ] } },
      { id: 'mv-2', name: 'Second', concept: { universeId: 'u-1', subjects: [
        { id: 's-f', kind: 'character', name: 'New Lead' },
      ] } },
    ];
    const leadId = musicVideoCastIngredientId('mv-1', { id: 's-a', kind: 'character' });
    const { deps } = makeDeps({
      projects,
      universes: { 'u-1': { id: 'u-1' } },
      rows: [
        { id: 'cat-plc-1', type: 'place', name: 'Existing Diner' },
        { id: 'cat-obj-1', type: 'object', name: 'Existing Prop' },
      ],
    });

    const totals = await commitCatalogCastImport([
      { projectId: 'mv-1', subjectId: 's-a', action: 'create' },
      { projectId: 'mv-1', subjectId: 's-b', action: 'link', ingredientId: leadId },
      { projectId: 'mv-1', subjectId: 's-c', action: 'create' },
      { projectId: 'mv-1', subjectId: 's-d', action: 'link', ingredientId: 'cat-plc-1' },
      { projectId: 'mv-1', subjectId: 's-e', action: 'link', ingredientId: 'cat-obj-1' },
      { projectId: 'mv-2', subjectId: 's-f', action: 'link', ingredientId: leadId },
    ], deps);

    expect(totals).toEqual({ projects: 2, created: 2, linked: 4, kept: 0 });
    expect(projects[0].concept.subjects.find((s) => s.id === 's-b').ingredientId).toBe(leadId);
    expect(projects[1].concept.subjects.find((s) => s.id === 's-f').ingredientId).toBe(leadId);
    // 1 batch link read per project (2 projects), 1 getUniverse for mv-1 (0 for mv-2 which only links), 0 getIngredient.
    expect(deps.catalogDB.getIngredientsByRequestedIds).toHaveBeenCalledTimes(2);
    expect(deps.getUniverse).toHaveBeenCalledTimes(1);
    expect(deps.catalogDB.getIngredient).not.toHaveBeenCalled();
  });

  it('preserves explicit castForm on duplicate-key recovery in both create and retry-link branches', async () => {
    const projects = [
      { id: 'mv-rec', name: 'Recovery Video', concept: { subjects: [
        { id: 's-a', kind: 'character', name: 'Ada' },
        { id: 's-b', kind: 'character', name: 'Ada (17)' },
        { id: 's-c', kind: 'character', name: 'Bo' },
        { id: 's-d', kind: 'character', name: 'Bo (12)' },
      ] } },
    ];
    const aId = musicVideoCastIngredientId('mv-rec', { id: 's-a', kind: 'character' });
    const cId = musicVideoCastIngredientId('mv-rec', { id: 's-c', kind: 'character' });
    const { deps, ingredients } = makeDeps({
      projects,
      rows: [
        { id: aId, type: 'character', name: 'Ada', payload: { forms: [{ id: 'f-17', label: 'Teen', age: '17' }] } },
      ],
    });
    // Simulate a concurrent synced insert for cId that was absent from the initial batch read
    // so the link-retry create branch hits 23505 and recovers the real row with form f-12.
    deps.catalogDB.createIngredient.mockImplementationOnce(async (input) => {
      if (ingredients.has(input.id)) throw Object.assign(new Error('duplicate key'), { code: '23505' });
      ingredients.set(input.id, { ...input, deleted: false });
      return input;
    }).mockImplementationOnce(async (input) => {
      ingredients.set(cId, { id: cId, type: 'character', name: 'Bo', deleted: false, payload: { forms: [{ id: 'f-12', label: 'Kid', age: '12' }] } });
      throw Object.assign(new Error('duplicate key'), { code: '23505' });
    });

    const totals = await commitCatalogCastImport([
      { projectId: 'mv-rec', subjectId: 's-a', action: 'create' },
      { projectId: 'mv-rec', subjectId: 's-b', action: 'link', ingredientId: aId, formId: 'f-17' },
      { projectId: 'mv-rec', subjectId: 's-c', action: 'link', ingredientId: cId },
      { projectId: 'mv-rec', subjectId: 's-d', action: 'link', ingredientId: cId, formId: 'f-12' },
    ], deps);

    expect(totals).toEqual({ projects: 1, created: 2, linked: 2, kept: 0 });
    expect(projects[0].concept.subjects.find((s) => s.id === 's-b')).toMatchObject({
      ingredientId: aId,
      castForm: { id: 'f-17', label: 'Teen', age: 17 },
    });
    expect(projects[0].concept.subjects.find((s) => s.id === 's-d')).toMatchObject({
      ingredientId: cId,
      castForm: { id: 'f-12', label: 'Kid', age: 12 },
    });
  });

  it('preserves canonical identity and explicit castForm when duplicate-key recovery resolves a consolidated alias', async () => {
    const projects = [
      { id: 'mv-canon', name: 'Canonical Recovery', concept: { subjects: [
        { id: 's-a', kind: 'character', name: 'Ada' },
        { id: 's-b', kind: 'character', name: 'Ada (17)' },
      ] } },
    ];
    const aId = musicVideoCastIngredientId('mv-canon', { id: 's-a', kind: 'character' });
    const { deps } = makeDeps({
      projects,
      rows: [
        { id: aId, type: 'character', name: 'Old Ada', payload: {} },
        { id: 'cat-chr-ada-canon', type: 'character', name: 'Canonical Ada', payload: { forms: [{ id: 'f-17', label: 'Teen', age: '17' }] } },
      ],
      canonicalMap: { [aId]: 'cat-chr-ada-canon' },
    });

    const totals = await commitCatalogCastImport([
      { projectId: 'mv-canon', subjectId: 's-a', action: 'create' },
      { projectId: 'mv-canon', subjectId: 's-b', action: 'link', ingredientId: aId, formId: 'f-17' },
    ], deps);

    expect(totals).toEqual({ projects: 1, created: 1, linked: 1, kept: 0 });
    expect(projects[0].concept.subjects.find((s) => s.id === 's-b')).toMatchObject({
      ingredientId: 'cat-chr-ada-canon',
      castForm: { id: 'f-17', label: 'Teen', age: 17 },
    });
  });

  it('batches refreshCheckinRecords record and media reads and skips consolidated identities', async () => {
    const projects = [videoProject()];
    const { deps, ingredients } = makeDeps({ projects });
    await saveCheckinCastToCatalog('mv-1', deps);

    // Consolidate cs-set-diner into another canonical record: refreshCheckinRecords must skip it.
    const dinerId = projects[0].concept.subjects.find((s) => s.id === 'cs-set-diner').ingredientId;
    const leadId = projects[0].concept.subjects.find((s) => s.id === 'cs-protagonist').ingredientId;
    ingredients.set('cat-plc-merged', { id: 'cat-plc-merged', type: 'place', name: 'Merged Diner', payload: { description: 'Keep me' }, deleted: false });
    deps.catalogDB.getIngredientsByRequestedIds.mockImplementation(async (ids) => {
      const out = new Map();
      for (const id of new Set((ids || []).filter(Boolean))) {
        const target = id === dinerId ? ingredients.get('cat-plc-merged') : ingredients.get(id);
        if (target && !target.deleted) out.set(id, target);
      }
      return out;
    });

    deps.catalogDB.getIngredientsByRequestedIds.mockClear();
    deps.catalogDB.listMediaForIngredients.mockClear();
    deps.catalogDB.getIngredient.mockClear();
    deps.catalogDB.listMediaForIngredient.mockClear();

    projects[0].concept.subjects[0].description = 'Updated lead look';
    await saveCheckinCastToCatalog('mv-1', deps);

    expect(ingredients.get(leadId).payload.physicalDescription).toBe('Updated lead look');
    expect(ingredients.get('cat-plc-merged').payload.description).toBe('Keep me');
    // 1 batch record read + 1 batch media read; zero per-subject reads.
    expect(deps.catalogDB.getIngredientsByRequestedIds).toHaveBeenCalledTimes(1);
    expect(deps.catalogDB.listMediaForIngredients).toHaveBeenCalledTimes(1);
    expect(deps.catalogDB.getIngredient).not.toHaveBeenCalled();
    expect(deps.catalogDB.listMediaForIngredient).not.toHaveBeenCalled();
  });
});
