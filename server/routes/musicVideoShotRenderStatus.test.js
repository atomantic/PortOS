import { mkdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { request } from '../lib/testHelper.js';

const root = () => lazyTempDataRoot('shot-render-status-');
vi.mock('../lib/paths.js', async original => makePathsProxy(await original(), { dataRoot: root }));
vi.mock('../lib/ffmpeg/discovery.js', async original => ({
  ...await original(),
  findFfmpeg: async () => 'ffmpeg',
  findFfprobe: async () => 'ffprobe',
  supportsSetparamsFilter: async () => false,
}));

const probe = vi.hoisted(() => vi.fn());
vi.mock('../lib/childProcess.js', async original => ({
  ...await original(),
  execFile: Object.assign(vi.fn(), { [promisify.custom]: probe }),
}));

const project = {
  id: 'example-project',
  composition: { mode: 'composed' },
  uploadedAudioFilename: 'song.wav',
  scenes: [{ sceneId: 'shot-1', order: 0, videoHistoryId: 'take-1' }],
};
vi.mock('../services/musicVideo/projects/projects.js', async original => ({
  ...await original(),
  getProject: async id => id === project.id ? project : null,
}));
vi.mock('../services/videoGen/history.js', async original => ({
  ...await original(),
  loadHistory: async () => [{ id: 'take-1', filename: 'clip.mp4' }],
}));

const { default: router } = await import('./musicVideo/mediaPool.js');
const { PATHS } = await import('../lib/paths.js');
const { shotSegmentDir } = await import('../services/musicVideo/render/shotSegmentPlan.js');
const clipPath = join(PATHS.videos, 'clip.mp4');
const audioPath = join(PATHS.music, 'song.wav');
const app = express();
app.use('/api/music-video', router);
app.use(errorMiddleware);
const status = () => request(app).get(`/api/music-video/${project.id}/shot-renders`);

beforeAll(async () => {
  await mkdir(PATHS.music, { recursive: true });
  await mkdir(PATHS.videos, { recursive: true });
  await writeFile(audioPath, 'fixture audio');
});
afterAll(cleanupTempDataRoots);

describe('Music Video shot render status', () => {
  it('retries an inconclusive probe and reports the original selected shot after recovery', async () => {
    await writeFile(clipPath, 'fixture video');
    probe.mockRejectedValueOnce(Object.assign(new Error(`timeout probing ${clipPath}`), {
      killed: true, signal: 'SIGTERM', stdout: 'width=320', stderr: 'private ffprobe diagnostic',
    }));
    const unavailable = await status();
    expect(unavailable.status).toBe(200);
    expect(unavailable.body).toMatchObject({
      available: true, shots: [],
      error: { code: 'CLIP_PROBE_UNAVAILABLE', message: expect.stringMatching(/could not measure.*Try again/), retryable: true },
    });
    expect(unavailable.text).not.toMatch(/clip\.mp4|private ffprobe diagnostic|new take|render a new/i);
    expect(probe.mock.calls[0][1].at(-1)).toBe(clipPath);
    expect(probe.mock.calls[0][2]).toMatchObject({ timeout: 5000 });
    await expect(stat(shotSegmentDir(project.id))).rejects.toMatchObject({ code: 'ENOENT' });

    probe.mockImplementation(async (_command, args) => ({
      stdout: args.at(-1) === clipPath ? 'width=320\nheight=180\navg_frame_rate=24/1\nnb_frames=48\nduration=2' : '2',
    }));
    const recovered = await status();
    expect(recovered.status).toBe(200);
    expect(recovered.body).toMatchObject({ ready: 0, total: 1, shots: [{ sceneId: 'shot-1', state: 'stale' }] });
    expect(recovered.body).not.toHaveProperty('error');
    expect(probe.mock.calls[1][1].at(-1)).toBe(clipPath);
    expect(project.scenes[0].videoHistoryId).toBe('take-1');
  });

  it('reserves replacement guidance for absent footage', async () => {
    await writeFile(clipPath, 'fixture video');
    await unlink(clipPath);
    probe.mockClear();
    const missing = await status();
    expect(missing.status).toBe(200);
    expect(missing.body.error).toMatchObject({ code: 'MISSING_CLIPS', message: expect.stringMatching(/missing.*Pick another take/) });
    expect(probe).not.toHaveBeenCalled();
  });

  it.each([
    ['a rejected container', () => probe.mockRejectedValueOnce(Object.assign(new Error('private ffprobe diagnostic'), {
      code: 1, stdout: 'code=-1094995529',
    }))],
    ['an audio-only stream', () => probe.mockResolvedValueOnce({ stdout: 'duration=2' })],
  ])('diagnoses %s separately', async (_description, simulateProbe) => {
    await writeFile(clipPath, 'fixture video');
    simulateProbe();
    const invalid = await status();
    expect(invalid.status).toBe(200);
    expect(invalid.body.error).toMatchObject({ code: 'INVALID_CLIPS', message: expect.stringContaining('no usable video geometry') });
    expect(invalid.body.error).not.toHaveProperty('retryable');
    expect(invalid.text).not.toMatch(/clip\.mp4|private ffprobe diagnostic/);
  });
});
