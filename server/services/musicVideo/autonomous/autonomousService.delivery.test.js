import { describe, expect, it, vi } from 'vitest';
import {
  calls,
  clone,
  doubles,
  musicVideoEvents,
  runOf,
  queueProjectWrite,
  service,
  settled,
  store,
} from './autonomousService.testFixtures.js';

describe('startAutonomousVideo', () => {
  it.each([
    { mediaMode: 'code-images', explicit: true },
    { mediaMode: 'code-images-video', explicit: false },
  ])('passes the $mediaMode authoring pin through the real production preflight', async ({ mediaMode, explicit }) => {
    const { buildProjectRecord } = await import('../projects/projectsLogic.js');
    const production = await import('../production/productionService.js');
    const runner = await import('../../promptRunner.js');
    const authoring = { providerId: 'fixture-author', model: 'fixture-model', effort: 'high' };
    const resolve = vi.spyOn(runner, 'resolveProviderAndModel').mockResolvedValue({
      provider: { id: authoring.providerId, type: 'api', enabled: true }, selectedModel: authoring.model,
    });
    // Exercise actual authoring and pool validation against a synthetic image
    // backend. The absent approved plan stops the run before any dispatch.
    const isVideoModeUsable = vi.fn(() => false);
    const loadEnv = vi.fn(async () => {
      if (mediaMode === 'code-images') return { settings: { imageGen: { local: { pythonPath: '/opt/example/python' } } },
        imageModels: [{ id: 'fixture-image' }], isVideoModeUsable };
      throw Object.assign(new Error('Fixture stopped after authoring validation'), { code: 'FIXTURE_PREFLIGHT_COMPLETE' });
    });
    production.__setProductionDepsForTests({ loadEnv });
    doubles.createProject.mockImplementation(async (input) => {
      const project = buildProjectRecord(input, { id: 'mv-auto', now: '2026-01-01T00:00:00.000Z' });
      store.set(project.id, clone(project));
      return project;
    });
    doubles.startProduction.mockImplementation(production.startProduction);
    doubles.resolveLlm.mockResolvedValue({ route: authoring });
    try {
      await service.startAutonomousVideo({ prompt: 'An authored world', mediaMode, models: { 'image:local': 'fixture-image' }, ...(explicit ? { authoring } : {}) });
      await settled('failed');
      expect(store.get('mv-auto')).toMatchObject({ composition: { mode: 'document' }, productionPolicy: { strategy: 'code-first' } });
      expect(resolve).toHaveBeenCalledWith(authoring);
      expect(loadEnv).toHaveBeenCalledOnce();
      expect(runOf().errorCode).toBe(mediaMode === 'code-images' ? 'PRODUCTION_MEDIUM_CONFLICT' : 'FIXTURE_PREFLIGHT_COMPLETE');
      if (mediaMode === 'code-images') {
        expect(isVideoModeUsable).not.toHaveBeenCalled();
        expect(doubles.startProduction.mock.calls[0][1].pool).toEqual([{ kind: 'image', mode: 'local', model: 'fixture-image' }]);
        expect(runOf().brief.tools).toEqual(['image:local', 'video:local']);
      }
    } finally {
      resolve.mockRestore();
      production.__setProductionDepsForTests({});
    }
  });

  // Uniquely catches a footage project left in document mode with no document failing its final render.
  it('composes a footage project that has no composition document before its final render', async () => {
    await service.startAutonomousVideo({ prompt: 'p' });
    await vi.waitFor(() => expect(runOf()?.output.productionRunId).toBe('mvpr-1'));
    Object.assign(store.get('mv-auto'), { composition: { mode: 'document', textCues: [{ id: 'cue' }] }, productionPolicy: { strategy: 'legacy' } });
    doubles.renderVideo.mockImplementationOnce(async (id) => {
      expect(store.get(id).composition).toEqual({ mode: 'composed', textCues: [{ id: 'cue' }] });
      return { jobId: 'render-1' };
    });
    await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'completed' } });
    expect(doubles.renderVideo).toHaveBeenCalledOnce();
    expect(runOf().output).toMatchObject({ renderJobId: 'render-1' });
  });

  // Uniquely catches a failed child stop being swallowed while the delegated production keeps spending.
  it.each([
    ['stopAutonomousVideo', 'stopProduction', 'stopped', 'stop production'],
    ['cancelAutonomousVideo', 'cancelProduction', 'canceled', 'cancel production'],
  ])('%s reports a child failure but ignores an already-closed child (409/404)', async (action, dep, status, kind) => {
    await service.startAutonomousVideo({ prompt: 'p' });
    await vi.waitFor(() => expect(runOf()?.output.productionRunId).toBe('mvpr-1'));
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      doubles[dep].mockRejectedValueOnce(Object.assign(new Error("already closed"), { status: 409 }));
      const closed = await service[action]('mv-auto');
      expect(closed.childStopFailures).toEqual([]);
      expect(errorLog).not.toHaveBeenCalled();
      expect(runOf().status).toBe(status);

      store.get('mv-auto').autonomousRun.status = 'running';
      doubles[dep].mockRejectedValueOnce(new Error('store write failed'));
      const failed = await service[action]('mv-auto');
      expect(failed.childStopFailures).toEqual([{ kind, id: 'mvpr-1', error: 'store write failed' }]);
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining(`could not ${kind} mvpr-1: store write failed`));
      expect(errorLog.mock.calls[0][0]).toContain('project mv-auto');
      expect(runOf().status).toBe(status);
    } finally {
      errorLog.mockRestore();
    }
  });

  it('finishes — and starts the final render — when the delegated production run completes', async () => {
    await service.startAutonomousVideo({ prompt: 'p' });
    await vi.waitFor(() => expect(runOf()?.output.productionRunId).toBe('mvpr-1'));
    // An unrelated production run and a non-terminal event change nothing.
    await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'someone-else', run: { status: 'completed' } });
    await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'running' } });
    expect(runOf().status).toBe('running');

    await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'completed' } });
    // Production being done is not the run being done: it reads "Rendering final video" until the render settles.
    expect(runOf()).toMatchObject({ status: 'running', stage: 'produce', stages: { produce: { status: 'running', step: 'rendering' } }, output: expect.objectContaining({ renderJobId: 'render-1' }) });
    // A repeated completion event does not start a second render.
    await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'completed' } });
    expect(doubles.renderVideo).toHaveBeenCalledOnce();
    // Another job's settlement is not ours.
    await service.__testing.onRenderEvent({ projectId: 'mv-auto', jobId: 'other', status: 'completed' });
    expect(runOf().status).toBe('running');

    await service.__testing.onRenderEvent({ projectId: 'mv-auto', jobId: 'render-1', status: 'completed' });
    expect(runOf()).toMatchObject({ status: 'completed', stages: { produce: { status: 'done', step: null } } });
  });

  it('adopts a code-first production run\'s own current final render instead of rendering it again (#10563)', async () => {
    const { captureMusicVideoEvidence } = await import('../../../lib/musicVideo/musicVideoDependencies.js');
    const directory = 'music-video/mv-auto/composition/example';
    // Production rendered `rendered` itself; the project now selects `selected`.
    const seed = (selected) => {
      const project = store.get('mv-auto');
      project.composition = { ...project.composition, document: { directory } };
      project.productionRuns = [{ id: 'mvpr-1', status: 'completed', documentCheckpoint: { directory }, finalRender: { status: 'completed', jobId: 'production-render', attemptId: 'attempt-1' } }];
      project.renderHistoryId = 'production-render';
      project.renderDependencies = captureMusicVideoEvidence(project);
      project.composition.document = { directory: selected };
      project.autonomousRun.output = { ...project.autonomousRun.output, renderJobId: null, productionDone: false };
    };
    await service.startAutonomousVideo({ prompt: 'p' });
    await vi.waitFor(() => expect(runOf()?.output.productionRunId).toBe('mvpr-1'));

    // A render that no longer matches the selected document is not adopted: the film renders once.
    seed(`${directory}-newer`);
    await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'completed' } });
    expect(doubles.renderVideo).toHaveBeenCalledOnce();
    expect(runOf()).toMatchObject({ status: 'running', output: expect.objectContaining({ renderJobId: 'render-1' }) });

    // The same completion with production's render still current finishes without rendering again.
    seed(directory);
    await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'completed' } });
    expect(doubles.renderVideo).toHaveBeenCalledOnce();
    expect(runOf()).toMatchObject({ status: 'completed', output: expect.objectContaining({ renderJobId: 'production-render', productionDone: true }), stages: { produce: { status: 'done' } } });
  });

  it('parks failed when the final render fails after production, and Retry re-renders without resuming production', async () => {
    await service.startAutonomousVideo({ prompt: 'p' });
    await vi.waitFor(() => expect(runOf()?.output.productionRunId).toBe('mvpr-1'));
    await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'completed' } });
    await service.__testing.onRenderEvent({ projectId: 'mv-auto', jobId: 'render-1', status: 'failed', error: 'ffmpeg exit 1' });
    expect(runOf()).toMatchObject({ status: 'failed', error: 'ffmpeg exit 1', errorCode: 'FINAL_RENDER_FAILED', stages: { produce: { status: 'failed' } } });

    doubles.renderVideo.mockResolvedValueOnce({ jobId: 'render-2' });
    doubles.activeRenderJobId.mockResolvedValue('render-2');
    await service.resumeAutonomousVideo('mv-auto');
    expect(doubles.renderVideo).toHaveBeenCalledTimes(2);
    expect(runOf()).toMatchObject({ status: 'running', error: null, output: expect.objectContaining({ renderJobId: 'render-2' }), stages: { produce: { step: 'rendering' } } });
    await service.__testing.onRenderEvent({ projectId: 'mv-auto', jobId: 'render-2', status: 'completed' });
    expect(runOf().status).toBe('completed');
  });

  it('fails the final delivery, rather than completing, when its render finished after the song changed (#15158)', async () => {
    await service.startAutonomousVideo({ prompt: 'p' });
    await vi.waitFor(() => expect(runOf()?.output.productionRunId).toBe('mvpr-1'));
    await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'completed' } });
    await service.__testing.onRenderEvent({ projectId: 'mv-auto', jobId: 'render-1', status: 'completed', abandoned: true });
    expect(runOf()).toMatchObject({ status: 'failed', error: 'The song changed during the final render', errorCode: 'FINAL_RENDER_FAILED', stages: { produce: { status: 'failed' } } });
  });

  it('fails the run when the final render cannot start after production, and Retry tries again', async () => {
    await service.startAutonomousVideo({ prompt: 'p' });
    await vi.waitFor(() => expect(runOf()?.output.productionRunId).toBe('mvpr-1'));
    doubles.renderVideo.mockRejectedValueOnce(Object.assign(new Error('no audio'), { code: 'NO_AUDIO' }));
    await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'completed' } });
    expect(runOf()).toMatchObject({ status: 'failed', errorCode: 'NO_AUDIO', error: expect.stringContaining('did not start') });
    await service.resumeAutonomousVideo('mv-auto');
    expect(runOf()).toMatchObject({ status: 'running', output: expect.objectContaining({ renderJobId: 'render-1' }) });
  });

  it('settles from the project record when the render ended before its job id was stored', async () => {
    doubles.activeRenderJobId.mockResolvedValue(null);
    await service.startAutonomousVideo({ prompt: 'p' });
    await vi.waitFor(() => expect(runOf()?.output.productionRunId).toBe('mvpr-1'));
    store.get('mv-auto').renderHistoryId = 'render-1';
    await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'completed' } });
    expect(runOf().status).toBe('completed');
  });

  it('after a restart during the final render: finishes if the MP4 landed, otherwise renders again', async () => {
    await service.startAutonomousVideo({ prompt: 'p' });
    await vi.waitFor(() => expect(runOf()?.output.productionRunId).toBe('mvpr-1'));
    await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'completed' } });
    // The previous process died mid-render.
    store.get('mv-auto').autonomousRun.processId = 'proc-previous';
    doubles.activeRenderJobId.mockResolvedValue(null);
    store.get('mv-auto').renderHistoryId = 'render-1';
    await service.resumeAutonomousVideo('mv-auto');
    expect(doubles.renderVideo).toHaveBeenCalledOnce();
    expect(runOf().status).toBe('completed');

    // Same interruption, but the render never produced a file.
    store.get('mv-auto').autonomousRun = { ...runOf(), status: 'running', processId: 'proc-previous', stages: { ...runOf().stages, produce: { ...runOf().stages.produce, status: 'running' } } };
    delete store.get('mv-auto').renderHistoryId;
    doubles.renderVideo.mockResolvedValueOnce({ jobId: 'render-3' });
    doubles.activeRenderJobId.mockResolvedValue('render-3');
    await service.resumeAutonomousVideo('mv-auto');
    expect(doubles.renderVideo).toHaveBeenCalledTimes(2);
    expect(runOf().output.renderJobId).toBe('render-3');
  });

  describe('resuming after production fails, is canceled or is replaced by hand', () => {
    const later = () => new Date(Date.now() + 1000).toISOString();
    const delegated = async (input = {}) => {
      await service.startAutonomousVideo({ prompt: 'p', tools: ['image:local', 'video:local'], models: { 'video:local': 'text-only' }, ...input });
      await vi.waitFor(() => expect(runOf()?.output.productionRunId).toBe('mvpr-1'));
      store.get('mv-auto').productionRuns = [{ id: 'mvpr-1', status: 'running', createdAt: later() }];
    };

    it('parks when its production run is canceled on its own, then adopts the run the director started instead', async () => {
      await delegated();
      store.get('mv-auto').productionRuns[0].status = 'canceled';
      await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'canceled' } });
      expect(runOf()).toMatchObject({ status: 'needs-human', errorCode: 'PRODUCTION_CANCELED' });

      store.get('mv-auto').productionRuns.push({ id: 'mvpr-manual', status: 'running', createdAt: later() });
      await service.resumeAutonomousVideo('mv-auto');
      expect(runOf()).toMatchObject({ status: 'running', stage: 'produce', output: expect.objectContaining({ productionRunId: 'mvpr-manual' }) });
      // Resuming the adopted live run re-pins it to this process (a no-op when it already is).
      expect(doubles.resumeProduction).toHaveBeenCalledWith('mv-auto', 'mvpr-manual', { acceptBasis: true });
      expect(doubles.startProduction).toHaveBeenCalledOnce();
      // The adopted run's completion is now ours: it starts the final render.
      await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-manual', run: { status: 'completed' } });
      expect(runOf().output.renderJobId).toBe('render-1');
    });

    it('goes straight to the final render when the adopted run already completed', async () => {
      await delegated();
      await service.cancelAutonomousVideo('mv-auto');
      expect(runOf().status).toBe('canceled');
      store.get('mv-auto').productionRuns = [{ id: 'mvpr-1', status: 'canceled', createdAt: later() }, { id: 'mvpr-manual', status: 'completed', createdAt: later() }];
      await service.resumeAutonomousVideo('mv-auto');
      expect(doubles.renderVideo).toHaveBeenCalledOnce();
      expect(runOf()).toMatchObject({ status: 'running', output: expect.objectContaining({ productionRunId: 'mvpr-manual', productionDone: true, renderJobId: 'render-1' }) });
    });

    it('adopts the completed run\'s own current final render on resume instead of rendering again (#10563)', async () => {
      const { captureMusicVideoEvidence } = await import('../../../lib/musicVideo/musicVideoDependencies.js');
      await delegated();
      await service.cancelAutonomousVideo('mv-auto');
      const project = store.get('mv-auto');
      const directory = 'music-video/mv-auto/composition/example';
      project.composition = { ...project.composition, document: { directory } };
      project.productionRuns = [{ id: 'mvpr-1', status: 'completed', createdAt: later(), documentCheckpoint: { directory }, finalRender: { status: 'completed', jobId: 'production-render', attemptId: 'attempt-1' } }];
      project.renderHistoryId = 'production-render';
      project.renderDependencies = captureMusicVideoEvidence(project);
      await service.resumeAutonomousVideo('mv-auto');
      expect(doubles.renderVideo).not.toHaveBeenCalled();
      expect(runOf()).toMatchObject({ status: 'completed', output: expect.objectContaining({ productionDone: true, renderJobId: 'production-render' }) });
    });

    it('clears a parked production reviewer back to the direction model without replacing production', async () => {
      const review = { providerId: 'example-reviewer', model: 'review-model' };
      const direction = { providerId: 'example-direction', model: 'direction-model' };
      await delegated({ ...direction, llmStages: { review } });
      Object.assign(store.get('mv-auto').productionRuns[0], { status: 'blocked', reviewer: review });
      await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'blocked', stopReason: 'Reviewer unavailable' } });

      await service.resumeAutonomousVideo('mv-auto', { llmStages: { review: null } });
      expect(runOf().brief.llmStages).toBeNull();
      expect(doubles.assertReviewerEligible).toHaveBeenLastCalledWith(direction);
      expect(doubles.resumeProduction).toHaveBeenCalledWith('mv-auto', 'mvpr-1', { acceptBasis: true, reviewer: direction });
      expect(doubles.startProduction).toHaveBeenCalledOnce();
    });

    // Uniquely catches a mid-run course change never reaching production's shot planner.
    it('carries a changed prompt and guidance to the parked production run on resume', async () => {
      await delegated();
      store.get('mv-auto').productionRuns[0].status = 'limit-reached';
      await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'limit-reached', stopReason: 'generation limit' } });
      await service.resumeAutonomousVideo('mv-auto', { prompt: 'p', guidance: 'Natural chestnut shag, no pencil.' });
      expect(runOf().brief).toMatchObject({ prompt: 'p', guidance: 'Natural chestnut shag, no pencil.' });
      expect(doubles.resumeProduction).toHaveBeenCalledWith('mv-auto', 'mvpr-1', { acceptBasis: true, directive: 'p\n\nNatural chestnut shag, no pencil.' });
    });

    it('raises the video spend cap on resume: updates the brief budget and forwards it to production (#24914)', async () => {
      await delegated({ budgetUsd: 5 });
      store.get('mv-auto').productionRuns[0].status = 'limit-reached';
      await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'limit-reached', stopReason: 'spend cap' } });
      await expect(service.resumeAutonomousVideo('mv-auto', { limits: { spendCapUsd: 2 } })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(runOf().brief.budgetUsd).toBe(5);
      await service.resumeAutonomousVideo('mv-auto', { limits: { spendCapUsd: 12 } });
      expect(doubles.resumeProduction).toHaveBeenCalledWith('mv-auto', 'mvpr-1', { acceptBasis: true, limits: { spendCapUsd: 12 } });
      expect(runOf().brief).toMatchObject({ budgetUsd: 12, limits: expect.objectContaining({ maxGenerations: 40 }) });
    });

    it('refuses a spend cap raise on a run with no cap', async () => {
      await delegated();
      store.get('mv-auto').productionRuns[0].status = 'limit-reached';
      await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'limit-reached', stopReason: 'spend cap' } });
      await expect(service.resumeAutonomousVideo('mv-auto', { limits: { spendCapUsd: 12 } })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    });

    it('re-activates a run parked on production when the director resumes that production run by hand (#24914)', async () => {
      await delegated();
      store.get('mv-auto').productionRuns[0].status = 'limit-reached';
      await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'limit-reached', stopReason: 'generation limit' } });
      expect(runOf()).toMatchObject({ status: 'needs-human', errorCode: 'PRODUCTION_PARKED' });
      // Another production run's event leaves it parked.
      await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'someone-else', run: { status: 'running' } });
      expect(runOf().status).toBe('needs-human');

      await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'running' } });
      expect(runOf()).toMatchObject({ status: 'running', error: null, errorCode: null });
      // The next stop is reconciled again instead of ignored.
      await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'blocked', stopReason: 'Reviewer unavailable' } });
      expect(runOf()).toMatchObject({ status: 'needs-human', error: 'Reviewer unavailable' });
    });

    it('resumes a parked run with raised limits, and a model swap continues that run with the new pool', async () => {
      await delegated();
      store.get('mv-auto').productionRuns[0].status = 'limit-reached';
      await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'limit-reached', stopReason: 'generation limit' } });
      await expect(service.resumeAutonomousVideo('mv-auto', { limits: { maxGenerations: 10 } })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
      expect(runOf().brief.limits.maxGenerations).toBe(40);
      await service.resumeAutonomousVideo('mv-auto', { limits: { maxGenerations: 120 } });
      expect(doubles.resumeProduction).toHaveBeenCalledWith('mv-auto', 'mvpr-1', { acceptBasis: true, limits: { maxGenerations: 120 } });
      expect(runOf().brief.limits.maxGenerations).toBe(120);

      store.get('mv-auto').productionRuns[0].status = 'blocked';
      await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'blocked', stopReason: 'no image-to-video' } });
      // A text-only replacement is refused like Start, before the brief or production changes.
      await expect(service.resumeAutonomousVideo('mv-auto', { models: { 'video:local': 'example-text-only' } }))
        .rejects.toMatchObject({ status: 400, code: 'VIDEO_MODEL_TEXT_ONLY', message: expect.stringMatching(/Example Text Model.*image-to-video/) });
      expect(runOf().brief.models).toEqual({ 'video:local': 'text-only' });
      expect(doubles.resumeProduction).toHaveBeenCalledTimes(1);

      await service.resumeAutonomousVideo('mv-auto', { models: { 'video:local': 'image-capable' } });
      expect(doubles.resumeProduction).toHaveBeenLastCalledWith('mv-auto', 'mvpr-1', {
        acceptBasis: true, pool: [{ kind: 'image', mode: 'local' }, { kind: 'video', mode: 'local', model: 'image-capable' }],
      });
      expect(doubles.cancelProduction).not.toHaveBeenCalled();
      expect(doubles.startProduction).toHaveBeenCalledOnce();
      expect(runOf()).toMatchObject({ status: 'running', brief: expect.objectContaining({ models: { 'video:local': 'image-capable' } }), output: expect.objectContaining({ productionRunId: 'mvpr-1' }) });
      await expect(service.resumeAutonomousVideo('mv-auto', { models: { 'image:fal': 'x' } })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    });

    it('starts a new production run with the swapped models when the old one cannot resume', async () => {
      await delegated();
      store.get('mv-auto').productionRuns[0].status = 'needs-human';
      await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'needs-human', stopReason: 'review ended' } });
      doubles.startProduction.mockResolvedValueOnce({ run: { id: 'mvpr-2' } });
      // Like the real service, canceling the old run publishes its own "canceled" event.
      doubles.cancelProduction.mockImplementationOnce(async (projectId, runId) => {
        store.get(projectId).productionRuns[0].status = 'canceled';
        await service.__testing.onProductionEvent({ projectId, runId, run: { status: 'canceled' } });
      });
      await service.resumeAutonomousVideo('mv-auto', { models: { 'video:local': 'image-capable' } });
      expect(doubles.cancelProduction).toHaveBeenCalledWith('mv-auto', 'mvpr-1');
      await vi.waitFor(() => expect(runOf().output.productionRunId).toBe('mvpr-2'));
      expect(doubles.startProduction.mock.calls[1][1].pool).toEqual([{ kind: 'image', mode: 'local' }, { kind: 'video', mode: 'local', model: 'image-capable' }]);
    });

    it('re-pins a production run left running by a previous server process', async () => {
      await delegated();
      store.get('mv-auto').autonomousRun.processId = 'proc-previous';
      store.get('mv-auto').productionRuns[0].processId = 'proc-previous';
      await service.resumeAutonomousVideo('mv-auto');
      expect(doubles.resumeProduction).toHaveBeenCalledWith('mv-auto', 'mvpr-1', { acceptBasis: true });
      expect(runOf()).toMatchObject({ status: 'running', output: expect.objectContaining({ productionRunId: 'mvpr-1' }) });
    });

    it('starts a new production run when there is none left to follow', async () => {
      await delegated();
      await service.cancelAutonomousVideo('mv-auto');
      store.get('mv-auto').productionRuns[0].status = 'canceled';
      doubles.startProduction.mockResolvedValueOnce({ run: { id: 'mvpr-2' } });
      await service.resumeAutonomousVideo('mv-auto');
      await vi.waitFor(() => expect(runOf()).toMatchObject({ status: 'running', output: expect.objectContaining({ productionRunId: 'mvpr-2' }) }));
    });
  });

  it('keeps the board text-only when the run names no image tool, or caps spend on a paid one', async () => {
    await service.startAutonomousVideo({ prompt: 'p', tools: ['video:local'] });
    await vi.waitFor(() => expect(doubles.createMoodBoard).toHaveBeenCalledOnce());
    expect(doubles.createMoodBoard.mock.calls[0][1]).toEqual({ renderRoute: null });
    await service.__testing.settleBackground();
    store.clear();
    doubles.createMoodBoard.mockClear();
    await service.startAutonomousVideo({ prompt: 'p', tools: ['image:fal'], budgetUsd: 5 });
    await vi.waitFor(() => expect(doubles.createMoodBoard).toHaveBeenCalledOnce());
    expect(doubles.createMoodBoard.mock.calls[0][1]).toEqual({ renderRoute: null });
  });

  it('parks needs-human when production parks, and failed when it fails', async () => {
    await service.startAutonomousVideo({ prompt: 'p' });
    await vi.waitFor(() => expect(runOf()?.output.productionRunId).toBe('mvpr-1'));
    await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'limit-reached', stopReason: 'generation limit' } });
    expect(runOf()).toMatchObject({ status: 'needs-human', error: 'generation limit' });
  });

  it('renders a code-only brief directly: generate the code, render, no production run', async () => {
    await service.startAutonomousVideo({ prompt: 'p', tools: ['code:render'], authoring: { providerId: 'prov', model: 'm' } });
    await settled('running').catch(() => {});
    await vi.waitFor(() => expect(calls).toContain('render'));
    expect(calls).not.toContain('production');
    expect(calls).not.toContain('board');
    expect(doubles.acceptDocument).toHaveBeenCalledWith('mv-auto', 'music-video/mv-auto/composition/example');
    expect(doubles.generateDocument).toHaveBeenCalledWith('mv-auto', { providerId: 'prov', model: 'm' });
    expect(store.get('mv-auto').composition).toMatchObject({ mode: 'document', authoringRenderer: 'three' });
    // Queued is not finished: the run waits on the render job.
    await vi.waitFor(() => expect(runOf()).toMatchObject({ status: 'running', stage: 'produce', output: { renderJobId: 'render-1' }, stages: { produce: { step: 'rendering' } } }));
    await service.__testing.onRenderEvent({ projectId: 'mv-auto', jobId: 'render-1', status: 'completed' });
    expect(runOf().status).toBe('completed');
  });

  it('code path: a failed final render parks the run failed, and a restart re-checks the render', async () => {
    await service.startAutonomousVideo({ prompt: 'p', tools: ['code:render'], authoring: { providerId: 'prov', model: 'm' } });
    await vi.waitFor(() => expect(runOf()?.output.renderJobId).toBe('render-1'));
    await service.__testing.onRenderEvent({ projectId: 'mv-auto', jobId: 'render-1', status: 'failed', error: 'Render cancelled' });
    expect(runOf()).toMatchObject({ status: 'failed', errorCode: 'FINAL_RENDER_FAILED', error: 'Render cancelled' });

    doubles.renderVideo.mockResolvedValueOnce({ jobId: 'render-2' });
    doubles.activeRenderJobId.mockResolvedValue('render-2');
    await service.resumeAutonomousVideo('mv-auto');
    expect(runOf()).toMatchObject({ status: 'running', output: { renderJobId: 'render-2' } });
    // Interrupted while rendering: the render is still live in this process, so resume reattaches.
    store.get('mv-auto').autonomousRun.processId = 'proc-previous';
    await service.resumeAutonomousVideo('mv-auto');
    expect(doubles.renderVideo).toHaveBeenCalledTimes(2);
    expect(runOf()).toMatchObject({ status: 'running', output: { renderJobId: 'render-2' } });
  });
});

describe('cancel while the final render is preparing (#11768)', () => {
  // Uniquely catches a canceled run leaving a fresh render job running, or a rejected preparation relabeling the cancel as a failure.
  const deferred = () => { let resolve; let reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };
  // Each entry resolves with `{ done }` once the render double has been CALLED; `done` settles after the
  // render promise does. The pipeline runs several awaited stages before it dispatches, so no wall-clock
  // window can bound that on a loaded runner: the double and the run's own change event are the signals.
  const untilRun = (match) => new Promise((resolve) => {
    const on = (event) => { if (match(event.run)) { musicVideoEvents.off('autonomous', on); resolve(); } };
    musicVideoEvents.on('autonomous', on);
  });
  const armRender = (render) => {
    const dispatched = deferred();
    doubles.renderVideo.mockImplementationOnce(() => { dispatched.resolve(); return render.promise; });
    return dispatched.promise;
  };
  const viaFinalRender = async (render) => {
    const productionStarted = untilRun((run) => run?.output?.productionRunId === 'mvpr-1');
    await service.startAutonomousVideo({ prompt: 'p' });
    await productionStarted;
    const dispatched = armRender(render);
    const done = service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'completed' } });
    await dispatched;
    return { done };
  };
  const viaProduceStage = async (render) => {
    const dispatched = armRender(render);
    await service.startAutonomousVideo({ prompt: 'p', tools: ['code:render'], authoring: { providerId: 'prov', model: 'm' } });
    await dispatched;
    return { done: service.__testing.settleBackground() };
  };

  it.each([['final render', viaFinalRender], ['produce stage', viaProduceStage]])('cancels the job a %s returns after the run was canceled', async (_, begin) => {
    const render = deferred();
    const { done } = await begin(render);
    await service.cancelAutonomousVideo('mv-auto');
    expect(doubles.cancelRender).not.toHaveBeenCalled();
    render.resolve({ jobId: 'render-late' });
    await done;
    expect(doubles.cancelRender).toHaveBeenCalledWith('render-late');
    expect(runOf()).toMatchObject({ status: 'canceled' });
    expect(runOf().output.renderJobId).not.toBe('render-late');
  });

  it.each([['final render', viaFinalRender], ['produce stage', viaProduceStage]])('leaves a canceled run canceled when the %s preparation rejects', async (_, begin) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const render = deferred();
      const { done } = await begin(render);
      await service.cancelAutonomousVideo('mv-auto');
      render.reject(Object.assign(new Error('no audio'), { code: 'NO_AUDIO' }));
      await done;
      await vi.advanceTimersByTimeAsync(20);
      expect(runOf()).toMatchObject({ status: 'canceled', errorCode: null });
      expect(doubles.cancelRender).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('still cancels a render job stored before the cancel', async () => {
    const productionStarted = untilRun((run) => run?.output?.productionRunId === 'mvpr-1');
    await service.startAutonomousVideo({ prompt: 'p' });
    await productionStarted;
    await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'completed' } });
    await service.cancelAutonomousVideo('mv-auto');
    expect(doubles.cancelRender).toHaveBeenCalledWith('render-1');
  });
});

describe('stage completion after ownership is released (#12064)', () => {
  // A stop admitted ahead of failure persistence must win even while both writes wait for the store.
  it.each([
    ['cancel', 'canceled', null],
    ['stop', 'stopped', 'MUSIC_VIDEO_APPROVAL_REQUIRED'],
  ])('preserves %s when a stage failure queues behind its status write', async (action, status, code) => {
    const projects = await import('../projects/projects.js');
    const lyrics = Promise.withResolvers();
    doubles.writeLyrics.mockImplementationOnce(() => lyrics.promise);
    await service.startAutonomousVideo({ prompt: 'p', checkpoints: ['lyrics'] });
    await vi.waitFor(() => expect(doubles.writeLyrics).toHaveBeenCalledOnce());
    const barrier = Promise.withResolvers();
    void queueProjectWrite(() => barrier.promise);
    const writes = vi.spyOn(projects, 'mutateProjectRecord');
    let release;
    try {
      release = service[`${action}AutonomousVideo`]('mv-auto');
      lyrics.reject(Object.assign(new Error('late stage failure'), { code }));
      await vi.waitFor(() => expect(writes).toHaveBeenCalledTimes(2));
    } finally {
      barrier.resolve();
      await release;
      await service.__testing.settleBackground();
      writes.mockRestore();
    }
    expect(runOf()).toMatchObject({ status, stage: 'lyrics', error: null, errorCode: null });
    expect(doubles.createMoodBoard).not.toHaveBeenCalled();
  });

  // A failed cancellation must leave the newly created child discoverable on its released parent.
  it('retains late production linkage when child cancellation fails', async () => {
    const production = Promise.withResolvers();
    doubles.startProduction.mockImplementationOnce(() => production.promise);
    doubles.cancelProduction.mockRejectedValueOnce(new Error('production store unavailable'));
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await service.startAutonomousVideo({ prompt: 'p' });
      await vi.waitFor(() => expect(doubles.startProduction).toHaveBeenCalledOnce());
      await service.cancelAutonomousVideo('mv-auto');
      production.resolve({ run: { id: 'mvpr-late-failed-cancel' } });
      await service.__testing.settleBackground();
      expect(doubles.cancelProduction).toHaveBeenCalledWith('mv-auto', 'mvpr-late-failed-cancel');
      expect(runOf()).toMatchObject({ status: 'canceled', stage: 'produce', output: { productionRunId: 'mvpr-late-failed-cancel' } });
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('could not cancel production mvpr-late-failed-cancel'));
    } finally {
      errorLog.mockRestore();
    }
  });

  // Uniquely catches a successful late stage restoring approval/continuation after cancel, stop, or a process handoff.
  it.each(['cancel', 'stop', 'handoff'])('keeps a checkpoint released by %s terminal and preserves its finished output', async (action) => {
    const lyrics = Promise.withResolvers();
    doubles.writeLyrics.mockImplementationOnce(() => lyrics.promise);
    await service.startAutonomousVideo({ prompt: 'p', checkpoints: ['lyrics'] });
    await vi.waitFor(() => expect(doubles.writeLyrics).toHaveBeenCalledOnce());
    if (action === 'handoff') runOf().processId = 'proc-other';
    else await service[`${action}AutonomousVideo`]('mv-auto');
    const released = clone(runOf());
    lyrics.resolve({ lyrics: 'finished words' });
    await service.__testing.settleBackground();
    expect(runOf()).toMatchObject({ status: released.status, stage: 'lyrics', awaiting: released.awaiting, processId: released.processId,
      output: { lyrics: 'finished words' }, stages: { lyrics: { status: 'done' } } });
    expect(doubles.createMoodBoard).not.toHaveBeenCalled();
    expect(doubles.startProduction).not.toHaveBeenCalled();
  });

  it('still cancels late production when saving its recovery linkage fails', async () => {
    const projects = await import('../projects/projects.js');
    const production = Promise.withResolvers();
    doubles.startProduction.mockImplementationOnce(() => production.promise);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    let write;
    try {
      await service.startAutonomousVideo({ prompt: 'p' });
      await vi.waitFor(() => expect(doubles.startProduction).toHaveBeenCalledOnce());
      await service.cancelAutonomousVideo('mv-auto');
      write = vi.spyOn(projects, 'mutateProjectRecord').mockRejectedValueOnce(new Error('link store unavailable'));
      production.resolve({ run: { id: 'mvpr-late-unlinked' } });
      await service.__testing.settleBackground();
      expect(doubles.cancelProduction).toHaveBeenCalledWith('mv-auto', 'mvpr-late-unlinked');
      expect(runOf().status).toBe('canceled');
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('link store unavailable'));
    } finally {
      write?.mockRestore();
      errorLog.mockRestore();
    }
  });

  it('preserves a replacement child when late production returns after a process handoff', async () => {
    const production = Promise.withResolvers();
    doubles.startProduction.mockImplementationOnce(() => production.promise);
    await service.startAutonomousVideo({ prompt: 'p' });
    await vi.waitFor(() => expect(doubles.startProduction).toHaveBeenCalledOnce());
    runOf().processId = 'proc-other';
    runOf().output.productionRunId = 'mvpr-replacement';
    production.resolve({ run: { id: 'mvpr-obsolete' } });
    await service.__testing.settleBackground();
    expect(doubles.cancelProduction).toHaveBeenCalledWith('mv-auto', 'mvpr-obsolete');
    expect(runOf()).toMatchObject({ status: 'running', processId: 'proc-other', output: { productionRunId: 'mvpr-replacement' } });
  });

  // Uniquely catches production being dispatched after a cancel during the preceding preparation/review.
  it('does not start production when preparation returns after cancellation', async () => {
    const { prepareProductionReview } = await import('../production/productionReviewService.js');
    const prepare = Promise.withResolvers();
    prepareProductionReview.mockImplementationOnce(() => prepare.promise);
    await service.startAutonomousVideo({ prompt: 'p' });
    await vi.waitFor(() => expect(runOf()?.stage).toBe('produce'));
    await service.cancelAutonomousVideo('mv-auto');
    prepare.resolve();
    await service.__testing.settleBackground();
    expect(doubles.startProduction).not.toHaveBeenCalled();
    expect(runOf()).toMatchObject({ status: 'canceled', stage: 'produce', errorCode: null });
  });

  // Uniquely catches a child created during cancellation running without an owned autonomous parent.
  it.each(['cancel', 'stop', 'handoff'])('cancels a production returned after %s while preserving the released run', async (action) => {
    const production = Promise.withResolvers();
    doubles.startProduction.mockImplementationOnce(() => production.promise);
    await service.startAutonomousVideo({ prompt: 'p' });
    await vi.waitFor(() => expect(doubles.startProduction).toHaveBeenCalledOnce());
    if (action === 'handoff') runOf().processId = 'proc-other';
    else await service[`${action}AutonomousVideo`]('mv-auto');
    const released = clone(runOf());
    production.resolve({ run: { id: 'mvpr-late' } });
    await service.__testing.settleBackground();
    expect(doubles.cancelProduction).toHaveBeenCalledWith('mv-auto', 'mvpr-late');
    expect(runOf()).toMatchObject({ status: released.status, stage: 'produce', processId: released.processId, errorCode: null });
    expect(runOf().output.productionRunId).toBe('mvpr-late');
  });

  // Uniquely catches cancellation winning the handoff write after the executor's last ownership read.
  it('cancels production when cancellation reaches the serialized handoff first', async () => {
    const projects = await import('../projects/projects.js');
    const getProject = projects.getProject;
    let read;
    doubles.startProduction.mockImplementationOnce(async () => {
      read = vi.spyOn(projects, 'getProject').mockImplementationOnce(async (id) => {
        const snapshot = await getProject(id);
        void queueProjectWrite(() => { runOf().status = 'canceled'; });
        return snapshot;
      });
      return { run: { id: 'mvpr-handoff' } };
    });
    try {
      await service.startAutonomousVideo({ prompt: 'p' });
      await service.__testing.settleBackground();
      expect(doubles.cancelProduction).toHaveBeenCalledWith('mv-auto', 'mvpr-handoff');
      expect(runOf()).toMatchObject({ status: 'canceled', stage: 'produce', output: { productionRunId: 'mvpr-handoff' } });
    } finally {
      read?.mockRestore();
    }
  });

  // Uniquely catches stop reading a child id before an already-admitted write stores it.
  it('stops children stored between the initial read and the serialized status change', async () => {
    doubles.stopAutoReview = vi.fn(async () => ({}));
    service.__setAutonomousDepsForTests(doubles);
    await service.startAutonomousVideo({ prompt: 'p' });
    await vi.waitFor(() => expect(runOf()?.output.productionRunId).toBe('mvpr-1'));
    void queueProjectWrite(() => { Object.assign(runOf().output, { productionRunId: 'mvpr-just-stored', finalAutoReviewId: 'mvar-just-stored' }); });
    await service.stopAutonomousVideo('mv-auto');
    await service.__testing.settleBackground();
    expect(doubles.stopProduction).toHaveBeenCalledWith('mv-auto', 'mvpr-just-stored');
    expect(doubles.stopAutoReview).toHaveBeenCalledWith('mv-auto', 'mvar-just-stored');
    expect(runOf().status).toBe('stopped');
  });
});

describe('overlay text pass before the final render', () => {
  const finding = (atSec, message, severity = 'error') => ({ id: `f${atSec}`, kind: severity === 'error' ? 'overlap' : 'contrast', severity, atSec, texts: ['A'], message, count: 1 });
  const textEntries = () => (runOf()?.orchestration?.reviews || []).filter((r) => r.checkpoint === 'text');
  const start = () => service.startAutonomousVideo({ prompt: 'p', tools: ['code:render'], authoring: { providerId: 'prov', model: 'm' } });

  it.each([false, true])('preserves concurrent human feedback and resolutions during text re-authoring (failure: %s)', async (fails) => {
    doubles.acceptDocument.mockImplementation(async (id, directory) => {
      calls.push('accept-document');
      store.get(id).composition.document = { directory, source: { kind: 'generated' } };
      return {};
    });
    doubles.addFeedback = vi.fn(async (id, entry) => {
      const project = store.get(id);
      project.productionReview.feedback = [...(project.productionReview.feedback || []), { id: `fb-${entry.target}`, ...entry }];
      return { feedbackId: `fb-${entry.target}` };
    });
    doubles.closeFeedback = vi.fn(async (id, { feedbackId, resolution, reviewer }) => {
      const project = store.get(id);
      if (project.productionReview.feedback.find((f) => f.id === feedbackId)?.resolvedAt) {
        throw Object.assign(new Error('Already resolved'), { code: 'MUSIC_VIDEO_FEEDBACK_CLOSED' });
      }
      project.productionReview.feedback = project.productionReview.feedback.map((f) => (f.id === feedbackId ? { ...f, resolution, resolvedBy: reviewer, resolvedAt: 'now' } : f));
    });
    doubles.generateDocument.mockImplementationOnce(async () => ({ document: { directory: 'first' } }))
      .mockImplementationOnce(async (id) => {
        const feedback = store.get(id).productionReview.feedback;
        if (!fails) feedback[0] = { ...feedback[0], resolvedAt: 'human-time', resolution: 'Human reviewed it.' };
        feedback.push({ id: 'human-during-authoring', stage: 'proof', text: 'Keep this open', decision: 'request-changes' });
        if (fails) throw new Error('author offline');
        return { document: { directory: 'revised' } };
      });
    service.__setAutonomousDepsForTests(doubles);
    doubles.checkOverlayText
      .mockResolvedValueOnce({ status: 'complete', samples: 20, textSamples: 14, findings: [finding(3.5, '“20 MILLION YEARS” collides with “WHOLE SPECIES”.')] })
      .mockResolvedValueOnce({ status: 'complete', samples: 20, textSamples: 14, findings: [] });
    await start();
    await vi.waitFor(() => expect(runOf()?.output.renderJobId).toBe('render-1'));
    expect(doubles.checkOverlayText).toHaveBeenCalledTimes(fails ? 1 : 2);
    expect(doubles.generateDocument).toHaveBeenCalledTimes(2);
    expect(doubles.renderVideo).toHaveBeenCalledOnce();
    expect(store.get('mv-auto').productionReview.feedback).toEqual([expect.objectContaining({ stage: 'proof', target: 'text@0:03',
      text: '“20 MILLION YEARS” collides with “WHOLE SPECIES”.', resolution: fails ? 'The re-authoring failed (author offline); kept the film.' : 'Human reviewed it.',
      resolvedAt: fails ? 'now' : 'human-time' }),
      expect.objectContaining({ id: 'human-during-authoring', text: 'Keep this open' })]);
    expect(store.get('mv-auto').productionReview.feedback[1].resolvedAt).toBeUndefined();
    expect(textEntries().map((r) => r.verdict)).toEqual(fails ? ['noted'] : ['revise', 'approve']);
    if (!fails) expect(textEntries()[0]).toMatchObject({ route: null, issues: [{ atSec: 3.5, text: expect.stringContaining('collides') }] });
    // Check, re-author, check again, then render.
    const order = (fn, n = 0) => fn.mock.invocationCallOrder[n];
    expect(order(doubles.generateDocument, 1)).toBeGreaterThan(order(doubles.checkOverlayText, 0));
    if (!fails) expect(order(doubles.checkOverlayText, 1)).toBeGreaterThan(order(doubles.acceptDocument, 1));
    expect(order(doubles.renderVideo)).toBeGreaterThan(order(doubles.checkOverlayText, fails ? 0 : 1));
  });

  it('logs a hand-made document\'s problems for the director and renders it untouched', async () => {
    doubles.checkOverlayText.mockResolvedValue({ status: 'complete', samples: 20, textSamples: 14, findings: [finding(1, 'Hard to read', 'warning')] });
    await start();
    await vi.waitFor(() => expect(runOf()?.output.renderJobId).toBe('render-1'));
    expect(doubles.generateDocument).toHaveBeenCalledOnce();
    expect(textEntries()).toEqual([expect.objectContaining({ verdict: 'noted', notes: expect.stringContaining('made by hand'), issues: [{ atSec: 1, text: 'Hard to read' }] })]);
  });

  it('never holds the render on a check that cannot run', async () => {
    doubles.checkOverlayText.mockRejectedValue(new Error('Managed browser is unavailable'));
    await start();
    await vi.waitFor(() => expect(runOf()?.output.renderJobId).toBe('render-1'));
    expect(textEntries()).toEqual([expect.objectContaining({ verdict: 'noted', notes: expect.stringContaining('Managed browser is unavailable') })]);
  });
});

describe('briefProductionPool', () => {
  const brief = { tools: ['image:local', 'video:local'], models: {} };
  it('offers a route only for what the project may generate under its media mode, tools and allowance together', async () => {
    const { briefProductionPool } = await import('./autonomousStages.js');
    const kinds = (project) => briefProductionPool(brief, project).map((route) => route.kind);
    expect(kinds({ mediaMode: 'code-images-video', automation: { tools: brief.tools } })).toEqual(['image', 'video']);
    expect(kinds({ mediaMode: 'code-images', automation: { tools: brief.tools } })).toEqual(['image']);
    expect(kinds({ mediaMode: 'code-images-video', automation: { tools: brief.tools },
      productionPolicy: { strategy: 'code-first', maxGeneratedVideoPercent: 0 } })).toEqual(['image']);
    expect(kinds({ mediaMode: 'code-images-video', automation: { tools: brief.tools },
      productionPolicy: { strategy: 'code-first', maxGeneratedVideoPercent: 30 } })).toEqual(['image', 'video']);
    expect(kinds({ mediaMode: 'code-only', automation: { tools: brief.tools } })).toEqual([]);
  });
});

describe('a failed background settlement does not wedge the run as running (409 ALREADY_RUNNING)', () => {
  it('parks the owned run as failed when a production event settles with a thrown error, so Resume is accepted', async () => {
    await service.startAutonomousVideo({ prompt: 'p' });
    await vi.waitFor(() => expect(runOf()?.output.productionRunId).toBe('mvpr-1'));
    doubles.activeRenderJobId.mockRejectedValueOnce(Object.assign(new Error('render queue unreachable'), { code: 'QUEUE_DOWN' }));
    musicVideoEvents.emit('production', { projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'completed' } });
    await vi.waitFor(() => expect(runOf().status).toBe('failed'));
    expect(runOf()).toMatchObject({ error: 'render queue unreachable', errorCode: 'QUEUE_DOWN' });
    await expect(service.resumeAutonomousVideo('mv-auto')).resolves.not.toThrow();
  });

  it('parks the owned run as failed when an outer await of the advance loop throws', async () => {
    await service.startAutonomousVideo({ prompt: 'p' });
    await vi.waitFor(() => expect(runOf()?.output.productionRunId).toBe('mvpr-1'));
    await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'completed' } });
    expect(runOf()).toMatchObject({ status: 'running', output: { renderJobId: 'render-1' } });
    // The first read of the loop (outside the stage executor) throws.
    vi.spyOn(store, 'get').mockImplementationOnce(() => { throw new Error('project store unreachable'); });
    await service.__testing.advance('mv-auto');
    expect(runOf()).toMatchObject({ status: 'failed', error: 'project store unreachable', errorCode: 'ADVANCE_FAILED' });
    await expect(service.resumeAutonomousVideo('mv-auto')).resolves.not.toThrow();
  });

  it('leaves a run stopped by the director alone when its settlement then throws', async () => {
    await service.startAutonomousVideo({ prompt: 'p' });
    await vi.waitFor(() => expect(runOf()?.output.productionRunId).toBe('mvpr-1'));
    await service.stopAutonomousVideo('mv-auto');
    await service.__testing.parkReconcileFailure('mv-auto', new Error('late failure'), 'test');
    expect(runOf().status).toBe('stopped');
  });

  it('cancels the active final render when the run is stopped', async () => {
    await service.startAutonomousVideo({ prompt: 'p' });
    await vi.waitFor(() => expect(runOf()?.output.productionRunId).toBe('mvpr-1'));
    await service.__testing.onProductionEvent({ projectId: 'mv-auto', runId: 'mvpr-1', run: { status: 'completed' } });
    expect(runOf().output.renderJobId).toBe('render-1');
    const out = await service.stopAutonomousVideo('mv-auto');
    expect(doubles.cancelRender).toHaveBeenCalledWith('render-1');
    expect(out.childStopFailures).toEqual([]);
  });
});
