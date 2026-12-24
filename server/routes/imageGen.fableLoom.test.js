import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import {
  fileUtils,
  writeFile,
  getLoom,
  compileFableLoomVisualRequest,
  fableLoomImageCapabilities,
  mediaJobQueue,
  getSettings,
  app,
} from './fixtures/imageGen.testFixtures.js';
import { createHash } from 'node:crypto';
import { basename, join as pathJoin } from 'node:path';
import { pinPlatform, request } from '../lib/testHelper.js';

describe('Image Gen Routes', () => {
  describe('FableLoom preview/send parity with the real compiler', () => {
    const defaultCompile = compileFableLoomVisualRequest.getMockImplementation();
    const defaultCapabilities = fableLoomImageCapabilities.getMockImplementation();
    let canonLoom, canonUniverse, canonSeries, canonLoras;
    beforeEach(async () => {
      const { naturalUniverseVisualProfile } = await import('../lib/universe/universeVisualProfile.js');
      canonUniverse = {
        id: 'example-universe', visualProfile: naturalUniverseVisualProfile(),
        characters: [{
          id: 'example-character', name: 'Example Scout', physicalDescription: 'a red coat',
          identityPack: { assets: ['neutral', 'profile', 'full-body'].map(role => ({
            role, imageRef: `example-${role}.png`, approved: true,
          })), avoid: ['wrong face'] },
        }],
        places: [{ id: 'example-place', name: 'Example Hall', primaryImageRef: 'example-hall.png' }],
        objects: [],
      };
      canonLoom = {
        id: 'example-loom', universeId: canonUniverse.id, seriesId: 'example-series',
        episodes: [{ id: 'ep-1', number: 1, startNodeId: 'node-1', nodes: [{
          id: 'node-1', imagePrompt: 'The scout arrives', transitions: [],
          visualCanon: { mode: 'locked', characterAppearances: [{ characterId: 'example-character' }], placeId: 'example-place' },
        }] }],
      };
      canonSeries = null;
      canonLoras = [];
      getLoom.mockImplementation(async () => canonLoom);
      const real = await vi.importActual('../services/fableLoom/visualConditioning.js');
      fableLoomImageCapabilities.mockImplementation(real.fableLoomImageCapabilities);
      compileFableLoomVisualRequest.mockImplementation(args => real.compileFableLoomVisualRequest({
        ...args, loadLoom: async () => canonLoom, loadUniverse: async () => canonUniverse,
        loadSeries: async () => canonSeries, resolveLoras: async () => canonLoras,
      }));
      await fileUtils.ensureDir(fileUtils.PATHS.images);
      for (const name of ['neutral', 'profile', 'full-body', 'hall']) {
        await writeFile(pathJoin(fileUtils.PATHS.images, `example-${name}.png`), 'synthetic image fixture');
      }
    });
    afterEach(() => {
      compileFableLoomVisualRequest.mockImplementation(defaultCompile);
      fableLoomImageCapabilities.mockImplementation(defaultCapabilities);
      getLoom.mockImplementation(async () => null);
    });

    // Catches drift in text, profile ownership, and ordered canon attachments at the HTTP boundary.
    it.each([
      ['local', 'inherited'], ['codex', 'inherited-init'], ['codex', 'custom'], ['local', 'disabled'],
      ['codex', 'series-override'], ['local', 'series-append'],
    ])('previews exactly the %s render with %s photography', async (mode, profileCase) => {
      const { codexSentPrompt } = await import('../services/imageGen/codex.js');
      const { localSentPrompt } = await import('../services/imageGen/local.js');
      const { resolveInputImages } = await import('../services/imageGen/inputImages.js');
      const { naturalUniverseVisualProfile } = await import('../lib/universe/universeVisualProfile.js');
      const { getImageModels } = await import('../lib/mediaModels.js');
      const body = {
        prompt: 'The scout arrives', negativePrompt: 'blur', mode,
        ...(mode === 'local' ? { modelId: 'flux2-klein-9b' } : {}),
        fableLoom: { loomId: canonLoom.id, episodeId: 'ep-1', nodeId: 'node-1' },
      };
      if (profileCase === 'inherited-init') body.initImageFile = 'example-hall.png';
      let expectedProfile = canonUniverse.visualProfile;
      if (profileCase === 'custom') {
        body.visualProfileOverride = naturalUniverseVisualProfile();
        body.visualProfileOverride.generation.lighting = 'Custom amber lantern light';
        expectedProfile = body.visualProfileOverride;
      }
      if (profileCase === 'disabled') expectedProfile = body.visualProfileOverride = null;
      if (profileCase.startsWith('series-')) {
        canonSeries = { stylePromptOverride: 'woodcut lines', stylePromptOverrideMode: profileCase.slice(7) };
        if (profileCase === 'series-override') expectedProfile = null;
      }
      getSettings.mockResolvedValueOnce({ imageGen: { mode, local: { modelId: 'flux2-klein-9b' }, codex: { enabled: true } } });
      const preview = await request(app).post('/api/image-gen/prompt-preview').send(body);
      expect(preview.status).toBe(200);
      expect(preview.body.authoredPrompt).toBe(body.prompt);
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
      expect(mediaJobQueue.assertMediaQueueRoom).not.toHaveBeenCalled();

      getSettings.mockResolvedValueOnce({ imageGen: { mode, local: { modelId: 'flux2-klein-9b' }, codex: { enabled: true } } });
      mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'example-job', status: 'queued' });
      const submit = await request(app).post('/api/image-gen/generate').send(body);
      expect(submit.status).toBe(200);
      const params = mediaJobQueue.enqueueJob.mock.calls.at(-1)[0].params;
      const sent = mode === 'local'
        ? await localSentPrompt({ ...params, model: getImageModels().find(model => model.id === params.modelId) })
        : codexSentPrompt({ ...params, inputImages: resolveInputImages({ mode, ...params }) }).record;
      expect(preview.body.sentPrompt).toBe(sent.sentPrompt);
      expect(preview.body.sentNegativePrompt).toBe(sent.sentNegativePrompt);
      expect(preview.body.promptAdditions).toEqual(sent.promptAdditions);
      expect(preview.body.referenceImages.map(item => item.filename)).toEqual([...(params.initImagePath ? [params.initImagePath] : []), ...params.referenceImagePaths].map(path => basename(path)));
      expect(params.authoredPrompt).toBe(body.prompt);
      expect(params.visualProfile ?? null).toEqual(expectedProfile);
      for (const field of ['lighting', 'optics', 'materials']) {
        const text = expectedProfile?.generation[field];
        if (text) expect(params.prompt.split(text)).toHaveLength(2);
      }
      if (!expectedProfile) expect(params.prompt).not.toContain(canonUniverse.visualProfile.generation.lighting);
    });

    it.each([
      ['External is the default', { mode: 'external', external: { sdapiUrl: 'http://127.0.0.1:7860' }, codex: { enabled: true } }, 'codex'],
      ['the default provider is switched off', { mode: 'grok', grok: { enabled: false }, codex: { enabled: true } }, 'codex'],
      ['the default provider can run', { mode: 'grok', grok: { enabled: true }, codex: { enabled: true } }, 'grok'],
    ])('renders an Auto scene where a batch does when %s', async (_when, imageGen, mode) => {
      const { resolveImageBackend } = await import('../services/fableLoom/productionConditioning.js');
      expect(resolveImageBackend({ imageGen }, {})).toBe(mode);
      getSettings.mockResolvedValue({ imageGen });
      onTestFinished(() => getSettings.mockReset());
      mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'example-job', status: 'queued' });
      const sent = await request(app).post('/api/image-gen/generate').send({
        prompt: 'The scout arrives', fableLoom: { loomId: canonLoom.id, episodeId: 'ep-1', nodeId: 'node-1' },
      });
      expect(sent.body).toMatchObject({ mode });
    });

    it('preserves authored references and adapters in the preview and queued request', async () => {
      canonLoom.episodes[0].nodes[0].visualCanon.placeId = null;
      await fileUtils.ensureDir(fileUtils.PATHS.loras);
      await writeFile(pathJoin(fileUtils.PATHS.images, 'example-request.png'), 'synthetic image fixture');
      await writeFile(pathJoin(fileUtils.PATHS.loras, 'example-one.safetensors'), 'synthetic adapter');
      await writeFile(pathJoin(fileUtils.PATHS.loras, 'example-one.safetensors.metadata.json'), JSON.stringify({ triggerWords: ['LOOM_TOKEN'] }));
      await writeFile(pathJoin(fileUtils.PATHS.loras, 'example-two.safetensors'), 'synthetic adapter');
      await writeFile(pathJoin(fileUtils.PATHS.loras, 'example-canon.safetensors'), 'synthetic canon adapter');
      canonLoras = [{ filename: 'example-canon.safetensors', scale: 0.75, character: { entryId: 'example-character' } }];
      const body = {
        prompt: 'The scout arrives', mode: 'local', modelId: 'flux2-klein-9b-bf16',
        fableLoom: { loomId: canonLoom.id, episodeId: 'ep-1', nodeId: 'node-1' },
        referenceImageFiles: ['example-request.png'], referenceStrengths: [0.4],
        loraFilenames: ['example-one.safetensors'],
        loraPaths: [pathJoin(fileUtils.PATHS.loras, 'example-two.safetensors')], loraScales: [0.65, 0.35],
      };
      const settings = { imageGen: { mode: 'local', local: { modelId: body.modelId } } };
      getSettings.mockResolvedValueOnce(settings);
      const preview = await request(app).post('/api/image-gen/prompt-preview').send(body);
      getSettings.mockResolvedValueOnce(settings);
      const submit = await request(app).post('/api/image-gen/generate').send(body);
      expect([preview.status, submit.status]).toEqual([200, 200]);
      const params = mediaJobQueue.enqueueJob.mock.calls.at(-1)[0].params;
      expect(params.referenceImagePaths.map(path => basename(path))).toEqual([
        'example-neutral.png', 'example-profile.png', 'example-full-body.png', 'example-request.png',
      ]);
      expect(params.referenceImageStrengths).toEqual([1, 1, 1, 0.4]);
      expect(params.loraFilenames).toEqual(['example-canon.safetensors', ...body.loraFilenames]);
      expect(params.loraPaths).toEqual(body.loraPaths);
      expect(params.loraScales).toEqual([0.75, ...body.loraScales]);
      expect(preview.body.sentPrompt).toContain('LOOM_TOKEN');
      expect(params.visualConditioning.renderedPrompt).toBe(preview.body.sentPrompt);
      expect(params.visualConditioning.adapters.map(adapter => adapter.sha256)).toEqual([
        'synthetic canon adapter', 'synthetic adapter', 'synthetic adapter',
      ].map(contents => createHash('sha256').update(contents).digest('hex')));
      expect(preview.body.referenceImages.map(item => item.filename)).toEqual(params.referenceImagePaths.map(path => basename(path)));
      expect(preview.body.referenceImages.at(-1)).toMatchObject({ source: 'Request reference', strength: 0.4 });
      expect(preview.body.loraAdapters).toEqual([
        { filename: 'example-canon.safetensors', scale: 0.75, source: 'Canon adapter' },
        { filename: 'example-one.safetensors', scale: 0.65, source: 'Request adapter' },
        { filename: 'example-two.safetensors', scale: 0.35, source: 'Request adapter' },
      ]);
    });

    it('sends Qwen canon references at full strength ahead of an authored draft’s own', async () => {
      canonLoom.episodes[0].nodes[0].visualCanon.mode = 'draft';
      const references = Array.from({ length: 5 }, (_, index) => `example-user-${index}.png`);
      await Promise.all(references.map(name => writeFile(pathJoin(fileUtils.PATHS.images, name), 'synthetic image fixture')));
      const body = { prompt: 'The scout arrives', mode: 'local', modelId: 'qwen-image-2.1', referenceImageFiles: references,
        fableLoom: { loomId: canonLoom.id, episodeId: 'ep-1', nodeId: 'node-1' } };
      const settings = { imageGen: { mode: 'local', local: { modelId: body.modelId } } };
      getSettings.mockResolvedValueOnce(settings);
      const preview = await request(app).post('/api/image-gen/prompt-preview').send(body);
      getSettings.mockResolvedValueOnce(settings);
      const submit = await request(app).post('/api/image-gen/generate').send(body);
      expect([preview.status, submit.status]).toEqual([200, 200]);
      const params = mediaJobQueue.enqueueJob.mock.calls.at(-1)[0].params;
      const sent = ['example-neutral.png', 'example-profile.png', 'example-full-body.png', 'example-hall.png', ...references];
      expect(params.referenceImagePaths.map(path => basename(path))).toEqual(sent);
      expect(params.referenceImageStrengths).toEqual(sent.map(() => 1));
      expect(params.visualConditioning.referenceImageStrengths).toEqual(params.referenceImageStrengths);
      expect(preview.body.referenceImages.map(item => item.filename)).toEqual(sent);
    });

    it.each([
      ['flux3-klein-q4', 10, 'FLUX3_INPUT_UNSUPPORTED'],
      ['minimax-h3-image-bf16', 16, 'MINIMAX_H3_IMAGE_INPUT_UNSUPPORTED'],
    ])('previews and queues canon and request references at the %s limit', async (modelId, referenceCap, inputError) => {
      const canonNames = ['example-neutral.png', 'example-profile.png', 'example-full-body.png', 'example-hall.png'];
      const references = Array.from({ length: referenceCap - canonNames.length + 1 }, (_, index) => `example-${modelId}-${index}.png`);
      await Promise.all(references.map(name => writeFile(pathJoin(fileUtils.PATHS.images, name), 'synthetic image fixture')));
      const body = {
        prompt: 'The scout arrives', mode: 'local', modelId, referenceImageFiles: references.slice(1),
        fableLoom: { loomId: canonLoom.id, episodeId: 'ep-1', nodeId: 'node-1' },
      };
      const settings = { imageGen: { mode: 'local' } };
      getSettings.mockResolvedValueOnce(settings);
      const preview = await request(app).post('/api/image-gen/prompt-preview').send(body);
      getSettings.mockResolvedValueOnce(settings);
      const submit = await request(app).post('/api/image-gen/generate').send(body);

      expect([preview.status, preview.body.error, submit.status, submit.body.error]).toEqual([200, undefined, 200, undefined]);
      const params = mediaJobQueue.enqueueJob.mock.calls.at(-1)[0].params;
      const expected = [...canonNames, ...body.referenceImageFiles];
      expect(params.referenceImagePaths.map(path => basename(path))).toEqual(expected);
      expect(preview.body.referenceImages.map(item => item.filename)).toEqual(expected);
      expect(preview.body.sentPrompt).toBe(params.prompt);
      expect(preview.body.sentNegativePrompt).toBeUndefined();
      expect(params.negativePrompt).toBe('');
      expect(preview.body.promptAdditions).toContainEqual(expect.objectContaining({ label: 'Visual exclusions', text: expect.stringContaining('wrong face') }));
      expect(params.prompt).toContain('wrong face');
      expect(params.visualConditioning.compiledNegativePrompt).toBe('');
      // The request's own references take their places first.
      expect(params.visualConditioning.capability.referenceBudget).toBe(referenceCap - body.referenceImageFiles.length);

      const { assertFlux3Inputs } = await import('../services/imageGen/flux3Runtime.js');
      const { assertMinimaxH3ImageInputs } = await import('../services/imageGen/minimaxH3ImageRuntime.js');
      const assertRunnerInputs = modelId.startsWith('flux3') ? assertFlux3Inputs : assertMinimaxH3ImageInputs;
      expect(() => assertRunnerInputs({ ...params, referenceCount: params.referenceImagePaths.length })).not.toThrow();

      getSettings.mockResolvedValueOnce(settings);
      const overflow = await request(app).post('/api/image-gen/generate').send({ ...body, referenceImageFiles: references });
      expect(overflow.status).toBe(200);
      expect(mediaJobQueue.enqueueJob.mock.calls.at(-1)[0].params.referenceImagePaths.map(path => basename(path)))
        .toEqual([...canonNames.slice(0, -1), ...references]);

      getSettings.mockResolvedValueOnce(settings);
      const negative = await request(app).post('/api/image-gen/prompt-preview').send({ ...body, negativePrompt: 'blur' });
      expect([negative.status, negative.body.code]).toEqual([400, inputError]);
      expect(mediaJobQueue.enqueueJob).toHaveBeenCalledTimes(2);
    });

    it('validates final scene dimensions and compiled inputs on both HTTP entry points', async () => {
      canonLoom.renderSettings = { formatId: 'portrait-9-16' };
      canonLoom.episodes[0].nodes[0].visualCanon = { mode: 'locked', characterAppearances: [], placeId: null, objectIds: [] };
      const body = {
        mode: 'local', modelId: 'moss-image-sft-bf16', prompt: 'The scout arrives',
        width: 1536, height: 1536, guidance: 1,
        fableLoom: { loomId: canonLoom.id, episodeId: 'ep-1', nodeId: 'node-1' },
      };
      const settings = { imageGen: { mode: 'local' } };
      for (const endpoint of ['prompt-preview', 'generate']) {
        getSettings.mockResolvedValueOnce(settings);
        const blocked = await request(app).post(`/api/image-gen/${endpoint}`).send({ ...body, negativePrompt: 'blur' });
        expect([blocked.status, blocked.body.code, blocked.body.error]).toEqual([
          400, 'MOSS_INPUT_UNSUPPORTED', 'MOSS negative prompts require guidance other than 1.',
        ]);
        expect(compileFableLoomVisualRequest).toHaveBeenCalled();
        expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
      }
      getSettings.mockResolvedValueOnce(settings);
      const valid = await request(app).post('/api/image-gen/generate').send({ ...body, guidance: 3 });
      expect(valid.status).toBe(200);
      expect(mediaJobQueue.enqueueJob.mock.calls[0][0].params).toMatchObject({ width: 576, height: 1024 });
    });

    it.each(['fal'])('retains more than four authored references on %s', async mode => {
      const references = Array.from({ length: 5 }, (_, index) => `example-cloud-${index}.png`);
      await Promise.all(references.map(name => writeFile(pathJoin(fileUtils.PATHS.images, name), 'synthetic image fixture')));
      const body = { prompt: 'The scout arrives', mode, referenceImageFiles: references,
        fableLoom: { loomId: canonLoom.id, episodeId: 'ep-1', nodeId: 'node-1' } };
      const settings = { imageGen: { mode, [mode]: { enabled: true } } };
      getSettings.mockResolvedValueOnce(settings);
      const preview = await request(app).post('/api/image-gen/prompt-preview').send(body);
      getSettings.mockResolvedValueOnce(settings);
      const submit = await request(app).post('/api/image-gen/generate').send(body);
      expect([preview.status, submit.status]).toEqual([200, 200]);
      const params = mediaJobQueue.enqueueJob.mock.calls.at(-1)[0].params;
      expect(params.referenceImagePaths.slice(-5).map(path => basename(path))).toEqual(references);
      expect(preview.body.referenceImages.map(item => item.filename)).toEqual(params.referenceImagePaths.map(path => basename(path)));
      expect(params.referenceImagePaths).toHaveLength(9);
    });

    it.each([
      ['request references that leave no room for the character', 'agy', { referenceImageFiles: Array(3).fill('example-hall.png') }, 'FABLELOOM_CANON_CONDITIONING_UNAVAILABLE', 409],
      ['unsupported adapter', 'codex', { loraFilenames: ['example.safetensors'] }, 'FABLELOOM_LORA_UNSUPPORTED'],
      ['quantized adapter and references', 'local', { modelId: 'flux2-klein-9b', loraFilenames: ['example.safetensors'] }, 'FABLELOOM_INPUTS_INCOMPATIBLE'],
      ['adapter budget', 'local', { modelId: 'flux2-klein-9b-bf16', loraFilenames: Array.from({ length: 8 }, (_, i) => `example-${i}.safetensors`), loraPaths: ['/example/other.safetensors'] }, 'FABLELOOM_LORA_BUDGET_EXCEEDED'],
      ['missing adapter', 'local', { modelId: 'flux2-klein-9b-bf16', loraFilenames: ['missing-example.safetensors'] }, 'FABLELOOM_LORA_NOT_FOUND'],
      ['duplicate adapter', 'local', { modelId: 'flux2-klein-9b-bf16', loraFilenames: ['example.safetensors'] }, 'FABLELOOM_LORA_DUPLICATE'],
      ['orphan adapter scale', 'local', { modelId: 'flux2-klein-9b-bf16', loraScales: [0.5] }, 'FABLELOOM_LORA_SCALE_MISMATCH'],
      ['unsupported reference strength', 'codex', { referenceImageFiles: ['example-hall.png'], referenceStrengths: [0.4] }, 'FABLELOOM_REFERENCE_STRENGTH_UNSUPPORTED'],
      ['orphan reference strength', 'codex', { referenceStrengths: [0.4] }, 'FABLELOOM_REFERENCE_STRENGTH_MISMATCH'],
    ])('refuses %s in both preview and submission without queueing', async (_label, mode, extra, code, status = 400) => {
      await fileUtils.ensureDir(fileUtils.PATHS.loras);
      await writeFile(pathJoin(fileUtils.PATHS.loras, 'example.safetensors'), 'synthetic adapter');
      if (_label === 'duplicate adapter') canonLoras = [{ filename: 'example.safetensors', scale: 0.75, character: { entryId: 'example-character' } }];
      if (_label === 'unsupported reference strength') canonLoom.episodes[0].nodes[0].visualCanon.placeId = null;
      const body = { prompt: 'The scout arrives', mode, ...extra,
        fableLoom: { loomId: canonLoom.id, episodeId: 'ep-1', nodeId: 'node-1' } };
      const settings = { imageGen: { mode, local: { modelId: body.modelId }, codex: { enabled: true }, agy: { enabled: true } } };
      getSettings.mockResolvedValueOnce(settings);
      const preview = await request(app).post('/api/image-gen/prompt-preview').send(body);
      getSettings.mockResolvedValueOnce(settings);
      const submit = await request(app).post('/api/image-gen/generate').send(body);
      expect([preview.status, preview.body.code, preview.body.error]).toEqual([submit.status, submit.body.code, submit.body.error]);
      expect(preview.status).toBe(status);
      expect(preview.body.code).toBe(code);
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
    });

    it('refuses unrecordable canon adapter evidence in preview and submission', async () => {
      canonLoom.episodes[0].nodes[0].visualCanon.placeId = null;
      await fileUtils.ensureDir(fileUtils.PATHS.loras);
      await writeFile(pathJoin(fileUtils.PATHS.loras, 'example-canon.safetensors'), 'synthetic canon adapter');
      canonLoras = [{ filename: 'example-canon.safetensors', scale: 3, character: { entryId: 'example-character' } }];
      const body = {
        mode: 'local', modelId: 'flux2-klein-9b-bf16', prompt: 'The scout arrives',
        fableLoom: { loomId: canonLoom.id, episodeId: 'ep-1', nodeId: 'node-1' },
      };
      const localSettings = { imageGen: { mode: 'local', local: { modelId: body.modelId } } };
      getSettings.mockResolvedValueOnce(localSettings);
      const preview = await request(app).post('/api/image-gen/prompt-preview').send(body);
      getSettings.mockResolvedValueOnce(localSettings);
      const submit = await request(app).post('/api/image-gen/generate').send(body);
      expect([preview.status, preview.body.code]).toEqual([400, 'FABLELOOM_PROVENANCE_UNAVAILABLE']);
      expect([submit.status, submit.body.code, submit.body.error]).toEqual([preview.status, preview.body.code, preview.body.error]);
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
    });

    it.each([
      ['Windows mflux', 'win32', 'dev'], ['MOSS', 'darwin', 'moss-image-sft-bf16'],
    ])('refuses an init image on %s in preview and submission before queueing', async (_label, platform, modelId) => {
      const restore = pinPlatform(platform);
      try {
        canonLoom.episodes[0].nodes[0].visualCanon = { mode: 'locked', characterAppearances: [], placeId: null, objectIds: [] };
        const body = {
          mode: 'local', modelId, prompt: 'An authored view', initImageFile: 'example-hall.png',
          fableLoom: { loomId: canonLoom.id, episodeId: 'ep-1', nodeId: 'node-1' },
        };
        const localSettings = { imageGen: { mode: 'local', local: { modelId, pythonPath: '/example/python' } } };
        getSettings.mockResolvedValueOnce(localSettings);
        const preview = await request(app).post('/api/image-gen/prompt-preview').send(body);
        getSettings.mockResolvedValueOnce(localSettings);
        const submit = await request(app).post('/api/image-gen/generate').send(body);
        expect(preview.status).toBe(400);
        expect(preview.body.code).toBe('FABLELOOM_INIT_UNSUPPORTED');
        expect([submit.status, submit.body.code, submit.body.error]).toEqual([preview.status, preview.body.code, preview.body.error]);
        expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
      } finally { restore(); }
    });

    it.each(['missing-universe', 'missing-binding', 'unsupported-backend', 'disabled-provider'])('matches the %s refusal without provider work', async failure => {
      if (failure === 'missing-universe') canonUniverse = null;
      if (failure === 'missing-binding') canonLoom.episodes[0].nodes[0].visualCanon.placeId = 'missing-place';
      const body = {
        mode: failure === 'unsupported-backend' ? 'external' : 'codex',
        prompt: 'The scout arrives',
        fableLoom: { loomId: canonLoom.id, episodeId: 'ep-1', nodeId: 'node-1' },
      };
      const settings = { imageGen: { mode: body.mode, codex: { enabled: failure !== 'disabled-provider' } } };
      getSettings.mockResolvedValueOnce(settings);
      const preview = await request(app).post('/api/image-gen/prompt-preview').send(body);
      getSettings.mockResolvedValueOnce(settings);
      const submit = await request(app).post('/api/image-gen/generate').send(body);
      expect(preview.status).toBeGreaterThanOrEqual(400);
      expect([preview.status, preview.body.code, preview.body.error]).toEqual([submit.status, submit.body.code, submit.body.error]);
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
    });
  });
});
