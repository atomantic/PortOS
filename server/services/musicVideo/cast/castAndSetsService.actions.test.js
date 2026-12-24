import { describe, it, expect, vi, beforeEach, onTestFinished } from 'vitest';
import {
  projects,
  service,
  musicVideoEvents,
  app,
  IMAGES,
  PNG,
  DIRECTION,
  jobs,
  runPrompt,
  keyOf,
  current,
  until,
  onDisk,
  runTo,
  seed,
  testDeps,
  productionCheckin,
} from './castAndSetsService.testFixtures.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from '../../../lib/testHelper.js';

describe('Cast & Sets per-item actions', () => {
  const STORY_DIRECTION = {
    ...DIRECTION,
    protagonist: { ...DIRECTION.protagonist, expressions: ['grief held in: eyes closed, head bowed', 'carefree: eyes closed, chin up'],
      forms: [{ id: 'age-7', label: 'Age 7', age: '7', description: 'a small girl with the same eyes', hair: 'pigtails', wardrobe: 'a plaid dress' }] },
    cast: [{ id: 'dad', name: 'Dad', role: 'father', description: 'a gentle man in his fifties', face: 'kind eyes' }],
  };

  it('uses closed-mouth legacy and story expressions unless a shot lip-syncs', async () => {
    const { buildCastAndSetsImagePlan } = await import('./castAndSetsPlan.js');
    const legacy = buildCastAndSetsImagePlan({ scenes: [] }, DIRECTION).expressions.prompt;
    expect(legacy).toContain('Mouth closed');
    expect(legacy).not.toContain('singing full-voice');
    const story = buildCastAndSetsImagePlan({ scenes: [] }, STORY_DIRECTION).expressions.prompt;
    expect(story).toContain('Mouth closed');
    const singing = buildCastAndSetsImagePlan({ scenes: [{ shotMode: 'performance' }] }, DIRECTION).expressions.prompt;
    expect(singing).toContain('singing full-voice');
    expect(singing).not.toContain('Mouth closed');
  });

  it('gives each looks panel its own outfit instead of the character sheet\'s', async () => {
    const { buildCastAndSetsImagePlan } = await import('./castAndSetsPlan.js');
    const plan = buildCastAndSetsImagePlan({ scenes: [] }, DIRECTION);
    expect(plan.character.prompt).toContain('Wearing oilskin coat, wool sweater');
    expect(plan.looks.refKeys).toEqual(['character']);
    expect(plan.looks.prompt).toContain('never their clothing');
    expect(plan.looks.prompt).toContain('nobody else in frame');
    expect(plan.looks.prompt).toContain('Panel 1 from the left wears Watch: oilskin coat, wool sweater');
    expect(plan.looks.prompt).toContain('Panel 2 from the left wears Storm: soaked dark sweater');
  });

  it('preserves wardrobe mappings and controls automatic tests through the route', async () => {
    runPrompt.mockResolvedValue({ text: JSON.stringify({ ...DIRECTION, tests: [DIRECTION.tests[0]] }) });
    const project = await seed();
    await service.startCastAndSets(project.id);
    await runTo(project.id, 'review');
    let saved = await current(project.id);
    expect(saved.castAndSets.plan['test:2'].test).toBeDefined();
    const looks = saved.castAndSets.direction.looks.map((look) => ({ ...look, originalName: look.name }));
    looks[1].name = 'Rain';
    looks[0].description = 'blue coat';
    const editLooks = await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction`).send({ looks });
    expect(editLooks.status).toBe(202);
    await runTo(project.id, 'review');
    saved = await current(project.id);
    expect(saved.castAndSets.direction.looks.map((look) => look.chapters)).toEqual(['verses', 'chorus']);
    expect(saved.castAndSets.direction.tests[0].look).toBe('Rain');
    const remove = await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction`).send({ tests: [{ index: 2, remove: true }] });
    expect(remove.status).toBe(202);
    await runTo(project.id, 'review');
    saved = await current(project.id);
    expect(saved.castAndSets.direction.testsFixed).toBe(true);
    expect(saved.castAndSets.direction.tests).toHaveLength(1);
    expect(saved.castAndSets.plan['test:2']).toBeUndefined();
    const keep = saved.castAndSets.direction.looks[0];
    expect((await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction`).send({ looks: [{ ...keep, originalName: keep.name }] })).status).toBe(202);
    await runTo(project.id, 'review');
    saved = await current(project.id);
    expect(saved.castAndSets.direction.tests[0].look).toBe('Watch');
    expect(saved.castAndSets.direction.looks[0].chapters).toBe('verses');
  });

  it('reconstructs matching legacy test cards and refuses stale cards without saving', async () => {
    runPrompt.mockResolvedValue({ text: JSON.stringify({ ...DIRECTION, tests: [DIRECTION.tests[0]] }) });
    const project = await seed();
    await service.startCastAndSets(project.id);
    await runTo(project.id, 'review');
    await projects.mutateProjectRecord(project.id, (c) => {
      const plan = structuredClone(c.castAndSets.plan);
      for (const card of Object.values(plan)) delete card.test;
      plan['test:2'].prompt += ' stale';
      return { project: { ...c, castAndSets: { ...c.castAndSets, plan } } };
    });
    const before = await current(project.id);
    const staleView = await request(app).get(`/api/music-video/${project.id}/cast-and-sets`);
    expect(staleView.body.stage.plan['test:2'].test).toBeUndefined();
    const stale = await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction`).send({ tests: [{ index: 2, caption: 'new caption' }] });
    expect(stale.status).toBe(409);
    expect((await current(project.id)).castAndSets).toEqual(before.castAndSets);
    await projects.mutateProjectRecord(project.id, (c) => {
      const plan = structuredClone(c.castAndSets.plan);
      plan['test:2'].prompt = plan['test:2'].prompt.slice(0, -6);
      return { project: { ...c, castAndSets: { ...c.castAndSets, plan } } };
    });
    const view = await request(app).get(`/api/music-video/${project.id}/cast-and-sets`);
    expect(view.body.stage.plan['test:2'].test).toMatchObject({ action: expect.stringContaining('quiet moment'), caption: expect.any(String) });
    expect((await current(project.id)).castAndSets.plan['test:2'].test).toBeUndefined();
    expect((await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction`).send({ tests: [{ index: 2, caption: '' }] })).status).toBe(202);
    await runTo(project.id, 'review');
    expect((await current(project.id)).castAndSets.direction.tests[1].caption).toBe('');
  });

  it('refuses a legacy card when the automatic test moved to a different identical-looking set', async () => {
    const { buildCastAndSetsImagePlan } = await import('./castAndSetsPlan.js');
    runPrompt.mockResolvedValue({ text: JSON.stringify({ ...DIRECTION, tests: [DIRECTION.tests[0]] }) });
    const project = await seed();
    await service.startCastAndSets(project.id);
    await runTo(project.id, 'review');
    const saved = await current(project.id);
    const oldDirection = structuredClone(saved.castAndSets.direction);
    oldDirection.sets = oldDirection.sets.map((set) => ['harbor', 'roof'].includes(set.id)
      ? { ...set, name: 'Shared set', lighting: 'dusk', sections: ['shared caption'] } : set);
    oldDirection.songMap = [{ section: 1, setId: 'harbor' }];
    const newDirection = { ...oldDirection, songMap: [{ section: 1, setId: 'roof' }] };
    const oldPlan = buildCastAndSetsImagePlan(saved, oldDirection);
    const newPlan = buildCastAndSetsImagePlan(saved, newDirection);
    expect(oldPlan['test:2'].setId).toBe('harbor');
    expect(newPlan['test:2'].setId).toBe('roof');
    expect(oldPlan['test:2'].prompt).toBe(newPlan['test:2'].prompt);
    expect(oldPlan['test:2'].label).toBe(newPlan['test:2'].label);
    for (const card of Object.values(oldPlan)) delete card.test;
    await projects.mutateProjectRecord(project.id, (c) => ({ project: { ...c, castAndSets: {
      ...c.castAndSets, direction: newDirection, plan: oldPlan,
    } } }));
    const before = await current(project.id);
    const view = await request(app).get(`/api/music-video/${project.id}/cast-and-sets`);
    expect(view.body.stage.plan['test:2'].test).toBeUndefined();
    const edit = await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction`).send({ tests: [{ index: 2, caption: 'new caption' }] });
    expect(edit.status).toBe(409);
    expect((await current(project.id)).castAndSets).toEqual(before.castAndSets);

    const changedCaption = structuredClone(oldDirection);
    changedCaption.tests[0].caption = 'changed caption';
    const captionPlan = buildCastAndSetsImagePlan(saved, changedCaption);
    expect(oldPlan['test:1'].prompt).toBe(captionPlan['test:1'].prompt);
    expect(oldPlan['test:1'].label).not.toBe(captionPlan['test:1'].label);
    await projects.mutateProjectRecord(project.id, (c) => ({ project: { ...c, castAndSets: { ...c.castAndSets, direction: changedCaption } } }));
    const beforeCaptionEdit = await current(project.id);
    const captionView = await request(app).get(`/api/music-video/${project.id}/cast-and-sets`);
    expect(captionView.body.stage.plan['test:1'].test).toBeUndefined();
    const captionEdit = await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction`).send({ tests: [{ index: 1, caption: 'another caption' }] });
    expect(captionEdit.status).toBe(409);
    expect((await current(project.id)).castAndSets).toEqual(beforeCaptionEdit.castAndSets);
  });

  it('keeps a combined test edit on the renamed look and respects an explicit different look', async () => {
    runPrompt.mockResolvedValue({ text: JSON.stringify({ ...DIRECTION, tests: [...DIRECTION.tests,
      { setId: 'roof', look: 'Watch', action: 'looking out', caption: 'last beat' }] }) });
    const project = await seed();
    await service.startCastAndSets(project.id);
    await runTo(project.id, 'review');
    let saved = await current(project.id);
    const looks = saved.castAndSets.direction.looks.map((look) => ({ ...look, originalName: look.name }));
    looks[1].name = 'Rain';
    const ambiguous = await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction`).send({ looks: [looks[0], { ...looks[1], originalName: looks[0].originalName }],
      tests: [{ index: 1, look: 'Storm' }] });
    expect(ambiguous.status).toBe(422);
    const combined = await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction`).send({ looks,
      tests: [{ index: 1, look: 'Storm', caption: 'new beat' }, { index: 2, look: 'Rain' }, { index: 3, look: 'Watch' }] });
    expect(combined.status).toBe(202);
    await runTo(project.id, 'review');
    saved = await current(project.id);
    expect(saved.castAndSets.direction.tests.map((test) => test.look)).toEqual(['Rain', 'Rain', 'Watch']);
    expect(saved.castAndSets.direction.tests[0].caption).toBe('new beat');
  });

  it('reads the story, draws moods and other ages, then edits, removes and re-renders single items', async () => {
    runPrompt.mockResolvedValue({ text: JSON.stringify(STORY_DIRECTION) });
    const project = await seed();
    await projects.mutateProjectRecord(project.id, (c) => ({ project: { ...c, storySummary: 'Example: a lighthouse keeper remembers her father.',
      productionReview: { ...c.productionReview, draft: { cast: 'Keeper at 7 and at 40.' } } } }));
    await service.startCastAndSets(project.id);
    await runTo(project.id, 'review');
    const sent = runPrompt.mock.calls[0][0].prompt;
    expect(sent).toContain('Example: a lighthouse keeper remembers her father.');
    expect(sent).toContain('Cast guide:\nKeeper at 7 and at 40.');
    expect(sent).toContain('Nobody sings or mouths the words on camera');
    let saved = await current(project.id);
    expect(saved.castAndSets.plan['form:age-7']).toMatchObject({ kind: 'form', deps: ['character'], refKeys: ['character'] });
    expect(saved.castAndSets.plan.expressions.prompt).toContain('1) grief held in: eyes closed, head bowed; 2) carefree: eyes closed, chin up');
    expect(saved.castAndSets.plan.expressions.prompt).not.toContain('singing full-voice');
    expect(saved.castAndSets.plan.expressions.prompt).toContain('nobody is singing or speaking');
    // The direction records the story it read, so a later story edit marks the sheet out of date.
    const { productionReadiness } = await import('../productionReview.js');
    expect(productionReadiness(saved).castAndSets.storyStale).toBeNull();
    expect(productionReadiness({ ...saved, storySummary: 'Example: the keeper leaves.' }).castAndSets.storyStale).toEqual({ changedFields: ['story'] });

    // One image again: only it (and nothing else) re-renders; open notes stay open.
    const before = jobs.length;
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/regenerate`).send({ keys: ['set:roof'] })).status).toBe(202);
    await runTo(project.id, 'review');
    expect(jobs.slice(before).map(keyOf)).toEqual(['set:roof']);
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/regenerate`).send({ keys: ['set:nowhere'] })).status).toBe(422);

    // Edit a cast member, remove a set and a test: only the touched images re-render.
    const edited = jobs.length;
    const res = await request(app).patch(`/api/music-video/${project.id}/cast-and-sets/direction`).send({
      cast: [{ id: 'dad', wardrobe: 'a navy pea coat' }], sets: [{ id: 'roof', remove: true }], tests: [{ index: 2, remove: true }],
    });
    expect(res.status).toBe(202);
    await runTo(project.id, 'review');
    saved = await current(project.id);
    expect(saved.castAndSets.direction.sets.map((s) => s.id)).toEqual(['lab', 'harbor']);
    expect(saved.castAndSets.direction.tests).toHaveLength(1);
    expect(saved.castAndSets.plan['set:roof']).toBeUndefined();
    expect(saved.castAndSets.plan['test:2']).toBeUndefined();
    // The face sheet is drawn on the cast sheet, so it re-renders with it.
    expect(jobs.slice(edited).map(keyOf)).toEqual(['cast:dad', 'face:dad']);
    expect(saved.castAndSets.notesApplied[0].text).toMatch(/cast Dad, Cliff removed, tests/);

    // Start over throws the sheet away; the next build starts fresh.
    expect((await request(app).delete(`/api/music-video/${project.id}/cast-and-sets`)).status).toBe(200);
    expect((await current(project.id)).castAndSets).toBeUndefined();
  });
});


describe('correcting the words of a rendering check-in', () => {
  const WITH_PROP = { ...DIRECTION, props: [{ id: 'lantern', name: 'Lantern', owner: 'Keeper', description: 'a brass lantern with a cracked glass' }] };
  const WORDS = `/cast-and-sets/direction-text`;
  const built = async () => {
    runPrompt.mockResolvedValue({ text: JSON.stringify(WITH_PROP) });
    const project = await seed();
    await service.startCastAndSets(project.id);
    await runTo(project.id, 'review');
    return project;
  };
  const imagesOf = (saved) => Object.fromEntries(Object.entries(saved.castAndSets.images).map(([key, img]) => [key, { status: img.status, imageId: img.imageId }]));

  it('keeps every image, inspection and approval when a prop is reworded, and feeds the new words to later frames', async () => {
    const project = await built();
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({})).status).toBe(200);
    const approved = await current(project.id);
    expect(approved.castAndSets.status).toBe('approved');
    const { castSetsInspectionBlockers, castSetsInspectionInputs, currentCastSetsInspection } = await import('../../../lib/musicVideo/musicVideoCastSetsInspection.js');
    await projects.mutateProjectRecord(project.id, (p) => ({ project: { ...p, castAndSets: { ...p.castAndSets, images: { ...p.castAndSets.images,
      props: { ...p.castAndSets.images.props, inspection: { id: 'insp-1', verdict: 'pass', inputs: castSetsInspectionInputs(p.castAndSets, 'props') } } } } } }));
    const before = await current(project.id);
    expect(currentCastSetsInspection(before.castAndSets, 'props')?.id).toBe('insp-1');
    const queued = jobs.length;

    const res = await request(app).patch(`/api/music-video/${project.id}${WORDS}`).send({ props: [{ id: 'lantern', name: 'Lantern', owner: 'Keeper', description: 'a brass lantern with a clear glass' }] });
    expect(res.status).toBe(200);
    const saved = await current(project.id);
    expect(imagesOf(saved)).toEqual(imagesOf(before));
    expect(jobs).toHaveLength(queued);
    expect(saved.castAndSets).toMatchObject({ revision: before.castAndSets.revision, status: 'review', approvedAt: null,
      changeSummary: { revision: before.castAndSets.revision, changes: ['Words corrected; images kept: props'], rerendered: 0 } });
    // The stored plan carries the corrected words; unrelated prompts are untouched.
    expect(saved.castAndSets.plan.props.prompt).toContain('clear glass');
    expect(saved.castAndSets.plan.props.prompt).not.toContain('cracked glass');
    expect(saved.castAndSets.plan.character.prompt).toBe(before.castAndSets.plan.character.prompt);
    // The kept image's inspection stays current and nothing becomes an approval blocker.
    expect(currentCastSetsInspection(saved.castAndSets, 'props')?.id).toBe('insp-1');
    expect(castSetsInspectionBlockers(saved.castAndSets)).toEqual(castSetsInspectionBlockers(before.castAndSets));
    // Only the corrected prompt is bound: any other plan change still invalidates the evidence.
    const moved = { ...saved.castAndSets, plan: { ...saved.castAndSets.plan, props: { ...saved.castAndSets.plan.props, prompt: 'Something else entirely' } } };
    expect(currentCastSetsInspection(moved, 'props')).toBeNull();
    // The approved subjects every frame prompt reads now say the corrected words.
    const { musicVideoFrameModelInput } = await import('../../../lib/musicVideo/musicVideoShotPrompt.js');
    const frame = JSON.stringify(musicVideoFrameModelInput(saved, { sceneId: 's1', prompt: 'Keeper holds the Lantern on the quay', shotSheet: { objectIds: ['cs-prop-lantern'] } }));
    expect(frame).toContain('clear glass');
    expect(frame).not.toContain('cracked glass');

    // A later Regenerate with no notes compares against the corrected plan: no image is stale.
    const { currentImagePlan } = await import('./castAndSetsDispatch.js');
    const { affectedImageKeys } = await import('./castAndSetsPlan.js');
    expect(affectedImageKeys(saved.castAndSets.plan, (await currentImagePlan(saved, saved.castAndSets.direction)).plan)).toEqual([]);
  });

  it('keeps an approval whose inputs the words do not touch, and refuses a check-in that is not idle', async () => {
    const project = await built();
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({})).status).toBe(200);
    const before = await current(project.id);
    const res = await request(app).patch(`/api/music-video/${project.id}${WORDS}`).send({ look: 'Grainy dusk light' });
    expect(res.status).toBe(200);
    const saved = await current(project.id);
    expect(saved.castAndSets).toMatchObject({ status: 'approved', approvedInputs: before.castAndSets.approvedInputs });
    expect(saved.castAndSets.direction.look).toBe('Grainy dusk light');
    expect(imagesOf(saved)).toEqual(imagesOf(before));

    expect((await request(app).patch(`/api/music-video/${project.id}${WORDS}`).send({ look: 'Grainy dusk light' })).status).toBe(422);
    await projects.mutateProjectRecord(project.id, (p) => ({ project: { ...p, castAndSets: { ...p.castAndSets, status: 'imaging' } } }));
    const busy = await request(app).patch(`/api/music-video/${project.id}${WORDS}`).send({ look: 'Another look' });
    expect(busy.status).toBe(409);
    expect(busy.body.code || busy.body.error?.code).toBe('CAST_SETS_NOT_IN_REVIEW');
  });
});

it('carries unresolved targeted production feedback into regeneration without resolving the human decision', async () => {
  const project = await seed();
  await service.startCastAndSets(project.id);
  await runTo(project.id, 'review');
  await projects.mutateProjectRecord(project.id, current => ({ project: { ...current,
    productionReview: { feedback: [
      { id: 'feedback-open', stage: 'art', target: 'cast:keeper', text: 'Use a wider composition and a stronger silhouette', decision: 'request-changes' },
      { id: 'feedback-closed', stage: 'art', target: 'environment:harbor', text: 'Obsolete resolved direction', decision: 'comment', resolvedAt: '2026-01-01T00:00:00.000Z' },
    ] },
  } }));
  await service.regenerateCastAndSets(project.id);
  await runTo(project.id, 'review');
  expect(runPrompt).toHaveBeenCalledTimes(2);
  const prompt = runPrompt.mock.calls[1][0].prompt;
  expect(prompt).toContain('cast:keeper');
  expect(prompt).toContain('Use a wider composition and a stronger silhouette');
  expect(prompt).not.toContain('Obsolete resolved direction');
  const revised = await current(project.id);
  expect(revised.productionReview.feedback[0].resolvedAt).toBeUndefined();
});


it('names the Casting changes since the sheet was built, and an image update clears them', async () => {
  // One linked character exercises a changed reference; the large fixed-cast
  // fixtures above cover sheet assembly and approval for a larger roster.
  onDisk('anika.png');
  const project = await seed({
    concept: { prompt: 'a vigil', subjects: [
      { id: 'mvc-anika', kind: 'character', name: 'Anika', role: 'supporting', ingredientId: 'cat-anika' },
    ] },
  });
  runPrompt.mockResolvedValue({ text: JSON.stringify({ ...DIRECTION, cast: [{ name: 'Anika', description: 'Anika as written' }] }) });
  const records = {
    'cat-anika': { id: 'cat-anika', type: 'character', name: 'Anika', payload: {} },
    'cat-new': { id: 'cat-new', type: 'character', name: 'Zora', payload: {} },
  };
  const media = { 'cat-anika': [{ mediaKey: 'anika.png', kind: 'portrait' }] };
  const catalog = {
    getIngredient: async (id) => records[id] || null,
    listMediaForIngredient: async (id) => media[id] || [],
  };
  service.__setCastAndSetsDepsForTests(testDeps({ catalog }));
  await service.startCastAndSets(project.id);
  await runTo(project.id, 'review');
  const { artifactId } = (await current(project.id)).castAndSets;
  const sheet = await request(app).get(`/api/music-video/${project.id}/dev-artifacts/${artifactId}/file`);
  expect(sheet.status).toBe(200);
  expect(sheet.text).toContain('Anika');
  const changes = async () => (await request(app).get(`/api/music-video/${project.id}/cast-and-sets/casting-changes`)).body.changes;
  expect(await changes()).toBeNull();
  // Approval files the sheet's own images as references; they are not a Casting change.
  expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({})).status).toBe(200);
  expect(await changes()).toBeNull();

  // A new Casting image for a linked character, and a newly linked character with no sheet.
  onDisk('anika-new.png');
  media['cat-anika'] = [{ mediaKey: 'anika-new.png', kind: 'portrait' }];
  await projects.mutateProjectRecord(project.id, (p) => ({ project: { ...p, concept: { ...p.concept, subjects: [...p.concept.subjects,
    { id: 'mvc-new', kind: 'character', name: 'Zora', role: 'supporting', description: 'Zora from the catalog', ingredientId: 'cat-new' }] } } }));
  expect(await changes()).toEqual({ images: [{ key: 'cast:anika', label: expect.stringContaining('Anika') }], cast: ['Zora'] });

  // Updating that image re-renders it on the new Casting image; only the missing sheet remains.
  expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/regenerate`).send({ keys: ['cast:anika'] })).status).toBe(202);
  await runTo(project.id, 'review');
  expect(jobs.findLast((j) => keyOf(j) === 'cast:anika').params.referenceImagePaths.map((p) => p.split(/[\\/]/).pop())).toEqual(['anika-new.png']);
  expect(await changes()).toEqual({ images: [], cast: ['Zora'] });

  // A direction note adds the missing character and keeps the director's standing feedback.
  await projects.mutateProjectRecord(project.id, (p) => ({ project: { ...p, castAndSets: { ...p.castAndSets, feedback: [{ id: 'fb-keep', text: 'Keep it moody', at: '2026-01-01T00:00:00.000Z', revision: 1 }] } } }));
  const prompts = runPrompt.mock.calls.length;
  expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/regenerate`).send({ notes: [{ text: 'Add Zora to the cast from Casting, each with a cast sheet.' }] })).status).toBe(202);
  await until(async () => runPrompt.mock.calls.length > prompts, 'the revised direction');
  await runTo(project.id, 'review');
  expect(runPrompt.mock.calls.at(-1)[0].prompt).toContain('Keep it moody');
  const saved = await current(project.id);
  expect(saved.castAndSets.direction.cast.map((c) => c.name)).toContain('Zora');
  expect(saved.castAndSets.feedback.map((f) => f.id)).toEqual(['fb-keep']);
  expect(await changes()).toBeNull();
});

// These regressions uniquely pin image-content review at the generation/approval boundary.
describe('editing a saved Cast & Sets image', () => {
  beforeEach(() => service.__setCastAndSetsDepsForTests(testDeps({ getSettings: async () => ({ imageGen: { codex: { enabled: true } } }) })));
  const editUrl = (id, action = 'edit-image') => `/api/music-video/${id}/cast-and-sets/${action}`;
  async function ready() {
    onDisk('extra-style.png');
    const project = await seed({ styleReferences: [{ imageId: 'extra-style.png' }] });
    await service.startCastAndSets(project.id);
    await runTo(project.id, 'review');
    await service.__settleCastAndSetsForTests();
    return current(project.id);
  }
  async function requestEdit(project, instruction = 'Remove the lantern only') {
    return request(app).post(editUrl(project.id)).send({ key: 'character', revision: project.castAndSets.revision,
      imageId: project.castAndSets.images.character.imageId, instruction });
  }
  async function landEdit(project, job, filename = 'example-image-edit.png') {
    writeFileSync(join(IMAGES(), filename), PNG);
    return service.onCastAndSetsImageSettled({ projectId: project.id, key: 'character', jobId: job.id,
      editRequestId: job.params.musicVideo.castAndSets.editRequestId, filename,
      revision: job.params.musicVideo.castAndSets.revision,
      productionRunId: job.params.musicVideo.productionRunId, productionStepKey: job.params.musicVideo.productionStepKey });
  }

  it('adopts gallery and history takes through the route, syncing only the chosen reference and retaining it on re-approval', async () => {
    let project = await ready();
    await service.approveCastAndSets(project.id);
    project = await current(project.id);
    const old = project.castAndSets.images.character.imageId;
    const count = jobs.length;
    onDisk('chosen-gallery.png');
    for (const imageId of ['chosen-gallery.png', old]) {
      const before = await current(project.id);
      const selected = await request(app).post(editUrl(project.id, 'use-image')).send({ key: 'character', imageId });
      expect(selected.status).toBe(202);
      expect(selected.body.project.visualSpec.references.find((ref) => ref.id === 'mvr-cs-character').imageId).toBe(imageId);
      expect(selected.body.project.visualSpec.references.filter((ref) => ref.id !== 'mvr-cs-character'))
        .toEqual(before.visualSpec.references.filter((ref) => ref.id !== 'mvr-cs-character'));
      expect(selected.body.project.castAndSets.images.character).toMatchObject({ imageId, inspection: null, inspectionAcknowledgement: null, submittedPrompt: null });
      await service.__settleCastAndSetsForTests();
      const saved = await current(project.id);
      expect(saved.castAndSets.status).toBe('review');
      expect(saved.castAndSets.images.character.history).toContain(before.castAndSets.images.character.imageId);
      expect(saved.castAndSets.images.character.history).not.toContain(imageId);
      expect(saved.castAndSets.images.character.inspection.inputs.imageId).toBe(imageId);
      const approved = await request(app).post(editUrl(project.id, 'approve')).send({});
      expect(approved.status).toBe(200);
      expect(approved.body.project.visualSpec.references).toEqual(saved.visualSpec.references);
    }
    expect(jobs).toHaveLength(count);
  });

  it('keeps a chosen image reviewable when catalog synchronization is unavailable', async () => {
    const project = await ready();
    const syncCatalogImage = vi.fn(async () => { throw new Error('Example catalog outage'); });
    service.__setCastAndSetsDepsForTests(testDeps({ syncCatalogImage }));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    onDisk('chosen-gallery.png');
    const selected = await request(app).post(editUrl(project.id, 'use-image')).send({ key: 'character', imageId: 'chosen-gallery.png' });
    expect(selected.status).toBe(202);
    await service.__settleCastAndSetsForTests();
    const saved = await current(project.id);
    expect(saved.castAndSets.status).toBe('review');
    expect(saved.castAndSets.images.character.imageId).toBe('chosen-gallery.png');
    expect(saved.visualSpec.references.find((ref) => ref.id === 'mvr-cs-character').imageId).toBe('chosen-gallery.png');
    expect(syncCatalogImage).toHaveBeenCalledWith(project.id, 'character');
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('approval will retry'));
    logged.mockRestore();
  });

  it('refuses invalid, missing and unauthorized selections without mutating the stage', async () => {
    const project = await ready();
    onDisk('chosen-gallery.png');
    const url = editUrl(project.id, 'use-image');
    expect((await request(app).post(url).send({ key: 'character', imageId: 42 })).status).toBe(400);
    expect((await request(app).post(url).send({ key: 'missing-slot', imageId: 'chosen-gallery.png' })).status).toBe(404);
    expect((await request(app).post(url).send({ key: 'character', imageId: 'missing.png' })).status).toBe(404);
    expect((await request(app).post(url).set('x-test-auth-method', 'peer-credential').send({ key: 'character', imageId: 'chosen-gallery.png' })).status).toBe(403);
    expect((await current(project.id)).castAndSets).toEqual(project.castAndSets);
  });

  it('edits only the displayed image, previews without replacing it, and publishes only after acceptance and approval', async () => {
    let project = await ready();
    await projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current,
      automation: { ...current.automation, checkins: { castAndSets: 'auto' } } } }));
    await service.approveCastAndSets(project.id);
    project = await current(project.id);
    const before = project.castAndSets;
    const count = jobs.length;
    const instruction = '  Remove the lantern only.\nKeep the face exactly as it is.  ';
    const preview = await request(app).post(editUrl(project.id, 'edit-image-preview')).send({ key: 'character', revision: before.revision, imageId: before.images.character.imageId, instruction });
    expect(preview.status).toBe(200);
    expect(preview.body.sentPrompt).toContain(instruction);
    const firewall = 'Anatomical identity firewall: preserve head shape, bone structure, jaw and chin, cheekbones, eye shape, spacing and tilt, iris color, brow shape, nose, mouth width, ears, skin tone and finish, body build and proportions, and existing identity markers in their exact positions unless specifically targeted by the edit instruction';
    expect(preview.body.sentPrompt).toContain(firewall);
    expect(preview.body.promptAdditions).toContainEqual(expect.objectContaining({ text: expect.stringContaining(firewall) }));
    expect(preview.body.promptAdditions).toContainEqual(expect.objectContaining({ id: 'cast-sets-image-edit' }));
    expect(jobs).toHaveLength(count);
    const rendered = await requestEdit(project, instruction);
    expect(rendered.status).toBe(202);
    expect(jobs).toHaveLength(count + 1);
    const job = jobs.at(-1);
    expect(job.params.initImagePath).toBe(join(IMAGES(), before.images.character.imageId));
    expect(job.params.referenceImagePaths).toBeUndefined();
    expect(job.params.prompt.endsWith(instruction)).toBe(true);
    expect(rendered.body.project.castAndSets.images.character.edit.modelInput.sentPrompt).toBe(preview.body.sentPrompt);
    expect(job.params.prompt).toContain(firewall);
    expect(job.params.promptAdditions).toEqual([expect.objectContaining({ id: 'cast-sets-image-edit' })]);
    expect(rendered.body.project.castAndSets.status).toBe('approved');
    expect(rendered.body.project.castAndSets.images.character.imageId).toBe(before.images.character.imageId);
    expect(await landEdit(project, job)).toBe(true);
    expect(await landEdit(project, job)).toBe(false);
    let saved = await current(project.id);
    expect(saved.castAndSets.images.character).toMatchObject({ imageId: before.images.character.imageId,
      edit: { status: 'done', imageId: 'example-image-edit.png', instruction } });
    const decision = { key: 'character', requestId: job.params.musicVideo.castAndSets.editRequestId };
    const accepted = await request(app).post(editUrl(project.id, 'accept-image-edit')).send(decision);
    expect(accepted.status).toBe(202);
    await service.__settleCastAndSetsForTests();
    saved = await current(project.id);
    expect(saved.castAndSets.status).toBe('review');
    expect(saved.castAndSets.revision).toBe(before.revision + 1);
    expect(jobs).toHaveLength(count + 1);
    expect(saved.castAndSets.images.character).toMatchObject({ imageId: 'example-image-edit.png',
      submittedPrompt: preview.body.sentPrompt, submittedRevision: before.revision + 1,
      submittedReferences: [{ kind: 'image', filename: before.images.character.imageId }], inspectionAcknowledgement: null });
    expect(saved.castAndSets.images.character.history).toContain(before.images.character.imageId);
    expect(saved.castAndSets.images.character.inspection.inputs.planPrompt).toContain(instruction.trim());
    expect(saved.castAndSets.images.character.inspection.inputs.imageId).toBe('example-image-edit.png');
    for (const key of Object.keys(before.images).filter((key) => key !== 'character')) {
      expect(saved.castAndSets.images[key]).toEqual(before.images[key]);
    }
    expect(saved.visualSpec.references.find((ref) => ref.id === 'mvr-cs-character').imageId).toBe(before.images.character.imageId);
    const approved = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({});
    expect(approved.status).toBe(200);
    expect(approved.body.project.visualSpec.references.find((ref) => ref.id === 'mvr-cs-character').imageId).toBe('example-image-edit.png');
    expect(approved.body.project.concept.subjects.find((subject) => subject.role === 'protagonist')).toMatchObject({ name: 'Keeper' });
  });

  it('validates instructions, refuses remote host control and stale sources, and ignores discarded or superseded completions', async () => {
    const project = await ready();
    const input = { key: 'character', revision: project.castAndSets.revision,
      imageId: project.castAndSets.images.character.imageId, instruction: 'Change the sleeve' };
    for (const instruction of ['  ', 'x'.repeat(2001)]) {
      expect((await request(app).post(editUrl(project.id)).send({ ...input, instruction })).status).toBe(400);
    }
    expect((await request(app).post(editUrl(project.id)).set('x-test-auth-method', 'basic').send(input)).status).toBe(403);
    expect((await request(app).post(editUrl(project.id)).send({ ...input, imageId: 'unrelated.png' })).status).toBe(409);
    const rendered = await requestEdit(project);
    expect(rendered.status).toBe(202);
    const job = jobs.at(-1);
    expect((await requestEdit(project)).status).toBe(409);
    const decision = { key: 'character', requestId: job.params.musicVideo.castAndSets.editRequestId };
    expect((await request(app).post(editUrl(project.id, 'discard-image-edit')).send(decision)).status).toBe(200);
    expect(await landEdit(project, job)).toBe(false);
    expect((await current(project.id)).castAndSets.images.character.imageId).toBe(input.imageId);
    expect((await request(app).post(editUrl(project.id)).set('x-test-auth-method', 'session').send(input)).status).toBe(202);
    const newer = jobs.at(-1);
    await landEdit(project, newer);
    // Another slot's accept bumps the stage revision without staling this edit; only its own image changing does.
    await projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current,
      castAndSets: { ...current.castAndSets, revision: current.castAndSets.revision + 1,
        images: { ...current.castAndSets.images, character: { ...current.castAndSets.images.character,
          submittedRevision: current.castAndSets.revision + 1 } } } } }));
    expect((await request(app).post(editUrl(project.id, 'accept-image-edit')).send({ key: 'character', requestId: newer.params.musicVideo.castAndSets.editRequestId })).status).toBe(409);
    expect((await current(project.id)).castAndSets.images.character.imageId).toBe(input.imageId);
  });

  it('discards a legacy image edit and publishes the updated project, while refusing catalog check-ins', async () => {
    const project = await ready();
    const requested = await requestEdit(project);
    expect(requested.status).toBe(202);
    const job = jobs.at(-1);
    await landEdit(project, job);
    const requestId = job.params.musicVideo.castAndSets.editRequestId;
    const events = [];
    const capture = (event) => { if (event.projectId === project.id) events.push(event); };
    musicVideoEvents.on('cast-and-sets', capture);
    onTestFinished(() => musicVideoEvents.off('cast-and-sets', capture));

    const discarded = await request(app).post(editUrl(project.id, 'discard-image-edit')).send({ key: 'character', requestId });
    expect(discarded.status).toBe(200);
    expect(discarded.body.project.castAndSets.images.character.edit).toBeNull();
    expect(events.at(-1).project.castAndSets.images.character.edit).toBeNull();

    await projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current,
      castAndSets: { ...current.castAndSets, source: 'catalog', status: 'review' } } }));
    const refused = await request(app).post(editUrl(project.id, 'discard-image-edit')).send({ key: 'character', requestId });
    expect(refused.status).toBe(409);
    expect(refused.body.code || refused.body.error?.code).toBe('CAST_SETS_CATALOG_ONLY');
  });

  it('charges an active run before queueing and settles a discarded edit without stranding its budget step', async () => {
    const { project, run } = await productionCheckin({ maxGenerations: 30, spendCapUsd: 10 });
    await runTo(project.id, 'review');
    await service.__settleCastAndSetsForTests();
    let saved = await current(project.id);
    const generations = saved.productionRuns[0].usage.generations;
    await projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current,
      productionRuns: current.productionRuns.map((record) => ({ ...record, limits: { ...record.limits, maxGenerations: generations } })) } }));
    const before = jobs.length;
    expect((await requestEdit(await current(project.id))).status).toBe(409);
    expect(jobs).toHaveLength(before);
    await projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current,
      productionRuns: current.productionRuns.map((record) => ({ ...record, limits: { ...record.limits, maxGenerations: 30 } })) } }));
    saved = await current(project.id);
    expect((await requestEdit(saved)).status).toBe(202);
    const job = jobs.at(-1);
    expect(job.params.musicVideo.productionRunId).toBe(run.id);
    const charged = (await current(project.id)).productionRuns[0];
    expect(charged.usage.generations).toBe(generations + 1);
    const decision = { key: 'character', requestId: job.params.musicVideo.castAndSets.editRequestId };
    await request(app).post(editUrl(project.id, 'discard-image-edit')).send(decision);
    expect(await landEdit(project, job)).toBe(true);
    const completed = (await current(project.id)).productionRuns[0];
    expect(completed.steps.find((step) => step.key === job.params.musicVideo.productionStepKey)).toMatchObject({ status: 'completed', jobId: job.id });
    expect(completed.usage.generations).toBe(generations + 1);
    expect((await requestEdit(await current(project.id))).status).toBe(202);
    const missing = jobs.at(-1);
    await service.onCastAndSetsImageSettled({ projectId: project.id, key: 'character', jobId: missing.id,
      editRequestId: missing.params.musicVideo.castAndSets.editRequestId, filename: 'missing-edit-result.png',
      productionRunId: run.id, productionStepKey: missing.params.musicVideo.productionStepKey });
    const rejected = await current(project.id);
    expect(rejected.castAndSets.images.character.edit).toMatchObject({ status: 'failed', imageId: null });
    expect(rejected.productionRuns[0].steps.find((step) => step.key === missing.params.musicVideo.productionStepKey).status).toBe('failed');
  });

  describe('keeping what the director fixed or chose (#24571)', () => {
    async function acceptedEdit() {
      const project = await ready();
      const rendered = await requestEdit(project);
      expect(rendered.status).toBe(202);
      const job = jobs.at(-1);
      await landEdit(project, job);
      const accepted = await request(app).post(editUrl(project.id, 'accept-image-edit'))
        .send({ key: 'character', requestId: job.params.musicVideo.castAndSets.editRequestId });
      expect(accepted.status).toBe(202);
      await service.__settleCastAndSetsForTests();
      return current(project.id);
    }

    it('stores the plan prompt a rebuild produces, pins the slot and keeps the edit through a direction edit', async () => {
      const edited = await acceptedEdit();
      const character = edited.castAndSets.images.character;
      expect(character).toMatchObject({ imageId: 'example-image-edit.png', pinned: 'edit' });
      expect(edited.castAndSets.plan.character.prompt).toContain('Revision: Remove the lantern only');
      expect(edited.castAndSets.plan.character.prompt).not.toContain('Accepted image edit');
      expect(character.submittedPrompt).toContain('Remove the lantern only');
      const count = jobs.length;
      await service.editCastAndSetsDirection(edited.id, { sets: [{ id: 'harbor', description: 'a wet stone quay at dawn' }] });
      await service.__settleCastAndSetsForTests();
      const after = await current(edited.id);
      expect(after.castAndSets.images.character).toMatchObject({ imageId: 'example-image-edit.png', pinned: 'edit' });
      expect(jobs.slice(count).every((job) => job.params.musicVideo.castAndSets.key !== 'character')).toBe(true);
    });

    it('leaves the edited image alone when another image is regenerated by key', async () => {
      const edited = await acceptedEdit();
      const count = jobs.length;
      await service.regenerateCastAndSets(edited.id, { keys: ['looks'] });
      await service.__settleCastAndSetsForTests();
      expect(jobs.slice(count).map((job) => job.params.musicVideo.castAndSets.key)).not.toContain('character');
      expect((await current(edited.id)).castAndSets.images.character).toMatchObject({ imageId: 'example-image-edit.png', pinned: 'edit' });
    });

    it('keeps edited and chosen images through a bare Regenerate, then re-renders and unpins a pinned key named in keys', async () => {
      const edited = await acceptedEdit();
      onDisk('chosen-gallery.png');
      const chosen = await request(app).post(editUrl(edited.id, 'use-image')).send({ key: 'expressions', imageId: 'chosen-gallery.png' });
      expect(chosen.status).toBe(202);
      await service.__settleCastAndSetsForTests();
      expect((await current(edited.id)).castAndSets.images.expressions.pinned).toBe('picked');
      const count = jobs.length;
      const sent = await request(app).post(editUrl(edited.id, 'regenerate')).send();
      expect(sent.status).toBe(202);
      await runTo(edited.id, 'review');
      const rendered = jobs.slice(count).map((job) => job.params.musicVideo.castAndSets.key);
      expect(rendered).not.toContain('character');
      expect(rendered).not.toContain('expressions');
      expect(rendered).toContain('looks');
      let saved = await current(edited.id);
      expect(saved.castAndSets.images.character).toMatchObject({ imageId: 'example-image-edit.png', pinned: 'edit' });
      expect(saved.castAndSets.images.expressions).toMatchObject({ imageId: 'chosen-gallery.png', pinned: 'picked' });
      const again = jobs.length;
      await service.regenerateCastAndSets(edited.id, { keys: ['character'] });
      await runTo(edited.id, 'review');
      expect(jobs.slice(again).map((job) => job.params.musicVideo.castAndSets.key)).toContain('character');
      saved = await current(edited.id);
      expect(saved.castAndSets.images.character.pinned).toBeUndefined();
    });
  });

  describe('when the project\'s image tools change after the check-in was built', () => {
    const setTools = (project, tools) => projects.mutateProjectRecord(project.id, (p) => ({ project: { ...p, automation: { ...p.automation, tools } } }));
    const honorPreferred = async (_project, { preferred } = {}) => ({ mode: preferred?.mode || 'codex', model: null });
    beforeEach(() => service.__setCastAndSetsDepsForTests(testDeps({
      getSettings: async () => ({ imageGen: { codex: { enabled: true }, fal: { enabled: true } } }), resolveRoute: honorPreferred })));

    it('queues the edit on an allowed edit-capable tool without rewriting the stored route', async () => {
      const project = await ready();
      const stored = project.castAndSets.route;
      await setTools(project, ['image:fal']);
      const count = jobs.length;
      const sent = await requestEdit(await current(project.id));
      expect(sent.status).toBe(202);
      expect(jobs).toHaveLength(count + 1);
      expect(jobs.at(-1).params.mode).toBe('fal');
      const saved = await current(project.id);
      expect(saved.castAndSets.images.character.edit.modelInput.route).toEqual({ mode: 'fal', model: null });
      expect(saved.castAndSets.route).toEqual(stored);
    });

    it('refuses without queueing when no allowed tool can edit an input image', async () => {
      const project = await ready();
      await setTools(project, ['image:external']);
      const count = jobs.length;
      const refused = await requestEdit(await current(project.id));
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('CAST_SETS_EDIT_UNSUPPORTED');
      expect(refused.body.error).toContain('external');
      expect(jobs).toHaveLength(count);
      expect((await current(project.id)).castAndSets.images.character.edit).toBeUndefined();
    });

    it('keeps the stored route while the tools still allow it', async () => {
      const project = await ready();
      await setTools(project, [`image:${project.castAndSets.route.mode}`, 'image:fal']);
      expect((await requestEdit(await current(project.id))).status).toBe(202);
      expect(jobs.at(-1).params.mode).toBe(project.castAndSets.route.mode);
    });
  });
});
