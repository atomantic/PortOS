import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { FFMPEG_MISSING_MESSAGE, ffmpegMissingError } from '../lib/ffmpeg/missing.js';
import { registerLateBoundService } from '../lib/lateBoundServices.js';
import { greyboxLayoutRevision } from '../lib/greybox/greyboxLayoutRevision.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/paths.js', async (original) => makePathsProxy(await original(), {
  dataRoot: () => lazyTempDataRoot('portos-greybox-motion-'),
}));
const stub = vi.hoisted(() => ({
  findFfmpeg: vi.fn(),
  getIngredient: vi.fn(),
  renderGreyboxFrames: vi.fn(),
  encodeGreyboxSequence: vi.fn(),
  fileMusicVideoMedia: vi.fn(),
  enqueueJob: vi.fn(),
}));
vi.mock('../services/catalogDB/ingredients.js', async (original) => ({ ...await original(), getIngredient: stub.getIngredient }));
vi.mock('../services/greyboxSequenceEncode.js', async (original) => ({ ...await original(), encodeGreyboxSequence: stub.encodeGreyboxSequence }));
vi.mock('../lib/ffmpeg.js', async (original) => ({ ...await original(), findFfmpeg: stub.findFfmpeg }));
vi.mock('../services/musicVideo/mediaPool.js', async (original) => ({ ...await original(), fileMusicVideoMedia: stub.fileMusicVideoMedia }));
vi.mock('../services/imageGen/sidecarStore.js', () => ({ refreshImageIndex: vi.fn() }));
vi.mock('../services/mediaJobQueue/index.js', () => ({ enqueueJob: stub.enqueueJob }));

const { PATHS } = await import('../lib/paths.js');
const { default: routes } = await import('./musicVideoScenes.js');
const { createProject, getStoredProjectRecord, updateProject } = await import('../services/musicVideo/projects/projects.js');
const { readHistorySnapshot, getHistoryItem, saveHistory } = await import('../services/videoGen/history.js');
const app = express();
app.use(express.json());
app.use('/api/music-video', routes);
app.use(errorMiddleware);

const layout = {
  source: 'spec',
  parts: [{ id: 'floor', type: 'box', size: [20, 0.1, 12] }],
  anchors: [{ id: 'figure', label: 'Walker', kind: 'figure', position: [0, 0, 0], facingDegrees: 15 }],
  shots: [
    { id: 'wide', label: 'Wide', position: [0, 8, 18], target: [0, 1, 0] },
    { id: 'follow', label: 'Follow', position: [3, 6, 12], target: [2, 1, 0], focalLengthMm: 45 },
  ],
};
const input = { subjectId: 'rink', placeRevision: greyboxLayoutRevision(layout), aspect: '16:9', startShotId: 'wide', endShotId: 'follow', durationSec: 0.25,
  anchorTrack: { anchorId: 'figure', endPosition: [2, 0, 0], endFacingDegrees: 90 } };
const approval = { takeId: 'approved-example', revision: '4321abcd' };
let projectId;
let png;
const route = (id = 'first') => `/api/music-video/${projectId}/scenes/${id}/greybox-motion`;
const lookup = async (id) => (await getStoredProjectRecord(projectId)).scenes.find((shot) => shot.sceneId === id);

beforeAll(async () => {
  registerLateBoundService('greyboxRender', () => ({ renderGreyboxFrames: stub.renderGreyboxFrames }));
  png = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#112233' } }).png().toBuffer();
  await saveHistory([{ id: 'approved-example', filename: 'approved-example.mp4' }]);
  ({ id: projectId } = await createProject({ name: 'Example' }));
  await updateProject(projectId, {
    concept: { subjects: [{ id: 'rink', name: 'Rink', kind: 'place', ingredientId: 'cat-rink' }] },
    scenes: [
      { sceneId: 'first', startSec: 0, endSec: 1, videoHistoryId: 'approved-example', finalApproval: approval,
        takes: [{ takeId: 'approved-example', kind: 'video', assetId: 'approved-example', status: 'candidate' }] },
      { sceneId: 'second', startSec: 1, endSec: 2, takes: [] },
    ],
  });
});

beforeEach(() => {
  vi.clearAllMocks();
  stub.findFfmpeg.mockResolvedValue('fixture-ffmpeg');
  stub.getIngredient.mockResolvedValue({ id: 'cat-rink', type: 'place', payload: { greybox: layout } });
  stub.renderGreyboxFrames.mockImplementation(async (frames, onFrame) => {
    let index = 0;
    for (const frame of frames) {
      expect(frame.scene.parts).toHaveLength(1);
      await onFrame(png.toString('base64'), index++);
    }
  });
  stub.encodeGreyboxSequence.mockImplementation(async (_bin, directory) => {
    const path = join(directory, 'reference.mp4');
    await writeFile(path, 'synthetic mp4');
    return path;
  });
});
afterAll(cleanupTempDataRoots);

it('files local motion-reference assets for two shots on one Place while preserving approval and empty slots', async () => {
  for (const id of ['first', 'second']) {
    const before = await lookup(id);
    const start = await request(app).post(route(id)).send(input);
    expect(start.status).toBe(202);
    const { jobId } = start.body;
    const events = await request(app).get(`${route(id)}/${jobId}/events`);
    expect(events.text).toContain('"type":"complete"');
    const history = await getHistoryItem(jobId);
    expect(history).toMatchObject({ filename: `${jobId}.mp4`, thumbnail: `${jobId}.jpg`, durationSec: 0.25, fps: 24, numFrames: 6,
      greyboxMotion: { ...input, placeId: 'cat-rink' } });
    const after = await lookup(id);
    expect(after.videoHistoryId).toEqual(before.videoHistoryId);
    expect(after.finalApproval).toEqual(before.finalApproval);
    const guide = after.takes.find((take) => take.assetId === jobId);
    expect(guide).toMatchObject({ use: 'motion-reference', greyboxMotion: history.greyboxMotion });
    for (const field of ['firstFrameId', 'lastFrameId']) {
      expect(await readFile(join(PATHS.images, guide.greyboxMotion[field]))).toEqual(png);
    }
    expect(stub.fileMusicVideoMedia).toHaveBeenCalledWith(expect.objectContaining({ id: projectId }), expect.arrayContaining([
      { kind: 'image', ref: guide.greyboxMotion.firstFrameId }, { kind: 'image', ref: guide.greyboxMotion.lastFrameId },
      expect.objectContaining({ kind: 'video', ref: jobId }),
    ]));
    const select = await request(app).post(`/api/music-video/${projectId}/scenes/${id}/takes/${guide.takeId}/select`);
    expect(select.status).toBe(422);
    expect((await lookup(id)).videoHistoryId).toEqual(before.videoHistoryId);
  }
  expect(stub.enqueueJob).not.toHaveBeenCalled();
}, 15_000);

it('refuses GLB and stale layouts before allocating render work', async () => {
  const stale = await request(app).post(route()).send({ ...input, placeRevision: 'a'.repeat(64) });
  expect(stale.status).toBe(409);
  stub.getIngredient.mockResolvedValueOnce({ id: 'cat-rink', type: 'place', payload: { greybox: { source: 'glb' } } });
  const glb = await request(app).post(route()).send(input);
  expect(glb.status).toBe(200);
  expect(glb.body.refusal).toMatch(/primitive greybox layouts only/);
  expect(stub.renderGreyboxFrames).not.toHaveBeenCalled();
});

it('says how to install ffmpeg when the guide cannot be encoded without it', async () => {
  stub.findFfmpeg.mockRejectedValueOnce(ffmpegMissingError());
  const started = await request(app).post(route()).send(input);
  expect(started.status).toBe(202);
  const events = await request(app).get(`${route()}/${started.body.jobId}/events`);
  expect(events.text).toContain(FFMPEG_MISSING_MESSAGE);
  expect(stub.renderGreyboxFrames).not.toHaveBeenCalled();
}, 10_000);

it('scopes cancellation and progress by shot and leaves no take or history after abort', async () => {
  stub.renderGreyboxFrames.mockImplementationOnce(async (_frames, _onFrame, { signal }) => new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', resolve, { once: true });
  }));
  const before = await lookup('first');
  const history = await readHistorySnapshot();
  const started = await request(app).post(route()).send(input);
  expect(started.status).toBe(202);
  const { jobId } = started.body;
  expect((await request(app).get(route())).body.jobId).toBe(jobId);
  expect((await request(app).get(`${route('second')}/${jobId}/events`)).status).toBe(404);
  expect((await request(app).delete(`${route('second')}/${jobId}`)).status).toBe(404);
  expect((await request(app).post(route('second')).send(input)).status).toBe(409);
  expect((await request(app).delete(`${route()}/${jobId}`)).body.ok).toBe(true);
  expect((await request(app).get(`${route()}/${jobId}/events`)).text).toContain('"type":"canceled"');
  expect(await lookup('first')).toEqual(before);
  expect(await readHistorySnapshot()).toEqual(history);
  expect(stub.encodeGreyboxSequence).not.toHaveBeenCalled();
}, 10_000);
