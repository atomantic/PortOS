import { describe, it, expect, vi, onTestFinished } from 'vitest';
import {
  projects,
  service,
  musicVideoEvents,
  app,
  IMAGES,
  DIRECTION,
  enqueue,
  runPrompt,
  current,
  onDisk,
  seed,
  testDeps,
} from './castAndSetsService.testFixtures.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from '../../../lib/testHelper.js';
import { musicVideoCatalogReferenceId, musicVideoClipConditioningReferences, musicVideoConditioningReferences, musicVideoLinkedReferenceId } from '../../../lib/musicVideo/musicVideoConditioning.js';
import { MOOD_BOARD_LOOK_LABEL, musicVideoCreativeContext, musicVideoDirectorLook } from '../../../lib/musicVideo/musicVideoCreativeContext.js';

it('converts legacy check-in to catalog links without recasting, copying media, or rewriting shot history', async () => {
  onDisk('catalog-example.png');
  const project = await seed({ concept: { subjects: [{ id: 's-example', kind: 'character', name: 'Example', ingredientId: 'chr-example' }] } });
  const historical = { status: 'approved', revision: 2, direction: DIRECTION, images: { character: { status: 'done', imageId: 'old-example.png', submittedReferences: ['original-example.png'] } }, approvedInputs: { subjects: 'old-hash' } };
  await projects.mutateProjectRecord(project.id, current => ({ project: { ...current, castAndSets: historical } }));
  const db = { getIngredient: async () => ({ id: 'chr-example', type: 'character', name: 'Example', payload: { physicalDescription: 'Catalog description' } }),
    listMediaForIngredient: async () => [{ kind: 'portrait', mediaKey: 'catalog-example.png' }] };
  service.__setCastAndSetsDepsForTests(testDeps({ catalog: db }));
  const catalogDB = await import('../../catalog/catalogDB.js');
  const recordSpy = vi.spyOn(catalogDB, 'getIngredient').mockImplementation(db.getIngredient);
  const mediaSpy = vi.spyOn(catalogDB, 'listMediaForIngredient').mockImplementation(db.listMediaForIngredient);
  onTestFinished(() => { recordSpy.mockRestore(); mediaSpy.mockRestore(); });
  const events = [];
  const capture = event => { if (event.projectId === project.id) events.push(event); };
  musicVideoEvents.on('cast-and-sets', capture);
  onTestFinished(() => musicVideoEvents.off('cast-and-sets', capture));
  const switched = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/catalog`).send({});
  expect(switched.status).toBe(200);
  expect(switched.body.stage).toMatchObject({ source: 'catalog', status: 'review', images: historical.images, approvedInputs: historical.approvedInputs });
  expect(switched.body.catalogCheckin.items[0].images).toEqual(['catalog-example.png']);
  const stale = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({ catalogBasis: 'a'.repeat(64) });
  expect(stale.status).toBe(409);
  const approved = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({ catalogBasis: switched.body.catalogCheckin.basis });
  expect(approved.status).toBe(200);
  expect(approved.body.catalogCheckin.approved).toBe(true);
  expect(approved.body.project.castAndSets.catalogCheckin.approved).toBe(true);
  expect(events.at(-1).project.castAndSets.catalogCheckin.approved).toBe(true);
  const edited = await projects.mutateProjectRecord(project.id, current => ({ project: { ...current, name: 'Example renamed' } }));
  expect(edited.project.castAndSets.catalogCheckin.approved).toBe(true);
  expect((await projects.updateProject(project.id, { name: 'Example revised' })).castAndSets.catalogCheckin.approved).toBe(true);
  expect((await projects.getStoredProject(project.id)).castAndSets.catalogCheckin).toBeUndefined();
  expect(approved.body.project.concept.subjects).toEqual(project.concept.subjects);
  expect(approved.body.project.visualSpec.references).toEqual(project.visualSpec.references);
  expect(approved.body.stage.images).toEqual(historical.images);
  expect(runPrompt).not.toHaveBeenCalled();
  expect(enqueue).not.toHaveBeenCalled();
  for (const endpoint of ['', '/regenerate', '/resume', '/skip', '/use-image']) {
    const body = endpoint === '/use-image' ? { key: 'character', imageId: 'catalog-example.png' } : {};
    const response = await request(app).post(`/api/music-video/${project.id}/cast-and-sets${endpoint}`).send(body);
    expect(response.status).toBe(409);
    expect(response.body.code || response.body.error?.code).toBe('CAST_SETS_CATALOG_ONLY');
  }
  expect(await service.onCastAndSetsImageSettled({ projectId: project.id, key: 'character', filename: 'late.png', revision: 2 })).toBe(false);
});

describe('rebuilding a catalog stage guide (#15086)', () => {
  const RECORDS = {
    'chr-lead': { id: 'chr-lead', type: 'character', name: 'Example Lead', payload: { physicalDescription: 'Lead in a red coat' } },
    'chr-alt-a': { id: 'chr-alt-a', type: 'character', name: 'Example Alt A', payload: { physicalDescription: 'First reading' } },
    'chr-alt-b': { id: 'chr-alt-b', type: 'character', name: 'Example Alt B', payload: { physicalDescription: 'Second reading' } },
    'plc-harbor': { id: 'plc-harbor', type: 'place', name: 'Example Harbor', payload: { description: 'Sodium lamps on wet stone' } },
    'obj-lantern': { id: 'obj-lantern', type: 'object', name: 'Example Lantern', payload: { description: 'A dented brass lantern' } },
  };
  const SUBJECTS = [
    { id: 's-lead', kind: 'character', role: 'protagonist', name: 'Example Lead', ingredientId: 'chr-lead' },
    { id: 's-alt-a', kind: 'character', role: 'protagonist', name: 'Shared Name', ingredientId: 'chr-alt-a', active: false },
    { id: 's-alt-b', kind: 'character', role: 'protagonist', name: 'Shared Name', ingredientId: 'chr-alt-b', active: true },
    { id: 's-harbor', kind: 'place', name: 'Example Harbor', ingredientId: 'plc-harbor' },
    { id: 's-lantern', kind: 'object', name: 'Example Lantern', ingredientId: 'obj-lantern' },
  ];
  const useCatalog = async (records = RECORDS) => {
    Object.keys(records).forEach((id) => onDisk(`${id}.png`));
    const db = {
      getIngredient: async (id) => records[id] ?? null,
      listMediaForIngredient: async (id) => [{ kind: 'portrait', mediaKey: `${id}.png` }],
    };
    service.__setCastAndSetsDepsForTests(testDeps({ catalog: db }));
    // Project reads hydrate the check-in from the live catalog module, not the injected one.
    const catalogDB = await import('../../catalog/catalogDB.js');
    const recordSpy = vi.spyOn(catalogDB, 'getIngredient').mockImplementation(db.getIngredient);
    const mediaSpy = vi.spyOn(catalogDB, 'listMediaForIngredient').mockImplementation(db.listMediaForIngredient);
    onTestFinished(() => { recordSpy.mockRestore(); mediaSpy.mockRestore(); });
  };
  const catalogProject = async (stage = {}, extra = {}) => {
    const project = await seed({ concept: { subjects: SUBJECTS } });
    return (await projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current,
      scenes: [
        { sceneId: 'shot-1', startSec: 12, endSec: 20, setReference: { subjectId: 's-harbor' } },
        { sceneId: 'shot-2', startSec: 20, endSec: 31, setReference: { subjectId: 's-harbor' } },
      ],
      castAndSets: { source: 'catalog', status: 'review', revision: 1, ...stage },
      ...extra } }))).project;
  };
  const rebuild = (id) => request(app).post(`/api/music-video/${id}/cast-and-sets/catalog/guide`).send({});
  const guideHtml = async (id, artifactId) => (await request(app).get(`/api/music-video/${id}/dev-artifacts/${artifactId}/file`)).text;

  // Uniquely catches a project read, a cast-and-sets read or a shot edit resolving the catalog check-in
  // more than once (#16210): each pass reads every linked record, which made small edits slow.
  it('reads each linked catalog record once per project read, cast-and-sets read and shot edit', async () => {
    Object.keys(RECORDS).forEach((id) => onDisk(`${id}.png`));
    // No injected catalog: the stage read and the project read both go to the live catalog module, as in production.
    service.__setCastAndSetsDepsForTests(testDeps({ catalog: null }));
    const catalogDB = await import('../../catalog/catalogDB.js');
    const recordSpy = vi.spyOn(catalogDB, 'getIngredient').mockImplementation(async (id) => RECORDS[id] ?? null);
    const mediaSpy = vi.spyOn(catalogDB, 'listMediaForIngredient').mockImplementation(async (id) => [{ kind: 'portrait', mediaKey: `${id}.png` }]);
    onTestFinished(() => { recordSpy.mockRestore(); mediaSpy.mockRestore(); });
    const project = await catalogProject();
    const linked = Object.keys(RECORDS).length;
    const reads = async (call) => {
      recordSpy.mockClear();
      mediaSpy.mockClear();
      const response = await call();
      expect(response.status).toBe(200);
      return { records: recordSpy.mock.calls.length, media: mediaSpy.mock.calls.length, body: response.body };
    };
    const read = await reads(() => request(app).get(`/api/music-video/${project.id}`));
    expect(read).toMatchObject({ records: linked, media: linked });
    expect(read.body.castAndSets.catalogCheckin.items).toHaveLength(SUBJECTS.length);
    const checkin = await reads(() => request(app).get(`/api/music-video/${project.id}/cast-and-sets`));
    expect(checkin).toMatchObject({ records: linked, media: linked });
    expect(checkin.body.catalogCheckin.basis).toBe(read.body.castAndSets.catalogCheckin.basis);
    expect(checkin.body.stage.catalogCheckin.basis).toBe(read.body.castAndSets.catalogCheckin.basis);
    // The edit still resolves it once under the write, for the stale-pick clean-up.
    const edit = await reads(() => request(app).patch(`/api/music-video/${project.id}/scenes/shot-1`).send({ shotSheet: { checked: true } }));
    expect(edit).toMatchObject({ records: linked, media: linked });
    expect(edit.body).toMatchObject({ sceneId: 'shot-1', shotSheet: { checked: true } });
  });

  it('updates the selected shot-sheet column while preserving the saved plan', async () => {
    await useCatalog();
    const project = await catalogProject();
    const scene = `/api/music-video/${project.id}/scenes/shot-1`;
    const plan = { location: 'Harbor', checked: true };
    expect((await request(app).patch(scene).send({ shotSheet: plan })).status).toBe(200);
    const fields = { light: 'Lantern', timeOfDay: 'Dusk', view: 'Wide', emotion: 'Calm' };
    const response = await request(app).patch(scene).send({ shotSheetFields: fields });
    expect(response.status).toBe(200);
    expect(response.body.shotSheet).toEqual({ ...plan, ...fields });
  });

  // Uniquely catches a guide versioning without current catalog text, or a rebuild disturbing the check-in approval.
  it('saves each rebuild as a new version of the guide with current catalog text, leaving the approval alone', async () => {
    await useCatalog();
    const project = await catalogProject();
    const first = await rebuild(project.id);
    expect(first.status).toBe(200);
    expect(first.body.artifact).toMatchObject({ kind: 'cast-sets', version: 1, mimeType: 'text/html' });
    expect(first.body.stage).toMatchObject({ artifactId: first.body.artifact.id, artifactVersion: 1, status: 'review' });
    expect(first.body.project.productionReview.draft.guideArtifactId).toBe(first.body.artifact.id);

    const html = await guideHtml(project.id, first.body.artifact.id);
    expect(html).toContain('Example Lead');
    expect(html).toContain('Alternate for Shared Name · Not selected');
    expect(html).toContain('Alternate for Shared Name · Selected');
    expect(html).toContain('2 protagonists · 1 alternate not selected');
    expect(html).not.toContain('Supporting cast');
    expect(html).toContain('A dented brass lantern');
    expect(html).toContain('2 shots · 0:12–0:31');
    expect(html).toMatch(/src="data:image\//);

    const basis = first.body.catalogCheckin.basis;
    const approved = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({ catalogBasis: basis });
    expect(approved.status).toBe(200);
    expect(approved.body.project.devArtifacts.find((a) => a.id === first.body.artifact.id).status).toBe('approved');
    const unchanged = await rebuild(project.id);
    expect(unchanged.body.artifact.version).toBe(2);
    // A guide rebuilt after approval keeps the approved check-in's review state.
    expect(unchanged.body.artifact.status).toBe('approved');
    expect(unchanged.body.stage).toMatchObject({ status: 'approved', catalogApprovedBasis: basis });
    expect(unchanged.body.project.castAndSets.catalogCheckin.approved).toBe(true);

    await useCatalog({ ...RECORDS, 'plc-harbor': { ...RECORDS['plc-harbor'], name: 'Renamed Harbor' } });
    const renamed = await rebuild(project.id);
    expect(renamed.body.artifact).toMatchObject({ id: first.body.artifact.id, version: 3 });
    const current = await guideHtml(project.id, first.body.artifact.id);
    expect(current).toContain('Renamed Harbor');
    expect(current).not.toContain('Example Harbor');
    expect(runPrompt).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  // Uniquely catches a catalog check-in whose kept direction text cannot be corrected, or whose correction re-renders or drops the approval (#15473).
  it('saves a text-only direction edit on an approved catalog check-in and the guide shows it', async () => {
    await useCatalog();
    const direction = { ...DIRECTION, look: 'Stale grainy look', overlayConcept: { summary: 'Old overlay', elements: [] },
      protagonist: { ...DIRECTION.protagonist, signature: 'Carries the old brass key', rules: ['Never without the brass key'], expressions: ['wary'] },
      props: [{ id: 'brass-key', name: 'Brass key', owner: '', description: 'An old brass key' }] };
    const project = await catalogProject({ direction });
    const { basis } = (await rebuild(project.id)).body.catalogCheckin;
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({ catalogBasis: basis })).status).toBe(200);
    const before = await current(project.id);

    const legacyEditor = await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction`).send({ protagonist: { signature: 'x' } });
    expect(legacyEditor.body.code || legacyEditor.body.error?.code).toBe('CAST_SETS_CATALOG_ONLY');

    const edit = { look: 'Clean daylight, fine grain', protagonist: { signature: 'A red scarf', rules: ['Always wears the scarf'], expressions: ['hopeful', 'tired'] },
      props: [], overlayConcept: { summary: 'Hand-lettered titles', elements: [{ name: 'Title card', description: 'Painted on glass' }] } };
    const saved = await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction-text`).send(edit);
    expect(saved.status).toBe(200);
    expect(saved.body.stage).toMatchObject({ status: 'approved', revision: before.castAndSets.revision, catalogApprovedBasis: basis });
    expect(saved.body.stage.direction).toMatchObject({ look: edit.look, props: [], overlayConcept: edit.overlayConcept,
      protagonist: { ...edit.protagonist, name: DIRECTION.protagonist.name } });
    expect(saved.body.stage.direction.sets).toEqual(direction.sets);
    expect(saved.body.project.castAndSets.catalogCheckin.approved).toBe(true);
    expect((await projects.getStoredProject(project.id)).castAndSets.catalogCheckin).toBeUndefined();

    const html = await guideHtml(project.id, (await rebuild(project.id)).body.artifact.id);
    for (const text of ['Clean daylight, fine grain', 'A red scarf', 'Always wears the scarf', 'hopeful; tired', 'Hand-lettered titles', 'Painted on glass']) expect(html).toContain(text);
    for (const stale of ['Stale grainy look', 'old brass key', 'Old overlay']) expect(html).not.toContain(stale);

    const unchanged = await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction-text`).send({ look: edit.look });
    expect(unchanged.status).toBe(422);
    const legacy = await seed();
    await projects.mutateProjectRecord(legacy.id, (c) => ({ project: { ...c, castAndSets: { status: 'imaging', revision: 1, direction, images: {} } } }));
    const refused = await request(app).patch(`/api/music-video/${legacy.id}/cast-and-sets/direction-text`).send({ look: 'x' });
    expect(refused.status).toBe(409);
    expect(refused.body.code || refused.body.error?.code).toBe('CAST_SETS_NOT_IN_REVIEW');
    expect(runPrompt).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  // Uniquely catches a catalog-first check-in (with no generated direction yet) refusing to save a director look (#15967).
  it('creates a text-only direction on a catalog-first check-in and uses its look in creative context', async () => {
    await useCatalog();
    const project = await seed({
      concept: {
        prompt: 'A nocturnal ferry crossing',
        style: '16mm grain',
        moodBoardStyle: 'Warm sepia afternoon light',
        subjects: [{ id: 'keeper', kind: 'character', role: 'protagonist', name: 'Keeper', ingredientId: 'chr-keeper' }],
      },
    });
    const started = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/catalog`).send({});
    expect(started.status).toBe(200);
    expect(started.body.stage.direction).toBeUndefined();
    const beforeCheckin = started.body.project.castAndSets.catalogCheckin;

    const empty = await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction-text`).send({ look: '   ' });
    expect(empty.status).toBe(422);
    expect(empty.body.code || empty.body.error?.code).toBe('CAST_SETS_NO_EDITS');

    const look = 'Night palette: deep blue-black with cyan and pink light.';
    const saved = await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction-text`).send({ look });
    expect(saved.status).toBe(200);
    expect(saved.body.stage.direction).toEqual({ look });
    expect(saved.body.project.castAndSets.catalogCheckin.basis).toBe(beforeCheckin.basis);
    expect(saved.body.project.castAndSets.catalogCheckin.items).toEqual(beforeCheckin.items);

    const context = musicVideoCreativeContext(saved.body.project.concept, { look: musicVideoDirectorLook(saved.body.project) });
    expect(context).toContain(look);
    expect(context).not.toContain(MOOD_BOARD_LOOK_LABEL);
    expect(context).not.toContain('Warm sepia afternoon light');
    expect(runPrompt).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  // Uniquely catches an unreadable catalog publishing a guide with its cast missing over the current version.
  it('refuses an unresolved check-in and a legacy stage without saving a version', async () => {
    await useCatalog();
    const project = await catalogProject();
    const { artifact } = (await rebuild(project.id)).body;
    service.__setCastAndSetsDepsForTests(testDeps({ catalog: { getIngredient: async () => { throw new Error('Example outage'); }, listMediaForIngredient: async () => [] } }));
    const refused = await rebuild(project.id);
    expect(refused.status).toBe(409);
    expect(refused.body.code || refused.body.error?.code).toBe('CAST_SETS_CATALOG_UNRESOLVED');
    const after = (await current(project.id)).devArtifacts.find((entry) => entry.id === artifact.id);
    expect(after.version).toBe(1);

    const legacy = await seed();
    await projects.mutateProjectRecord(legacy.id, (current) => ({ project: { ...current, castAndSets: { status: 'review', revision: 1, images: {} } } }));
    const refusedLegacy = await rebuild(legacy.id);
    expect(refusedLegacy.status).toBe(409);
    expect(refusedLegacy.body.code || refusedLegacy.body.error?.code).toBe('CAST_SETS_PLAN_STALE');
  });

  // Uniquely catches a catalog edit made during image encoding publishing an already-stale guide as current.
  it('refuses to save a guide when the catalog changed while it was being built', async () => {
    await useCatalog();
    const project = await catalogProject();
    const records = { ...RECORDS };
    service.__setCastAndSetsDepsForTests(testDeps({
      catalog: { getIngredient: async (id) => records[id] ?? null, listMediaForIngredient: async (id) => [{ kind: 'portrait', mediaKey: `${id}.png` }] },
      sheetImage: async () => { records['plc-harbor'] = { ...RECORDS['plc-harbor'], name: 'Renamed Harbor' }; return { mime: 'image/jpeg', bytes: Buffer.from('x') }; },
    }));
    const refused = await rebuild(project.id);
    expect(refused.status).toBe(409);
    expect(refused.body.code || refused.body.error?.code).toBe('CAST_SETS_CATALOG_STALE');
    expect((await projects.getStoredProject(project.id)).devArtifacts || []).toEqual([]);
  });

  // Uniquely catches shots or a guide selection changed during encoding being overwritten by the snapshot taken before it.
  it('builds from the shots and guide selection current when encoding ends', async () => {
    await useCatalog();
    const { saveGeneratedDevArtifact } = await import('../devArtifactService.js');
    const project = await catalogProject();
    const { artifact: before } = await saveGeneratedDevArtifact(project.id, { kind: 'cast-sets', title: 'Before', html: '<html></html>' });
    const { artifact: after } = await saveGeneratedDevArtifact(project.id, { kind: 'cast-sets', title: 'After', html: '<html></html>' });
    await projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current, productionReview: { draft: { guideArtifactId: before.id } } } }));
    let edited = false;
    service.__setCastAndSetsDepsForTests(testDeps({
      catalog: { getIngredient: async (id) => RECORDS[id] ?? null, listMediaForIngredient: async (id) => [{ kind: 'portrait', mediaKey: `${id}.png` }] },
      sheetImage: async () => {
        if (!edited) {
          edited = true;
          await projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current,
            scenes: [{ sceneId: 'shot-9', startSec: 40, endSec: 52, setReference: { subjectId: 's-harbor' } }],
            productionReview: { draft: { guideArtifactId: after.id } } } }));
        }
        return { mime: 'image/jpeg', bytes: Buffer.from('x') };
      },
    }));
    const rebuilt = await rebuild(project.id);
    expect(rebuilt.status).toBe(200);
    expect(rebuilt.body.artifact.id).toBe(after.id);
    const html = await guideHtml(project.id, after.id);
    expect(html).toContain('1 shot · 0:40–0:52');
    expect(html).not.toContain('0:12–');
  });

  // Uniquely catches a rebuild versioning a stale stage sheet while Art keeps opening a different guide, or replacing a director's own guide.
  it('versions the Cast & Sets guide Art opens and keeps a different guide the director selected', async () => {
    await useCatalog();
    const { saveGeneratedDevArtifact } = await import('../devArtifactService.js');
    const project = await catalogProject();
    const { artifact: stale } = await saveGeneratedDevArtifact(project.id, { kind: 'cast-sets', title: 'Old sheet', html: '<html></html>' });
    const { artifact: selected } = await saveGeneratedDevArtifact(project.id, { kind: 'cast-sets', title: 'Selected sheet', html: '<html></html>' });
    await projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current,
      castAndSets: { ...current.castAndSets, artifactId: stale.id },
      productionReview: { draft: { guideArtifactId: selected.id } } } }));
    const rebuilt = await rebuild(project.id);
    expect(rebuilt.body.artifact).toMatchObject({ id: selected.id, version: 2, title: 'Selected sheet' });

    const own = await catalogProject();
    const { artifact: treatment } = await saveGeneratedDevArtifact(own.id, { kind: 'treatment', title: 'My treatment', html: '<html></html>' });
    await projects.mutateProjectRecord(own.id, (current) => ({ project: { ...current, productionReview: { draft: { guideArtifactId: treatment.id } } } }));
    const fresh = await rebuild(own.id);
    expect(fresh.body.artifact.id).not.toBe(treatment.id);
    expect(fresh.body.artifact.kind).toBe('cast-sets');
    expect(fresh.body.project.productionReview.draft.guideArtifactId).toBe(treatment.id);
  });

  // Uniquely catches approving the guide file running the catalog approval, which has no basis and always refuses.
  it('approves the guide as an ordinary artifact without touching the catalog check-in', async () => {
    await useCatalog();
    const project = await catalogProject();
    const { artifact } = (await rebuild(project.id)).body;
    const reviewed = await request(app).post(`/api/music-video/${project.id}/dev-artifacts/${artifact.id}/review`).send({ status: 'approved' });
    expect(reviewed.status).toBe(200);
    expect(reviewed.body.artifact.status).toBe('approved');
    expect(reviewed.body.project.castAndSets.status).toBe('review');
  });
});

describe('saved shot references across the switch to catalog links', () => {
  const guide = { guide: true };
  const MEDIA = {
    'chr-lead': [{ kind: 'reference', role: 'sheet:standard', mediaKey: 'lead-sheet.png', library: guide }, { kind: 'reference', role: 'sheet:face', mediaKey: 'lead-face.png', library: guide }],
    'chr-alt': [{ kind: 'portrait', mediaKey: 'alt-sheet.png' }],
    // A sheet flagged out of the guides on a record with other guides is not offered.
    'chr-guest': [{ kind: 'portrait', mediaKey: 'guest-portrait.png', library: guide }, { kind: 'reference', role: 'sheet:standard', mediaKey: 'guest-sheet.png', library: { guide: false } }],
    'plc-street': [{ kind: 'portrait', mediaKey: 'street-plate.png' }],
  };
  const SUBJECTS = [
    { id: 's-lead', kind: 'character', name: 'Lead', role: 'protagonist', ingredientId: 'chr-lead', active: true },
    { id: 's-alt', kind: 'character', name: 'Lead', ingredientId: 'chr-alt', active: false },
    { id: 's-guest', kind: 'character', name: 'Guest', ingredientId: 'chr-guest' },
    { id: 's-street', kind: 'place', name: 'Street', ingredientId: 'plc-street' },
  ];
  const REFERENCES = [
    { id: 'mvr-cs-character', imageId: 'lead-sheet.png', role: 'character', label: 'Lead sheet' },
    { id: 'mvr-cs-expressions', imageId: 'lead-face.png', role: 'character', label: 'Lead face sheet' },
    { id: 'mvr-cs-set-street', imageId: 'street-plate.png', role: 'set', label: 'Street plate' },
    { id: 'mvr-cs-cast-s-alt', imageId: 'alt-sheet.png', role: 'character', label: 'Alternate sheet' },
    { id: 'mvr-cs-cast-s-guest', imageId: 'guest-sheet.png', role: 'character', label: 'Guest sheet' },
  ];
  const SCENES = [
    { sceneId: 'shot-a', frameReferenceIds: ['mvr-cs-character', 'mvr-cs-expressions', 'mvr-cs-set-street'], clipReferenceIds: ['mvr-cs-character'] },
    { sceneId: 'shot-b', frameReferenceIds: ['mvr-cs-character', 'mvr-cs-cast-s-alt'] },
    { sceneId: 'shot-c', label: 'Guest arrives', frameReferenceIds: ['mvr-cs-cast-s-guest', 'mvr-cs-character'] },
    { sceneId: 'shot-d' },
  ];
  const STAGE = { status: 'approved', revision: 2, direction: { ...DIRECTION, cast: [{ id: 's-alt', name: 'Lead' }, { id: 's-guest', name: 'Guest' }] }, images: {} };
  const sentFiles = (project, sceneId) => musicVideoConditioningReferences(project, project.scenes.find(scene => scene.sceneId === sceneId)).map(ref => ref.imageId);

  async function legacyVideo(stage = STAGE) {
    onDisk(...Object.values(MEDIA).flat().map(row => row.mediaKey));
    const project = await seed({ concept: { subjects: SUBJECTS } });
    await projects.mutateProjectRecord(project.id, current => ({ project: { ...current, scenes: SCENES,
      visualSpec: { ...current.visualSpec, references: REFERENCES }, castAndSets: stage } }));
    const db = { getIngredient: async id => ({ id, type: id.startsWith('plc-') ? 'place' : 'character', name: id, payload: {} }), listMediaForIngredient: async id => MEDIA[id] || [] };
    service.__setCastAndSetsDepsForTests(testDeps({ catalog: db }));
    const catalogDB = await import('../../catalog/catalogDB.js');
    const spies = [vi.spyOn(catalogDB, 'getIngredient').mockImplementation(db.getIngredient), vi.spyOn(catalogDB, 'listMediaForIngredient').mockImplementation(db.listMediaForIngredient)];
    onTestFinished(() => spies.forEach(spy => spy.mockRestore()));
    return project;
  }
  const switchToCatalog = id => request(app).post(`/api/music-video/${id}/cast-and-sets/catalog`).send({});

  it('sends the same images after the switch, keeps alternates out, and names the shot the catalog cannot serve', async () => {
    const project = await legacyVideo();
    const switched = await switchToCatalog(project.id);
    expect(switched.status).toBe(200);
    const after = switched.body.project;
    expect(sentFiles(after, 'shot-a')).toEqual(['lead-sheet.png', 'lead-face.png', 'street-plate.png']);
    const [shotA, shotB, shotC, shotD] = after.scenes;
    expect(shotA.clipReferenceIds[0]).toBe(shotA.frameReferenceIds[0]);
    expect(shotA.frameReferenceIds.every(id => id.startsWith('mvr-catalog-'))).toBe(true);
    // The inactive alternate's sheet stays out, exactly as it did before the switch, and is no problem.
    expect(shotB.frameReferenceIds[1]).toMatch(/^mvr-catalog-/);
    expect(sentFiles(after, 'shot-b')).toEqual(['lead-sheet.png']);
    // The pick with no equivalent stays saved so offering the image later can still move it.
    expect(shotC.frameReferenceIds[0]).toBe('mvr-cs-cast-s-guest');
    expect(shotC.frameReferenceIds[1]).toBe(shotA.frameReferenceIds[0]);
    expect(shotD.frameReferenceIds).toBeUndefined();
    const { shotReferenceProblems, movableShotReferences, problems, basis } = switched.body.catalogCheckin;
    expect(problems).toEqual([]);
    expect(movableShotReferences).toBe(0);
    expect(shotReferenceProblems).toHaveLength(1);
    expect(shotReferenceProblems[0]).toMatchObject({ sceneId: 'shot-c', shot: 3, references: ['Guest sheet'] });
    expect(shotReferenceProblems[0].message).toContain('Shot 3 · Guest arrives');
    // One shot's gap blocks neither approval nor the other shots' catalog choices.
    expect(sentFiles(after, 'shot-c')).toEqual(['lead-sheet.png']);
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({ catalogBasis: basis })).status).toBe(200);
    expect(after.visualSpec.references).toEqual(REFERENCES);
    expect((await projects.getStoredProject(project.id)).castAndSets.catalogCheckin).toBeUndefined();
  });

  it('recovers a video switched before picks moved, without touching its approval', async () => {
    const project = await legacyVideo({ ...STAGE, source: 'catalog' });
    const before = await request(app).get(`/api/music-video/${project.id}/cast-and-sets`);
    expect(before.body.catalogCheckin.movableShotReferences).toBe(7);
    expect(before.body.catalogCheckin.shotReferenceProblems.map(problem => problem.sceneId)).toEqual(['shot-c']);
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({ catalogBasis: before.body.catalogCheckin.basis })).status).toBe(200);
    const moved = await switchToCatalog(project.id);
    expect(moved.status).toBe(200);
    expect(moved.body.catalogCheckin).toMatchObject({ approved: true, basis: before.body.catalogCheckin.basis, movableShotReferences: 0 });
    expect(moved.body.stage.revision).toBe(STAGE.revision);
    expect(sentFiles(moved.body.project, 'shot-a')).toEqual(['lead-sheet.png', 'lead-face.png', 'street-plate.png']);
  });
});

it('reports resolvable picks that disagree with the shot sheet and repairs only the selected reference list', async () => {
  const subjects = [
    { id: 'ada', ingredientId: 'chr-ada', name: 'Ada', kind: 'character' },
    { id: 'mina', ingredientId: 'chr-mina', name: 'Mina', kind: 'character' },
    { id: 'bike', ingredientId: 'obj-bike', name: 'Bike', kind: 'object' },
    { id: 'street', ingredientId: 'plc-street', name: 'Street', kind: 'place' },
  ];
  const media = {
    'chr-ada': [{ kind: 'portrait', mediaKey: 'ada.png' }],
    'chr-mina': [{ kind: 'portrait', mediaKey: 'mina.png' }],
    'obj-bike': [{ kind: 'portrait', mediaKey: 'bike.png' }],
    'plc-street': [
      { kind: 'portrait', mediaKey: 'old-street.png', createdAt: '2026-01-01T00:00:00Z' },
      { kind: 'reference', mediaKey: 'edited-shot.png', createdAt: '2026-01-03T00:00:00Z' },
      { kind: 'reference', mediaKey: 'new-street.png', createdAt: '2026-01-02T00:00:00Z' },
    ],
  };
  const db = {
    getIngredient: async id => {
      const subject = subjects.find(subject => subject.ingredientId === id);
      return { id, type: subject.kind, name: subject.name, payload: {} };
    },
    listMediaForIngredient: async id => media[id] || [],
  };
  service.__setCastAndSetsDepsForTests(testDeps({ catalog: db }));
  onDisk(...Object.values(media).flat().map(row => row.mediaKey), 'selected-start.png', 'selected-end.png');
  writeFileSync(join(IMAGES(), 'edited-shot.metadata.json'), JSON.stringify({ initImageFilename: 'selected-start.png' }));
  const ada = musicVideoCatalogReferenceId('ada', 'ada.png');
  const mina = musicVideoLinkedReferenceId('mina.png');
  const bike = musicVideoCatalogReferenceId('bike', 'bike.png');
  const plate = file => musicVideoCatalogReferenceId('street', file);
  const shot = (id, picks, extra = {}) => ({
    sceneId: id, takes: [], frameReferenceIds: picks, shotSheet: { characters: ['Ada'], location: 'Street' }, ...extra,
  });
  const project = await seed({ concept: { subjects } });
  await projects.mutateProjectRecord(project.id, current => ({ project: {
    ...current, castAndSets: { source: 'catalog', status: 'review' },
    visualSpec: { references: [{ id: 'neighbor-still', imageId: 'selected-start.png', label: 'Curb continuity', role: 'set', condition: false }] },
    scenes: [
      shot('wrong', [mina]),
      shot('place', [ada], { setReference: { subjectId: 'street' } }),
      shot('end', [ada], { endFramePrompt: 'Mina waits by the curb.', referenceImageId: 'selected-start.png', endImageId: 'selected-end.png' }),
      shot('prop', [ada, 'neighbor-still'], { framePrompt: 'Ada steps around the dropped bikes.', clipReferenceIds: [bike] }),
      shot('reverse-prop', [ada, bike], { shotSheet: { characters: ['Ada'], action: 'Ada drops the bike.' }, clipReferenceIds: [] }),
      shot('old', [ada, plate('old-street.png')]),
      shot('edited', [ada, plate('edited-shot.png')]),
      shot('correct', [ada, mina, bike, plate('new-street.png')], { endFramePrompt: 'Mina is beside the dropped bikes.', framePrompt: 'Ada looks at the bike.', clipReferenceIds: [bike] }),
    ],
  } }));
  const base = `/api/music-video/${project.id}/cast-and-sets`;
  const read = async () => (await request(app).get(base)).body.catalogCheckin;
  const initial = await read();
  expect(initial.problems).toEqual([]);
  expect(initial.shotReferenceProblems.map(({ sceneId, code }) => [sceneId, code])).toEqual([
    ['wrong', 'missing-character'], ['wrong', 'extra-character'], ['place', 'missing-place'], ['end', 'missing-character'], ['prop', 'missing-prop'],
    ['reverse-prop', 'missing-prop'], ['old', 'different-plate'], ['edited', 'shot-derived-plate'],
  ]);
  expect(initial.shotReferenceProblems.find(row => row.sceneId === 'end').message).toContain('end frame');
  expect(initial.shotReferenceProblems.find(row => row.sceneId === 'old').message).toContain('Newest plate: new-street.png');
  expect(initial.shotReferenceProblems.every(row => row.id && row.fix && !row.patch)).toBe(true);
  const repair = problemId => request(app).post(`${base}/catalog/repair-shot-reference`).send({ problemId });
  const before = await projects.getStoredProject(project.id);
  const end = initial.shotReferenceProblems.find(row => row.sceneId === 'end');
  const saved = await repair(end.id);
  expect(saved.status).toBe(200);
  expect(saved.body).toMatchObject({ sceneId: 'end', patch: { frameReferenceIds: [ada, musicVideoCatalogReferenceId('mina', 'mina.png')] } });
  const after = await projects.getStoredProject(project.id);
  expect(after.scenes).toEqual(before.scenes.map(scene => scene.sceneId === 'end' ? { ...scene, ...saved.body.patch } : scene));
  expect((await repair(end.id)).status).toBe(409);
  const edited = (await read()).shotReferenceProblems.find(row => row.sceneId === 'edited');
  expect((await repair(edited.id)).body.patch).toEqual({ frameReferenceIds: [ada, plate('new-street.png')] });
  const missingCast = (await read()).shotReferenceProblems.find(row => row.sceneId === 'wrong' && row.code === 'missing-character');
  expect((await repair(missingCast.omit.id)).body.patch).toEqual({ omittedCatalogSubjectIds: ['ada'] });
  const restoreCast = (await read()).shotReferenceProblems.find(row => row.sceneId === 'wrong' && row.code === 'omitted-subject');
  expect((await repair(restoreCast.id)).body.patch).toEqual({ omittedCatalogSubjectIds: [] });
  const wrong = (await read()).shotReferenceProblems.find(row => row.sceneId === 'wrong');
  expect((await repair(wrong.id)).body.patch).toEqual({ frameReferenceIds: [ada] });
  const reverseProp = (await read()).shotReferenceProblems.find(row => row.sceneId === 'reverse-prop');
  expect((await repair(reverseProp.id)).body.patch).toEqual({ clipReferenceIds: [bike] });
  expect((await read()).shotReferenceProblems.map(row => row.sceneId)).toEqual(['place', 'prop', 'old']);
  const warnings = (await read()).shotReferenceProblems;
  const prop = warnings.find(row => row.sceneId === 'prop');
  const { basis, shotReferenceSubjects } = await read();
  expect(shotReferenceSubjects.prop).toMatchObject({
    frameMode: 'Picked', clipMode: 'Picked', subjects: expect.arrayContaining([
      expect.objectContaining({ name: 'Ada', source: 'Shot-sheet cast', frame: ['Ada'] }),
      expect.objectContaining({ name: 'Curb continuity', kind: 'place', source: 'Attached image without a catalog link' }),
      expect.objectContaining({ name: 'Bike', source: 'Named in shot text', frame: [], clip: ['Bike'] }),
    ]),
  });
  const beforeDismiss = await projects.getStoredProject(project.id);
  const dismissed = await repair(prop.review.id);
  expect(dismissed.status).toBe(200);
  expect(Object.keys(dismissed.body.patch)).toEqual(['dismissedReferenceAdvisories']);
  const afterDismiss = await projects.getStoredProject(project.id);
  expect(afterDismiss.scenes).toEqual(beforeDismiss.scenes.map(scene => scene.sceneId === 'prop' ? { ...scene, ...dismissed.body.patch } : scene));
  const dismissedReport = await read();
  expect(dismissedReport.basis).toBe(basis);
  expect(dismissedReport.shotReferenceSubjects).toEqual(shotReferenceSubjects);
  expect(dismissedReport.shotReferenceProblems.find(row => row.sceneId === 'prop')).toBeUndefined();
  expect(await repair(prop.id)).toMatchObject({ status: 409 });
  expect(await repair(prop.review.id)).toMatchObject({ status: 409 });
  const showAgain = dismissedReport.dismissedShotReferenceProblems.find(row => row.sceneId === 'prop');
  expect((await repair(showAgain.review.id)).body.patch).toEqual({ dismissedReferenceAdvisories: [] });
  expect((await read()).shotReferenceProblems.find(row => row.sceneId === 'prop')).toMatchObject({ review: { id: prop.review.id } });
  expect((await repair(prop.review.id)).status).toBe(200);
  const shotUrl = `/api/music-video/${project.id}/scenes/prop`;
  expect((await request(app).patch(shotUrl).send({ referenceImageId: 'selected-start.png' })).status).toBe(200);
  const freshWarning = (await read()).shotReferenceProblems.find(row => row.sceneId === 'prop');
  expect(freshWarning.review.id).not.toBe(prop.review.id);
  expect((await repair(showAgain.review.id)).status).toBe(409);
  expect(prop.omit).toMatchObject({ label: 'Remove Bike from shot' });
  expect(prop.omit.patch).toBeUndefined();
  expect((await repair(prop.omit.id)).body).toMatchObject({ sceneId: 'prop', patch: { omittedCatalogSubjectIds: ['bike'] } });
  expect((await repair(prop.omit.id)).status).toBe(409);
  const propAfter = (await projects.getProject(project.id)).scenes.find(scene => scene.sceneId === 'prop');
  expect(propAfter.framePrompt).toBe('Ada steps around the dropped bikes.');
  expect(propAfter.clipReferenceIds).toEqual([bike]);
  expect(musicVideoClipConditioningReferences(await projects.getProject(project.id), propAfter).map(ref => ref.id)).not.toContain(bike);
  const restore = (await read()).shotReferenceProblems.find(row => row.sceneId === 'prop');
  expect(restore).toMatchObject({ code: 'omitted-subject', fix: 'Restore Bike' });
  expect((await repair(restore.id)).body.patch).toEqual({ omittedCatalogSubjectIds: [] });
  expect((await read()).shotReferenceProblems.find(row => row.sceneId === 'prop').code).toBe('missing-prop');
  const place = (await read()).shotReferenceProblems.find(row => row.sceneId === 'place');
  expect((await repair(place.omit.id)).body.patch).toEqual({ omittedCatalogSubjectIds: ['street'] });
  expect((await read()).shotReferenceProblems.find(row => row.sceneId === 'place').code).toBe('omitted-subject');

  expect(runPrompt).not.toHaveBeenCalled();
  expect(enqueue).not.toHaveBeenCalled();
});

it('blocks catalog approval until every subject is linked and refuses conversion while old jobs are active', async () => {
  const project = await seed();
  await projects.mutateProjectRecord(project.id, current => ({ project: { ...current, castAndSets: { status: 'directing', processId: service.__castAndSetsProcessId(), images: {} } } }));
  expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/catalog`).send({})).status).toBe(409);
  await projects.mutateProjectRecord(project.id, current => ({ project: { ...current, castAndSets: { status: 'imaging', images: { character: { status: 'queued' } } } } }));
  const busy = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/catalog`).send({});
  expect(busy.status).toBe(409);
  await projects.mutateProjectRecord(project.id, current => ({ project: { ...current, castAndSets: { status: 'directing', processId: 'previous-process', images: {} } } }));
  expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/catalog`).send({})).status).toBe(200);
  const read = await request(app).get(`/api/music-video/${project.id}/cast-and-sets`);
  expect(read.body.catalogCheckin.problems[0].code).toBe('CATALOG_LINK_REQUIRED');
  expect(read.body.catalogCheckin.items[0].subjectId).toBe('s-band');
  expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({})).status).toBe(409);
  expect(runPrompt).not.toHaveBeenCalled();
  expect(enqueue).not.toHaveBeenCalled();
});
