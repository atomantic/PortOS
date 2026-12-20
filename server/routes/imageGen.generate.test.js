import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  fileUtils,
  writeFile,
  attachNodeImage,
  getLoom,
  compileFableLoomVisualRequest,
  fableLoomImageCapabilities,
  recordUserAction,
  characterService,
  mediaJobQueue,
  getSettings,
  findOrCreateUniverseCollection,
  app,
} from './fixtures/imageGen.testFixtures.js';
import { basename, join as pathJoin } from 'path';
import { request, startLoopbackServer, closeLoopbackServer } from '../lib/testHelper.js';
import { AGY_IMAGEGEN_DEFAULT_MODEL } from '../lib/image/imageGenCapabilities.js';

describe('Image Gen Routes', () => {
  describe('POST /api/image-gen/generate', () => {
    it.each([true, false])('queues the external request with verification preference %s and a server-owned id', async verifyImage => {
      const response = await request(app).post('/api/image-gen/generate')
        .send({ prompt: 'a fantasy landscape', jobId: 'user-supplied', verifyImage });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ jobId: 'mock-image-job', status: 'queued', mode: 'external' });
      expect(mediaJobQueue.enqueueJob).toHaveBeenCalledOnce();
      const [{ params }] = mediaJobQueue.enqueueJob.mock.calls[0];
      expect(params).toMatchObject({ prompt: 'a fantasy landscape', mode: 'external', verifyImage });
      expect(params).not.toHaveProperty('jobId');
      expect(JSON.stringify(params)).not.toContain('example.test');
    });

    it('carries the Film shot a render is for to the take hook and refuses a malformed shot id', async () => {
      const filmShot = { workId: 'wr-work-1', draftId: 'wr-draft-1', shotId: 'pier' };
      const response = await request(app).post('/api/image-gen/generate').send({ prompt: 'a pier at dawn', filmShot });
      expect(response.status).toBe(200);
      expect(mediaJobQueue.enqueueJob.mock.calls[0][0].params).toMatchObject({ filmShot });
      const refused = await request(app).post('/api/image-gen/generate').send({ prompt: 'a pier at dawn', filmShot: { ...filmShot, shotId: 'a b' } });
      expect(refused.status).toBe(400);
      expect(mediaJobQueue.enqueueJob).toHaveBeenCalledOnce();
    });

    it('queues the compiled FableLoom scene for the terminal attachment hook', async () => {
      getLoom.mockResolvedValueOnce({
        id: 'loom-1',
        renderSettings: { formatId: 'landscape-16-9' },
        episodes: [{ id: 'ep-1', number: 1, startNodeId: 'node-1', nodes: [{ id: 'node-1', transitions: [] }] }],
      });
      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({
          prompt: 'an example scene',
          fableLoom: { loomId: 'loom-1', episodeId: 'ep-1', nodeId: 'node-1' },
        });

      expect(response.status).toBe(200);
      expect(attachNodeImage).not.toHaveBeenCalled();
      expect(mediaJobQueue.enqueueJob.mock.calls[0][0].params).toMatchObject({
        fableLoom: { loomId: 'loom-1', episodeId: 'ep-1', nodeId: 'node-1' },
        visualConditioning: { render: { parameters: { width: 1024, height: 576, aspectRatio: '16:9' } } },
        width: 1024, height: 576, aspectRatio: '16:9',
      });
      expect(compileFableLoomVisualRequest).toHaveBeenCalledWith(expect.objectContaining({
        tag: { loomId: 'loom-1', episodeId: 'ep-1', nodeId: 'node-1' }, kind: 'image',
      }));
    });

    it('preserves an explicit profile for an unlinked legacy FableLoom scene', async () => {
      const { naturalUniverseVisualProfile } = await import('../lib/universe/universeVisualProfile.js');
      const profile = naturalUniverseVisualProfile();
      profile.finishing.mode = 'save';
      getSettings.mockResolvedValueOnce({ imageGen: { mode: 'local', local: { modelId: 'flux2-klein-9b' } } });
      compileFableLoomVisualRequest.mockResolvedValueOnce(null);
      const response = await request(app).post('/api/image-gen/generate').send({
        prompt: 'An authored scene', visualProfileOverride: profile,
        fableLoom: { loomId: 'loom-legacy', episodeId: 'ep-1', nodeId: 'node-1' },
      });
      expect(response.status).toBe(200);
      const params = mediaJobQueue.enqueueJob.mock.calls.at(-1)[0].params;
      expect(params.visualProfile).toEqual(profile);
      expect(params.prompt.split(profile.generation.lighting)).toHaveLength(2);
      expect(params.prompt.startsWith('An authored scene')).toBe(true);
    });

    // The install pin used to be read only inside resolveLocalImageModel, so a
    // FableLoom generate with no body modelId compiled capability from `dev`
    // and then queued the pinned FLUX.2 model — stripping refs/LoRAs that the
    // actual runner would have accepted (#7362).
    it('threads the install-local pin through FableLoom capability compile and the queued job', async () => {
      getSettings.mockResolvedValueOnce({
        imageGen: { mode: 'local', local: { modelId: 'flux2-klein-9b' } },
      });
      getLoom.mockResolvedValueOnce({
        id: 'loom-1',
        renderSettings: { formatId: 'landscape-16-9' },
        episodes: [{ id: 'ep-1', number: 1, startNodeId: 'node-1', nodes: [{ id: 'node-1', transitions: [] }] }],
      });
      mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'queued-pin-001', position: 1, status: 'queued' });

      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({
          prompt: 'an example scene',
          fableLoom: { loomId: 'loom-1', episodeId: 'ep-1', nodeId: 'node-1' },
        });

      expect(response.status).toBe(200);
      expect(response.body.model).toBe('flux2-klein-9b');
      expect(fableLoomImageCapabilities).toHaveBeenCalledWith(expect.objectContaining({
        mode: 'local',
        model: expect.objectContaining({ id: 'flux2-klein-9b' }),
      }));
      expect(mediaJobQueue.enqueueJob).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'image',
        params: expect.objectContaining({ modelId: 'flux2-klein-9b' }),
      }));
    });

    it('refuses a scene image in a later episode until prior storyboard images exist', async () => {
      getLoom.mockResolvedValueOnce({
        id: 'loom-1',
        episodes: [
          {
            id: 'ep-1',
            number: 1,
            startNodeId: 'scene-1',
            nodes: [{ id: 'scene-1', title: 'Prior scene', image: null, transitions: [] }],
          },
          {
            id: 'ep-2',
            number: 2,
            startNodeId: 'scene-2',
            nodes: [{ id: 'scene-2', title: 'Later scene', transitions: [] }],
          },
        ],
      });

      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({
          prompt: 'a later episode scene',
          fableLoom: { loomId: 'loom-1', episodeId: 'ep-2', nodeId: 'scene-2' },
        });

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('FABLELOOM_EPISODE_ORDER_BLOCKED');
      expect(response.body.error).toContain('Finish storyboard images for Episode 1');
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
      expect(compileFableLoomVisualRequest).not.toHaveBeenCalled();
    });

    it('accepts a missing/empty prompt (i2i / edit / unconditional), defaulting it to empty', async () => {
      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({});

      expect(response.status).toBe(200);
      expect(mediaJobQueue.enqueueJob.mock.calls[0][0].params).toEqual(expect.objectContaining({ prompt: '' }));
    });

    it('rejects a Codex text-to-image request with no prompt and no init image (synchronous 400)', async () => {
      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({ mode: 'codex' });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
    });

    it('should validate width and height bounds', async () => {
      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({ prompt: 'test', width: 50000 });

      expect(response.status).toBe(400);
    });

    it('rejects a NUL character in the prompt or negative prompt with 400 (#11862)', async () => {
      for (const body of [{ prompt: 'a\u0000b' }, { prompt: 'ok', negativePrompt: 'x\u0000' }]) {
        const response = await request(app).post('/api/image-gen/generate').send(body);
        expect(response.status).toBe(400);
      }
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
    });

    it('should pass optional parameters', async () => {

      await request(app)
        .post('/api/image-gen/generate')
        .send({ prompt: 'test', width: 512, height: 768, steps: 30, cfgScale: 7, seed: 42 });

      expect(mediaJobQueue.enqueueJob.mock.calls[0][0].params).toEqual(
        expect.objectContaining({ prompt: 'test', width: 512, height: 768, steps: 30, cfgScale: 7, seed: 42 })
      );
    });

    // referenceStrengths is the multi-reference companion to the
    // multipart referenceImage1..16 uploads. The schema accepts the array on a
    // JSON body too so a future internal caller (no files attached) doesn't
    // 400 just by listing weights.
    it('accepts up to 16 referenceStrengths entries within 0..1', async () => {
      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({ prompt: 'multi-ref', referenceStrengths: Array(16).fill(0.5) });
      expect(response.status).toBe(200);
    });

    it('rejects a referenceStrengths entry outside 0..1', async () => {
      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({ prompt: 'multi-ref', referenceStrengths: [0.5, 1.7] });
      expect(response.status).toBe(400);
    });

    it('rejects more than 16 referenceStrengths entries', async () => {
      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({ prompt: 'multi-ref', referenceStrengths: Array(17).fill(0.5) });
      expect(response.status).toBe(400);
    });

    it('local mode enqueues through mediaJobQueue and returns queued status', async () => {
      getSettings.mockResolvedValueOnce({ imageGen: { mode: 'local', local: { pythonPath: '/usr/bin/python3' } } });
      mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'queued-job-001', position: 1, status: 'queued' });

      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({ prompt: 'a fox in a forest' });

      expect(response.status).toBe(200);
      expect(response.body.status).toBe('queued');
      expect(response.body.position).toBe(1);
      expect(response.body.mode).toBe('local');
      expect(response.body.jobId).toBe('queued-job-001');
      expect(response.body.generationId).toBe('queued-job-001');
      expect(response.body.path).toBe('/data/images/queued-job-001.png');
      expect(mediaJobQueue.enqueueJob).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'image',
        params: expect.objectContaining({ prompt: 'a fox in a forest', pythonPath: '/usr/bin/python3', modelId: 'qwen-image-2.1' }),
      }));
      expect(mediaJobQueue.enqueueJob).toHaveBeenCalledOnce();
      expect(recordUserAction).toHaveBeenCalledWith(expect.objectContaining({
        type: 'media.image.enqueue',
        target: 'queued-job-001',
        summary: 'enqueued image job',
        payload: { jobId: 'queued-job-001' },
      }));
      expect(JSON.stringify(recordUserAction.mock.calls[0][0])).not.toContain('a fox in a forest');
    });

    // Preview and submission must refuse the same input loss before queue admission.
    it.each([
      { initImageFile: 'init.png', initImageStrength: 0.35 },
      { loraFilenames: ['example.safetensors'] },
      { loraPaths: ['example.safetensors'] },
    ])('refuses FLUX.2 input loss in preview and submission: %j', async extra => {
      getSettings.mockResolvedValue({ imageGen: { mode: 'local' } });
      const body = { prompt: 'a red cube', modelId: 'flux2-klein-9b', referenceImageFiles: ['reference.png'], ...extra };
      const preview = await request(app).post('/api/image-gen/prompt-preview').send(body);
      const submit = await request(app).post('/api/image-gen/generate').send(body);
      expect([preview.status, preview.body.code]).toEqual([400, 'IMAGE_GEN_FLUX2_INPUTS_INCOMPATIBLE']);
      expect([submit.status, submit.body.code, submit.body.error]).toEqual([preview.status, preview.body.code, preview.body.error]);
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
      expect(mediaJobQueue.assertMediaQueueRoom).not.toHaveBeenCalled();
    });

    it('refuses an incompatible FLUX.2 reference upload before staging it', async () => {
      getSettings.mockResolvedValue({ imageGen: { mode: 'local' } });
      const copy = vi.spyOn(fileUtils, 'copyFileGuarded');
      const server = await startLoopbackServer(app);
      try {
        const form = new FormData();
        form.set('modelId', 'flux2-klein-9b');
        form.set('loraFilenames', JSON.stringify(['example.safetensors']));
        form.set('referenceImage1', new Blob(['synthetic image'], { type: 'image/png' }), 'reference.png');
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/image-gen/generate`, { method: 'POST', body: form });
        expect(response.status).toBe(400);
        expect((await response.json()).code).toBe('IMAGE_GEN_FLUX2_INPUTS_INCOMPATIBLE');
        expect(copy).not.toHaveBeenCalled();
        expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
      } finally {
        copy.mockRestore();
        await closeLoopbackServer(server);
      }
    });

    it.each([
      { initImageFile: 'init.png', initImageStrength: 0.35 },
      { referenceImageFiles: ['reference.png'], referenceStrengths: [0.4] },
      { loraFilenames: ['example.safetensors'], loraScales: [0.7] },
      { modelId: 'flux2-klein-9b-bf16', loraFilenames: ['example.safetensors'], referenceImageFiles: ['reference.png'], referenceStrengths: [0.4] },
    ])('preserves supported FLUX.2 neighbors in preview and queue: %j', async extra => {
      getSettings.mockResolvedValue({ imageGen: { mode: 'local' } });
      await fileUtils.ensureDir(fileUtils.PATHS.images);
      await fileUtils.ensureDir(fileUtils.PATHS.loras);
      await writeFile(pathJoin(fileUtils.PATHS.images, 'init.png'), 'synthetic init');
      await writeFile(pathJoin(fileUtils.PATHS.images, 'reference.png'), 'synthetic reference');
      await writeFile(pathJoin(fileUtils.PATHS.loras, 'example.safetensors'), 'synthetic adapter');
      const body = { prompt: 'a red cube', modelId: 'flux2-klein-9b', ...extra };
      const preview = await request(app).post('/api/image-gen/prompt-preview').send(body);
      const submit = await request(app).post('/api/image-gen/generate').send(body);
      expect([preview.status, submit.status]).toEqual([200, 200]);
      const params = mediaJobQueue.enqueueJob.mock.calls[0][0].params;
      if (extra.initImageFile) expect(params).toMatchObject({ initImagePath: pathJoin(fileUtils.PATHS.images, 'init.png'), initImageStrength: 0.35 });
      if (extra.referenceImageFiles) expect(params).toMatchObject({ referenceImagePaths: [pathJoin(fileUtils.PATHS.images, 'reference.png')], referenceImageStrengths: [0.4] });
      if (extra.loraFilenames) expect(params).toMatchObject({ loraFilenames: ['example.safetensors'], ...(extra.loraScales ? { loraScales: extra.loraScales } : {}) });
    });

    // #8326: a full media queue must answer with a retryable refusal before
    // any job id exists — and before the render's inputs are staged.
    it('answers a full media queue with a retryable 429 and no job id', async () => {
      const { mediaQueueFullError } = await import('../services/mediaJobQueue/admission.js');
      getSettings.mockResolvedValueOnce({ imageGen: { mode: 'local', local: { pythonPath: '/usr/bin/python3' } } });
      mediaJobQueue.assertMediaQueueRoom.mockImplementationOnce(() => { throw mediaQueueFullError({ pending: 250 }); });

      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({ prompt: 'a fox in a forest' });

      expect(response.status).toBe(429);
      expect(response.body).toMatchObject({ code: 'MEDIA_QUEUE_FULL', context: { retryable: true, maxPendingJobs: 250 } });
      expect(response.body.jobId).toBeUndefined();
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
      expect(recordUserAction).not.toHaveBeenCalled();
    });

    it('local mode maps cfgScale to guidance before enqueueing', async () => {
      getSettings.mockResolvedValueOnce({ imageGen: { mode: 'local', local: { pythonPath: '/usr/bin/python3' } } });
      mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'queued-job-cfg', position: 1, status: 'queued' });

      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({ prompt: 'a fox in a forest', cfgScale: 6.5 });

      expect(response.status).toBe(200);
      expect(mediaJobQueue.enqueueJob).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'image',
        params: expect.objectContaining({ cfgScale: 6.5, guidance: 6.5 }),
      }));
    });

    // The per-request `mode` override flips into queue mode even when the
    // saved default is external — protects against future regressions where
    // someone hard-codes settings.imageGen.mode as the only mode source.
    it('per-request mode=local override enqueues even when settings default is external', async () => {
      // Local mode now validates pythonPath up-front (mflux model needs it),
      // so the test must supply a configured local section. The override
      // contract — explicit `mode: 'local'` flips into queue mode regardless
      // of the saved default — is still what's being asserted here.
      getSettings.mockResolvedValueOnce({ imageGen: { mode: 'external', sdapiUrl: 'https://example.test', local: { pythonPath: '/usr/bin/python3' } } });
      mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'queued-job-002', position: 2, status: 'queued' });

      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({ prompt: 'a wizard tower', mode: 'local' });

      expect(response.status).toBe(200);
      expect(response.body.status).toBe('queued');
      expect(mediaJobQueue.enqueueJob).toHaveBeenCalledWith(expect.objectContaining({ kind: 'image' }));
      expect(mediaJobQueue.enqueueJob).toHaveBeenCalledOnce();
    });

    // #21938 — an unset install mode must resolve the same backend for input validation and submission.
    it('an unset install mode with a local python runtime enqueues locally', async () => {
      getSettings.mockResolvedValueOnce({ imageGen: { local: { pythonPath: '/usr/bin/python3' } } });
      mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'queued-unset-local', position: 1, status: 'queued' });

      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({ prompt: 'a wizard tower' });

      expect(response.status).toBe(200);
      expect(response.body.status).toBe('queued');
      expect(mediaJobQueue.enqueueJob).toHaveBeenCalledWith(expect.objectContaining({ kind: 'image' }));
      expect(mediaJobQueue.enqueueJob).toHaveBeenCalledOnce();
    });

    it('an unset install mode with an enabled cloud CLI enqueues through it', async () => {
      getSettings.mockResolvedValueOnce({ imageGen: { codex: { enabled: true, codexPath: '/bin/codex' } } });
      mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'queued-unset-codex', position: 1, status: 'queued' });

      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({ prompt: 'a wizard tower' });

      expect(response.status).toBe(200);
      expect(response.body.status).toBe('queued');
      expect(mediaJobQueue.enqueueJob).toHaveBeenCalledWith(expect.objectContaining({ kind: 'image' }));
      expect(mediaJobQueue.enqueueJob).toHaveBeenCalledOnce();
    });

    it('prompt-preview agrees with the queued render when the install mode is unset', async () => {
      const { localSentPrompt } = await import('../services/imageGen/local.js');
      const { getImageModels } = await import('../lib/mediaModels.js');
      const body = { prompt: 'The scout arrives', modelId: 'flux2-klein-9b' };
      const settings = { imageGen: { local: { modelId: 'flux2-klein-9b', pythonPath: '/usr/bin/python3' } } };
      getSettings.mockResolvedValueOnce(settings);
      const preview = await request(app).post('/api/image-gen/prompt-preview').send(body);
      expect(preview.status).toBe(200);
      expect(preview.body.mode).toBe('local');
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();

      getSettings.mockResolvedValueOnce(settings);
      mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'queued-unset-preview', status: 'queued' });
      const submit = await request(app).post('/api/image-gen/generate').send(body);
      expect(submit.status).toBe(200);
      const params = mediaJobQueue.enqueueJob.mock.calls.at(-1)[0].params;
      const sent = await localSentPrompt({ ...params, model: getImageModels().find(model => model.id === params.modelId) });
      expect(preview.body.sentPrompt).toBe(sent.sentPrompt);
      expect(preview.body.sentNegativePrompt).toBe(sent.sentNegativePrompt);
    });

    // The base-style probe passes a `universeRun` identity so the SERVER files
    // the finished render into the universe collection. The route must resolve
    // the collectionId server-side and tag the queued job — the front-end never
    // sends a collectionId or does post-generation bookkeeping.
    describe('universeRun collection target', () => {
      it('resolves the collection server-side and tags the queued job', async () => {
        getSettings.mockResolvedValueOnce({ imageGen: { mode: 'local', local: { pythonPath: '/usr/bin/python3' } } });
        mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'queued-style', position: 1, status: 'queued' });

        const response = await request(app)
          .post('/api/image-gen/generate')
          .send({
            prompt: 'a moody noir skyline',
            universeRun: { universeId: 'uni-1', universeName: 'NoirVerse', label: 'Base style', category: 'style' },
          });

        expect(response.status).toBe(200);
        expect(findOrCreateUniverseCollection).toHaveBeenCalledWith(
          expect.objectContaining({ universeId: 'uni-1', universeName: 'NoirVerse' }),
        );
        const [call] = mediaJobQueue.enqueueJob.mock.calls;
        // collectionId is server-resolved (never client-supplied), runId minted,
        // label/category preserved — exactly what universeBuilderCollectionHook reads.
        expect(call[0].params.universeRun).toEqual(expect.objectContaining({
          universeId: 'uni-1',
          collectionId: 'col-uni-1',
          label: 'Base style',
          category: 'style',
        }));
        expect(typeof call[0].params.universeRun.runId).toBe('string');
      });

      it('drops the tag (still renders) when collection provisioning fails', async () => {
        getSettings.mockResolvedValueOnce({ imageGen: { mode: 'local', local: { pythonPath: '/usr/bin/python3' } } });
        mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'queued-style-2', position: 1, status: 'queued' });
        findOrCreateUniverseCollection.mockRejectedValueOnce(new Error('db down'));

        const response = await request(app)
          .post('/api/image-gen/generate')
          .send({
            prompt: 'a moody noir skyline',
            universeRun: { universeId: 'uni-2', universeName: 'FailVerse', label: 'Base style', category: 'style' },
          });

        // The render still proceeds — a collection-filing miss must not fail it.
        expect(response.status).toBe(200);
        const [call] = mediaJobQueue.enqueueJob.mock.calls;
        expect(call[0].params.universeRun).toBeUndefined();
      });

      it('ignores universeRun without a universeId (no collection resolution)', async () => {
        getSettings.mockResolvedValueOnce({ imageGen: { mode: 'local', local: { pythonPath: '/usr/bin/python3' } } });
        mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'queued-plain', position: 1, status: 'queued' });

        const response = await request(app)
          .post('/api/image-gen/generate')
          .send({ prompt: 'a plain render' });

        expect(response.status).toBe(200);
        expect(findOrCreateUniverseCollection).not.toHaveBeenCalled();
        const [call] = mediaJobQueue.enqueueJob.mock.calls;
        expect(call[0].params.universeRun).toBeUndefined();
      });

      // #1395 — section-local canon renders carry an `entryRef` so the
      // completion hook durably appends the render to the entry's imageRefs[].
      it('carries the section-local entryRef into the queued job tag', async () => {
        getSettings.mockResolvedValueOnce({ imageGen: { mode: 'local', local: { pythonPath: '/usr/bin/python3' } } });
        mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'queued-section', position: 1, status: 'queued' });

        const response = await request(app)
          .post('/api/image-gen/generate')
          .send({
            prompt: 'a confident pyromancer',
            universeRun: {
              universeId: 'uni-3',
              universeName: 'CanonVerse',
              label: 'Ash',
              category: 'characters',
              entryRef: { kind: 'canon', kindKey: 'characters', id: 'char-ash' },
            },
          });

        expect(response.status).toBe(200);
        const [call] = mediaJobQueue.enqueueJob.mock.calls;
        expect(call[0].params.universeRun).toEqual(expect.objectContaining({
          universeId: 'uni-3',
          collectionId: 'col-uni-3',
          entryRef: { kind: 'canon', kindKey: 'characters', id: 'char-ash' },
        }));
      });

      it('rejects a canon entryRef missing its kindKey (would no-op the append)', async () => {
        // Zod validation rejects before prepareGenerateParams reads settings, so
        // no getSettings/enqueueJob mock is primed here — priming an unconsumed
        // mockResolvedValueOnce would leak into the next test (clearAllMocks does
        // not drain the once-queue).
        const response = await request(app)
          .post('/api/image-gen/generate')
          .send({
            prompt: 'a confident pyromancer',
            universeRun: {
              universeId: 'uni-5',
              universeName: 'CanonVerse',
              entryRef: { kind: 'canon', id: 'char-ash' }, // no kindKey
            },
          });

        expect(response.status).toBe(400);
        expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
      });

      it('preserves the entryRef even when collection provisioning fails', async () => {
        getSettings.mockResolvedValueOnce({ imageGen: { mode: 'local', local: { pythonPath: '/usr/bin/python3' } } });
        mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'queued-section-2', position: 1, status: 'queued' });
        findOrCreateUniverseCollection.mockRejectedValueOnce(new Error('db down'));

        const response = await request(app)
          .post('/api/image-gen/generate')
          .send({
            prompt: 'a confident pyromancer',
            universeRun: {
              universeId: 'uni-4',
              universeName: 'CanonVerse',
              entryRef: { kind: 'canon', kindKey: 'characters', id: 'char-ash' },
            },
          });

        expect(response.status).toBe(200);
        const [call] = mediaJobQueue.enqueueJob.mock.calls;
        // The durable imageRefs[] append must not depend on the gallery
        // collection existing — entryRef survives, collectionId/runId don't.
        expect(call[0].params.universeRun).toEqual({
          universeId: 'uni-4',
          entryRef: { kind: 'canon', kindKey: 'characters', id: 'char-ash' },
        });
      });
    });

    // Durable catalog attach (#1359): the Catalog ingredient editor's Generate
    // button passes `catalogIngredientId` so the queued job carries a
    // `catalogAttach` tag the completion hook reads to file the render even if
    // the page unmounts. The route collapses the raw fields into the tag and
    // drops them from params.
    describe('catalogAttach tag', () => {
      it('refuses a retained target before provider preparation or enqueue', async () => {
        const { assertCatalogIdentityWritable } = await import('../services/catalogDB/identityAccess.js');
        assertCatalogIdentityWritable.mockRejectedValueOnce(Object.assign(new Error('Retained original'), { status: 409, code: 'CATALOG_IDENTITY_RETAINED' }));
        const response = await request(app).post('/api/image-gen/generate').send({ prompt: 'example', catalogIngredientId: 'retained-original' });
        expect(response.status).toBe(409);
        expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
      });
      it('folds catalogIngredientId into a catalogAttach job tag and drops the raw field', async () => {
        getSettings.mockResolvedValueOnce({ imageGen: { mode: 'local', local: { pythonPath: '/usr/bin/python3' } } });
        mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'queued-cat', position: 1, status: 'queued' });

        const response = await request(app)
          .post('/api/image-gen/generate')
          .send({ prompt: 'a catalog hero', catalogIngredientId: 'ing-42' });

        expect(response.status).toBe(200);
        const [call] = mediaJobQueue.enqueueJob.mock.calls;
        expect(call[0].params.catalogAttach).toEqual({ ingredientId: 'ing-42' });
        // Raw fields are stripped — only the canonical tag persists in job.params.
        expect(call[0].params.catalogIngredientId).toBeUndefined();
        expect(call[0].params.catalogMediaKind).toBeUndefined();
      });

      it('preserves an explicit catalogMediaKind in the tag', async () => {
        getSettings.mockResolvedValueOnce({ imageGen: { mode: 'local', local: { pythonPath: '/usr/bin/python3' } } });
        mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'queued-cat-kind', position: 1, status: 'queued' });

        const response = await request(app)
          .post('/api/image-gen/generate')
          .send({ prompt: 'a reference shot', catalogIngredientId: 'ing-7', catalogMediaKind: 'reference' });

        expect(response.status).toBe(200);
        const [call] = mediaJobQueue.enqueueJob.mock.calls;
        expect(call[0].params.catalogAttach).toEqual({ ingredientId: 'ing-7', kind: 'reference' });
      });

      it('rejects an invalid catalogMediaKind', async () => {
        const response = await request(app)
          .post('/api/image-gen/generate')
          .send({ prompt: 'x', catalogIngredientId: 'ing-9', catalogMediaKind: 'thumbnail' });
        expect(response.status).toBe(400);
      });

      it('omits catalogAttach when no catalogIngredientId is sent', async () => {
        getSettings.mockResolvedValueOnce({ imageGen: { mode: 'local', local: { pythonPath: '/usr/bin/python3' } } });
        mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'queued-nocat', position: 1, status: 'queued' });

        const response = await request(app)
          .post('/api/image-gen/generate')
          .send({ prompt: 'untagged render' });

        expect(response.status).toBe(200);
        const [call] = mediaJobQueue.enqueueJob.mock.calls;
        expect(call[0].params.catalogAttach).toBeUndefined();
      });
    });

    // An explicit mflux model without a configured pythonPath rejects up-front
    // (400) rather than enqueueing a job that can never run. The new Qwen
    // default uses the shared diffusers runtime and does not require this path.
    it('mflux model with missing pythonPath returns 400 IMAGE_GEN_NOT_CONFIGURED', async () => {
      getSettings.mockResolvedValueOnce({ imageGen: { mode: 'local' } }); // no `local.pythonPath`

      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({ prompt: 'a fox in a forest', modelId: 'dev' });

      expect(response.status).toBe(400);
      expect(response.body.error).toMatch(/not configured/i);
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
    });

    // z-image and ernie use the FLUX.2 venv — they must NOT require pythonPath.
    it('local mode with z-image model and missing pythonPath still enqueues (exempted)', async () => {
      getSettings.mockResolvedValueOnce({ imageGen: { mode: 'local' } }); // no pythonPath
      mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'mock-image-job', position: 1, status: 'queued' });

      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({ prompt: 'a fox in a forest', modelId: 'z-image-turbo-bf16' });

      expect(response.status).toBe(200);
      expect(response.body.status).toBe('queued');
      expect(mediaJobQueue.enqueueJob).toHaveBeenCalled();
    });

    it('local mode with ernie model and missing pythonPath still enqueues (exempted)', async () => {
      getSettings.mockResolvedValueOnce({ imageGen: { mode: 'local' } }); // no pythonPath
      mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'mock-image-job', position: 1, status: 'queued' });

      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({ prompt: 'a wizard tower', modelId: 'ernie-image' });

      expect(response.status).toBe(200);
      expect(response.body.status).toBe('queued');
      expect(mediaJobQueue.enqueueJob).toHaveBeenCalled();
    });

    // Codex mode now goes through the mediaJobQueue (codex lane), so a
    // burst of writers-room storyboard renders queues against itself
    // instead of failing the second-and-onwards calls with 409
    // IMAGE_GEN_BUSY.
    it('retains the storyboard clip audio choice through the image route', async () => {
      getSettings.mockResolvedValueOnce({ imageGen: { mode: 'codex', codex: { enabled: true, model: 'example' } } });
      const response = await request(app).post('/api/image-gen/generate').send({ prompt: 'a lighthouse',
        musicVideo: { projectId: 'mv-1', sceneId: 's1', thenClip: { backend: 'grok', songAudio: false } } });
      expect(response.status).toBe(200);
      expect(mediaJobQueue.enqueueJob).toHaveBeenCalledWith(expect.objectContaining({ params: expect.objectContaining({
        musicVideo: expect.objectContaining({ thenClip: { backend: 'grok', songAudio: false } }),
      }) }));
    });

    it('codex mode enqueues through mediaJobQueue and returns queued status', async () => {
      getSettings.mockResolvedValueOnce({
        imageGen: { mode: 'codex', codex: { enabled: true, codexPath: '/usr/local/bin/codex', model: 'gpt-5.4' } },
      });
      mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'queued-codex-001', position: 1, status: 'queued' });

      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({ prompt: 'a tavern at dusk' });

      expect(response.status).toBe(200);
      expect(response.body.status).toBe('queued');
      expect(response.body.mode).toBe('codex');
      expect(response.body.model).toBe('gpt-5.4');
      expect(response.body.jobId).toBe('queued-codex-001');
      expect(response.body.path).toBe('/data/images/queued-codex-001.png');
      expect(mediaJobQueue.enqueueJob).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'image',
        params: expect.objectContaining({
          mode: 'codex',
          codexPath: '/usr/local/bin/codex',
          model: 'gpt-5.4',
          prompt: 'a tavern at dusk',
        }),
      }));
      expect(mediaJobQueue.enqueueJob).toHaveBeenCalledOnce();
    });

    // #11317: the compose preview runs the same preparation and Codex builder as
    // /generate, so the form shows the wrapper and chips before anything queues.
    it('prompt-preview shows the exact Codex message and its additions without queueing', async () => {
      getSettings.mockResolvedValueOnce({
        imageGen: { mode: 'codex', codex: { enabled: true, codexPath: '/usr/local/bin/codex', model: 'gpt-5.4' } },
      });
      const style = { id: 'style-1', label: 'Universe style', text: 'muted earth tones' };

      const response = await request(app)
        .post('/api/image-gen/prompt-preview')
        .send({ prompt: 'muted earth tones. a tavern at dusk', width: 1024, height: 1024, promptAdditions: [style], uploadedInitImage: true });

      expect(response.status).toBe(200);
      expect(response.body.mode).toBe('codex');
      expect(response.body.sentPrompt).toMatch(/^\$imagegen .*muted earth tones\. a tavern at dusk/s);
      expect(response.body.promptAdditions[0]).toEqual(style);
      expect(response.body.promptAdditions[1]).toMatchObject({ id: 'agent-instructions', label: 'Codex image tool instructions' });
      expect(response.body.promptAdditions[1].text).toContain('[prompt]');
      expect(response.body.promptAdditions[1].text).not.toContain('a tavern at dusk');
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
      expect(mediaJobQueue.assertMediaQueueRoom).not.toHaveBeenCalled();
    });

    it('prompt-preview refuses a disabled provider the way Generate does', async () => {
      getSettings.mockResolvedValueOnce({ imageGen: { mode: 'codex', codex: { enabled: false } } });
      const response = await request(app).post('/api/image-gen/prompt-preview').send({ prompt: 'a tavern at dusk' });
      expect(response.status).toBe(400);
      expect(response.body.error).toMatch(/disabled/);
    });

    // Per-request codex override: even when the saved default is external,
    // an explicit `mode: 'codex'` on the payload (e.g. the writers-room
    // storyboard chip strip) flips into queue mode so renders serialize.
    it('per-request mode=codex override enqueues even when settings default is external', async () => {
      getSettings.mockResolvedValueOnce({
        imageGen: { mode: 'external', sdapiUrl: 'https://example.test', codex: { enabled: true, model: 'gpt-5.4' } },
      });
      mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'queued-codex-002', position: 2, status: 'queued' });

      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({ prompt: 'a wizard tower', mode: 'codex' });

      expect(response.status).toBe(200);
      expect(response.body.status).toBe('queued');
      expect(response.body.mode).toBe('codex');
      expect(mediaJobQueue.enqueueJob).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'image',
        params: expect.objectContaining({ mode: 'codex' }),
      }));
      expect(mediaJobQueue.enqueueJob).toHaveBeenCalledOnce();
    });

    // Per-queue-item model override. `cloudModel` is dispatcher-level: it
    // replaces the provider's `model` and must NOT survive into the persisted
    // job params (the queue runner would hand the provider an unknown field).
    it('cloudModel overrides the saved cloud model for one queue item without leaking the raw field', async () => {
      getSettings.mockResolvedValueOnce({
        imageGen: { mode: 'codex', codex: { enabled: true, model: 'gpt-5.4' } },
      });
      mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'queued-codex-003', position: 1, status: 'queued' });

      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({ prompt: 'a lighthouse', cloudModel: 'gpt-5.6-luna' });

      expect(response.status).toBe(200);
      expect(response.body.model).toBe('gpt-5.6-luna');
      const enqueued = mediaJobQueue.enqueueJob.mock.calls.at(-1)[0];
      expect(enqueued.params.model).toBe('gpt-5.6-luna');
      expect(enqueued.params).not.toHaveProperty('cloudModel');
    });

    // Agy is the backend the override was actually built for — exercise it
    // directly instead of inferring from the codex case. (Its unpinned default
    // is now the concrete AGY_IMAGEGEN_DEFAULT_MODEL cheap-tier pin, #3231.)
    it('agy: cloudModel replaces the configured-default sentinel for one queue item', async () => {
      getSettings.mockResolvedValueOnce({
        imageGen: { mode: 'agy', agy: { enabled: true, agyPath: '/opt/agy' } },
      });
      mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'queued-agy-001', position: 1, status: 'queued' });

      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({ prompt: 'a lighthouse', cloudModel: 'gemini-3.1-pro-high' });

      expect(response.status).toBe(200);
      expect(response.body.mode).toBe('agy');
      expect(response.body.model).toBe('gemini-3.1-pro-high');
      const enqueued = mediaJobQueue.enqueueJob.mock.calls.at(-1)[0];
      expect(enqueued.params.model).toBe('gemini-3.1-pro-high');
      expect(enqueued.params.agyPath).toBe('/opt/agy');
      expect(enqueued.params).not.toHaveProperty('cloudModel');
    });

    it('agy: an omitted cloudModel leaves the saved default in place', async () => {
      getSettings.mockResolvedValueOnce({
        imageGen: { mode: 'agy', agy: { enabled: true, model: 'gemini-3.5-flash-high' } },
      });
      mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'queued-agy-002', position: 1, status: 'queued' });

      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({ prompt: 'a lighthouse' });

      expect(response.status).toBe(200);
      expect(response.body.model).toBe('gemini-3.5-flash-high');
      expect(mediaJobQueue.enqueueJob.mock.calls.at(-1)[0].params.model).toBe('gemini-3.5-flash-high');
    });

    // Defense-in-depth for the cheap-tier pin (#3231): a fully-unpinned agy
    // enqueue (no saved model, no cloudModel) must persist the concrete
    // default into the queue job — a refactor that stops spreading
    // cloud.jobParams into the enqueue would otherwise only fail at the
    // resolver-level test.
    it('agy: a fully-unpinned render enqueues the cheap-tier default model', async () => {
      getSettings.mockResolvedValueOnce({
        imageGen: { mode: 'agy', agy: { enabled: true } },
      });
      mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'queued-agy-003', position: 1, status: 'queued' });

      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({ prompt: 'a lighthouse' });

      expect(response.status).toBe(200);
      expect(response.body.model).toBe(AGY_IMAGEGEN_DEFAULT_MODEL);
      expect(mediaJobQueue.enqueueJob.mock.calls.at(-1)[0].params.model).toBe(AGY_IMAGEGEN_DEFAULT_MODEL);
    });

    // No getSettings mock here on purpose: Zod rejects before the route ever
    // reads settings, and a queued mockResolvedValueOnce would leak into the
    // next test.
    it('rejects a cloudModel with shell-unsafe characters', async () => {
      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({ prompt: 'a lighthouse', cloudModel: '--dangerously-skip-permissions' });

      expect(response.status).toBe(400);
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
    });

    describe('cleaner resolution (body wins over saved setting)', () => {
      it('external mode: body denoise=true overrides saved setting=false', async () => {
        getSettings.mockResolvedValueOnce({
          imageGen: { mode: 'external', sdapiUrl: 'https://example.test', external: { cleanC2PA: false, denoise: false } },
        });

        await request(app).post('/api/image-gen/generate').send({ prompt: 'p', denoise: true });

        expect(mediaJobQueue.enqueueJob.mock.calls[0][0].params).toEqual(expect.objectContaining({ denoise: true, cleanC2PA: false }));
      });

      it('external mode: omitted body inherits saved cleanC2PA=true + denoise=false', async () => {
        getSettings.mockResolvedValueOnce({
          imageGen: { mode: 'external', sdapiUrl: 'https://example.test', external: { cleanC2PA: true, denoise: false } },
        });

        await request(app).post('/api/image-gen/generate').send({ prompt: 'p' });

        expect(mediaJobQueue.enqueueJob.mock.calls[0][0].params).toEqual(expect.objectContaining({ cleanC2PA: true, denoise: false }));
      });

      it.each([
        ['local', false],
        ['grok', false],
        ['agy', false],
        ['codex', true],
      ])('%s mode: omitted flags use the mode default without enabling denoise', async (mode, cleanC2PA) => {
        getSettings.mockResolvedValueOnce({
          imageGen: { mode, [mode]: { enabled: true, pythonPath: '/p' } },
        });

        const response = await request(app).post('/api/image-gen/generate').send({ prompt: 'p' });

        expect(response.status).toBe(200);
        expect(mediaJobQueue.enqueueJob).toHaveBeenCalledWith(expect.objectContaining({
          params: expect.objectContaining({ cleanC2PA, denoise: false }),
        }), ...(mode === 'grok' ? [{ grokOperatorRender: true }] : []));
      });

      it('local mode: body flags flow through into enqueued params', async () => {
        getSettings.mockResolvedValueOnce({
          imageGen: { mode: 'local', local: { pythonPath: '/p', cleanC2PA: false, denoise: false } },
        });

        await request(app).post('/api/image-gen/generate').send({ prompt: 'p', cleanC2PA: true, denoise: true });

        const [call] = mediaJobQueue.enqueueJob.mock.calls;
        expect(call[0].params.cleanC2PA).toBe(true);
        expect(call[0].params.denoise).toBe(true);
      });

      it('codex mode: explicit false overrides enabled cleaner settings', async () => {
        getSettings.mockResolvedValueOnce({
          imageGen: { mode: 'codex', codex: { enabled: true, cleanC2PA: true, denoise: true } },
        });

        await request(app).post('/api/image-gen/generate').send({ prompt: 'p', cleanC2PA: false, denoise: false });

        const [call] = mediaJobQueue.enqueueJob.mock.calls;
        expect(call[0].params.cleanC2PA).toBe(false);
        expect(call[0].params.denoise).toBe(false);
      });

      it('defaults to cleanC2PA=true + denoise=false when neither body nor settings specify', async () => {
        getSettings.mockResolvedValueOnce({ imageGen: { mode: 'external', sdapiUrl: 'https://example.test' } });

        await request(app).post('/api/image-gen/generate').send({ prompt: 'p' });

        expect(mediaJobQueue.enqueueJob.mock.calls[0][0].params).toEqual(expect.objectContaining({ cleanC2PA: true, denoise: false }));
      });

      it('legacy autoClean=true on settings does NOT silently enable denoise on read', async () => {
        // Pre-split installs persisted `autoClean: true`. We no longer carry
        // that into denoise — denoise is lossy (blurs text) and must be an
        // explicit opt-in. Upgrading users get cleanC2PA on (it defaults on
        // anyway) and denoise off until they explicitly toggle it.
        getSettings.mockResolvedValueOnce({
          imageGen: { mode: 'external', sdapiUrl: 'https://example.test', external: { autoClean: true } },
        });

        await request(app).post('/api/image-gen/generate').send({ prompt: 'p' });

        expect(mediaJobQueue.enqueueJob.mock.calls[0][0].params).toEqual(expect.objectContaining({ cleanC2PA: true, denoise: false }));
      });

      it('legacy autoClean=true on body maps to BOTH new flags via the coerceFormFields shim', async () => {
        getSettings.mockResolvedValueOnce({ imageGen: { mode: 'external', sdapiUrl: 'https://example.test' } });

        await request(app).post('/api/image-gen/generate').send({ prompt: 'p', autoClean: true });

        expect(mediaJobQueue.enqueueJob.mock.calls[0][0].params).toEqual(expect.objectContaining({ cleanC2PA: true, denoise: true }));
      });
    });

    // Edit-only models (Qwen-Image-Edit) require a source image. A text-only
    // submission must be rejected up-front (400) — enqueueing it would crash
    // the runner deep inside the diffusers QwenImageEditPipeline.
    it('local mode with an edit-only model and no init image returns 400 IMAGE_GEN_EDIT_IMAGE_REQUIRED', async () => {
      getSettings.mockResolvedValueOnce({ imageGen: { mode: 'local' } }); // qwen uses the flux2 venv — no pythonPath needed

      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({ prompt: 'make the sky purple', modelId: 'qwen-image-edit' });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('IMAGE_GEN_EDIT_IMAGE_REQUIRED');
      expect(response.body.error).toMatch(/source image/i);
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
    });

    // Codex with the toggle off rejects up-front rather than enqueueing.
    it('codex mode with disabled toggle returns 400 CODEX_IMAGEGEN_DISABLED', async () => {
      getSettings.mockResolvedValueOnce({
        imageGen: { mode: 'codex', codex: { enabled: false } },
      });

      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({ prompt: 'a fox' });

      expect(response.status).toBe(400);
      expect(response.body.error).toMatch(/disabled/i);
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
    });

    it('grok mode enqueues through mediaJobQueue with the saved grok params', async () => {
      getSettings.mockResolvedValueOnce({
        imageGen: { mode: 'grok', grok: { enabled: true, grokPath: '/usr/local/bin/grok', aspectRatio: '16:9' } },
      });
      mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'queued-grok-001', position: 1, status: 'queued' });

      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({ prompt: 'a tavern at dusk' });

      expect(response.status).toBe(200);
      expect(response.body.status).toBe('queued');
      expect(response.body.mode).toBe('grok');
      expect(response.body.jobId).toBe('queued-grok-001');
      expect(mediaJobQueue.enqueueJob).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'image',
        params: expect.objectContaining({
          mode: 'grok',
          grokPath: '/usr/local/bin/grok',
          aspectRatio: '16:9',
          prompt: 'a tavern at dusk',
        }),
      }), { grokOperatorRender: true });
      expect(mediaJobQueue.enqueueJob).toHaveBeenCalledOnce();
    });

    it('grok mode with disabled toggle returns 400 GROK_IMAGEGEN_DISABLED', async () => {
      getSettings.mockResolvedValueOnce({
        imageGen: { mode: 'grok', grok: { enabled: false } },
      });

      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({ prompt: 'a fox' });

      expect(response.status).toBe(400);
      expect(response.body.error).toMatch(/disabled/i);
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
    });

    it('rejects a Grok text-to-image request with no prompt and no init image (synchronous 400)', async () => {
      getSettings.mockResolvedValueOnce({
        imageGen: { mode: 'grok', grok: { enabled: true } },
      });

      const response = await request(app)
        .post('/api/image-gen/generate')
        .send({ prompt: '' });

      expect(response.status).toBe(400);
      expect(response.body.error).toMatch(/prompt is required/i);
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/image-gen/avatar', () => {
    beforeEach(() => {
      getSettings.mockResolvedValue({ imageGen: { mode: 'external', sdapiUrl: 'https://example.test' } });
    });
    const listenerCounts = () => ['completed', 'failed', 'canceled'].map(name => mediaJobQueue.mediaJobEvents.listenerCount(name));
    const submit = (data = { persistToCharacter: true }) => request(app).post('/api/image-gen/avatar').send(data);
    const path = '/data/images/finished.png';
    const finish = id => mediaJobQueue.mediaJobEvents.emit('completed', { id, status: 'completed', result: { path } });

    it.each([{}, { prompt: 'explicit portrait' }])('queues a portrait without changing the character by default', async data => {
      const { body, status } = await submit(data);
      expect(status).toBe(202);
      expect(body).toEqual({ jobId: 'mock-image-job' });
      expect(mediaJobQueue.enqueueJob.mock.calls[0][0].params).toMatchObject({
        mode: 'external', prompt: data.prompt || 'a photographic portrait', width: 512, height: 512, negativePrompt: 'nude, nsfw',
      });
      finish(body.jobId);
      await Promise.resolve();
      expect(characterService.setAvatar).not.toHaveBeenCalled();
    });

    it('persists the actual result of its own completed job only', async () => {
      const before = listenerCounts();
      const { body, status } = await submit();
      expect(status).toBe(202);
      expect(body).toEqual({ jobId: expect.any(String) });
      finish('foreign-job');
      await Promise.resolve();
      expect(characterService.setAvatar).not.toHaveBeenCalled();
      finish(body.jobId);
      await Promise.resolve();
      expect(characterService.setAvatar).toHaveBeenCalledExactlyOnceWith(path);
      expect(listenerCounts()).toEqual(before);
    });

    it.each(['failed', 'canceled'])('leaves the avatar unchanged after a %s job', async outcome => {
      const before = listenerCounts();
      const { body } = await submit();
      mediaJobQueue.mediaJobEvents.emit(outcome, { id: body.jobId, status: outcome });
      finish(body.jobId);
      await Promise.resolve();
      expect(characterService.setAvatar).not.toHaveBeenCalled();
      expect(listenerCounts()).toEqual(before);
    });

    it('persists a job that completes before the enqueue returns', async () => {
      mediaJobQueue.enqueueJob.mockImplementationOnce(async (_, { jobId }) => {
        finish(jobId);
        return { jobId };
      });
      const { status } = await submit();
      expect(status).toBe(202);
      expect(characterService.setAvatar).toHaveBeenCalledExactlyOnceWith(path);
    });

    it('drops its listeners when the queue rejects', async () => {
      const before = listenerCounts();
      mediaJobQueue.enqueueJob.mockRejectedValueOnce(new Error('Example dispatch failure'));
      expect((await submit()).status).toBe(500);
      expect(listenerCounts()).toEqual(before);
    });
  });

  describe('FLUX.3 HTTP generation', () => {
    it('previews and queues ten reference edits without a legacy Python or HF token setting', async () => {
      const refs = Array.from({ length: 10 }, (_, i) => `flux3-example-${i}.png`);
      await Promise.all(refs.map(name => writeFile(pathJoin(fileUtils.PATHS.images, name), 'synthetic image fixture')));
      const body = { mode: 'local', modelId: 'flux3-klein-q4', prompt: 'A detailed scene caption', referenceImageFiles: refs };
      const settings = { imageGen: { mode: 'local', local: { modelId: body.modelId } } };
      getSettings.mockResolvedValueOnce(settings);
      const preview = await request(app).post('/api/image-gen/prompt-preview').send(body);
      getSettings.mockResolvedValueOnce(settings);
      const submit = await request(app).post('/api/image-gen/generate').send(body);
      expect([preview.status, preview.body.error, submit.status, submit.body.error]).toEqual([200, undefined, 200, undefined]);
      const params = mediaJobQueue.enqueueJob.mock.calls.at(-1)[0].params;
      expect(params.referenceImagePaths.map(path => basename(path))).toEqual(refs);
      expect(preview.body.sentPrompt).toBe(body.prompt);
    });
    it.each([
      { negativePrompt: 'blur' }, { initImageFile: 'example.png' }, { loraFilenames: ['example.safetensors'] },
      { referenceStrengths: [0.5] }, { referenceImageFiles: Array(11).fill('example.png') },
    ])('refuses unsupported raw FLUX.3 inputs before staging/queueing: %j', async unsupported => {
      getSettings.mockResolvedValueOnce({ imageGen: { mode: 'local' } });
      const response = await request(app).post('/api/image-gen/generate').send({ mode: 'local', modelId: 'flux3-klein-q4', prompt: 'Example', ...unsupported });
      expect([response.status, response.body.code]).toEqual([400, 'FLUX3_INPUT_UNSUPPORTED']);
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['flux3-klein-q4', { width: 1040 }, 'FLUX3_INPUT_UNSUPPORTED'],
    ['minimax-h3-image-bf16', { steps: 8 }, 'MINIMAX_H3_IMAGE_INPUT_UNSUPPORTED'],
    ['moss-image-sft-bf16', { seed: Number.MAX_SAFE_INTEGER + 1 }, 'MOSS_INPUT_UNSUPPORTED'],
  ])('validates shared queue parameters against the pinned local model %s', async (modelId, invalid, code) => {
    const { queueableImageParams } = await import('../services/imageGen/queueableParams.js');
    const settings = { imageGen: { mode: 'local', local: { modelId } } };
    const common = { prompt: 'A lighthouse', width: 1024, height: 1024 };
    const refusal = { what: 'test image', code: 'TEST_UNSUPPORTED' };
    await expect(queueableImageParams(settings, {}, { ...common, ...invalid }, refusal)).rejects.toMatchObject({ status: 400, code });
    await expect(queueableImageParams(settings, {}, common, refusal)).resolves.toMatchObject({ ...common, modelId });
  });

  describe('MOSS SFT HTTP generation', () => {
    it.each([
      [{ width: 1040 }, /dimensions/],
      [{ steps: 101 }, /steps/],
      [{ cfgScale: 11 }, /guidance/],
      [{ guidance: 1, negativePrompt: 'blur' }, /negative prompts/],
      [{ loraFilenames: ['example.safetensors'] }, /text-to-image/],
      [{ initImageFile: 'example.png' }, /text-to-image/],
    ])('rejects unsupported inputs before generation or preview proceeds: %j', async (overrides, message) => {
      for (const endpoint of ['generate', 'prompt-preview']) {
        getSettings.mockResolvedValueOnce({ imageGen: { mode: 'local' } });
        const response = await request(app).post(`/api/image-gen/${endpoint}`).send({
          mode: 'local', modelId: 'moss-image-sft-bf16', prompt: 'A lighthouse', ...overrides,
        });
        expect([response.status, response.body.code]).toEqual([400, 'MOSS_INPUT_UNSUPPORTED']);
        expect(response.body.error).toMatch(message);
      }
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
    });

    it('rejects a preview upload before resolving an input image', async () => {
      getSettings.mockResolvedValueOnce({ imageGen: { mode: 'local' } });
      const response = await request(app).post('/api/image-gen/prompt-preview').send({
        mode: 'local', modelId: 'moss-image-sft-bf16', prompt: 'A lighthouse', uploadedInitImage: true,
      });
      expect([response.status, response.body.code]).toEqual([400, 'MOSS_INPUT_UNSUPPORTED']);
    });
  });
});
