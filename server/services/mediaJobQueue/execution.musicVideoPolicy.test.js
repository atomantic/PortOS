import { describe, it, expect } from 'vitest';
import { assertMusicVideoJobPolicy } from './execution.js';
import { registerMediaRuntimeModules, MEDIA_RUNTIME_MODULES } from '../bootHookRegistry.js';

// The queue gate every enqueuer passes: media mode plus the generated-video allowance (#24694).
let project = null;
registerMediaRuntimeModules(Object.fromEntries(MEDIA_RUNTIME_MODULES.map((name) => [name,
  async () => (name === 'musicVideoProjects' ? { getProject: async () => project } : {})])));

const tagged = (over = {}) => ({ musicVideo: { projectId: 'p1', sceneId: 's1', ...over } });

describe('assertMusicVideoJobPolicy generated-video allowance', () => {
  it('refuses a video job from a project whose allowance rules out video, whoever enqueued it', async () => {
    project = { id: 'p1', mediaMode: 'code-images-video', automation: { tools: ['image:x'] } };
    await expect(assertMusicVideoJobPolicy('video', tagged())).rejects.toMatchObject({ status: 409, code: 'MUSIC_VIDEO_NO_VIDEO_TOOL' });
  });

  it('refuses a zero generated-video allowance', async () => {
    project = { id: 'p1', productionPolicy: { strategy: 'code-first', maxGeneratedVideoPercent: 0 } };
    await expect(assertMusicVideoJobPolicy('video', tagged())).rejects.toMatchObject({ code: 'MUSIC_VIDEO_NO_VIDEO_TOOL' });
  });

  it.each(['mp-example', 'mv-example'])('admits painted release thumbnail %s without a music video project lookup', async (projectId) => {
    project = null;
    await expect(assertMusicVideoJobPolicy('image', {
      musicVideo: { projectId, youtubeThumbnail: { requestId: 'thumbnail-request' } },
    })).resolves.toBeUndefined();
  });

  it('does not exempt footage, scene or cast requests carrying a thumbnail marker', async () => {
    project = null;
    const artwork = { projectId: 'mp-example', youtubeThumbnail: { requestId: 'thumbnail-request' } };
    await expect(assertMusicVideoJobPolicy('video', { musicVideo: artwork })).rejects.toThrow('Music Video project not found');
    await expect(assertMusicVideoJobPolicy('image', { musicVideo: { ...artwork, sceneId: 'scene-example' } })).rejects.toThrow('Music Video project not found');
    await expect(assertMusicVideoJobPolicy('image', { musicVideo: { ...artwork, castAndSets: { requestId: 'cast-request' } } })).rejects.toThrow('Music Video project not found');
    await expect(assertMusicVideoJobPolicy('image', { musicVideo: { projectId: 'mp-example', youtubeThumbnail: {} } })).rejects.toThrow('Music Video project not found');
  });

  it('lets frames and cover art through, and a video job when video is allowed', async () => {
    project = { id: 'p1', mediaMode: 'code-images-video', automation: { tools: ['image:x'] } };
    await expect(assertMusicVideoJobPolicy('image', tagged())).resolves.toBeUndefined();
    await expect(assertMusicVideoJobPolicy('video', tagged({ coverArt: true }))).resolves.toBeUndefined();
    project = { id: 'p1' };
    await expect(assertMusicVideoJobPolicy('video', tagged())).resolves.toBeUndefined();
  });
});
