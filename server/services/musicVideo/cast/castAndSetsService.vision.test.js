import { describe, it, expect, vi, onTestFinished } from 'vitest';
import {
  ROOT,
  projects,
  service,
  castSetsInspectionInputs,
  app,
  jobs,
  queueJob,
  enqueue,
  heldWorkReleases,
  keyOf,
  current,
  until,
  land,
  runTo,
  seed,
  testDeps,
  DIRECTION,
  productionCheckin,
} from './castAndSetsService.testFixtures.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { request } from '../../../lib/testHelper.js';

describe('Cast & Sets saved-prompt vision admission (#14609)', () => {
  it('inspects standalone images with a verified local vision model instead of a text-only default', async () => {
    const api = { id: 'ollama', type: 'api', endpoint: 'http://localhost:11434/v1', enabled: true, defaultModel: 'qwen3-coder:30b' };
    const providers = await import('../../provider/providers.js');
    const ollama = await import('../../ollamaManager.js');
    const runner = await import('../../promptRunner.js');
    const { resolvePlateReviewer } = await import('../plateReview.js');
    const { reviewCastSetsImage } = await import('./castAndSetsInspection.js');
    const spies = [
      vi.spyOn(providers, 'getAllProviders').mockResolvedValue({ activeProvider: 'ollama', providers: [api] }),
      vi.spyOn(ollama, 'getBaseUrl').mockReturnValue('http://localhost:11434'),
      vi.spyOn(ollama, 'getInstalledModels').mockResolvedValue([{ id: 'qwen3-coder:30b' }, { id: 'gemma3:27b' }]),
      vi.spyOn(ollama, 'getModelCapabilities').mockImplementation(async (id) => id === 'gemma3:27b' ? ['completion', 'vision'] : ['completion', 'tools']),
      vi.spyOn(runner, 'runPromptThroughProvider').mockImplementation(async (args) => {
        await args.beforeExecute({ provider: args.provider, model: args.model });
        return { provider: api, model: args.model, runId: 'vision-run', text: JSON.stringify({ checks:
          ['subject', 'setting', 'empty-set', 'render-quality'].map((id) => ({ id, status: 'pass', note: 'Visible in the image.' })) }) };
      }),
    ];
    onTestFinished(() => spies.forEach((spy) => spy.mockRestore()));
    service.__setCastAndSetsDepsForTests(testDeps({ resolveReviewer: resolvePlateReviewer, reviewImage: reviewCastSetsImage }));
    const project = await seed();
    await service.startCastAndSets(project.id);
    await runTo(project.id, 'review');
    const stage = (await current(project.id)).castAndSets;
    expect(Object.values(stage.images).every((image) => image.inspection.verdict === 'pass' && image.inspection.model === 'gemma3:27b')).toBe(true);
    expect(runner.runPromptThroughProvider).toHaveBeenCalled();
    expect(runner.runPromptThroughProvider.mock.calls.every(([args]) => args.model === 'gemma3:27b' && args.allowFallback === false)).toBe(true);
  });

  it('inspects a re-render without a production run using the API default even when a CLI is active (#14653)', async () => {
    const api = { id: 'vision-api', type: 'api', enabled: true, defaultModel: 'vision-example' };
    const providers = await import('../../provider/providers.js');
    const runner = await import('../../promptRunner.js');
    const { resolvePlateReviewer } = await import('../plateReview.js');
    const { reviewCastSetsImage } = await import('./castAndSetsInspection.js');
    const configured = vi.spyOn(providers, 'getAllProviders').mockResolvedValue({ activeProvider: 'cli', providers: [{ id: 'cli', type: 'cli' }, api] });
    const vision = vi.spyOn(runner, 'runPromptThroughProvider').mockImplementation(async (args) => {
      await args.beforeExecute({ provider: args.provider, model: args.model });
      return { provider: api, model: api.defaultModel, runId: 'vision-run', text: JSON.stringify({ checks:
        ['subject', 'setting', 'empty-set', 'render-quality'].map((id) => ({ id, status: id === 'render-quality' ? 'fail' : 'pass', note: id === 'render-quality' ? 'A stool is fused into the bench.' : 'Matches the saved prompt.' })) }) };
    });
    onTestFinished(() => { configured.mockRestore(); vision.mockRestore(); });
    service.__setCastAndSetsDepsForTests(testDeps({ resolveReviewer: resolvePlateReviewer, reviewImage: reviewCastSetsImage }));
    const project = await seed();
    await service.startCastAndSets(project.id);
    await runTo(project.id, 'review');
    const original = (await current(project.id)).castAndSets.images['set:lab'].imageId;
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/regenerate`).send({ keys: ['set:lab'] })).status).toBe(202);
    await runTo(project.id, 'review');
    const stage = (await current(project.id)).castAndSets;
    expect(stage.productionRunId).toBeFalsy();
    expect(stage.images['set:lab'].imageId).not.toBe(original);
    expect(stage.images['set:lab'].inspection).toMatchObject({ verdict: 'mismatch', providerId: api.id, model: api.defaultModel,
      discrepancy: 'Rendering defect: A stool is fused into the bench.' });
    expect(vision).toHaveBeenLastCalledWith(expect.objectContaining({ provider: { ...api, thinking: false }, model: api.defaultModel, toolFree: true, allowFallback: false }));
  });

  it('flags the wrong location and populated empty plate, then accepts only an explicit exact-image acknowledgement', async () => {
    const reviewed = [];
    service.__setCastAndSetsDepsForTests(testDeps({ reviewImage: async ({ inputs, beforeExecute }) => {
      await beforeExecute();
      reviewed.push(inputs);
      return inputs.key === 'set:lab' ? { verdict: 'mismatch', discrepancy: 'Exterior quay with people; saved prompt requires an empty interior lamp room.' }
        : { verdict: 'pass', discrepancy: '' };
    } }));
    const project = await seed({ automation: { checkins: { castAndSets: 'auto' } } });
    await service.startCastAndSets(project.id);
    await runTo(project.id, 'review');
    const stage = (await current(project.id)).castAndSets;
    const evidence = stage.images['set:lab'].inspection;
    expect(evidence).toMatchObject({ verdict: 'mismatch', attempts: 1, stageRevision: 1,
      inputs: { key: 'set:lab', imageId: stage.images['set:lab'].imageId, planPrompt: stage.plan['set:lab'].prompt,
        submittedPrompt: stage.images['set:lab'].submittedPrompt, imageRevision: 1 } });
    expect(reviewed).toHaveLength(Object.keys(stage.plan).length);
    const html = readFileSync(join(ROOT(), (await current(project.id)).devArtifacts[0].file), 'utf8');
    expect(html).toContain('Vision inspection');
    expect(html).toContain('Exterior quay with people; saved prompt requires an empty interior lamp room.');
    const rejected = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({});
    expect(rejected.status).toBe(409);
    expect(rejected.body.code).toBe('CAST_SETS_INSPECTION_REQUIRED');
    const stale = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/acknowledge-image`).send({ inputs: { ...evidence.inputs, imageId: 'older.png' }, inspectionId: evidence.id });
    expect(stale.status).toBe(409);
    const acknowledged = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/acknowledge-image`).send({ inputs: evidence.inputs, inspectionId: evidence.id });
    expect(acknowledged.status).toBe(200);
    expect(acknowledged.body.project.castAndSets.images['set:lab'].inspectionAcknowledgement).toMatchObject({ inspectionId: evidence.id, reviewer: { kind: 'local' } });
    const peer = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/acknowledge-image`).set('x-test-auth-method', 'peer').send({ inputs: evidence.inputs, inspectionId: evidence.id });
    expect(peer.status).toBe(403);
    const auth = await import('../../auth.js');
    const { settingsEvents } = await import('../../settings.js');
    const session = await auth.createSession({ label: 'agent' });
    settingsEvents.emit('settings:updated', { secrets: { auth: { enabled: true, passwordHash: 'synthetic-hash', salt: 'synthetic-salt' } } });
    const delegated = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/acknowledge-image`)
      .set('x-test-auth-method', 'session').set('Authorization', `Bearer ${session.token}`).send({ inputs: evidence.inputs, inspectionId: evidence.id });
    settingsEvents.emit('settings:updated', {});
    expect(delegated.status).toBe(200);
    expect(delegated.body.project.castAndSets.images['set:lab'].inspectionAcknowledgement.reviewer).toMatchObject({ kind: 'session', label: 'agent' });
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({})).status).toBe(200);
  });

  it('re-checks a stale Vision-unavailable verdict on an approved stage without re-rendering or changing approval', async () => {
    let outage = true;
    service.__setCastAndSetsDepsForTests(testDeps({ reviewImage: async ({ beforeExecute }) => {
      await beforeExecute();
      if (outage) throw new Error('Provider example is unavailable');
      return { verdict: 'pass', discrepancy: '', providerId: 'vision-example', model: 'vision-example' };
    } }));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    const project = await seed({ automation: { checkins: { castAndSets: 'auto' } } });
    await service.startCastAndSets(project.id);
    await runTo(project.id, 'review');
    const before = (await current(project.id)).castAndSets;
    const key = Object.keys(before.plan)[0];
    expect(before.images[key].inspection.discrepancy).toMatch(/Vision unavailable/);
    const ack = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/acknowledge-image`).send({ inputs: before.images[key].inspection.inputs, inspectionId: before.images[key].inspection.id });
    expect(ack.status).toBe(200);
    for (const k of Object.keys(before.plan)) {
      const ev = (await current(project.id)).castAndSets.images[k].inspection;
      await request(app).post(`/api/music-video/${project.id}/cast-and-sets/acknowledge-image`).send({ inputs: ev.inputs, inspectionId: ev.id });
    }
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({})).status).toBe(200);
    const approved = (await current(project.id)).castAndSets;
    expect(approved.status).toBe('approved');
    outage = false;
    const res = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/inspect`).send({ keys: [key] });
    expect(res.status).toBe(200);
    const after = (await current(project.id)).castAndSets;
    expect(after.images[key].inspection).toMatchObject({ verdict: 'pass' });
    expect(after.status).toBe('approved');
    expect(after.revision).toBe(approved.revision);
    expect(after.images[key].imageId).toBe(approved.images[key].imageId);
    const bad = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/inspect`).send({ keys: ['nope'] });
    expect(bad.status).toBe(404);
  });

  it('parks an autonomous run after one vision retry and resumes after Retry vision succeeds', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    let outage = true;
    let mismatch = false;
    const reviewImage = vi.fn(async ({ inputs, beforeExecute }) => {
      await beforeExecute();
      if (mismatch && inputs.key === 'set:lab') return { verdict: 'mismatch', discrepancy: 'The set is populated.' };
      if (outage) throw new Error('Example vision timeout');
      return { verdict: 'pass', discrepancy: '' };
    });
    service.__setCastAndSetsDepsForTests(testDeps({ reviewImage }));
    const autonomous = await import('../autonomous/autonomousService.js');
    const runner = await import('../../promptRunner.js');
    const reviewer = vi.spyOn(runner, 'resolveProviderAndModel').mockResolvedValue({
      provider: { id: 'example-api', type: 'api', enabled: true },
      selectedModel: 'example-review-model',
    });
    onTestFinished(() => reviewer.mockRestore());
    autonomous.__setAutonomousDepsForTests({
      createProject: seed,
      resolveLlm: async () => ({ provider: null, route: null }),
      draftCreativeBrief: async () => ({ brief: { title: 'Example Song', concept: { prompt: 'A lighthouse vigil' } } }),
      createMoodBoard: async () => ({ id: 'mb-1' }),
      createTrack: async () => ({ id: 'track-example' }),
      generateLocalSong: async () => {},
      updateProject: async (id, patch) => patch.trackId ? current(id) : projects.updateProject(id, patch),
      analyzeSong: async () => {},
      designCoverArt: async () => {},
    });
    onTestFinished(async () => {
      await autonomous.__testing.settleBackground();
      autonomous.__setAutonomousDepsForTests({});
    });
    const started = await request(app).post('/api/music-video/autonomous').send({
      prompt: 'A lighthouse vigil', tools: ['image:local'], instrumental: true, songSource: 'local',
    });
    expect(started.status).toBe(202);
    const { project } = started.body;
    await autonomous.__testing.settleBackground();
    await runTo(project.id, 'review');
    await until(async () => (await current(project.id)).autonomousRun.status !== 'running', 'the autonomous run to park');
    const { castAndSets: stage, autonomousRun } = await current(project.id);
    expect(autonomousRun).toMatchObject({
      status: 'needs-human', stage: 'produce', errorCode: 'CAST_SETS_INSPECTION_REQUIRED',
      error: expect.stringContaining('Vision unavailable: Example vision timeout'),
      stages: { produce: { step: 'cast-and-sets' } },
    });
    expect(reviewImage).toHaveBeenCalledTimes(Object.keys(stage.plan).length * 2);
    expect(Object.values(stage.images).every((image) => image.inspection.verdict === 'unreviewed' && image.inspection.attempts === 2
      && image.inspection.discrepancy === 'Vision unavailable: Example vision timeout'
      && image.inspection.providerId === 'vision-example' && image.inspection.model === 'vision-example')).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('provider: vision-example, model: vision-example): Example vision timeout'));
    const html = readFileSync(join(ROOT(), (await current(project.id)).devArtifacts[0].file), 'utf8');
    expect(html).toContain('Vision unavailable: Example vision timeout');
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({})).status).toBe(409);
    const before = reviewImage.mock.calls.length;
    await service.getCastAndSets(project.id);
    await service.getCastAndSets(project.id);
    expect(reviewImage).toHaveBeenCalledTimes(before);

    // A mismatch alongside unchecked images is still an approval failure.
    mismatch = true;
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/inspect`).send({ keys: ['set:lab'] })).status).toBe(200);
    expect((await request(app).post(`/api/music-video/${project.id}/autonomous/resume`).send({})).status).toBe(200);
    await autonomous.__testing.settleBackground();
    expect(await current(project.id)).toMatchObject({
      castAndSets: { status: 'review' },
      autonomousRun: { status: 'failed', errorCode: 'CAST_SETS_INSPECTION_REQUIRED' },
    });

    mismatch = false;
    outage = false;
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/inspect`).send({})).status).toBe(200);
    expect((await request(app).post(`/api/music-video/${project.id}/autonomous/resume`).send({})).status).toBe(200);
    await autonomous.__testing.settleBackground();
    const resumed = await current(project.id);
    expect(resumed.castAndSets.status).toBe('approved');
    expect(resumed.autonomousRun).toMatchObject({ status: 'needs-human', errorCode: 'MUSIC_VIDEO_APPROVAL_REQUIRED' });
    expect(jobs).toHaveLength(Object.keys(stage.plan).length);
  });

  it('shows a missing reviewer configuration on every unreviewed image (#14653)', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    const reviewImage = vi.fn();
    service.__setCastAndSetsDepsForTests(testDeps({ resolveReviewer: async () => { throw new Error('No enabled vision API reviewer is configured'); }, reviewImage }));
    const project = await seed();
    await service.startCastAndSets(project.id);
    await runTo(project.id, 'review');
    const stage = (await current(project.id)).castAndSets;
    expect(Object.values(stage.images).every((image) => image.inspection.verdict === 'unreviewed'
      && image.inspection.discrepancy === 'Vision unavailable: No enabled vision API reviewer is configured')).toBe(true);
    expect(reviewImage).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('provider: unresolved, model: default): No enabled vision API reviewer is configured'));
  });

  // Uniquely catches accepting an image while its vision re-check could still come back a mismatch.
  it('refuses to accept an image while its vision re-check is still running', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    service.__setCastAndSetsDepsForTests(testDeps({ resolveReviewer: async () => { throw new Error('Example vision outage'); } }));
    const project = await seed();
    await service.startCastAndSets(project.id);
    await runTo(project.id, 'review');
    const key = 'set:lab';
    let release;
    let started;
    const answered = new Promise((resolve) => { release = resolve; });
    const reviewing = new Promise((resolve) => { started = resolve; });
    heldWorkReleases.add(() => release());
    const reviewImage = vi.fn(async () => { started(); await answered; return { verdict: 'pass', discrepancy: '', providerId: 'vision-example', model: 'vision-example' }; });
    service.__setCastAndSetsDepsForTests(testDeps({ reviewImage }));
    const retry = request(app).post(`/api/music-video/${project.id}/cast-and-sets/inspect`).send({ keys: [key] }).then((res) => res);
    await reviewing;
    const pending = (await current(project.id)).castAndSets;
    expect(pending.images[key].inspection.verdict).toBe('pending');
    const early = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/acknowledge-image`)
      .send({ inputs: castSetsInspectionInputs(pending, key), inspectionId: pending.images[key].inspection.id });
    expect(early.status).toBe(409);
    expect(early.body.code).toBe('CAST_SETS_INSPECTION_PENDING');
    release();
    expect((await retry).status).toBe(200);
    const stage = (await current(project.id)).castAndSets;
    expect(reviewImage).toHaveBeenCalledTimes(1);
    expect(stage.images[key].inspection.verdict).toBe('pass');
    expect(stage.status).toBe('review');
  });

  it('rejects an in-flight result after the saved prompt changes and preserves unrelated image evidence', async () => {
    let release;
    let captured;
    const waiting = new Promise((resolve) => { release = resolve; });
    heldWorkReleases.add(() => release({ verdict: 'pass', discrepancy: '' }));
    service.__setCastAndSetsDepsForTests(testDeps({ reviewImage: async ({ inputs, beforeExecute }) => {
      await beforeExecute();
      if (inputs.key === 'set:lab') { captured = inputs; return waiting; }
      return { verdict: 'pass', discrepancy: '' };
    } }));
    const project = await seed();
    await service.startCastAndSets(project.id);
    await until(async () => {
      await land(project.id);
      return !!captured;
    }, 'held image inspection');
    const before = (await current(project.id)).castAndSets;
    await projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current, castAndSets: {
      ...current.castAndSets, plan: { ...current.castAndSets.plan, 'set:lab': { ...current.castAndSets.plan['set:lab'], prompt: 'New interior, no people' } },
    } } }));
    release({ verdict: 'pass', discrepancy: '' });
    await service.__settleCastAndSetsForTests();
    const stage = (await current(project.id)).castAndSets;
    expect(stage.images['set:lab'].inspection.verdict).toBe('pending');
    expect(stage.images.character.inspection).toEqual(before.images.character.inspection);
    // Even a pass written against the old inputs cannot admit the edited image.
    await projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current, castAndSets: {
      ...current.castAndSets, status: 'review', images: { ...current.castAndSets.images, 'set:lab': {
        ...current.castAndSets.images['set:lab'], inspection: { ...current.castAndSets.images['set:lab'].inspection, verdict: 'pass' },
      } },
    } } }));
    expect((await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({})).status).toBe(409);
    const stale = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/acknowledge-image`).send({ inputs: captured, inspectionId: stage.images['set:lab'].inspection.id });
    expect(stale.status).toBe(409);
  });
});


describe('Autonomous Cast & Sets rendering-defect retake (#14641)', () => {
  const defect = 'The stool is fused into the bench.';
  function inspectWithDefect({ persistent = false, promptMismatch = false, advisory = false } = {}) {
    const calls = new Map();
    service.__setCastAndSetsDepsForTests(testDeps({ reviewImage: async ({ inputs, beforeExecute }) => {
      await beforeExecute();
      const n = (calls.get(inputs.key) || 0) + 1;
      calls.set(inputs.key, n);
      const failed = inputs.key === 'set:lab' && (persistent || n === 1);
      return { verdict: failed ? 'mismatch' : 'pass', advisory, discrepancy: failed ? `Rendering defect: ${defect}` : '',
        checks: ['subject', 'setting', 'empty-set', 'render-quality'].map((id) => ({ id,
          status: failed && (id === 'render-quality' || (promptMismatch && id === 'setting')) ? 'fail' : 'pass', note: defect })) };
    } }));
    return calls;
  }
  const auto = { automation: { checkins: { castAndSets: 'auto' } } };

  it('retakes only the defective image, charges it, and approves after re-inspection without changing revision', async () => {
    const calls = inspectWithDefect();
    const { project } = await productionCheckin({ maxGenerations: 30, maxReviewAttempts: 10 }, 0.25, auto);
    await runTo(project.id, 'approved');
    const saved = await current(project.id);
    const stage = saved.castAndSets;
    const count = Object.keys(stage.plan).length;
    expect(stage.revision).toBe(1);
    expect(jobs).toHaveLength(count + 1);
    expect([...calls.entries()].filter(([, n]) => n > 1)).toEqual([['set:lab', 2]]);
    const takes = jobs.filter((job) => keyOf(job) === 'set:lab');
    expect(takes).toHaveLength(2);
    expect(takes[1].params.prompt).toContain(`avoid: ${defect}`);
    expect(stage.keyNotes['set:lab']).toContain(`avoid: ${defect}`);
    expect(stage.images['set:lab'].inspection.inputs.imageId).toBe(`${takes[1].id}.png`);
    expect(stage.images['set:lab'].history).toContain(`${takes[0].id}.png`);
    expect(saved.productionRuns[0].usage).toEqual({ generations: count + 1, spentUsd: (count + 1) * 0.25 });
    expect(saved.productionRuns[0].steps.filter((step) => step.kind === 'checkin' && step.sceneId === 'set:lab').map((step) => step.status)).toEqual(['completed', 'completed']);
  });

  // Uniquely catches an auto-retake (and its generation charge) driven by an advisory local reviewer (#14795).
  it('never retakes on a defect reported by an advisory reviewer, and keeps the verdict for the director', async () => {
    inspectWithDefect({ persistent: true, advisory: true });
    const { project } = await productionCheckin({ maxGenerations: 30, maxReviewAttempts: 10 }, 0.25, auto);
    await runTo(project.id, 'review');
    const saved = await current(project.id);
    expect(jobs.filter((job) => keyOf(job) === 'set:lab')).toHaveLength(1);
    expect(saved.castAndSets.images['set:lab'].inspection).toMatchObject({ verdict: 'mismatch', advisory: true, discrepancy: `Rendering defect: ${defect}` });
  });

  it('parks a second defect with its evidence, and a new manual revision gets one fresh automatic retake', async () => {
    inspectWithDefect({ persistent: true });
    const { project } = await productionCheckin({ maxGenerations: 30, maxReviewAttempts: 10 }, 0.25, auto);
    await runTo(project.id, 'review');
    const first = await current(project.id);
    expect(jobs.filter((job) => keyOf(job) === 'set:lab')).toHaveLength(2);
    expect(first.castAndSets.images['set:lab'].inspection).toMatchObject({ verdict: 'mismatch', discrepancy: `Rendering defect: ${defect}` });
    expect(readFileSync(join(ROOT(), first.devArtifacts[0].file), 'utf8')).toContain(defect);
    await service.regenerateCastAndSets(project.id, { keys: ['set:lab'] });
    await runTo(project.id, 'review');
    expect((await current(project.id)).castAndSets.revision).toBe(2);
    expect(jobs.filter((job) => keyOf(job) === 'set:lab')).toHaveLength(4);
  });

  it('never retakes a manual check-in or a prompt mismatch even when rendering also fails', async () => {
    inspectWithDefect();
    const manual = await seed(auto);
    await service.startCastAndSets(manual.id);
    await runTo(manual.id, 'review');
    expect(jobs).toHaveLength(Object.keys((await current(manual.id)).castAndSets.plan).length);
    inspectWithDefect({ promptMismatch: true });
    const { project } = await productionCheckin({ maxGenerations: 30, maxReviewAttempts: 10 }, 0.25, auto);
    await runTo(project.id, 'review');
    expect(jobs.filter((job) => job.params.musicVideo.projectId === project.id)).toHaveLength(Object.keys((await current(project.id)).castAndSets.plan).length);
  });

  it('halts at the budget limit before submitting a retake', async () => {
    inspectWithDefect();
    const { project } = await productionCheckin({ maxGenerations: 30, maxReviewAttempts: 10 }, 0.25, auto);
    await until(async () => jobs.length > 0, 'the initial images');
    await projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current,
      productionRuns: current.productionRuns.map((run) => ({ ...run, limits: { ...run.limits, maxGenerations: Object.keys(current.castAndSets.plan).length } })),
    } }));
    await runTo(project.id, 'failed');
    const saved = await current(project.id);
    expect(saved.productionRuns[0].status).toBe('limit-reached');
    expect(jobs).toHaveLength(Object.keys(saved.castAndSets.plan).length);
    expect(saved.castAndSets.images['set:lab'].inspection.discrepancy).toContain(defect);
  });

  it('ignores a duplicate completion from the rejected take while its replacement is being submitted', async () => {
    inspectWithDefect();
    const { project } = await productionCheckin({ maxGenerations: 30, maxReviewAttempts: 10 }, 0.25, auto);
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    heldWorkReleases.add(() => release());
    enqueue.mockImplementation(async (job) => {
      if (job.params.prompt.includes(`avoid: ${defect}`)) await held;
      return queueJob(job);
    });
    await until(async () => {
      await land(project.id);
      const stage = (await current(project.id)).castAndSets;
      return stage.images['set:lab']?.status === 'queued' && !!stage.images['set:lab'].renderQualityRetry;
    }, 'the held retake');
    const oldTake = jobs.find((job) => keyOf(job) === 'set:lab');
    expect(await service.onCastAndSetsImageSettled({ projectId: project.id, key: 'set:lab', revision: 1,
      jobId: oldTake.id, filename: `${oldTake.id}.png` })).toBe(false);
    release();
    await runTo(project.id, 'approved');
  });

  describe('cross-sheet look-alike check (#24713)', () => {
    const TWO_CAST = { ...DIRECTION, cast: [
      { id: 'dad', name: 'Dad', role: 'father', description: 'a gentle man in his fifties', face: 'kind eyes' },
      { id: 'mum', name: 'Mum', role: 'mother', description: 'a warm woman in her fifties', face: 'laugh lines' },
    ] };
    const reviewed = async (direction, pairs, review = null) => {
      const { runPrompt } = await import('./castAndSetsService.testFixtures.js');
      runPrompt.mockResolvedValue({ text: JSON.stringify(direction) });
      const calls = [];
      service.__setCastAndSetsDepsForTests(testDeps({ reviewLookalikes: review || (async ({ faces, beforeExecute }) => {
        await beforeExecute();
        calls.push(faces);
        return { pairs: typeof pairs === 'function' ? pairs(faces) : pairs, prompt: 'exact sent prompt', providerId: 'vision-example', model: 'vision-example' };
      }) }));
      const project = await seed();
      await service.startCastAndSets(project.id);
      await runTo(project.id, 'review');
      return { project, calls };
    };

    it('flags both face sheets as a look-alike mismatch naming the other person, drops unknown keys, and keeps the sent prompt', async () => {
      const runner = await import('../../promptRunner.js');
      const { reviewCastSetsLookalikes } = await import('./castAndSetsInspection.js');
      const vision = vi.spyOn(runner, 'runPromptThroughProvider').mockImplementation(async (args) => {
        await args.beforeExecute({ provider: args.provider, model: args.model });
        return { provider: { id: 'vision-example', type: 'api' }, model: 'vision-example', runId: 'look-run', text: JSON.stringify({ pairs: [
          { a: 'face:dad', b: 'face:mum', reason: 'Same jaw and brow.' }, { a: 'face:mum', b: 'face:dad', reason: 'duplicate' },
          { a: 'face:dad', b: 'face:ghost', reason: 'unknown' }, { a: 'face:dad', b: 'face:dad', reason: 'self' }] }) };
      });
      onTestFinished(() => vision.mockRestore());
      const calls = [];
      const { project } = await reviewed(TWO_CAST, [], async (opts) => { calls.push(opts.faces); return reviewCastSetsLookalikes(opts); });
      expect(calls).toHaveLength(1);
      expect(vision.mock.calls.at(-1)[0]).toMatchObject({ toolFree: true, allowFallback: false, screenshots: expect.any(Array) });
      expect(vision.mock.calls.at(-1)[0].screenshots).toHaveLength(2);
      expect(calls[0].map((face) => face.key)).toEqual(['face:dad', 'face:mum']);
      const stage = (await current(project.id)).castAndSets;
      expect(stage.images['face:dad'].inspection).toMatchObject({ verdict: 'mismatch', discrepancy: expect.stringContaining('Looks like Mum. Re-render one of them or acknowledge.') });
      expect(stage.images['face:mum'].inspection).toMatchObject({ verdict: 'mismatch', discrepancy: expect.stringContaining('Looks like Dad. Re-render one of them or acknowledge.') });
      expect(stage.images['face:dad'].inspection.lookalikes).toHaveLength(1);
      expect(stage.images['cast:dad'].inspection.verdict).toBe('pass');
      expect(stage.lookalikeCheck).toMatchObject({ prompt: vision.mock.calls.at(-1)[0].prompt, pairs: 1, notCompared: 0, providerRunId: 'look-run' });
      const rejected = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/approve`).send({});
      expect(rejected.status).toBe(409);
      const { inputs, id } = stage.images['face:dad'].inspection;
      const ack = await request(app).post(`/api/music-video/${project.id}/cast-and-sets/acknowledge-image`).send({ inputs, inspectionId: id });
      expect(ack.status).toBe(200);
    });

    it('makes no extra call with one cast member, and none outside a check-in', async () => {
      const { calls } = await reviewed({ ...DIRECTION, cast: [TWO_CAST.cast[0]] }, [{ a: 'face:dad', b: 'face:mum' }]);
      expect(calls).toHaveLength(0);
      const after = await reviewed(TWO_CAST, []);
      expect(after.calls).toHaveLength(1);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(after.calls).toHaveLength(1);
    });

    const inspect = (project, body = {}) => request(app).post(`/api/music-video/${project.id}/cast-and-sets/inspect`).send(body);

    it('re-runs the look-alike check on a vision retry after the check failed, even when every image already passed (#24825)', async () => {
      let attempt = 0;
      const { project } = await reviewed(TWO_CAST, [], async ({ beforeExecute }) => {
        await beforeExecute();
        attempt += 1;
        if (attempt === 1) throw new Error('vision provider offline');
        return { pairs: [{ a: 'face:dad', b: 'face:mum', reason: 'Same jaw.' }], prompt: 'exact sent prompt', providerId: 'vision-example', model: 'vision-example' };
      });
      expect((await current(project.id)).castAndSets.lookalikeCheck).toMatchObject({ error: expect.stringContaining('offline') });
      expect((await inspect(project)).status).toBe(200);
      const stage = (await current(project.id)).castAndSets;
      expect(attempt).toBe(2);
      expect(stage.lookalikeCheck.error).toBeUndefined();
      expect(stage.status).toBe('review');
      expect(stage.images['face:dad'].inspection.lookalikes).toHaveLength(1);
      expect(stage.images['face:mum'].inspection.lookalikes).toHaveLength(1);
    });

    it('keeps look-alike flags symmetric when one cast face is re-inspected (#24825)', async () => {
      let attempt = 0;
      const { project } = await reviewed(TWO_CAST, [], async ({ beforeExecute }) => {
        await beforeExecute();
        attempt += 1;
        return { pairs: [{ a: 'face:dad', b: 'face:mum', reason: 'Same jaw.' }], prompt: 'exact sent prompt', providerId: 'vision-example', model: 'vision-example' };
      });
      const flagged = (await current(project.id)).castAndSets;
      expect(flagged.images['face:mum'].inspection.lookalikes).toHaveLength(1);
      expect((await inspect(project, { keys: ['face:dad'] })).status).toBe(200);
      const stage = (await current(project.id)).castAndSets;
      expect(attempt).toBe(2);
      expect(stage.images['face:dad'].inspection).toMatchObject({ verdict: 'mismatch', lookalikes: [expect.objectContaining({ key: 'face:mum' })] });
      expect(stage.images['face:mum'].inspection).toMatchObject({ verdict: 'mismatch', lookalikes: [expect.objectContaining({ key: 'face:dad' })] });
    });

    it('makes no extra look-alike call when only a set image is re-inspected and the check succeeded (#24825)', async () => {
      const { project, calls } = await reviewed(TWO_CAST, []);
      expect(calls).toHaveLength(1);
      expect((await inspect(project, { keys: ['set:lab'] })).status).toBe(200);
      expect(calls).toHaveLength(1);
    });

    it('does not raise an acknowledged pair again until one of its images changes', async () => {
      const { project, calls } = await reviewed(TWO_CAST, [{ a: 'face:dad', b: 'face:mum', reason: 'Same jaw.' }]);
      const stage = (await current(project.id)).castAndSets;
      const { inputs, id } = stage.images['face:dad'].inspection;
      await request(app).post(`/api/music-video/${project.id}/cast-and-sets/acknowledge-image`).send({ inputs, inspectionId: id });
      const { applyLookalikes, lookalikeFaces } = await import('../../../lib/musicVideo/musicVideoCastLookalike.js');
      const { faces } = lookalikeFaces(stage);
      const pairs = [{ a: 'face:dad', b: 'face:mum', reason: 'Same jaw.' }];
      const again = applyLookalikes((await current(project.id)).castAndSets, { faces, pairs });
      expect(again.images['face:dad'].inspection.id).toBe(id);
      expect(again.images['face:dad'].inspection.lookalikes).toHaveLength(1);
      expect(calls).toHaveLength(1);
      // Mum's face is re-rendered: Dad's flag no longer names the current image, so it is dropped and his pass restored.
      const changed = { ...again, images: { ...again.images, 'face:mum': { ...again.images['face:mum'], imageId: 'new-mum.png' } } };
      const cleared = applyLookalikes(changed, { faces: faces.map((face) => (face.key === 'face:mum' ? { ...face, imageId: 'new-mum.png' } : face)), pairs: [] });
      expect(cleared.images['face:dad'].inspection).toMatchObject({ verdict: 'pass' });
      expect(cleared.images['face:dad'].inspection.lookalikes).toBeUndefined();
      expect(cleared.images['face:dad'].inspection.id).not.toBe(id);
    });
  });
});
