import { describe, it, expect, vi } from 'vitest';
import {
  fileUtils,
  regen,
  mediaSketches,
  writeFile,
  rm,
  getImageModels,
  imageGen,
  mediaJobQueue,
  app,
} from './fixtures/imageGen.testFixtures.js';
import { join as pathJoin } from 'node:path';
import { tmpdir } from 'node:os';
import { request } from '../lib/testHelper.js';

vi.mock('../lib/pythonSetup.js', async (importOriginal) => ({
  ...await importOriginal(),
  isFlux2VenvHealthy: vi.fn(async () => true),
}));

describe('Image Gen Routes', () => {
  describe('GET /api/image-gen/regen/availability', () => {
    it('400s on a repeated filename key', async () => {
      const response = await request(app).get('/api/image-gen/regen/availability?filename=a.png&filename=b.png');
      expect(response.status).toBe(400);
    });

    it('reports the local FLUX backend as available when the venv is healthy', async () => {
      // isFlux2VenvHealthy is mocked to true and the real model registry
      // carries FLUX.2 models, so a flux-venv model resolves.
      const response = await request(app).get('/api/image-gen/regen/availability');
      expect(response.status).toBe(200);
      expect(response.body.available).toBe(true);
      expect(typeof response.body.modelId).toBe('string');
    });

    it('carries the strength slider bounds for the lightbox control', async () => {
      const response = await request(app).get('/api/image-gen/regen/availability');
      expect(typeof response.body.strengthMin).toBe('number');
      expect(typeof response.body.strengthMax).toBe('number');
      expect(typeof response.body.strengthDefault).toBe('number');
      // Floor is a small positive value (strength 0 is the degenerate
      // ignore-the-init-image case), and the default sits within the bounds.
      expect(response.body.strengthMin).toBeGreaterThan(0);
      expect(response.body.strengthDefault).toBeGreaterThanOrEqual(response.body.strengthMin);
      expect(response.body.strengthDefault).toBeLessThanOrEqual(response.body.strengthMax);
    });

    it('threads a named source image’s model into the availability pick so the reported model matches the regen (issue #2036)', async () => {
      const resolveGallerySpy = vi.spyOn(fileUtils, 'resolveGalleryImage')
        .mockReturnValueOnce('/fake/gallery/source.png');
      imageGen.local.readImageSidecar.mockResolvedValueOnce({
        path: '', metadata: { modelId: 'flux2-klein-9b' },
      });
      const availSpy = vi.spyOn(regen, 'getRegenAvailability')
        .mockResolvedValueOnce({ available: true, modelId: 'flux2-klein-9b', strengthMin: 0.02, strengthMax: 0.6, strengthDefault: 0.25 });

      // A path-prefixed query value must never reach the sidecar read raw — the
      // sidecar is read by the RESOLVED gallery path's basename (traversal-safe).
      const response = await request(app).get('/api/image-gen/regen/availability?filename=..%2F..%2Fsource.png');

      expect(response.status).toBe(200);
      expect(response.body.modelId).toBe('flux2-klein-9b');
      expect(imageGen.local.readImageSidecar).toHaveBeenCalledWith('source.png');
      // The source model must reach the availability resolver, or the dialog can
      // name a different model than the POST enqueues on a multi-model install.
      expect(availSpy).toHaveBeenCalledWith({ sourceModelId: 'flux2-klein-9b' });

      resolveGallerySpy.mockRestore();
      availSpy.mockRestore();
    });
  });

  describe('POST /api/image-gen/:filename/regenerate', () => {
    it('rejects an out-of-range strength before touching the filesystem (400)', async () => {
      const response = await request(app)
        .post('/api/image-gen/whatever.png/regenerate')
        .send({ strength: 0.95 }); // max is 0.6
      expect(response.status).toBe(400);
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
    });

    it('404s when the source image is not in the gallery', async () => {
      const response = await request(app)
        .post('/api/image-gen/does-not-exist.png/regenerate')
        .send({});
      expect(response.status).toBe(404);
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
    });

    it('enqueues a regen job and returns the queued response shape', async () => {
      // Arrange — stand in for the real filesystem and regen helpers.
      const resolveGallerySpy = vi.spyOn(fileUtils, 'resolveGalleryImage')
        .mockReturnValueOnce('/fake/gallery/source.png');
      imageGen.local.readImageSidecar.mockResolvedValueOnce({
        path: '/fake/gallery/source.png.json',
        metadata: { modelId: 'flux-dev', prompt: 'a robot' },
      });
      const readDimsSpy = vi.spyOn(regen, 'readImageDimensions')
        .mockResolvedValueOnce({ width: 1024, height: 1024 });
      const resolveBackendSpy = vi.spyOn(regen, 'resolveRegenBackend')
        .mockResolvedValueOnce({ available: true, model: { id: 'flux-dev' }, pythonPath: '/fake/venv/python' });
      const buildParamsSpy = vi.spyOn(regen, 'buildRegenParams')
        .mockReturnValueOnce({ kind: 'image', regenJob: true, filename: 'source.png' });
      mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'regen-job-001', position: 1, status: 'queued' });

      const response = await request(app)
        .post('/api/image-gen/source.png/regenerate')
        .send({ strength: 0.25 });

      expect(response.status).toBe(200);
      // Response must carry the queuedImageResponse shape: jobId, generationId,
      // filename, path, mode, model, status, position.
      expect(response.body.jobId).toBe('regen-job-001');
      expect(response.body.generationId).toBe('regen-job-001');
      expect(response.body.filename).toBe('regen-job-001.png');
      expect(response.body.mode).toBe('local');
      expect(response.body.model).toBe('flux-dev');
      expect(response.body.status).toBe('queued');
      expect(mediaJobQueue.enqueueJob).toHaveBeenCalledTimes(1);
      expect(buildParamsSpy).toHaveBeenCalledWith(expect.objectContaining({ strength: 0.25 }));

      resolveGallerySpy.mockRestore();
      readDimsSpy.mockRestore();
      resolveBackendSpy.mockRestore();
      buildParamsSpy.mockRestore();
    });

    it('previews byte-identically what the regenerate POST enqueues, carried negative included, and enqueues nothing', async () => {
      const spies = () => [
        vi.spyOn(fileUtils, 'resolveGalleryImage').mockReturnValue('/fake/gallery/source.png'),
        vi.spyOn(regen, 'readImageDimensions').mockResolvedValue({ width: 1024, height: 1024 }),
        vi.spyOn(regen, 'resolveRegenBackend').mockResolvedValue({ available: true, model: getImageModels().find(model => model.id === 'flux2-klein-9b'), pythonPath: '/fake/venv/python' }),
      ];
      const restore = spies();
      imageGen.local.readImageSidecar.mockResolvedValue({
        path: '/fake/gallery/source.png.json',
        metadata: { modelId: 'flux2-klein-9b', prompt: 'a robot', negativePrompt: 'SOURCE NEGATIVE' },
      });
      mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'regen-job-002', position: 1, status: 'queued' });
      try {
        const body = { prompt: '  typed words  ' };
        const preview = await request(app).post('/api/image-gen/source.png/regenerate/preview').send(body);
        expect(preview.status).toBe(200);
        expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();

        const submit = await request(app).post('/api/image-gen/source.png/regenerate').send(body);
        expect(submit.status).toBe(200);
        const params = mediaJobQueue.enqueueJob.mock.calls.at(-1)[0].params;
        const { localSentPrompt } = await import('../services/imageGen/local.js');
        const sent = await localSentPrompt({ ...params, model: getImageModels().find(model => model.id === params.modelId) });
        expect(preview.body).toEqual({ modelId: params.modelId, ...sent });
        expect(preview.body.sentPrompt).toBe('typed words');
        expect(preview.body.sentNegativePrompt).toBe('SOURCE NEGATIVE');
        expect(preview.body.promptAdditions).toEqual(params.promptAdditions);
        expect(params.promptAdditions.map(item => item.id)).toEqual(['source-negative-prompt']);
      } finally {
        restore.forEach(spy => spy.mockRestore());
        imageGen.local.readImageSidecar.mockReset();
      }
    });

    it('previews an annotated re-render without a saved sketch and stages no file', async () => {
      const restore = [
        vi.spyOn(fileUtils, 'resolveGalleryImage').mockReturnValue('/fake/gallery/source.png'),
        vi.spyOn(regen, 'readImageDimensions').mockResolvedValue({ width: 1024, height: 1024 }),
        vi.spyOn(regen, 'resolveRegenBackend').mockResolvedValue({ available: true, model: getImageModels().find(model => model.id === 'flux2-klein-9b'), pythonPath: '/fake/venv/python' }),
      ];
      const sketchPathSpy = vi.spyOn(mediaSketches, 'getSketchPngPath');
      const copySpy = vi.spyOn(fileUtils, 'copyFileGuarded');
      imageGen.local.readImageSidecar.mockResolvedValue({ path: '/fake/gallery/source.png.json', metadata: { modelId: 'flux2-klein-9b', negativePrompt: 'SOURCE NEGATIVE' } });
      try {
        const preview = await request(app).post('/api/image-gen/source.png/regenerate/preview').send({ annotated: true, prompt: 'typed words' });
        expect(preview.status).toBe(200);
        expect(preview.body.sentNegativePrompt).toBe('SOURCE NEGATIVE');
        expect(sketchPathSpy).not.toHaveBeenCalled();
        expect(copySpy).not.toHaveBeenCalled();
        expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
      } finally {
        [...restore, sketchPathSpy, copySpy].forEach(spy => spy.mockRestore());
        imageGen.local.readImageSidecar.mockReset();
      }
    });

    it('previews no prompt and no negative for an empty prompt', async () => {
      const restore = [
        vi.spyOn(fileUtils, 'resolveGalleryImage').mockReturnValue('/fake/gallery/source.png'),
        vi.spyOn(regen, 'readImageDimensions').mockResolvedValue({ width: 1024, height: 1024 }),
        vi.spyOn(regen, 'resolveRegenBackend').mockResolvedValue({ available: true, model: getImageModels().find(model => model.id === 'flux2-klein-9b'), pythonPath: '/fake/venv/python' }),
      ];
      imageGen.local.readImageSidecar.mockResolvedValue({ path: '/fake/gallery/source.png.json', metadata: { modelId: 'flux2-klein-9b', negativePrompt: 'SOURCE NEGATIVE' } });
      try {
        const preview = await request(app).post('/api/image-gen/source.png/regenerate/preview').send({});
        expect(preview.status).toBe(200);
        expect(preview.body.sentPrompt).toBe('');
        expect(preview.body).not.toHaveProperty('sentNegativePrompt');
        expect(preview.body).not.toHaveProperty('promptAdditions');
      } finally {
        restore.forEach(spy => spy.mockRestore());
        imageGen.local.readImageSidecar.mockReset();
      }
    });

    // Annotation re-render (issue #2036 phase 2)
    it('400s an annotated re-render when no annotation has been saved', async () => {
      const resolveGallerySpy = vi.spyOn(fileUtils, 'resolveGalleryImage')
        .mockReturnValueOnce('/fake/gallery/source.png');
      const sketchPathSpy = vi.spyOn(mediaSketches, 'getSketchPngPath')
        .mockResolvedValueOnce(null);

      const response = await request(app)
        .post('/api/image-gen/source.png/regenerate')
        .send({ annotated: true });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('NO_ANNOTATION');
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();

      resolveGallerySpy.mockRestore();
      sketchPathSpy.mockRestore();
    });

    it('400s an annotated re-render on the light method (init image needs the GPU pass)', async () => {
      const resolveGallerySpy = vi.spyOn(fileUtils, 'resolveGalleryImage')
        .mockReturnValueOnce('/fake/gallery/source.png');

      const response = await request(app)
        .post('/api/image-gen/source.png/regenerate')
        .send({ annotated: true, method: 'light' });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();

      resolveGallerySpy.mockRestore();
    });

    it('stages the flattened annotation into an init-image root the runner accepts, at the higher default strength', async () => {
      // A real flattened-sketch file for the route to copy — the fix stages a
      // snapshot into PATHS.imageRefs, and the runner's resolveImageInputPath
      // must accept the staged path (media-sketches/ is NOT an approved root).
      const srcSketch = pathJoin(tmpdir(), `annot-src-${Date.now()}.png`);
      await writeFile(srcSketch, Buffer.from('89504e470d0a1a0a', 'hex'));

      const resolveGallerySpy = vi.spyOn(fileUtils, 'resolveGalleryImage')
        .mockReturnValueOnce('/fake/gallery/source.png');
      const sketchPathSpy = vi.spyOn(mediaSketches, 'getSketchPngPath')
        .mockResolvedValueOnce(srcSketch);
      imageGen.local.readImageSidecar.mockResolvedValueOnce({
        path: '/fake/gallery/source.png.json',
        metadata: { modelId: 'flux-dev', prompt: 'a robot' },
      });
      const readDimsSpy = vi.spyOn(regen, 'readImageDimensions')
        .mockResolvedValueOnce({ width: 1024, height: 1024 });
      const resolveBackendSpy = vi.spyOn(regen, 'resolveRegenBackend')
        .mockResolvedValueOnce({ available: true, model: { id: 'flux-dev' }, pythonPath: '/fake/venv/python' });
      // buildRegenParams is NOT mocked — assert the REAL params the route enqueues.
      mediaJobQueue.enqueueJob.mockReturnValueOnce({ jobId: 'annot-job-001', position: 1, status: 'queued' });

      const response = await request(app)
        .post('/api/image-gen/source.png/regenerate')
        .send({ annotated: true }); // no explicit strength → annotated default

      expect(response.status).toBe(200);
      expect(response.body.jobId).toBe('annot-job-001');
      const [enqueued] = mediaJobQueue.enqueueJob.mock.calls;
      const params = enqueued[0].params;
      expect(params.annotatedRegen).toBe(true);
      expect(params.initImageStrength).toBe(regen.REGEN_ANNOTATED_STRENGTH_DEFAULT);
      // Regression guard for the silently-dropped-init-image bug: the staged
      // path must resolve under an approved image-input root, AND carry the
      // `init-<uuid>` name that imageRefsGc.js sweeps (so a canceled re-render
      // doesn't leak the snapshot).
      expect(params.initImagePath).toMatch(/[/\\]image-refs[/\\]init-[0-9a-f-]+\.png$/i);
      expect(fileUtils.resolveImageInputPath(params.initImagePath)).not.toBeNull();

      await rm(params.initImagePath, { force: true });
      await rm(srcSketch, { force: true });
      resolveGallerySpy.mockRestore();
      sketchPathSpy.mockRestore();
      readDimsSpy.mockRestore();
      resolveBackendSpy.mockRestore();
    });
  });
});
