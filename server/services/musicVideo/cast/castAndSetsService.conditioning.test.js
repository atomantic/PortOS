import { it, expect, vi } from 'vitest';
import {
  ROOT,
  projects,
  service,
  production,
  app,
  IMAGES,
  DIRECTION,
  jobs,
  runPrompt,
  board,
  keyOf,
  current,
  until,
  onDisk,
  runTo,
  seed,
  testDeps,
} from './castAndSetsService.testFixtures.js';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { request } from '../../../lib/testHelper.js';

it('bounds submitted diagnostics and records only references served from approved image roots', async () => {
  const { PATHS } = await import('../../../lib/paths.js');
  const imageParamsOverrides = {
    prompt: 'x'.repeat(20_010),
    referenceImagePaths: [join(ROOT(), 'private', 'unserved.png'), join(PATHS.imageRefs, 'uploaded.png'),
      ...Array.from({ length: 17 }, (_, i) => join(IMAGES(), `example-${i}.png`))],
  };
  service.__setCastAndSetsDepsForTests(testDeps({
    imageParams: async (_settings, route, common) => ({ mode: route.mode, ...common,
      ...(common.musicVideo.castAndSets.key === 'character' ? imageParamsOverrides : {}) }),
  }));
  const project = await seed({ visualSpec: null });
  await service.startCastAndSets(project.id);
  await runTo(project.id, 'review');
  const saved = (await current(project.id)).castAndSets.images.character;
  expect(saved.submittedPrompt).toHaveLength(20_000);
  expect(saved.submittedPromptTruncated).toBe(true);
  expect(saved.submittedReferences).toHaveLength(16);
  expect(saved.submittedReferences[0]).toEqual({ kind: 'image-ref', filename: 'uploaded.png' });
  expect(saved.submittedReferencesTruncated).toBe(true);
  expect(JSON.stringify(saved)).not.toContain(ROOT());
  expect(JSON.stringify(saved)).not.toContain('unserved.png');
});

it('makes the shipped angle guide viewable as soon as the face plan is published', async () => {
  rmSync(join(ROOT(), 'templates', 'music-video-face-angles.png'), { force: true });
  const project = await seed();
  await service.startCastAndSets(project.id);
  await until(async () => (await current(project.id)).castAndSets?.plan?.expressions, 'planned face sheet');
  expect(jobs.some((j) => keyOf(j) === 'expressions')).toBe(false);
  expect(readFileSync(join(ROOT(), 'templates', 'music-video-face-angles.png')).subarray(1, 4).toString()).toBe('PNG');
});

it('conditions the character, expressions and looks sheets on the director\'s own character references only', async () => {
  onDisk('upload-face.png', 'rendered-face.png', 'board-face.png', 'pinterest-0123456789abcdef.jpg', 'old-sheet.png', 'spare-face.png');
  const project = await seed({ visualSpec: { moodBoardId: 'mb-1', references: [
    { id: 'own-upload', imageId: 'upload-face.png', role: 'character', condition: true },
    { id: 'own-render', imageId: 'rendered-face.png', role: 'character', condition: true },
    { id: 'mvr-board-1', imageId: 'board-face.png', role: 'character', condition: true },
    { id: 'pinned', imageId: 'pinterest-0123456789abcdef.jpg', role: 'character', condition: true },
    { id: 'mvr-cs-character', imageId: 'old-sheet.png', role: 'character', condition: true },
    { id: 'unflagged', imageId: 'spare-face.png', role: 'character', condition: false },
  ] } });
  await service.startCastAndSets(project.id);
  await runTo(project.id, 'review');
  const refs = (key) => jobs.findLast((j) => keyOf(j) === key).params.referenceImagePaths?.map((p) => p.split(/[\\/]/).pop());
  const character = jobs.find((j) => keyOf(j) === 'character');
  expect(refs('character')).toEqual(['upload-face.png', 'rendered-face.png']);
  expect(character.params.prompt).toContain('SAME person as the identity reference images');
  expect(refs('expressions')).toEqual(['music-video-face-angles.png', `${character.id}.png`, 'upload-face.png', 'rendered-face.png']);
  const face = jobs.findLast((j) => keyOf(j) === 'expressions');
  const submitted = (await current(project.id)).castAndSets.images.expressions;
  expect(submitted.submittedReferences[0]).toEqual({ kind: 'template', filename: 'music-video-face-angles.png' });
  expect(readFileSync(face.params.referenceImagePaths[0]).subarray(1, 4).toString()).toBe('PNG');
  expect(refs('looks')).toEqual([`${character.id}.png`, 'upload-face.png', 'rendered-face.png']);
  expect(refs('set:lab')).toBeUndefined();
});

it('keeps catalog-linked cast and places as fixed casting, conditioned on their images', async () => {
  onDisk('keeper.png', 'mate.png', 'harbor.png', 'cliff.png');
  runPrompt.mockResolvedValue({ text: JSON.stringify({ ...DIRECTION, cast: [{ id: 'mate', name: 'Mate', role: 'deckhand', description: 'young', face: 'freckles', hair: 'red', wardrobe: 'peacoat' }] }) });
  const project = await seed({
    concept: { prompt: 'a vigil', subjects: [
      { id: 'mvc-1', kind: 'character', name: 'Keeper', role: 'protagonist', description: 'grey braid', ingredientId: 'cat-chr-1' },
      { id: 'mvc-2', kind: 'character', name: 'Mate', role: 'supporting', ingredientId: 'cat-chr-2' },
      { id: 'mvc-3', kind: 'place', name: 'Harbor', description: 'stone quay', ingredientId: 'cat-plc-1' },
      { id: 'mvc-4', kind: 'place', name: 'Cliff' },
    ] },
    visualSpec: { references: [
      { id: 'mvr-pull-1', imageId: 'keeper.png', role: 'character', label: 'Keeper', condition: false },
      { id: 'mvr-pull-2', imageId: 'mate.png', role: 'character', label: 'Mate', condition: false },
      { id: 'mvr-pull-3', imageId: 'harbor.png', role: 'set', label: 'Harbor', condition: false },
      { id: 'mvr-pull-4', imageId: 'cliff.png', role: 'set', label: 'Cliff', condition: false },
    ] },
  });
  await service.startCastAndSets(project.id);
  await runTo(project.id, 'review');
  const prompt = runPrompt.mock.calls[0][0].prompt;
  expect(prompt).toContain('FIXED CASTING');
  expect(prompt).toContain('- character (protagonist): Keeper — grey braid');
  expect(prompt).toContain('- place: Harbor — stone quay');
  expect(prompt).not.toContain('- place: Cliff');
  const job = (key) => jobs.findLast((j) => keyOf(j) === key);
  const refs = (key) => job(key).params.referenceImagePaths?.map((p) => p.split(/[\\/]/).pop());
  expect(refs('character')).toEqual(['keeper.png']);
  expect(refs('cast:mate')).toEqual(['mate.png']);
  expect(refs('face:mate')).toEqual(['music-video-face-angles.png', `${job('cast:mate').id}.png`]);
  expect(job('cast:mate').params.prompt).toContain('SAME person as the reference image');
  expect(refs('set:harbor')).toEqual(['harbor.png']);
  expect(job('set:harbor').params.prompt).toContain('The same location as the reference image');
  // An unlinked place is designed fresh.
  expect(refs('set:roof')).toBeUndefined();
});

// #14069: five catalog-linked supporting characters alongside invented ones.
const FIXED_SUPPORTING = ['Anika', 'Boris', 'Cyrus', 'Delia', 'Elio'];
const fixedCastProject = (extra = {}) => {
  // Casting images the plan conditions each linked character's sheet on.
  onDisk('keeper.png', ...FIXED_SUPPORTING.map((name) => `${name.toLowerCase()}.png`));
  const records = { 'cat-lead': { id: 'cat-lead', type: 'character', name: 'Keeper', payload: {} } };
  const media = { 'cat-lead': [{ mediaKey: 'keeper.png', kind: 'portrait' }] };
  FIXED_SUPPORTING.forEach((name, i) => {
    records[`cat-${i}`] = { id: `cat-${i}`, type: 'character', name, payload: {} };
    media[`cat-${i}`] = [{ mediaKey: `${name.toLowerCase()}.png`, kind: 'portrait' }];
  });
  service.__setCastAndSetsDepsForTests(testDeps({ catalog: {
    getIngredient: async (id) => records[id] || null,
    listMediaForIngredient: async (id) => media[id] || [],
  } }));
  return seedFixedCast(extra);
};
const seedFixedCast = (extra = {}) => seed({
  concept: { prompt: 'a vigil', subjects: [
    { id: 'mvc-lead', kind: 'character', name: 'Keeper', role: 'protagonist', ingredientId: 'cat-lead' },
    ...FIXED_SUPPORTING.map((name, i) => ({ id: `mvc-${i}`, kind: 'character', name, role: i === 4 ? 'band' : 'supporting', description: `${name} from the catalog`, ingredientId: `cat-${i}` })),
    { id: 's-note', kind: 'object', name: 'Brass lantern' },
  ] },
  visualSpec: { references: [
    { id: 'mvr-pull-lead', imageId: 'keeper.png', role: 'character', label: 'Keeper', condition: false },
    ...FIXED_SUPPORTING.map((name) => ({ id: `mvr-pull-${name}`, imageId: `${name.toLowerCase()}.png`, role: 'character', label: name, condition: false })),
  ] },
  ...extra,
});
// The answer casts four of them and five invented people, and leaves Elio out.
const fixedCastAnswer = () => JSON.stringify({ ...DIRECTION, cast: [
  ...FIXED_SUPPORTING.slice(0, 4).map((name) => ({ name, role: '', description: `${name}, as written`, face: 'calm' })),
  ...['Gusta', 'Halden', 'Ivory', 'Jolie', 'Kitto'].map((name) => ({ name, role: '', description: 'invented', face: 'plain' })),
] });

// Uniquely catches pre-selection or queue preparation cutting a capable renderer back to four.
it.each([
  { mode: 'codex', model: null, capacity: 5, localModel: null },
  { mode: 'local', model: 'example-flux2', capacity: 4, localModel: { id: 'example-flux2', runner: 'flux2' } },
  { mode: 'local', model: 'example-qwen', capacity: 10, localModel: { id: 'example-qwen', pipelineClass: 'QwenImage21Pipeline' } },
])('saves every conditioning candidate and sends the $mode/$model allowance to a sheet (#14630)', async ({ mode, model, capacity, localModel }) => {
  const guides = Array.from({ length: 12 }, (_, i) => `guide-${i}.png`);
  onDisk(...guides);
  const preparation = await import('../../imageGen/prepareParams.js');
  const local = vi.spyOn(preparation, 'resolveLocalImageModel').mockReturnValue({ pythonPath: 'python3', selectedModel: localModel });
  try {
    service.__setCastAndSetsDepsForTests(testDeps({
      getSettings: async () => ({ imageGen: { codex: { enabled: true } } }),
      resolveRoute: async () => ({ mode, model }),
      imageParams: service.imageJobParams,
      catalog: {
        getIngredient: async () => ({ id: 'cat-lead', type: 'character', payload: {} }),
        listMediaForIngredient: async () => guides.map((mediaKey) => ({ mediaKey, kind: 'reference' })),
      },
    }));
    const project = await seed({ concept: { prompt: 'a vigil', subjects: [{ id: 'lead', kind: 'character', name: 'Keeper', role: 'protagonist', ingredientId: 'cat-lead' }] } });
    const references = guides.map((imageId, i) => ({ id: `identity-${i}`, imageId, role: 'character', label: 'Keeper', condition: true }));
    const saved = await request(app).patch(`/api/music-video/${project.id}`).send({ visualSpec: { references } });
    expect(saved.status).toBe(200);
    expect(saved.body.visualSpec.references).toHaveLength(12);
    await service.startCastAndSets(project.id);
    await until(async () => jobs.some((job) => keyOf(job) === 'character'), 'the character sheet');
    const sheet = jobs.find((job) => keyOf(job) === 'character');
    expect(sheet.params.referenceImagePaths.map((path) => path.split(/[\\/]/).pop())).toEqual(guides.slice(0, capacity));
    expect(sheet.params.referenceImageStrengths).toEqual(Array(capacity).fill(1));
    // The job is queued before the service persists what it submitted, so wait for that state.
    await until(async () => (await current(project.id)).castAndSets?.images?.character?.submittedReferences, 'the persisted sheet references');
    const stage = (await current(project.id)).castAndSets;
    expect(stage.plan.character.refImages).toEqual(guides);
    expect(stage.images.character.submittedReferences.map((ref) => ref.filename)).toEqual(guides.slice(0, capacity));
  } finally {
    await service.__settleCastAndSetsForTests();
    local.mockRestore();
  }
});

it('refuses a check-in route that is off, absent or takes no reference images', async () => {
  const settings = { imageGen: { mode: 'codex', codex: { enabled: true }, grok: { enabled: false }, external: { sdapiUrl: 'http://192.0.2.10:7860' } } };
  const params = (route, common = {}) => service.imageJobParams(settings, { model: null, ...route }, { prompt: 'p', ...common });
  await expect(params({ mode: null })).rejects.toMatchObject({ status: 409, code: 'CAST_SETS_ROUTE_UNAVAILABLE', message: 'The null image backend is not available' });
  await expect(params({ mode: 'grok' })).rejects.toMatchObject({ status: 400, code: 'GROK_IMAGEGEN_DISABLED' });
  await expect(params({ mode: 'external' }, { referenceImagePaths: ['/tmp/guide.png'] }))
    .rejects.toMatchObject({ status: 400, code: 'EXTERNAL_IMAGE_INPUT_UNSUPPORTED' });
});

it.each([
  ['only its angle guide', 0],
  ['only its identity reference', 1],
])('stops when a last pending face sheet can send %s and resumes after repair', async (_description, selected) => {
  const project = await seed();
  expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({})).status).toBe(202);
  await runTo(project.id, 'review');
  const previousJobs = jobs.length;
  service.__setCastAndSetsDepsForTests(testDeps({
    imageParams: async (_settings, route, common) => ({
      mode: route.mode,
      ...common,
      ...(common.referenceImagePaths ? { referenceImagePaths: common.referenceImagePaths.slice(selected, selected + 1) } : {}),
    }),
  }));
  expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/regenerate`).send({ keys: ['expressions'] })).status).toBe(202);
  await service.__settleCastAndSetsForTests();
  const stage = (await request(app).get(`/api/music-video/${project.id}/cast-and-sets`)).body.stage;
  expect(stage.status).toBe('failed');
  expect(stage.images.expressions).toMatchObject({ status: 'failed', failures: 1,
    error: expect.stringMatching(/both the angle guide and the character reference/) });
  expect(stage.stopReason).toMatch(/both the angle guide and the character reference/);
  expect(Object.entries(stage.images).filter(([key]) => key !== 'expressions').every(([, image]) => image.status === 'done')).toBe(true);
  expect(jobs).toHaveLength(previousJobs);

  service.__setCastAndSetsDepsForTests(testDeps());
  expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/resume`).send({})).status).toBe(202);
  const held = (await current(project.id)).castAndSets;
  expect(jobs).toHaveLength(previousJobs);
  expect(held.feedbackRenderPlan.keys).toEqual(['expressions']);
  expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/feedback/render`).send({ revision: held.revision, count: 1 })).status).toBe(202);
  await runTo(project.id, 'review');
  expect(jobs.slice(previousJobs).map(keyOf)).toEqual(['expressions']);
  expect(jobs.at(-1).params.referenceImagePaths).toHaveLength(2);
});

it('keeps a catalog-conditioned sheet for every fixed supporting character through regeneration and approval, and every invented one under the one total (#14069)', async () => {
  runPrompt.mockResolvedValue({ text: fixedCastAnswer() });
  const project = await fixedCastProject();
  await service.startCastAndSets(project.id);
  await runTo(project.id, 'review');
  const prompt = runPrompt.mock.calls[0][0].prompt;
  for (const name of FIXED_SUPPORTING) expect(prompt).toContain(`- character: ${name} — ${name} from the catalog`);
  expect(prompt).toMatch(/- cast: the RECURRING supporting characters[^\n]*every character FIXED CASTING lists[^\n]*at most 24 supporting characters in all/);
  expect(prompt).not.toMatch(/at most 4 more|- cast:[^\n]*, at most 4;/);

  let saved = await current(project.id);
  // All five fixed (the omitted one from its catalog record), all five invented, never the protagonist.
  expect(saved.castAndSets.direction.cast.map((c) => c.name)).toEqual(['Anika', 'Boris', 'Cyrus', 'Delia', 'Gusta', 'Halden', 'Ivory', 'Jolie', 'Kitto', 'Elio']);
  expect(saved.castAndSets.direction.cast.at(-1)).toMatchObject({ id: 'elio', role: 'band member', description: 'Elio from the catalog' });
  const job = (key) => jobs.findLast((j) => keyOf(j) === key);
  const refs = (key) => job(key).params.referenceImagePaths?.map((p) => p.split(/[\\/]/).pop());
  for (const name of FIXED_SUPPORTING) {
    const key = `cast:${name.toLowerCase()}`;
    expect(refs(key)).toEqual([`${name.toLowerCase()}.png`]);
    expect(job(key).params.prompt).toContain(`ONE consistent person, ${name}`);
  }
  expect(refs('cast:gusta')).toBeUndefined();
  expect(jobs.map(keyOf)).toContain('cast:kitto');
  expect(refs('cast:kitto')).toBeUndefined();

  // A revision whose answer clears the cast keeps every fixed character's entry and sheet.
  runPrompt.mockResolvedValue({ text: JSON.stringify({ ...DIRECTION, cast: [] }) });
  await request(app).post(`/api/music-video/${project.id}/dev-artifacts/${saved.castAndSets.artifactId}/notes`).send({ text: 'Tighten the story' });
  expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/regenerate`).send({})).status).toBe(202);
  await until(async () => runPrompt.mock.calls.length === 2, 'the revised direction');
  await runTo(project.id, 'review');
  saved = await current(project.id);
  expect(saved.castAndSets.direction.cast.map((c) => c.name)).toEqual(FIXED_SUPPORTING);

  // A director edit cannot drop one silently, and an unrelated edit keeps them all.
  const removal = await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction`).send({ cast: [{ id: 'elio', remove: true }] });
  expect(removal.status).toBe(422);
  expect(removal.body.code).toBe('CAST_SETS_FIXED_CAST');
  expect((await current(project.id)).castAndSets).toEqual(saved.castAndSets);
  expect((await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction`).send({ protagonist: { gesture: 'a slow wave' } })).status).toBe(202);
  await runTo(project.id, 'review');
  saved = await current(project.id);
  expect(saved.castAndSets.direction.cast.map((c) => c.name)).toEqual(FIXED_SUPPORTING);

  expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({})).status).toBe(200);
  const done = await current(project.id);
  for (const name of FIXED_SUPPORTING) {
    expect(done.visualSpec.references.find((r) => r.id === `mvr-cs-cast-${name.toLowerCase()}`)).toMatchObject({ role: 'character', condition: false });
  }
  // The director's subjects stay as authored; none is duplicated as a check-in subject.
  expect(done.concept.subjects.filter((s) => !s.id.startsWith('cs-'))).toEqual(project.concept.subjects);
  expect(done.concept.subjects.filter((s) => s.id.startsWith('cs-cast-'))).toEqual([]);
  // The planner is told about all of them, and a shot naming all five stays within the per-shot cap.
  const { musicVideoDirectionContext } = await import('../../../lib/musicVideo/musicVideoCreativeContext.js');
  const context = musicVideoDirectionContext(done.castAndSets.direction);
  for (const name of FIXED_SUPPORTING) expect(context).toContain(`Cast ${name}`);
  const { musicVideoConditioningReferences, musicVideoReferenceCapacity } = await import('../../../lib/musicVideo/musicVideoConditioning.js');
  const shot = musicVideoConditioningReferences(done, { sectionIndex: 0, prompt: 'Anika, Boris, Cyrus, Delia and Elio on the quay' }, null, null, { limit: musicVideoReferenceCapacity('codex') });
  expect(shot).toHaveLength(5);
  expect(shot[1].id).toBe('mvr-cs-cast-anika');
  // Uncapped, every named cast sheet is listed in order for a renderer that takes more.
  const all = musicVideoConditioningReferences(done, { sectionIndex: 0, prompt: 'Anika, Boris, Cyrus, Delia and Elio on the quay' });
  expect(all.filter((ref) => ref.id.startsWith('mvr-cs-cast-')).map((ref) => ref.id).slice(0, 5)).toEqual(['mvr-cs-cast-anika', 'mvr-cs-cast-boris', 'mvr-cs-cast-cyrus', 'mvr-cs-cast-delia', 'mvr-cs-cast-elio']);
});

it('holds reference room for fixed cast sheets and refuses an approval that cannot fit them (#14069)', async () => {
  runPrompt.mockResolvedValue({ text: fixedCastAnswer() });
  const project = await fixedCastProject();
  await service.startCastAndSets(project.id);
  // This fixture settles 29 image jobs and assembles the guide on disk before approval.
  await runTo(project.id, 'review', { timeoutMs: 45_000 });
  const filler = (n) => Array.from({ length: n }, (_, i) => ({ id: `mvr-own-${i}`, imageId: `own-${i}.png`, role: 'mood', condition: false }));
  const withOwn = (n) => projects.mutateProjectRecord(project.id, (p) => ({ project: { ...p, visualSpec: { ...p.visualSpec, references: [...project.visualSpec.references, ...filler(n)] } } }));
  await withOwn(15);
  const before = await current(project.id);
  const full = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({});
  expect(full.status).toBe(409);
  expect(full.body.code).toBe('CAST_SETS_REFERENCE_LIMIT');
  expect(full.body.error).toContain('the cast sheets for Cyrus, Delia, Elio cannot be added. Remove 3 of');
  expect(await current(project.id)).toEqual(before);
  // Exactly that much room: the character and the fixed cast sheets take it, ahead of plates and invented cast.
  await withOwn(12);
  expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({})).status).toBe(200);
  const approved = await current(project.id);
  const ours = approved.visualSpec.references.filter((r) => r.id.startsWith('mvr-cs-')).map((r) => r.id);
  expect(ours).toEqual(['mvr-cs-character', ...FIXED_SUPPORTING.map((name) => `mvr-cs-cast-${name.toLowerCase()}`)]);
  // A full list must not make the face images already rendered at approval unusable on a close-up.
  const { musicVideoConditioningReferences } = await import('../../../lib/musicVideo/musicVideoConditioning.js');
  const scene = { prompt: 'Close up of Anika' };
  expect(musicVideoConditioningReferences(approved, scene).map((ref) => ref.id))
    .toEqual(['mvr-cs-cast-anika', 'mvr-cs-face-anika', 'mvr-pull-Anika']);
  expect(musicVideoConditioningReferences(approved, { prompt: 'Close up of Keeper and Anika' }).map((ref) => ref.id))
    .toEqual(['mvr-cs-character', 'mvr-cs-expressions', 'mvr-cs-cast-anika', 'mvr-cs-face-anika', 'mvr-pull-lead', 'mvr-pull-Anika']);
  expect(musicVideoConditioningReferences(approved, { ...scene, frameReferenceIds: ['mvr-cs-face-anika'] }).map((ref) => ref.id))
    .toEqual(['mvr-cs-face-anika']);
  expect(musicVideoConditioningReferences({ ...approved, mediaMode: 'code-only' }, { ...scene, frameReferenceIds: ['mvr-cs-face-anika'] }))
    .toEqual([]);
}, 60_000);

it('refuses a budget that cannot cover the fixed cast sheets before queueing anything, naming them (#14069)', async () => {
  runPrompt.mockResolvedValue({ text: fixedCastAnswer() });
  const project = await fixedCastProject();
  const { run } = await projects.mutateProjectRecord(project.id, (p) => production.startProductionOnProject(p, {
    pool: [{ kind: 'image', mode: 'codex', model: null }],
    processId: 'example-process', limits: { maxReviewAttempts: 2, maxGenerations: 12 }, pricing: { 'image:codex:': 0.25 },
  }));
  await service.startCastAndSets(project.id, { productionRunId: run.id });
  await until(async () => (await current(project.id)).productionRuns[0].status === 'limit-reached', 'the budget halt');
  const saved = await current(project.id);
  expect(jobs).toHaveLength(0);
  expect(saved.castAndSets.status).toBe('failed');
  expect(saved.productionRuns[0].stopReason || saved.productionRuns[0].reason || saved.castAndSets.stopReason || saved.castAndSets.reason).toMatch(/needs \d+ images, 10 of them supporting cast sheets/);
  // The selected identities stay in the direction for a resume with a higher limit.
  expect(saved.castAndSets.direction.cast.filter((c) => FIXED_SUPPORTING.includes(c.name))).toHaveLength(5);
});

it('conditions linked cast on their Casting images, not just a reference with their name', async () => {
  onDisk('frank-portrait.png', 'frank-collage.png', 'nora-portrait.png', 'nora-at-7.png', 'old-frank.png', 'harbor-other.png', 'child.png', 'gus-ref.png');
  const records = {
    'cat-chr-frank': { id: 'cat-chr-frank', type: 'character', name: 'Frank', payload: { forms: [], stats: [{ label: 'Height', value: '6 ft 1 in' }] } },
    'cat-chr-nora': { id: 'cat-chr-nora', type: 'character', name: 'Nora', payload: { stats: [{ label: 'Height', value: '5 ft 5 in (165 cm)' }],
      forms: [{ id: 'form-young', label: 'Age 7', age: '7', height: '3 ft 11 in (119 cm)' }] } },
    'cat-chr-child': { id: 'cat-chr-child', type: 'character', name: 'Nora', payload: {} },
    'cat-chr-gus': { id: 'cat-chr-gus', type: 'character', name: 'Gus', payload: {} },
    // Saved from another video's check-in, then linked here.
    'cat-plc-mv-other': { id: 'cat-plc-mv-other', type: 'place', name: 'Harbor', payload: {} },
  };
  const media = {
    'cat-chr-frank': [
      { mediaKey: 'frank-portrait.png', kind: 'portrait' },
      // Its file is gone: skipped rather than sent.
      { mediaKey: 'frank-missing.png', kind: 'reference' },
      { mediaKey: 'frank-collage.png', kind: 'reference', library: { likeness: false } },
    ],
    'cat-chr-nora': [
      { mediaKey: 'nora-portrait.png', kind: 'portrait' },
      { mediaKey: 'nora-at-7.png', kind: 'reference', library: { variant: { formId: 'form-young' } } },
    ],
    'cat-plc-mv-other': [{ mediaKey: 'harbor-other.png', kind: 'reference' }],
    'cat-chr-child': [{ mediaKey: 'child.png', kind: 'portrait' }],
    // Every Casting file is gone: the reference labeled with his name stands in.
    'cat-chr-gus': [1, 2, 3, 4].map((n) => ({ mediaKey: `gus-gone-${n}.png`, kind: 'reference' })),
  };
  service.__setCastAndSetsDepsForTests(testDeps({ catalog: {
    getIngredient: async (id) => records[id] || null,
    listMediaForIngredient: async (id) => media[id] || [],
  } }));
  runPrompt.mockResolvedValue({ text: JSON.stringify({ ...DIRECTION,
    protagonist: { ...DIRECTION.protagonist, name: 'Nora', forms: [
      { id: 'seven', label: 'Age 7', age: '7', description: 'a small girl', subjectId: 'mvc-nora-7' },
      { id: 'young', label: 'Age 7 again', age: '7', description: 'unbound' },
    ] },
    cast: [
      { id: 'frank', name: 'Frank', role: 'father', description: 'sixties', face: 'lined', hair: 'grey', wardrobe: 'suit' },
      { id: 'gus', name: 'Gus', role: 'uncle', description: 'fifties' },
    ] }) });
  const project = await seed({
    concept: { prompt: 'a wake', subjects: [
      // Linked in Casting after an earlier check-in had cast its own Nora.
      { id: 'cs-protagonist', kind: 'character', name: 'Nora (17)', role: 'protagonist', ingredientId: 'cat-chr-nora' },
      { id: 'mvc-frank', kind: 'character', name: 'Frank', role: 'supporting', ingredientId: 'cat-chr-frank' },
      { id: 'mvc-nora-7', kind: 'character', name: 'Nora (7)', ingredientId: 'cat-chr-nora', castForm: { id: 'form-young', label: 'Age 7', age: 7 } },
      { id: 'cs-set-harbor', kind: 'place', name: 'Harbor', ingredientId: 'cat-plc-mv-other' },
      // Shares the protagonist's name exactly, but is not the protagonist.
      { id: 'mvc-child', kind: 'character', name: 'Nora', role: 'supporting', ingredientId: 'cat-chr-child' },
      { id: 'mvc-gus', kind: 'character', name: 'Gus', role: 'supporting', ingredientId: 'cat-chr-gus' },
    ] },
    visualSpec: { references: [
      { id: 'mvr-pull-1', imageId: 'old-frank.png', role: 'character', label: 'Frank', condition: false },
      { id: 'mvr-pull-2', imageId: 'gus-ref.png', role: 'character', label: 'Gus', condition: false },
    ] },
  });
  await service.startCastAndSets(project.id);
  await runTo(project.id, 'review');
  expect(runPrompt.mock.calls[0][0].prompt).toContain('- character (protagonist): Nora (17)');
  const job = (key) => jobs.findLast((j) => keyOf(j) === key);
  const refs = (key) => job(key).params.referenceImagePaths?.map((p) => p.split(/[\\/]/).pop());
  expect(refs('character')).toEqual(['nora-portrait.png']);
  expect(refs('cast:frank')).toEqual(['frank-portrait.png']);
  expect(refs('set:harbor')).toEqual(['harbor-other.png']);
  expect(refs('cast:gus')).toEqual(['gus-ref.png']);
  // An age sheet: the canonical sheet first, then that age's own Casting image,
  // whether a subject linked at that age is bound to it or not.
  expect(refs('form:seven')).toEqual([`${job('character').id}.png`, 'nora-at-7.png']);
  expect(refs('form:young')).toEqual([`${job('character').id}.png`, 'nora-at-7.png']);
  // Casting's heights reach the sheets: the record's own, and each age's own.
  expect(job('character').params.prompt).toContain('Height: 5 ft 5 in (165 cm)');
  expect(job('form:seven').params.prompt).toContain('Height: 3 ft 11 in (119 cm)');
  expect(job('form:young').params.prompt).toContain('Height: 3 ft 11 in (119 cm)');
  expect(job('cast:frank').params.prompt).toContain('Height: 6 ft 1 in');
});

it('grounds an age form and its test frames on the catalog reference selected for that age', async () => {
  onDisk('keeper.png', 'keeper-7.png');
  runPrompt.mockResolvedValue({ text: JSON.stringify({ ...DIRECTION, look: 'Faded color film',
    protagonist: { ...DIRECTION.protagonist, forms: [
      { id: 'age-7', label: 'Age 7', age: '7', description: 'a small girl with the same eyes', hair: 'pigtails', wardrobe: 'a plaid dress', subjectId: 'mvc-2' },
      { id: 'age-15', label: 'Age 15', age: '15', description: 'a lanky teen', subjectId: 'mvc-404' },
    ] },
    tests: [
      DIRECTION.tests[0],
      { setId: 'harbor', look: 'Watch', action: 'skipping stones as a child', caption: 'memory', formId: 'age-7' },
      { setId: 'roof', look: 'Watch', action: 'at an age the sheet does not have', formId: 'age-99' },
    ] }) });
  const project = await seed({
    concept: { prompt: 'a vigil', subjects: [
      { id: 'mvc-1', kind: 'character', name: 'Keeper', role: 'protagonist', ingredientId: 'cat-chr-1' },
      { id: 'mvc-2', kind: 'character', name: 'Keeper (Age 7)', ingredientId: 'cat-chr-1', castForm: { id: 'age-7', label: 'Age 7', age: 7 } },
      { id: 'mvc-3', kind: 'character', name: 'Stranger' },
    ] },
    visualSpec: { references: [
      { id: 'mvr-pull-1', imageId: 'keeper.png', role: 'character', label: 'Keeper', condition: true },
      // Flagged to condition frames, yet it is the child: it must stay off the adult sheet.
      { id: 'mvr-pull-2', imageId: 'keeper-7.png', role: 'character', label: 'Keeper (Age 7)', condition: true },
    ] },
  });
  await service.startCastAndSets(project.id);
  await runTo(project.id, 'review');
  expect(runPrompt.mock.calls[0][0].prompt).toContain('Keeper (Age 7) [subject id: mvc-2, shown as: Age 7]');
  const job = (key) => jobs.findLast((j) => keyOf(j) === key);
  const refs = (key) => job(key).params.referenceImagePaths?.map((p) => p.split(/[\\/]/).pop());
  const png = (key) => `${job(key).id}.png`;
  let saved = await current(project.id);
  // Only a subject the director cast from the catalog can be bound; a test at an unknown age is dropped.
  expect(saved.castAndSets.direction.protagonist.forms.map((f) => [f.subjectId, f.subjectName])).toEqual([['mvc-2', 'Keeper (Age 7)'], [undefined, undefined]]);
  expect(saved.castAndSets.direction.tests.map((t) => t.formId)).toEqual([undefined, 'age-7']);
  expect(refs('character')).toEqual(['keeper.png']);
  expect(refs('form:age-7')).toEqual([png('character'), 'keeper-7.png']);
  expect(job('form:age-7').params.prompt).toContain('SAME person as the age reference image');
  expect(refs('form:age-15')).toEqual([png('character')]);
  // The child test is the child's sheet in the set; the adult test keeps the adult sheet and looks.
  expect(refs('test:2')).toEqual([png('set:harbor'), png('form:age-7')]);
  expect(job('test:2').params.prompt).toContain('Place the person from the Age 7 character sheet');
  expect(job('test:2').params.prompt).toContain('Wearing a plaid dress');
  // An age with no era or film look of its own keeps the age setting and uses the scene look.
  expect(job('test:2').params.prompt).toContain('The place as it was when Keeper was 7');
  expect(job('test:2').params.prompt).not.toContain('Match the color, film stock and grain');
  expect(job('test:2').params.prompt).toContain('Look: Faded color film');
  expect(refs('test:1')).toEqual([png('set:lab'), png('character'), png('looks')]);

  // Binding an adult test to the age re-renders just it, on the child sheet.
  const before = jobs.length;
  expect((await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction`).send({ tests: [{ index: 1, formId: 'age-7' }] })).status).toBe(202);
  await runTo(project.id, 'review');
  expect(jobs.slice(before).map(keyOf)).toEqual(['test:1']);
  expect(refs('test:1')).toEqual([png('set:lab'), png('form:age-7')]);

  // A non-catalog subject, or removing an age a test still shows, is refused and nothing is saved.
  saved = await current(project.id);
  const forms = saved.castAndSets.direction.protagonist.forms;
  const stranger = await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction`)
    .send({ protagonist: { forms: forms.map((f) => (f.id === 'age-15' ? { ...f, subjectId: 'mvc-3' } : f)) } });
  expect(stranger.status).toBe(422);
  expect(stranger.body.code).toBe('CAST_SETS_UNKNOWN_SUBJECT');
  const orphan = await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction`)
    .send({ protagonist: { forms: forms.filter((f) => f.id !== 'age-7') } });
  expect(orphan.status).toBe(422);
  expect(orphan.body.code).toBe('CAST_SETS_UNKNOWN_FORM');
  expect((await current(project.id)).castAndSets).toEqual(saved.castAndSets);

  // Unlinking the child subject leaves the binding visible as missing and re-renders its dependents.
  const { buildCastAndSetsImagePlan, affectedImageKeys } = await import('./castAndSetsPlan.js');
  const unlinked = { ...saved, concept: { ...saved.concept, subjects: saved.concept.subjects.map((s) => (s.id === 'mvc-2' ? { ...s, ingredientId: undefined } : s)) } };
  const next = buildCastAndSetsImagePlan(unlinked, saved.castAndSets.direction);
  expect(next['form:age-7']).toMatchObject({ subjectId: 'mvc-2', bindingMissing: 'subject' });
  expect(next['form:age-7'].refImages).toBeUndefined();
  expect(next.character.refImages).toEqual(['keeper.png']);
  expect(affectedImageKeys(saved.castAndSets.plan, next).sort()).toEqual(['form:age-7', 'test:1', 'test:2']);
  // Removed outright, its still-labeled reference stays off the present-day sheet too.
  const removed = { ...saved, concept: { ...saved.concept, subjects: saved.concept.subjects.filter((s) => s.id !== 'mvc-2') } };
  expect(buildCastAndSetsImagePlan(removed, saved.castAndSets.direction).character.refImages).toEqual(['keeper.png']);
});

it('saves exact explicit media through the direction API and uses the same medium in planned and submitted prompts', async () => {
  runPrompt.mockResolvedValue({ text: JSON.stringify({ ...DIRECTION, look: 'warm amber light',
    protagonist: { ...DIRECTION.protagonist, forms: [{ id: 'age-7', age: '7', description: 'small', look: 'sepia film' }] } }) });
  const project = await seed({ concept: { prompt: 'a vigil', subjects: [] } });
  await service.startCastAndSets(project.id);
  await runTo(project.id, 'review');
  const url = `/api/music-video/${project.id}/cast-and-sets/direction`;
  const medium = '  scratchboard / silverpoint\nwith crosshatching  ';
  expect((await request(app).patch(url).send({ renderingMedium: 'x'.repeat(501) })).status).toBe(400);
  expect((await request(app).patch(url).send({ renderingMedium: 42 })).status).toBe(400);
  expect((await request(app).patch(url).send({ renderingMedium: medium, sets: [{ id: 'lab', setReference: null }] })).status).toBe(400);
  expect((await request(app).patch(url).send({ renderingMedium: medium })).status).toBe(202);
  await runTo(project.id, 'review');
  const saved = (await current(project.id)).castAndSets;
  expect(saved.direction.renderingMedium).toBe(medium);
  for (const key of ['character', 'expressions', 'looks', 'form:age-7']) {
    const instruction = `Rendering medium: ${medium}. Retain this rendering medium only; omit scene lighting, color grading, film stock and grain`;
    const sent = jobs.findLast((job) => keyOf(job) === key).params.prompt;
    expect(saved.plan[key].prompt).toContain(instruction);
    expect(saved.images[key].submittedPrompt).toBe(sent);
    expect(sent).toContain(instruction);
    expect(sent).not.toMatch(/warm amber light|sepia film/);
  }
  const forms = saved.direction.protagonist.forms.map((form) => ({ ...form, renderingMedium: 'cyanotype' }));
  expect((await request(app).patch(url).send({ protagonist: { forms } })).status).toBe(202);
  await runTo(project.id, 'review');
  expect(jobs.findLast((job) => keyOf(job) === 'form:age-7').params.prompt).toContain('Rendering medium: cyanotype.');
  expect((await current(project.id)).castAndSets.direction.renderingMedium).toBe(medium);
});

it('keeps an age sheet neutral while carrying memory era and film stock into scene frames and plates', async () => {
  const present = '1985 color, muted purples, 35mm grain';
  const memory = 'black-and-white 8mm home movie, heavy grain';
  runPrompt.mockResolvedValue({ text: JSON.stringify({ ...DIRECTION, look: present,
    protagonist: { ...DIRECTION.protagonist, forms: [{ id: 'age-7', label: 'Age 7', age: '7', description: 'a small girl', era: '1965', look: memory }] },
    sets: [...DIRECTION.sets, { id: 'home', name: 'Family home', description: 'a clapboard house and driveway', lighting: 'flat daylight', era: '1965', look: memory }],
    tests: [DIRECTION.tests[0], { setId: 'harbor', look: 'Watch', action: 'skipping stones', formId: 'age-7' }, { setId: 'home', look: 'Watch', action: 'waiting on the porch' }] }) });
  const project = await seed({ concept: { prompt: 'a vigil', subjects: [] } });
  await service.startCastAndSets(project.id);
  await runTo(project.id, 'review');
  const prompt = (key) => jobs.findLast((j) => keyOf(j) === key).params.prompt;
  expect(prompt('form:age-7')).toContain('Era: 1965. Three panels side by side');
  expect(prompt('form:age-7')).not.toContain('Look:');
  expect(prompt('form:age-7')).not.toContain(memory);
  expect(prompt('set:home')).toContain('Era: 1965, with period-correct buildings, vehicles');
  // The age's era and stock win over a present-day set; a memory set carries its own.
  for (const key of ['set:home', 'test:2', 'test:3']) {
    expect(prompt(key)).toContain(`Look: ${memory}`);
    expect(prompt(key)).not.toContain(present);
  }
  expect(prompt('test:2')).toContain('Era: 1965');
  expect(prompt('set:harbor')).toContain(`Look: ${present}`);
  expect(prompt('test:1')).toContain(`Look: ${present}`);

  // The director dates a set by hand: only that plate and the frame shot in it re-render.
  const before = jobs.length;
  expect((await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction`).send({ sets: [{ id: 'harbor', era: '1965', look: memory }] })).status).toBe(202);
  await runTo(project.id, 'review');
  expect(jobs.slice(before).map(keyOf).sort()).toEqual(['set:harbor', 'test:2']);
  expect(prompt('set:harbor')).toContain(`Look: ${memory}`);

  // A dated age with no look of its own shares the project look.
  const { buildCastAndSetsImagePlan } = await import('./castAndSetsPlan.js');
  const saved = await current(project.id);
  const direction = saved.castAndSets.direction;
  const shared = { ...direction, sets: direction.sets.map(({ era: _e, look: _l, ...set }) => set),
    protagonist: { ...direction.protagonist, forms: [{ ...direction.protagonist.forms[0], look: undefined }] } };
  const plan = buildCastAndSetsImagePlan(saved, shared);
  expect(plan['test:2'].prompt).toContain(`Look: ${present}`);
  expect(plan['test:2'].prompt).not.toContain('Match the color');
});

it('keeps a child child-sized in a test frame: the age\'s height, else the typical one, as a scale cue', async () => {
  runPrompt.mockResolvedValue({ text: JSON.stringify({ ...DIRECTION,
    protagonist: { ...DIRECTION.protagonist, height: '5 ft 6 in (168 cm)', forms: [{ id: 'age-7', label: 'Age 7', age: '7', description: 'a small girl' }] },
    tests: [DIRECTION.tests[0], { setId: 'harbor', look: 'Watch', action: 'beside the family car', formId: 'age-7' }] }) });
  const project = await seed({ concept: { prompt: 'a vigil', subjects: [] } });
  await service.startCastAndSets(project.id);
  await runTo(project.id, 'review');
  const prompt = (key) => jobs.findLast((j) => keyOf(j) === key).params.prompt;
  expect(prompt('form:age-7')).toContain('Height: about 4 ft (122 cm)');
  expect(prompt('test:2')).toContain('Scale: Keeper at age 7 is about 4 ft (122 cm) tall: shorter than the roof of a parked car');
  expect(prompt('character')).toContain('Height: 5 ft 6 in (168 cm)');
  expect(prompt('test:1')).toContain('Scale: Keeper is 5 ft 6 in (168 cm) tall');

  // The director gives the age its own height: just that age's sheet and frame re-render.
  const before = jobs.length;
  const forms = (await current(project.id)).castAndSets.direction.protagonist.forms.map((f) => ({ ...f, height: '3 ft 9 in' }));
  expect((await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction`).send({ protagonist: { forms } })).status).toBe(202);
  await runTo(project.id, 'review');
  expect(jobs.slice(before).map(keyOf).sort()).toEqual(['form:age-7', 'test:2']);
  expect(prompt('test:2')).toContain('Scale: Keeper at age 7 is 3 ft 9 in tall');
});

it('keeps people out of set plates: no mood board person in the look, no character action in a set', async () => {
  const personBoard = { ...board, style: { prompt: 'An adult woman with tousled curls sits alone beside a rain-speckled window. Amber haze.' } };
  service.__setCastAndSetsDepsForTests(testDeps({ loadBoard: async () => personBoard }));
  runPrompt.mockResolvedValue({ text: JSON.stringify({ ...DIRECTION, look: 'amber haze, 35mm grain',
    sets: DIRECTION.sets.map((set) => (set.id === 'harbor' ? { ...set, description: 'a wet stone quay. She sits on the edge of the quay. Keeper watches the tide.', lighting: 'sodium orange. She is lit from the lamp, then looks up into the lens.' } : set)) }) });
  const project = await seed({ concept: { prompt: 'an escape', style: 'grainy 1980s film, soft glow', subjects: [] } });
  await service.startCastAndSets(project.id);
  await runTo(project.id, 'review');
  const plate = (key) => jobs.findLast((j) => keyOf(j) === key).params.prompt;
  expect(plate('set:harbor')).toContain('a wet stone quay. Lighting: sodium orange.');
  expect(plate('set:harbor')).not.toMatch(/She sits|Keeper watches|She is lit/);
  expect(plate('set:lab')).toContain('Look: amber haze, 35mm grain');
  expect(jobs.some((j) => j.params.prompt.includes('tousled curls'))).toBe(false);

  // A direction saved before the fix copied the board's style verbatim: a
  // no-notes regenerate falls back to the director's visual style.
  await projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current,
    castAndSets: { ...current.castAndSets, direction: { ...current.castAndSets.direction, look: personBoard.style.prompt } } } }));
  const before = jobs.length;
  await service.regenerateCastAndSets(project.id);
  await runTo(project.id, 'review');
  const replated = jobs.slice(before).filter((j) => keyOf(j).startsWith('set:'));
  expect(replated).toHaveLength(3);
  for (const job of replated) {
    expect(job.params.prompt).toContain('Look: grainy 1980s film, soft glow');
    expect(job.params.prompt).not.toContain('tousled curls');
  }
});
