import {
  clipCastReferences,
  app,
  installVideoRouteHooks,
} from './videoGen.test.fixture.js';
import { describe, it, expect, vi } from 'vitest';
import { request } from '../lib/testHelper.js';
import * as mediaJobQueue from '../services/mediaJobQueue/index.js';
import { getProject as getMusicVideoProject } from '../services/musicVideo/projects/projects.js';
import { getSettings } from '../services/settings.js';
import { previewRetryModelInput } from '../services/mediaJobRetryPreview.js';

// #24586: a Music Video shot's "Sent to the model" preview comes from the server for every renderer,
// and names the same text the queued job's own sent-prompt projection does.
describe('POST /prompt-preview — Music Video shot on every renderer (#24586)', () => {
  installVideoRouteHooks();

  const scene = { sceneId: 's1', startSec: 0, endSec: 6, prompt: 'A rider turns', referenceImageId: 'still.png', camera: { move: 'slow-dolly-in' } };
  const project = { id: 'mv-1', scenes: [scene] };
  const refs = [
    { path: '/mock/inputs/rider.png', label: 'Rider' },
    { path: '/mock/inputs/bike.png', label: 'Bike', role: 'prop' },
  ];
  const settings = {
    imageGen: { local: { pythonPath: '/usr/bin/python3' } },
    videoGen: {
      fal: { apiKey: 'example-fal-key' }, runway: { apiKey: 'example-runway-key' },
      higgsfield: { apiKey: 'example-higgsfield-key' }, google: { apiKey: 'example-google-key' },
    },
  };
  const musicVideo = { projectId: 'mv-1', sceneId: 's1', compose: true, promptAsTyped: true };
  const bodies = {
    fal: { backend: 'fal', falModelId: 'bytedance/seedance-2.5/reference-to-video', falDuration: 6 },
    runway: { backend: 'runway', runwayModelId: 'seedance2_5', runwayDuration: 6 },
    higgsfield: { backend: 'higgsfield', higgsfieldModelId: 'bytedance/seedance-2.5' },
    google: { backend: 'google' },
    gemini: { backend: 'gemini' },
    local: { backend: 'local' },
  };

  const arrange = () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'example-project');
    getSettings.mockResolvedValue(settings);
    getMusicVideoProject.mockResolvedValue(project);
    clipCastReferences.mockResolvedValue(refs);
  };

  it.each(Object.keys(bodies))('previews the %s shot with the sent prompt its submission queues', async (name) => {
    arrange();
    try {
      const body = { ...bodies[name], mode: 'image', prompt: 'A rider turns', sourceImageFile: 'still.png', musicVideo };
      const preview = await request(app).post('/api/video-gen/prompt-preview').send(body);
      expect(preview.status).toBe(200);
      expect(preview.body.backend).toBe(name);
      expect(preview.body.sentPrompt).toContain('A rider turns');
      expect(preview.body.sentPrompt).toContain('Camera movement');
      expect(preview.body.promptAdditions).toContainEqual(expect.objectContaining({ id: 'camera-move' }));
      expect(mediaJobQueue.enqueueJob).not.toHaveBeenCalled();

      const submitted = await request(app).post('/api/video-gen/').send(body);
      expect(submitted.status).toBe(200);
      const { params } = mediaJobQueue.enqueueJob.mock.calls[0][0];
      const stored = await previewRetryModelInput('video', params);
      expect(preview.body.sentPrompt).toBe(stored.sentPrompt);
      expect(preview.body.promptAdditions).toEqual(stored.promptAdditions);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // Catches Video Gen opened from a shot sending rules or a prompt its own preview refuses to show (#25770).
  it.each(Object.keys(bodies))('previews a %s candidate take made in Video Gen as it is submitted', async (name) => {
    arrange();
    try {
      const body = { ...bodies[name], mode: 'image', prompt: 'A rider turns', sourceImageFile: 'still.png', musicVideo: { projectId: 'mv-1', sceneId: 's1', promptAsTyped: true, candidate: true } };
      const preview = await request(app).post('/api/video-gen/prompt-preview').send(body);
      expect(preview.status).toBe(200);
      expect((await request(app).post('/api/video-gen/').send(body)).status).toBe(200);
      const stored = await previewRetryModelInput('video', mediaJobQueue.enqueueJob.mock.calls[0][0].params);
      expect(preview.body.sentPrompt).toBe(stored.sentPrompt);
      expect(preview.body.promptAdditions).toEqual(stored.promptAdditions);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('lists each clip reference by label and shows the Higgsfield start-frame role chip', async () => {
    arrange();
    try {
      const body = { ...bodies.higgsfield, mode: 'image', prompt: 'A rider turns', sourceImageFile: 'still.png', musicVideo };
      const preview = await request(app).post('/api/video-gen/prompt-preview').send(body);
      expect(preview.status).toBe(200);
      expect(preview.body.referenceImages).toEqual([
        { filename: 'rider.png', source: 'Rider', status: 'included' },
        { filename: 'bike.png', source: 'Bike', status: 'included' },
      ]);
      expect(preview.body.promptAdditions).toContainEqual(expect.objectContaining({ id: 'start-frame-role' }));
      const fal = await request(app).post('/api/video-gen/prompt-preview').send({ ...bodies.fal, mode: 'image', prompt: 'A rider turns', sourceImageFile: 'still.png', musicVideo });
      expect(fal.body.referenceImages.map((ref) => ref.source)).toEqual(['Rider', 'Bike']);
      expect(fal.body.promptAdditions).toContainEqual(expect.objectContaining({ id: 'clip-references' }));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses a shot the render would refuse: no key, no frame', async () => {
    arrange();
    getSettings.mockResolvedValue({ ...settings, videoGen: {} });
    try {
      const body = { ...bodies.fal, mode: 'image', prompt: 'A rider turns', sourceImageFile: 'still.png', musicVideo };
      const noKey = await request(app).post('/api/video-gen/prompt-preview').send(body);
      expect(noKey.status).toBe(400);
      expect(noKey.body.code).toBe('FAL_NOT_CONFIGURED');
      getSettings.mockResolvedValue(settings);
      const noFrame = await request(app).post('/api/video-gen/prompt-preview').send({ ...body, sourceImageFile: undefined });
      expect(noFrame.status).toBe(400);
      expect(noFrame.body.code).toBe('MUSIC_VIDEO_SOURCE_REQUIRED');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
