import { describe, it, expect, vi, beforeEach, onTestFinished } from 'vitest';
import {
  ROOT,
  projects,
  service,
  musicVideoEvents,
  app,
  DIRECTION,
  jobs,
  enqueue,
  runPrompt,
  keyOf,
  current,
  until,
  onDisk,
  runTo,
  seed,
  testDeps,
} from './castAndSetsService.testFixtures.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from '../../../lib/testHelper.js';

describe('Cast & Sets procedural check-in', () => {
  const PROCEDURAL = {
    logline: 'A paper boat crosses a neon city.',
    interpretation: 'The song reads as a small thing carried by a big current.',
    protagonist: {
      name: 'Boat', description: 'a folded paper boat', construction: 'three triangles hinged at the keel', shapeLanguage: 'sharp, folded',
      materials: 'flat fills with a soft glow', palette: '#f5f0e6, #ff5a1f', expressions: ['proud: bow lifts'], movement: 'bobs on every beat',
    },
    world: { layout: 'a river through stacked streets', depth: 'three parallax planes', camera: 'slow dolly with a beat-synced push', transitions: 'wipe through reflections' },
    looks: [],
    sets: [
      { id: 'river', name: 'River', description: 'a neon river', lighting: 'magenta', imageRole: 'background', sections: [0] },
      { id: 'bridge', name: 'Bridge', description: 'an iron span', lighting: 'cyan', imageRole: 'decoration', sections: [1] },
      { id: 'quay', name: 'Quay', description: 'wet stone', lighting: 'amber', imageRole: 'texture', sections: [2] },
    ],
    songMap: [{ section: 0, setId: 'river' }, { section: 1, setId: 'bridge' }, { section: 2, setId: 'quay' }],
    overlayConcept: { summary: 'A tide clock.', elements: [] },
    moodRefs: [],
    questions: [],
  };
  const seedProcedural = (tools) => seed({
    productionPolicy: { strategy: 'code-first', maxGeneratedVideoPercent: 0 },
    automation: { tools, checkins: { castAndSets: 'review' } },
  });

  beforeEach(() => {
    runPrompt.mockResolvedValue({ text: JSON.stringify(PROCEDURAL) });
  });

  it('directs an image+code project with role-planned plates and no photographic batch, then carries the rules into the planner context', async () => {
    const project = await seedProcedural(['image:codex', 'code:render']);
    await service.startCastAndSets(project.id);
    await runTo(project.id, 'review');

    const prompt = runPrompt.mock.calls[0][0].prompt;
    expect(prompt).toContain('PROCEDURAL music video');
    // Only role-prompted set plates: no character, looks, expression or test photography.
    expect(jobs.map(keyOf).sort()).toEqual(['set:bridge', 'set:quay', 'set:river']);
    const byKey = Object.fromEntries(jobs.map((j) => [keyOf(j), j.params.prompt]));
    expect(byKey['set:river']).toMatch(/background plate/);
    expect(byKey['set:bridge']).toMatch(/isolated decorative element/);
    expect(byKey['set:quay']).toMatch(/Seamless tileable/);
    expect(Object.values(byKey).join(' ')).not.toMatch(/photoreal|person|FRONT/i);

    const reviewing = await current(project.id);
    expect(reviewing.castAndSets.direction).toMatchObject({ medium: 'procedural', world: { camera: 'slow dolly with a beat-synced push' } });
    const artifact = reviewing.devArtifacts.find((a) => a.id === reviewing.castAndSets.artifactId);
    const html = readFileSync(join(ROOT(), artifact.file), 'utf8');
    expect(html).toContain('three triangles hinged at the keel');
    expect(html).toContain('Role: decoration');
    expect(html).not.toContain('Character reference sheet');

    await service.approveCastAndSets(project.id);
    const done = await current(project.id);
    // Only the background plate conditions frame generation; texture and decoration stay loose references.
    expect(done.visualSpec.references.filter((r) => r.id.startsWith('mvr-cs-')).map((r) => [r.id, r.condition]).sort()).toEqual([
      ['mvr-cs-set-bridge', false], ['mvr-cs-set-quay', false], ['mvr-cs-set-river', true],
    ]);
    expect(done.concept.subjects.find((s) => s.id === 'cs-protagonist').description).toContain('three triangles hinged at the keel');

    // The approved motion, camera and construction reach the planner request.
    const { buildScenePlanPrompt } = await import('../planner.js');
    const planPrompt = buildScenePlanPrompt(done, [{ startSec: 0, endSec: 8, sectionIndex: 0, shotIndex: 0, shotCount: 1, sectionLabel: 'Intro', lyricText: '', delivery: [] }]);
    expect(planPrompt).toContain('slow dolly with a beat-synced push');
    expect(planPrompt).toContain('bobs on every beat');
    expect(planPrompt).toContain('image role: decoration');
  });

  it('directs a code-only project without any image backend and still waits for the director', async () => {
    const resolveRoute = vi.fn(async () => null);
    service.__setCastAndSetsDepsForTests({
      resolveReviewer: async () => ({ provider: { id: 'vision-example', type: 'api' }, model: 'vision-example', costUsd: 0 }),
  reviewImage: async ({ beforeExecute }) => { await beforeExecute(); return { verdict: 'pass', discrepancy: '', providerId: 'vision-example', model: 'vision-example' }; },
  resolveProvider: async () => ({ provider: { id: 'example-provider', enabled: true }, selectedModel: 'example-model' }),
      runPrompt, getSettings: async () => ({}), enqueue, resolveRoute,
      loadBoard: async () => null, loadTrack: async () => null,
    });
    const project = await seed({ visualSpec: null, productionPolicy: { strategy: 'code-first', maxGeneratedVideoPercent: 0 }, automation: { tools: ['code:render'], checkins: { castAndSets: 'review' } } });
    await service.startCastAndSets(project.id);
    await until(async () => (await current(project.id)).castAndSets?.status === 'review', 'the code-only check-in');
    const stage = (await current(project.id)).castAndSets;
    expect(jobs).toEqual([]);
    expect(resolveRoute).not.toHaveBeenCalled();
    expect(stage.plan).toEqual({});
    expect(stage.direction.protagonist.construction).toBe('three triangles hinged at the keel');
    const html = readFileSync(join(ROOT(), (await current(project.id)).devArtifacts[0].file), 'utf8');
    expect(html).toContain('No raster image: drawn in code');
  });

  // The old approval save finishes after the edit has entered assembly.
  it('re-assembles an edit made right after approval without colliding with the approved sheet save', async () => {
    const project = await seedProcedural(['image:codex', 'code:render']);
    await service.startCastAndSets(project.id);
    await runTo(project.id, 'review');
    // Hold the approval's re-save until the edit's re-assembly is underway.
    let releaseApproved;
    const assembling = new Promise((resolve) => { releaseApproved = resolve; });
    const onStage = (event) => { if (event.projectId === project.id && event.stage?.status === 'assembling') releaseApproved(); };
    musicVideoEvents.on('cast-and-sets', onStage);
    const artifacts = await import('../devArtifactService.js');
    const save = artifacts.saveGeneratedDevArtifact;
    const spy = vi.spyOn(artifacts, 'saveGeneratedDevArtifact').mockImplementation(async (id, input) => {
      if (input.status === 'approved') await assembling;
      return save(id, input);
    });
    onTestFinished(() => { spy.mockRestore(); musicVideoEvents.off('cast-and-sets', onStage); });
    await service.approveCastAndSets(project.id);
    const edited = await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction`).send({ world: { camera: 'locked off' } });
    expect(edited.status).toBe(202);
    await service.__settleCastAndSetsForTests();
    const stage = (await current(project.id)).castAndSets;
    expect(stage.stopReason || null).toBeNull();
    expect(stage).toMatchObject({ status: 'review', artifactVersion: 2, direction: { world: { camera: 'locked off' } } });
    expect(spy.mock.calls.map(([, input]) => input.status ?? null)).toEqual(['approved', null]);
    expect((await Promise.allSettled(spy.mock.results.map((r) => r.value))).map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
  });

  it('keeps the medium of a saved direction when the project settings change before a revision', async () => {
    const project = await seedProcedural(['image:codex', 'code:render']);
    await service.startCastAndSets(project.id);
    await runTo(project.id, 'review');
    await projects.mutateProjectRecord(project.id, (p) => ({ project: { ...p, productionPolicy: { strategy: 'legacy', maxGeneratedVideoPercent: 100 }, automation: { ...p.automation, tools: ['image:codex'] } } }));
    await service.regenerateCastAndSets(project.id, { notes: [{ text: 'make the camera slower' }] });
    await until(async () => runPrompt.mock.calls.length === 2, 'the revision call');
    expect(runPrompt.mock.calls[1][0].prompt).toContain('PROCEDURAL music video');
    await runTo(project.id, 'review');
    expect((await current(project.id)).castAndSets.direction.medium).toBe('procedural');
  });

  it('previews the reusable definitions on the sheet, saves the director\'s direction edits through a revision, and persists them', async () => {
    const definitions = { characters: [{
      id: 'boat', name: 'Paper boat', renderer: 'svg', palette: [{ name: 'cream', hex: '#f5f0e6' }],
      parts: [{ id: 'hull', shape: 'rect', x: 40, y: 100, width: 120, height: 40, fill: 'cream' }],
      expressions: [{ name: 'proud', overrides: { hull: { rotate: -4 } } }],
    }] };
    runPrompt.mockResolvedValue({ text: JSON.stringify({ ...PROCEDURAL, definitions }) });
    const project = await seedProcedural(['image:codex', 'code:render']);
    await service.startCastAndSets(project.id);
    await runTo(project.id, 'review');
    const reviewing = await current(project.id);
    const sheet = () => readFileSync(join(ROOT(), (reviewing.devArtifacts.find((a) => a.id === reviewing.castAndSets.artifactId)).file), 'utf8');
    expect(reviewing.castAndSets.direction.definitions.characters[0]).toMatchObject({ id: 'boat', parts: [{ id: 'hull', shape: 'rect' }] });
    expect(sheet()).toContain('Reusable code definitions');
    const landed = jobs.length;

    // Edit palette, camera and a plate's role. No direction (text) call; only the plate whose prompt changed re-renders.
    const edit = await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction`).send({
      protagonist: { palette: '#112233, #ddeeff', expressions: ['calm: bow level'] },
      world: { camera: 'locked off, no push' },
      sets: [{ id: 'river', imageRole: 'texture' }],
    });
    expect(edit.status).toBe(202);
    expect(edit.body.stage.revision).toBe(2);
    await until(async () => jobs.length > landed, 'the re-rendered plate');
    await runTo(project.id, 'review');
    expect(runPrompt).toHaveBeenCalledTimes(1);
    expect(jobs.slice(landed).map(keyOf)).toEqual(['set:river']);

    // The edit survives a reload and reaches the planner request and the sheet.
    const after = await current(project.id);
    expect(after.castAndSets.direction).toMatchObject({
      protagonist: { palette: '#112233, #ddeeff', expressions: ['calm: bow level'], construction: 'three triangles hinged at the keel' },
      world: { camera: 'locked off, no push', layout: 'a river through stacked streets' },
      definitions,
    });
    expect(after.castAndSets.direction.sets.find((x) => x.id === 'river').imageRole).toBe('texture');
    expect(after.castAndSets.notesApplied[0].text).toMatch(/^Edited by the director: palette, expressions, world camera, River image role/);
    const { buildScenePlanPrompt } = await import('../planner.js');
    const planPrompt = buildScenePlanPrompt(after, [{ startSec: 0, endSec: 8, sectionIndex: 0, shotIndex: 0, shotCount: 1, sectionLabel: 'Intro', lyricText: '', delivery: [] }]);
    expect(planPrompt).toContain('locked off, no push');
    expect(planPrompt).toContain('#112233, #ddeeff');

    // Nothing changed / unknown set / not in review are refused, leaving the direction as saved.
    const same = await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction`).send({ world: { camera: 'locked off, no push' } });
    expect(same.status).toBe(422);
    const unknown = await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction`).send({ sets: [{ id: 'nowhere', imageRole: 'cutout' }] });
    expect(unknown.status).toBe(422);
    const invalid = await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction`).send({ sets: [{ id: 'river', imageRole: 'wallpaper' }] });
    expect(invalid.status).toBe(400);
    expect(sheet()).toContain('Reusable code definitions');
    // An approved sheet re-opens for the edit and comes back for review. The
    // first edit's background pass must be done before approving, or its tail can interleave with the approval.
    await service.__settleCastAndSetsForTests();
    await service.approveCastAndSets(project.id);
    const approved = await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction`).send({ world: { camera: 'x' } });
    expect(approved.status).toBe(202);
    await runTo(project.id, 'review');
    expect((await current(project.id)).castAndSets.direction.world.camera).toBe('x');
  });
});

it('holds approval for a changed greybox camera and releases it when the change is undone', async () => {
  const project = await seed();
  await projects.mutateProjectRecord(project.id, (p) => ({ project: { ...p, castAndSets: {
    status: 'review', revision: 1, direction: DIRECTION, plan: {}, images: {},
  } } }));
  const mixed = await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction`).send({
    sets: [{ id: 'lab', setReference: { subjectId: 'place-example', greyboxShotId: 'wide' } }],
    props: [{ name: 'Notebook', description: 'A pocket notebook' }],
  });
  expect(mixed.status).toBe(400);
  expect(mixed.body.context.details).toContainEqual({ path: '', message: 'Save greybox selections separately from direction edits.' });
  const beforeJobs = jobs.length;
  const result = await service.editCastAndSetsDirection(project.id, { sets: [{ id: 'lab', setReference: { subjectId: 'place-example', greyboxShotId: 'wide' } }] });
  await service.__settleCastAndSetsForTests();
  expect(result.stage.greyboxPending).toBe(true);
  expect(jobs.length).toBe(beforeJobs);
  await expect(service.approveCastAndSets(project.id)).rejects.toMatchObject({ code: 'CAST_SETS_GREYBOX_PENDING' });
  const other = await service.editCastAndSetsDirection(project.id, { sets: [{ id: 'harbor', setReference: { subjectId: 'place-other' } }] });
  expect(other.stage.greyboxPending).toBe(true);
  const undone = await service.editCastAndSetsDirection(project.id, { sets: [{ id: 'lab', setReference: null }] });
  expect(undone.stage.greyboxPending).toBe(false);
  await expect(service.approveCastAndSets(project.id)).resolves.toMatchObject({ stage: { status: 'approved' } });
});

it('allows an environment without a camera and repairs an older false pending flag at approval', async () => {
  const project = await seed();
  await projects.mutateProjectRecord(project.id, (p) => ({ project: { ...p, castAndSets: {
    status: 'review', revision: 1, direction: DIRECTION, plan: {}, images: {},
  } } }));
  const partial = await service.editCastAndSetsDirection(project.id, { sets: [{ id: 'lab', setReference: { subjectId: 'place-example' } }] });
  expect(partial.stage.greyboxPending).toBe(false);
  await projects.mutateProjectRecord(project.id, (p) => {
    const { greyboxPendingSetIds: _ids, ...legacy } = p.castAndSets;
    return { project: { ...p, castAndSets: { ...legacy, greyboxPending: true } } };
  });
  await expect(service.approveCastAndSets(project.id)).resolves.toMatchObject({ stage: { status: 'approved', greyboxPending: false } });
});

it('reconciles legacy pending flags in mixed environments against the capture used by the plate', async () => {
  const project = await seed({ concept: { subjects: [{ id: 'place-example', kind: 'place', name: 'Example place', ingredientId: 'cat-place' }] } });
  const setReference = { subjectId: 'place-example', greyboxShotId: 'wide' };
  onDisk('previous-capture.png', 'new-capture.png');
  let capture = 'new-capture.png';
  const catalog = {
    getIngredient: async () => ({ type: 'place', payload: { greybox: { shots: [{ id: 'wide', label: 'Wide' }] } } }),
    listMediaForIngredient: async () => capture ? [{ kind: 'reference', role: 'greybox-shot:wide', mediaKey: capture }] : [],
  };
  service.__setCastAndSetsDepsForTests(testDeps({ catalog }));
  await projects.mutateProjectRecord(project.id, (p) => ({ project: { ...p, castAndSets: {
    status: 'review', revision: 1, greyboxPending: true,
    direction: { ...DIRECTION, sets: DIRECTION.sets.map((set) => set.id === 'lab' ? { ...set, setReference } : set.id === 'harbor' ? { ...set, setReference: { subjectId: 'place-other' } } : set) },
    plan: { 'set:lab': { key: 'set:lab', prompt: 'Empty lamp room', setReference, refImages: ['previous-capture.png'] } },
    images: { 'set:lab': { status: 'done', imageId: 'previous-capture.png', submittedRevision: 1,
      inspection: { verdict: 'pass', inputs: { key: 'set:lab', imageId: 'previous-capture.png', imageRevision: 1, jobId: null,
        planPrompt: 'Empty lamp room', submittedPrompt: null } } } },
  } } }));
  await expect(service.approveCastAndSets(project.id)).rejects.toMatchObject({ code: 'CAST_SETS_GREYBOX_PENDING' });
  capture = null;
  await expect(service.approveCastAndSets(project.id)).rejects.toMatchObject({ code: 'CAST_SETS_GREYBOX_PENDING', message: expect.stringContaining('could not be checked') });
  const edited = await service.editCastAndSetsDirection(project.id, { sets: [{ id: 'harbor', setReference: { subjectId: 'place-other-again' } }] });
  expect(edited.stage.greyboxPendingSetIds).toEqual([]);
  expect(edited.stage.greyboxLegacyPendingSetIds).toEqual(['lab']);
  capture = 'previous-capture.png';
  await expect(service.approveCastAndSets(project.id)).resolves.toMatchObject({ stage: { status: 'approved', greyboxPending: false } });
});

it('does not mark another set with an unchanged rendered camera pending', async () => {
  const project = await seed();
  const setReference = { subjectId: 'place-example', greyboxShotId: 'wide' };
  await projects.mutateProjectRecord(project.id, (p) => ({ project: { ...p, castAndSets: {
    status: 'review', revision: 1,
    direction: { ...DIRECTION, sets: DIRECTION.sets.map((set) => set.id === 'lab' ? { ...set, setReference } : set) },
    plan: { 'set:lab': { key: 'set:lab', prompt: 'Empty lamp room', setReference, refImages: ['capture.png'] } },
    images: { 'set:lab': { status: 'done', imageId: 'capture.png', submittedRevision: 1,
      inspection: { verdict: 'pass', inputs: { key: 'set:lab', imageId: 'capture.png', imageRevision: 1, jobId: null,
        planPrompt: 'Empty lamp room', submittedPrompt: null } } } },
  } } }));
  const partial = await service.editCastAndSetsDirection(project.id, { sets: [{ id: 'harbor', setReference: { subjectId: 'place-other' } }] });
  expect(partial.stage.greyboxPending).toBe(false);
  const selected = await service.editCastAndSetsDirection(project.id, { sets: [{ id: 'harbor', setReference: { subjectId: 'place-other', greyboxShotId: 'wide' } }] });
  expect(selected.stage.greyboxPendingSetIds).toEqual(['harbor']);
  const cleared = await service.editCastAndSetsDirection(project.id, { sets: [{ id: 'harbor', setReference: null }] });
  expect(cleared.stage.greyboxPending).toBe(false);
  await expect(service.approveCastAndSets(project.id)).resolves.toMatchObject({ stage: { status: 'approved' } });
});

it('requires regeneration when removing or reselecting a rendered camera whose capture may have changed', async () => {
  const project = await seed();
  const setReference = { subjectId: 'place-example', greyboxShotId: 'wide' };
  await projects.mutateProjectRecord(project.id, (p) => ({ project: { ...p, castAndSets: {
    status: 'review', revision: 1,
    direction: { ...DIRECTION, sets: DIRECTION.sets.map((set) => set.id === 'lab' ? { ...set, setReference } : set) },
    plan: { 'set:lab': { key: 'set:lab', prompt: 'Empty lamp room', setReference, refImages: ['previous-capture.png'] } },
    images: { 'set:lab': { status: 'done', imageId: 'previous-capture.png', submittedRevision: 1,
      inspection: { verdict: 'pass', inputs: { key: 'set:lab', imageId: 'previous-capture.png', imageRevision: 1, jobId: null,
        planPrompt: 'Empty lamp room', submittedPrompt: null } } } },
  } } }));
  const removed = await service.editCastAndSetsDirection(project.id, { sets: [{ id: 'lab', setReference: null }] });
  expect(removed.stage.greyboxPending).toBe(true);
  await expect(service.approveCastAndSets(project.id)).rejects.toMatchObject({ code: 'CAST_SETS_GREYBOX_PENDING' });
  const restored = await service.editCastAndSetsDirection(project.id, { sets: [{ id: 'lab', setReference }] });
  expect(restored.stage.greyboxPending).toBe(true);
  await expect(service.approveCastAndSets(project.id)).rejects.toMatchObject({ code: 'CAST_SETS_GREYBOX_PENDING' });
});
