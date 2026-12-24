import { describe, it, expect } from 'vitest';
import {
  fileUtils,
  writeFile,
  federatedPeerId,
  mediaJobQueue,
  getSettings,
  prepareRemoteMediaJob,
  app,
} from './fixtures/imageGen.testFixtures.js';
import { join as pathJoin } from 'node:path';
import { request } from '../lib/testHelper.js';

describe('Image Gen Routes', () => {
  describe('POST /api/image-gen/generate — federated media provider', () => {
    it('previews and queues a reviewed peer reference even when the local default is text-only', async () => {
      await fileUtils.ensureDir(fileUtils.PATHS.images);
      await writeFile(pathJoin(fileUtils.PATHS.images, 'peer-reviewed.png'), 'reviewed peer image');
      const body = { prompt: 'Edit the scene', modelId: 'dev', mediaProviderPeerId: federatedPeerId, referenceImageFiles: ['peer-reviewed.png'] };
      const preview = await request(app).post('/api/image-gen/prompt-preview').send({ ...body, reviewReference: true });
      expect(preview.status).toBe(200);
      expect(preview.body.remote).toBe(true);
      expect(preview.body.sentPrompt).toBe(body.prompt);
      const response = await request(app).post('/api/image-gen/generate').send({ ...body, reviewedReferenceDigest: preview.body.reviewedReferenceDigest });
      expect(response.status).toBe(200);
      expect(mediaJobQueue.enqueueJob).toHaveBeenCalledWith(expect.objectContaining({ params: expect.objectContaining({
        reviewedReferenceDigest: preview.body.reviewedReferenceDigest,
        remoteMedia: expect.objectContaining({ inputAssets: [expect.objectContaining({ role: 'referenceImages' })] }),
      }) }));
    });

    it('submits to the selected peer and keeps the prompt inside the versioned marker', async () => {
      const response = await request(app).post('/api/image-gen/generate').send({
        prompt: 'a lighthouse at dusk',
        modelId: 'dev',
        width: 512,
        height: 512,
        seed: 42,
        mediaProviderPeerId: federatedPeerId,
      });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        jobId: 'mock-image-job',
        // No local backend renders this, so `mode` must not name one.
        mode: null,
        model: 'dev',
        mediaProviderPeerId: federatedPeerId,
      });
      expect(prepareRemoteMediaJob).toHaveBeenCalledWith({
        peerId: federatedPeerId,
        kind: 'image',
        request: {
          kind: 'image',
          engine: 'local',
          modelId: 'dev',
          prompt: 'a lighthouse at dusk',
          width: 512,
          height: 512,
          seed: 42,
        },
        // A text-to-image render carries none, but the field is always passed —
        // an empty list and an absent one must read the same to the submitter.
        inputAssets: [],
      });

      const [{ params }] = mediaJobQueue.enqueueJob.mock.calls[0];
      // The conditioning prompt rides only inside the versioned marker, and the
      // routing fields never reach the queue. enqueueJob owns blanking the
      // local render fields on top of this (#4683) — its own suites cover that,
      // and enqueueJob is mocked here.
      expect(params.remoteMedia.request.prompt).toBe('a lighthouse at dusk');
      expect(params.remoteMedia.request.modelId).toBe('dev');
      expect(params).not.toHaveProperty('mediaProviderPeerId');
      expect(params).not.toHaveProperty('mediaProviderEngine');
    });

    it('requires an explicit provider model instead of falling back to a local default', async () => {
      const response = await request(app).post('/api/image-gen/generate').send({
        prompt: 'a lighthouse at dusk',
        mediaProviderPeerId: federatedPeerId,
      });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('MEDIA_PROVIDER_MODEL_REQUIRED');
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
    });

    it('previews a peer reference independently of a disabled local cloud backend', async () => {
      await fileUtils.ensureDir(fileUtils.PATHS.images);
      await writeFile(pathJoin(fileUtils.PATHS.images, 'peer-disabled-local.png'), 'reviewed peer image');
      getSettings.mockResolvedValueOnce({ imageGen: { mode: 'codex', codex: { enabled: false } } });
      const response = await request(app).post('/api/image-gen/prompt-preview').send({
        prompt: 'Edit the scene', modelId: 'dev', mediaProviderPeerId: federatedPeerId,
        referenceImageFiles: ['peer-disabled-local.png'], reviewReference: true,
      });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ remote: true, sentPrompt: 'Edit the scene', reviewedReferenceDigest: expect.any(String) });
    });

    it('does not substitute the local model for an unnamed peer model', async () => {
      getSettings.mockResolvedValueOnce({ imageGen: { mode: 'local', local: { modelId: 'qwen-image-2.1' } } });
      const response = await request(app).post('/api/image-gen/generate').send({ prompt: 'a lighthouse', mediaProviderPeerId: federatedPeerId });
      expect(response.status).toBe(400);
      expect(response.body.code).toBe('MEDIA_PROVIDER_MODEL_REQUIRED');
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
    });

    it('refuses a federated render that carries conditioning the wire cannot take', async () => {
      const response = await request(app).post('/api/image-gen/generate').send({
        prompt: 'a lighthouse at dusk',
        modelId: 'dev',
        loraFilenames: ['style.safetensors'],
        mediaProviderPeerId: federatedPeerId,
      });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('MEDIA_PROVIDER_INPUT_UNSUPPORTED');
      expect(response.body.error).toMatch(/LoRA weights/);
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();
      expect(prepareRemoteMediaJob).not.toHaveBeenCalled();
    });
  });
});
