import { describe, it, expect, vi, onTestFinished } from 'vitest';
import {
  ROOT,
  projects,
  service,
  musicVideoEvents,
  app,
  PNG,
  DIRECTION,
  jobs,
  queueJob,
  enqueue,
  heldWorkReleases,
  runPrompt,
  keyOf,
  current,
  until,
  land,
  runTo,
  seed,
  testDeps,
  productionCheckin,
} from './castAndSetsService.testFixtures.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from '../../../lib/testHelper.js';

describe('Cast & Sets background stage ownership', () => {
  const directionAnswer = { text: JSON.stringify(DIRECTION) };

  it.each([
    ['skip', 'success'], ['skip', 'failure'],
    ['rebuild', 'success'], ['rebuild', 'failure'],
    ['catalog', 'success'], ['catalog', 'failure'],
  ])('keeps the stage after %s when earlier direction returns %s', async (action, outcome) => {
    const entered = Promise.withResolvers();
    const result = Promise.withResolvers();
    heldWorkReleases.add(() => result.resolve(directionAnswer));
    runPrompt.mockImplementationOnce(() => {
      entered.resolve();
      return result.promise;
    });
    const project = await seed({ mediaMode: 'code-only', visualSpec: null });
    const url = `/api/music-video/${project.id}/cast-and-sets`;
    expect((await request(app).post(url).send({})).status).toBe(202);
    await entered.promise;
    expect((await request(app).post(`${url}/skip`).send({})).body.stage.status).toBe('skipped');
    if (action === 'catalog') expect((await request(app).post(`${url}/catalog`).send({})).body.stage.source).toBe('catalog');
    if (action === 'rebuild') {
      runPrompt.mockResolvedValueOnce({ text: JSON.stringify({ ...DIRECTION, logline: 'The new direction' }) });
      expect((await request(app).post(url).send({})).body.stage.revision).toBe(2);
      await runTo(project.id, 'review');
    }
    const before = await current(project.id);
    if (outcome === 'success') result.resolve(directionAnswer);
    else result.reject(new Error('Example late provider failure'));
    await service.__settleCastAndSetsForTests();
    expect(await current(project.id)).toEqual(before);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('records a delayed direction failure on the originating active revision', async () => {
    const entered = Promise.withResolvers();
    const result = Promise.withResolvers();
    heldWorkReleases.add(() => result.resolve(directionAnswer));
    runPrompt.mockImplementationOnce(() => {
      entered.resolve();
      return result.promise;
    });
    const project = await seed();
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({})).status).toBe(202);
    await entered.promise;
    result.reject(new Error('Example active provider failure'));
    await service.__settleCastAndSetsForTests();
    expect((await current(project.id)).castAndSets).toMatchObject({
      revision: 1, status: 'failed', failedFromStatus: 'directing', error: 'Example active provider failure',
    });
  });

  it('refunds a skipped image plan and refuses its prepared submissions', async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    heldWorkReleases.add(release.resolve);
    service.__setCastAndSetsDepsForTests(testDeps({
      imageParams: async (_settings, route, common) => {
        entered.resolve();
        await release.promise;
        return { mode: route.mode, ...common };
      },
    }));
    const { project } = await productionCheckin({ maxGenerations: 20 });
    await entered.promise;
    expect((await current(project.id)).productionRuns[0].usage.generations).toBeGreaterThan(0);
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/skip`).send({})).body.stage.status).toBe('skipped');
    const skipped = await current(project.id);
    expect(skipped.productionRuns[0].usage).toEqual({ generations: 0, spentUsd: 0 });
    release.resolve();
    await service.__settleCastAndSetsForTests();
    expect(await current(project.id)).toEqual(skipped);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('settles already submitted image charges without changing a skipped stage', async () => {
    const { project, run } = await productionCheckin({ maxGenerations: 20 });
    await service.__settleCastAndSetsForTests();
    const url = `/api/music-video/${project.id}/cast-and-sets`;
    expect((await request(app).post(`${url}/skip`).send({})).body.stage.status).toBe('skipped');
    const skipped = await current(project.id);
    const [finished, failed] = jobs;
    await land(project.id, [keyOf(finished)]);
    const { castAndSets, productionStepKey } = failed.params.musicVideo;
    expect(await service.onCastAndSetsImageSettled({ projectId: project.id, ...castAndSets,
      jobId: failed.id, error: 'Example late image failure', productionRunId: run.id, productionStepKey })).toBe(false);
    const saved = await current(project.id);
    expect(saved.castAndSets).toEqual(skipped.castAndSets);
    expect(saved.productionRuns[0].usage).toEqual(skipped.productionRuns[0].usage);
    expect(saved.productionRuns[0].steps.find((step) => step.jobId === finished.id).status).toBe('completed');
    expect(saved.productionRuns[0].steps.find((step) => step.jobId === failed.id).status).toBe('failed');
  });

  it('keeps a newer catalog check-in when old sheet rendering finishes', async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    heldWorkReleases.add(release.resolve);
    service.__setCastAndSetsDepsForTests(testDeps({
      sheetImage: async (path) => {
        entered.resolve();
        await release.promise;
        return { mime: 'image/png', bytes: readFileSync(path) };
      },
    }));
    const project = await seed();
    const url = `/api/music-video/${project.id}/cast-and-sets`;
    expect((await request(app).post(url).send({})).status).toBe(202);
    await until(async () => {
      await land(project.id);
      return (await current(project.id)).castAndSets.status === 'assembling';
    }, 'sheet assembly');
    await entered.promise;
    expect((await request(app).post(`${url}/skip`).send({})).body.stage.status).toBe('skipped');
    expect((await request(app).post(`${url}/catalog`).send({})).body.stage.source).toBe('catalog');
    const catalogProject = await current(project.id);
    release.resolve();
    await service.__settleCastAndSetsForTests();
    expect(await current(project.id)).toEqual(catalogProject);
    expect(catalogProject.devArtifacts || []).toEqual([]);
  });
});

describe('Cast & Sets production accounting', () => {
  it.each([
    { maxGenerations: 2 },
    { maxGenerations: 20, spendCapUsd: 0.5 },
  ])('rejects the entire plan before queueing when its limit is insufficient: %j', async (limits) => {
    const { project } = await productionCheckin(limits);
    await until(async () => (await current(project.id)).productionRuns[0].status === 'limit-reached', 'the budget halt');
    const saved = await current(project.id);
    expect(jobs).toHaveLength(0);
    expect(saved.productionRuns[0].usage).toEqual({ generations: 0, spentUsd: 0 });
    expect(saved.productionRuns[0].steps).toHaveLength(0);
    expect(saved.castAndSets.status).toBe('failed');
  });

  it('charges every image once, links its job, and settles completion idempotently', async () => {
    const { project, run } = await productionCheckin({ maxGenerations: 20, spendCapUsd: 5 });
    await runTo(project.id, 'review');
    const saved = await current(project.id);
    const count = Object.keys(saved.castAndSets.plan).length;
    expect(jobs).toHaveLength(count);
    expect(saved.productionRuns[0].usage).toEqual({ generations: count, spentUsd: count * 0.25 });
    expect(saved.productionRuns[0].steps.filter((step) => step.kind === 'checkin')).toHaveLength(count);
    expect(saved.productionRuns[0].steps.filter((step) => step.kind === 'review')).toHaveLength(2);
    expect(Object.values(saved.castAndSets.images).filter((image) => image.inspection.verdict === 'unreviewed')).toHaveLength(count - 2);
    for (const job of jobs) {
      expect(job.params.musicVideo.productionRunId).toBe(run.id);
      expect(saved.productionRuns[0].steps.find((s) => s.key === job.params.musicVideo.productionStepKey))
        .toMatchObject({ status: 'completed', jobId: job.id, kind: 'checkin' });
    }
    const job = jobs[0];
    await service.onCastAndSetsImageSettled({
      projectId: project.id, key: keyOf(job), jobId: job.id, filename: job.id + '.png',
      productionRunId: run.id, productionStepKey: job.params.musicVideo.productionStepKey,
    });
    expect((await current(project.id)).productionRuns[0].usage).toEqual(saved.productionRuns[0].usage);
  });

  it('refunds a refused submission and charges the automatically queued retry', async () => {
    enqueue.mockRejectedValueOnce(new Error('Example queue refusal'));
    const { project } = await productionCheckin({ maxGenerations: 20 });
    await until(async () => (await current(project.id)).productionRuns[0].steps
      .some((step) => step.sceneId === 'character' && step.status === 'queued'), 'the automatically queued retry');
    const before = await current(project.id);
    const count = Object.keys(before.castAndSets.plan).length;
    expect(before.productionRuns[0].usage.generations).toBe(count);
    expect(before.productionRuns[0].steps.filter((s) => s.sceneId === 'character').map((s) => s.status)).toEqual(['refused', 'queued']);
    await land(project.id);
    await runTo(project.id, 'review');
    const after = await current(project.id);
    expect(after.productionRuns[0].usage.generations).toBe(count);
    expect(after.productionRuns[0].steps.filter((s) => s.sceneId === 'character').map((s) => s.status))
      .toEqual(['refused', 'completed']);
  });

  it('refunds an ineligible face-sheet submission and releases the remaining reservations', async () => {
    const { project } = await productionCheckin({ maxGenerations: 20 });
    await runTo(project.id, 'review');
    const before = await current(project.id);
    const previousJobs = jobs.length;
    service.__setCastAndSetsDepsForTests(testDeps({
      imageParams: async (_settings, route, common) => ({ ...common, mode: route.mode,
        ...(common.referenceImagePaths ? { referenceImagePaths: common.referenceImagePaths.slice(0, 1) } : {}) }),
    }));
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/regenerate`).send({ keys: ['expressions', 'looks'] })).status).toBe(202);
    await service.__settleCastAndSetsForTests();
    const saved = await current(project.id);
    expect(saved.castAndSets.status).toBe('failed');
    expect(saved.productionRuns[0].usage).toEqual(before.productionRuns[0].usage);
    expect(saved.productionRuns[0].steps.filter((step) => step.sceneId === 'expressions').map((step) => step.status)).toEqual(['completed', 'refused']);
    expect(saved.productionRuns[0].steps.filter((step) => step.kind === 'checkin' && step.revisionId === '2')
      .map((step) => [step.sceneId, step.status])).toEqual([
      ['expressions', 'refused'], ['looks', 'refused'], ['test:1', 'refused'], ['test:2', 'refused'],
    ]);
    expect(saved.productionRuns[0].steps.filter((step) => step.status === 'reserved')).toHaveLength(0);
    expect(jobs).toHaveLength(previousJobs);
  });

  it('stops instead of rendering an image again when its provider may have billed it', async () => {
    const { project, run } = await productionCheckin({ maxGenerations: 20 });
    await until(() => jobs.length > 0, 'the first image job');
    const [job] = jobs;
    const { castAndSets, productionStepKey } = job.params.musicVideo;
    const error = 'fal.ai did not finish within 600s. This render may be billed: look for request-1 in your fal.ai account before you render it again';
    await service.onCastAndSetsImageSettled({ projectId: project.id, key: keyOf(job), revision: castAndSets.revision, jobId: job.id, error, status: 'failed', productionRunId: run.id, productionStepKey });
    await service.__settleCastAndSetsForTests();
    expect(jobs.filter((entry) => keyOf(entry) === keyOf(job))).toHaveLength(1);
    expect((await current(project.id)).castAndSets).toMatchObject({ status: 'failed', stopReason: expect.stringContaining('may be billed') });
  });

  it.each([1, 2])('settles the final pending image after %i transient queue refusal(s)', async (refusals) => {
    const { project } = await productionCheckin({ maxGenerations: 20 });
    await runTo(project.id, 'review');
    const before = await current(project.id);
    const previousJobs = jobs.length;
    enqueue.mockClear();
    for (let i = 0; i < refusals; i += 1) enqueue.mockRejectedValueOnce(new Error('Temporary queue refusal'));

    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/regenerate`).send({ keys: ['expressions'] })).status).toBe(202);
    await service.__settleCastAndSetsForTests();
    const saved = await current(project.id);
    const steps = saved.productionRuns[0].steps.filter((step) => step.sceneId === 'expressions' && step.revisionId === '2');
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(saved.productionRuns[0].steps.filter((step) => step.status === 'reserved')).toHaveLength(0);
    if (refusals === 1) {
      expect(saved.castAndSets).toMatchObject({ status: 'imaging', images: { expressions: { status: 'queued', failures: 1 } } });
      expect(steps.map((step) => step.status)).toEqual(['refused', 'queued']);
      expect(saved.productionRuns[0].usage.generations).toBe(before.productionRuns[0].usage.generations + 1);
      expect(saved.productionRuns[0].usage.spentUsd).toBe(before.productionRuns[0].usage.spentUsd + 0.25);
      expect(jobs).toHaveLength(previousJobs + 1);
      await runTo(project.id, 'review');
      const completed = await current(project.id);
      expect(completed.productionRuns[0].steps.filter((step) => step.sceneId === 'expressions' && step.revisionId === '2')
        .map((step) => step.status)).toEqual(['refused', 'completed']);
    } else {
      expect(saved.castAndSets).toMatchObject({ status: 'failed', images: { expressions: { status: 'failed', failures: 2 } } });
      expect(saved.castAndSets.stopReason).toMatch(/failed twice: Temporary queue refusal/);
      expect(steps.map((step) => step.status)).toEqual(['refused', 'refused']);
      expect(saved.productionRuns[0].usage).toEqual(before.productionRuns[0].usage);
      expect(jobs).toHaveLength(previousJobs);
    }
  });

  it('charges failed queued jobs and their retry, and refunds images skipped before submission', async () => {
    const { project, run } = await productionCheckin({ maxGenerations: 20 });
    await until(async () => jobs.length === 4, 'the initial images');
    const job = jobs.find((j) => keyOf(j) === 'character');
    job.landed = true;
    await service.onCastAndSetsImageSettled({
      projectId: project.id, key: keyOf(job), jobId: job.id, error: 'Example render failure',
      productionRunId: run.id, productionStepKey: job.params.musicVideo.productionStepKey,
    });
    await until(async () => jobs.length === 5, 'the retry');
    const saved = await current(project.id);
    const count = Object.keys(saved.castAndSets.plan).length;
    expect(saved.productionRuns[0].usage.generations).toBe(count + 1);
    await service.skipCastAndSets(project.id);
    const skipped = await current(project.id);
    expect(skipped.productionRuns[0].usage.generations).toBe(5);
    expect(skipped.productionRuns[0].steps.filter((s) => s.status === 'reserved')).toHaveLength(0);
  });
});

describe('Cast & Sets restart presentation (#9940)', () => {
  it('project reads mark a working stage a restart unpinned as interrupted — but never store the flag', async () => {
    const project = await seed();
    const pin = (processId) => projects.mutateProjectRecord(project.id, (record) => ({
      project: { ...record, castAndSets: { ...(record.castAndSets || { revision: 1, status: 'imaging' }), processId } },
    }));
    await pin('proc-before-restart');
    // The client has no way to know the server's process id, so the read must say it.
    const one = await request(app).get(`/api/music-video/${project.id}`);
    expect(one.body.castAndSets).toMatchObject({ status: 'imaging', interrupted: true });
    // The paged list carries full records, presented the same way.
    const list = await request(app).get('/api/music-video?limit=50');
    expect(list.body.items.find((p) => p.id === project.id).castAndSets.interrupted).toBe(true);

    await pin(service.__castAndSetsProcessId());
    const live = await request(app).get(`/api/music-video/${project.id}`);
    expect(live.body.castAndSets.interrupted).toBe(false);
    // Derived for the reader only: the record on disk stays the source of truth.
    expect((await current(project.id)).castAndSets).not.toHaveProperty('interrupted');
  });
});

it('directs on the resolved LLM route: the brief and request pins reach the resolver, effort reaches the run, and the route is recorded (#9545)', async () => {
  const route = { providerId: 'claude-tui', model: 'opus', effort: 'high', transport: 'tui', source: 'brief' };
  const resolveProvider = vi.fn(async () => ({ provider: { id: 'claude-tui', enabled: true }, selectedModel: 'opus', route }));
  service.__setCastAndSetsDepsForTests(testDeps({ resolveProvider }));
  const llm = { providerId: 'claude-tui', model: 'opus', effort: 'high' };
  const project = await seed({ automation: { tools: ['image:codex'], llm } });

  const started = await request(app).post(`/api/music-video/${project.id}/cast-and-sets`).send({ effort: 'low' });
  expect(started.status).toBe(202);
  await runTo(project.id, 'review');

  expect(resolveProvider).toHaveBeenCalledWith(expect.objectContaining({ effort: 'low', automation: expect.objectContaining({ llm }) }));
  expect(runPrompt).toHaveBeenCalledWith(expect.objectContaining({ source: 'music-video-cast-sets', model: 'opus', effort: 'high' }));
  expect((await current(project.id)).automation.routes.castAndSets).toMatchObject({ providerId: 'claude-tui', transport: 'tui', effort: 'high' });
});

it('uses project moodboard style images for Cast & Sets without a linked board', async () => {
  const project = await seed({ visualSpec: null, styleReferences: [{ imageId: 'style.png', caption: 'silver grain' }] });
  const snapshots = [];
  const onStage = (event) => { if (event.projectId === project.id) snapshots.push(event.project.castAndSets); };
  musicVideoEvents.on('cast-and-sets', onStage);
  onTestFinished(() => musicVideoEvents.off('cast-and-sets', onStage));
  await service.startCastAndSets(project.id);
  await runTo(project.id, 'review');
  expect(jobs[0].params.referenceImagePaths.some((p) => p.endsWith('style.png'))).toBe(true);
  expect(jobs[0].params.prompt).toContain('silver grain');
  const dependent = jobs.find((j) => j.params.referenceImagePaths?.length > 1);
  expect(dependent.params.referenceImagePaths.at(-1)).toMatch(/style.png$/);
  const firstDispatch = snapshots.find((stage) => Object.values(stage.images).filter((image) => image.jobId).length === 1);
  expect(firstDispatch.images.character).toMatchObject({
    status: 'queued', submittedPrompt: jobs[0].params.prompt, submittedPromptTruncated: false,
    submittedReferences: [{ kind: 'image', filename: 'style.png' }], submittedRevision: 1,
  });
  const saved = (await current(project.id)).castAndSets.images.character;
  expect(saved.submittedPrompt).toBe(jobs[0].params.prompt);
  expect(saved.submittedPrompt).toContain('silver grain');
});

it('ignores a previous revision completion while regeneration has reserved a key but has no job id yet', async () => {
  const project = await seed();
  await service.startCastAndSets(project.id);
  await runTo(project.id, 'review');
  const previous = jobs.find((job) => keyOf(job) === 'character');
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  enqueue.mockImplementationOnce(async (job) => { await held; return queueJob(job); });
  heldWorkReleases.add(release);
  await service.regenerateCastAndSets(project.id, { notes: [{ target: 'character', text: 'Shorter braid' }] });
  await until(async () => (await current(project.id)).castAndSets.images.character.status === 'queued', 'the reserved regeneration');
  const before = (await current(project.id)).castAndSets;
  expect(before.images.character).toMatchObject({ status: 'queued', jobId: null, imageId: `${previous.id}.png` });
  expect(await service.onCastAndSetsImageSettled({
    projectId: project.id, key: 'character', revision: previous.params.musicVideo.castAndSets.revision,
    jobId: previous.id, filename: 'obsolete.png',
  })).toBe(false);
  expect((await current(project.id)).castAndSets).toEqual(before);
  release();
  await runTo(project.id, 'review');
  expect((await current(project.id)).castAndSets.images.character.imageId).not.toBe(`${previous.id}.png`);
});

it('preserves a retained image guide but refuses to activate its references after narrowing to code-only', async () => {
  const project = await seed({ mediaMode: 'code-images', visualSpec: null, productionPolicy: { strategy: 'legacy' } });
  await service.startCastAndSets(project.id);
  await runTo(project.id, 'review');
  const before = await current(project.id);
  expect(before.castAndSets.images.character.imageId).toBeTruthy();
  await projects.updateProject(project.id, { mediaMode: 'code-only' });
  await expect(service.approveCastAndSets(project.id)).rejects.toMatchObject({ code: 'MUSIC_VIDEO_MEDIA_POLICY' });
  const after = await current(project.id);
  expect(after.visualSpec).toBeNull();
  expect(after.castAndSets.status).toBe('review');
  expect(after.castAndSets.images).toEqual(before.castAndSets.images);
  expect(after.devArtifacts).toEqual(before.devArtifacts);
});

it('keeps concurrent check-in completions owned by the project that queued them', async () => {
  const first = await seed();
  const second = await seed();
  await service.startCastAndSets(first.id);
  await until(() => jobs.filter(job => job.params.musicVideo.projectId === first.id).length === 4, 'first project images');
  await service.startCastAndSets(second.id);
  await until(() => jobs.filter(job => job.params.musicVideo.projectId === second.id).length === 4, 'second project images');
  await land(second.id, ['character']);
  expect(jobs.filter(job => job.params.musicVideo.projectId === first.id).some(job => job.landed)).toBe(false);
  await Promise.all([runTo(first.id, 'review'), runTo(second.id, 'review')]);
  for (const project of [first, second]) {
    const stage = (await current(project.id)).castAndSets;
    const character = jobs.find(job => job.params.musicVideo.projectId === project.id && keyOf(job) === 'character');
    expect(stage.images.character.imageId).toBe(`${character.id}.png`);
    expect(stage.status).toBe('review');
  }
});


it('drains a held background submission before shared queue and project fixtures can be reset', async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  heldWorkReleases.add(release.resolve);
  enqueue.mockImplementationOnce(async job => {
    entered.resolve();
    await release.promise;
    return queueJob(job);
  });
  const project = await seed();
  await service.startCastAndSets(project.id);
  await entered.promise;
  let drained = false;
  const drain = service.__settleCastAndSetsForTests().then(() => { drained = true; });
  await Promise.resolve();
  expect(drained).toBe(false);
  release.resolve();
  await drain;
  expect(drained).toBe(true);
  expect(jobs).toHaveLength(4);
  expect((await current(project.id)).castAndSets.images.character.jobId).toBe(jobs[0].id);
  await runTo(project.id, 'review');
});


it('waits for held image embedding and the persisted sheet before assembly settles', async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  heldWorkReleases.add(release.resolve);
  service.__setCastAndSetsDepsForTests(testDeps({
    sheetImage: async path => {
      entered.resolve();
      await release.promise;
      return { mime: 'image/png', bytes: readFileSync(path) };
    },
  }));
  const project = await seed();
  await service.startCastAndSets(project.id);
  const reviewed = runTo(project.id, 'review');
  await entered.promise;
  let drained = false;
  const drain = service.__settleCastAndSetsForTests().then(() => { drained = true; });
  await Promise.resolve();
  expect(drained).toBe(false);
  const assembling = await current(project.id);
  expect(assembling.castAndSets.status).toBe('assembling');
  expect(assembling.devArtifacts || []).toHaveLength(0);
  release.resolve();
  await drain;
  await reviewed;
  const saved = await current(project.id);
  expect(saved.castAndSets.status).toBe('review');
  const artifact = saved.devArtifacts.find(item => item.id === saved.castAndSets.artifactId);
  expect(artifact).toMatchObject({ kind: 'cast-sets', status: 'pending', version: 1 });
  expect(readFileSync(join(ROOT(), artifact.file), 'utf8')).toContain(`data:image/png;base64,${PNG.toString('base64')}`);
});

// A picker must not spend a provider call, and only a changed camera makes the sheet stale.
