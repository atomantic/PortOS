/**
 * The one-call upload (#25768): the real gallery upload routes with `origin` and `target`, filing onto a
 * Music Video shot and a Film shot through the real file-backed stores.
 */

import { describe, it, expect, vi, afterAll } from 'vitest';
import express from '../lib/http/index.js';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots, mockNoPeers, mockNoPeerSync } from '../lib/mockPathsDataRoot.js';

const ROOT = () => lazyTempDataRoot('media-upload-placement-');
vi.mock('../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: ROOT }));
vi.mock('../services/settings.js', () => ({ getSettings: vi.fn(async () => ({})) }));
vi.mock('../services/instances.js', () => mockNoPeers());
vi.mock('../services/sharing/peerSync.js', () => mockNoPeerSync());

const { default: videoRoutes } = await import('./videoGenHistory.js');
const { default: imageRoutes } = await import('./imageGen.js');
const projects = await import('../services/musicVideo/projects/projects.js');
const writersRoom = await import('../services/writersRoom/local.js');
const { filmScript } = await import('../lib/film/filmScript.js');

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use('/api/video-gen', videoRoutes);
app.use('/api/image-gen', imageRoutes);
app.use(errorMiddleware);
afterAll(cleanupTempDataRoots);

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(16)]);
const PNG = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#123456' } }).png().toBuffer();

function multipart(url, { file, name, fields = {} }) {
  const boundary = 'example-boundary';
  const head = Object.entries(fields).map(([key, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${typeof value === 'string' ? value : JSON.stringify(value)}\r\n`).join('');
  const body = Buffer.concat([
    Buffer.from(`${head}--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\n\r\n`),
    file,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return request(app).post(url).set('Content-Type', `multipart/form-data; boundary=${boundary}`).send(body);
}
const clip = (fields) => multipart('/api/video-gen/upload', { file: MP4, name: 'outside-clip.mp4', fields });
const history = () => JSON.parse(readFileSync(join(ROOT(), 'video-history.json'), 'utf8'));
const origin = { prompt: 'a paper boat drifts', model: 'example-video-model', provider: 'example-site', sourceIds: ['image:still.png', 'abc123'] };

async function musicVideo() {
  const project = await projects.createProject({ name: 'Example Video' });
  const { scenes: [scene] } = await projects.addProjectScenes(project.id, [{ prompt: 'a lighthouse' }]);
  return { kind: 'music-video', projectId: project.id, sceneId: scene.sceneId };
}
const sceneOf = async ({ projectId }) => (await projects.getProject(projectId)).scenes[0];

const SCRIPT = 'INT. ROOM\n\n[[SHOT harbor-one 4s]]\nA boat.\n\n[[TAKE old.mp4 | Clip 1]]\n';
async function film() {
  const work = await writersRoom.createWork({ title: 'Example Film', kind: 'short-story' });
  const { manifest } = await writersRoom.saveDraftBody(work.id, SCRIPT);
  return { kind: 'film', workId: work.id, draftId: manifest.activeDraftVersionId, shotId: 'harbor-one' };
}
const shotOf = async ({ workId }) => filmScript((await writersRoom.getWorkWithBody(workId)).body).scenes.find((shot) => shot.sceneId === 'harbor-one');

const { findFfmpeg, findFfprobe, runFfmpegProcess, videoFrameHashes } = await import('../lib/ffmpeg.js');
const ffmpeg = await findFfmpeg();
const ffprobe = await findFfprobe();

describe.skipIf(!ffmpeg || !ffprobe)('animated GIF clip import', () => {
  const animation = async (delay) => {
    const images = await Promise.all(['red', 'blue', 'green'].map((background) =>
      sharp({ create: { width: 31, height: 17, channels: 3, background } }).png().toBuffer()));
    return sharp(images, { join: { animated: true } }).gif({ delay, loop: 0 }).toBuffer();
  };

  it('selects a silent MP4 with one cycle, uneven frame times and the last hold intact', async () => {
    const target = await musicVideo();
    const file = await animation([120, 250, 430]);
    const res = await multipart('/api/video-gen/upload', { file, name: 'outside.gif', fields: { origin, target: { ...target, use: true } } });
    expect(res.status, res.body.error).toBe(200);
    expect(res.body).toMatchObject({
      filename: expect.stringMatching(/\.mp4$/), title: 'outside.gif', durationSec: 0.8,
      placement: { placed: true }, take: { kind: 'video', selected: true, prompt: origin.prompt },
    });
    expect((await sceneOf(target)).videoHistoryId).toBe(res.body.id);
    const path = join(ROOT(), 'videos', res.body.filename);
    const chunks = [];
    const probe = await runFfmpegProcess({ bin: ffprobe, onStdout: chunk => chunks.push(chunk), args: [
      '-v', 'error', '-show_entries', 'stream=codec_name,pix_fmt,width,height:frame=pts_time', '-of', 'json', path,
    ] });
    expect(probe.ok, probe.reason).toBe(true);
    const { streams, frames } = JSON.parse(Buffer.concat(chunks).toString());
    expect(streams).toEqual([expect.objectContaining({ codec_name: 'h264', pix_fmt: 'yuv420p', width: 32, height: 18 })]);
    expect(frames.map(frame => Number(frame.pts_time))).toEqual([0, 0.12, 0.37]);
    expect(new Set(await videoFrameHashes(path)).size).toBe(3);
  });

  it('recognizes GIF bytes in JSON uploads and keeps still and oversized animations out of video history', async () => {
    const post = (file) => request(app).post('/api/video-gen/upload').send({ data: file.toString('base64'), filename: 'sample.mp4' });
    const gif = await animation([70, 100, 210]);
    const still = await request(app).post('/api/image-gen/upload').send({ data: gif.toString('base64') });
    expect(still.body.filename).toMatch(/\.png$/);
    const res = await post(gif);
    expect(res.body).toMatchObject({ durationSec: 0.38, filename: expect.stringMatching(/\.mp4$/) });
    const before = readdirSync(join(ROOT(), 'videos')).sort();
    const rows = history();
    expect((await post(await sharp(PNG).gif().toBuffer())).status).toBe(400);
    expect((await post(gif.subarray(0, 12))).status).toBe(400);
    expect((await post(await animation([30000, 30000, 10]))).status).toBe(413);
    expect(readdirSync(join(ROOT(), 'videos')).sort()).toEqual(before);
    expect(history()).toEqual(rows);
  });
});

it('stores an animated GIF as it is when the library upload asks for it', async () => {
  const images = await Promise.all(['red', 'blue'].map((background) =>
    sharp({ create: { width: 8, height: 8, channels: 3, background } }).png().toBuffer()));
  const file = await sharp(images, { join: { animated: true } }).gif({ loop: 0 }).toBuffer();
  const res = await multipart('/api/image-gen/upload', { file, name: 'loop.gif', fields: { keepAnimation: 'true' } });
  expect(res.status, res.body.error).toBe(200);
  expect(res.body.filename).toMatch(/\.gif$/);
  expect(readFileSync(join(ROOT(), 'images', res.body.filename)).equals(file)).toBe(true);
  const listed = await request(app).get('/api/image-gen/gallery');
  expect(JSON.stringify(listed.body)).toContain(res.body.filename);
});

describe('upload with origin and target', () => {
  it('uploads a clip onto a Music Video shot and selects it with its prompt, model and sources', async () => {
    const target = await musicVideo();
    const res = await clip({ origin, target: { ...target, use: true } });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      source: 'upload', title: 'outside-clip.mp4', prompt: origin.prompt, sentPrompt: origin.prompt,
      modelId: origin.model, provider: origin.provider, sourceIds: origin.sourceIds,
      placement: { placed: true }, take: { kind: 'video', prompt: origin.prompt, provider: origin.provider, selected: true },
    });
    expect(res.body.take.assetId).toBe(res.body.id);
    expect((await sceneOf(target)).videoHistoryId).toBe(res.body.id);
    expect(history()[0]).toMatchObject({ id: res.body.id, modelId: origin.model });
  });

  it('adds an unused still without selecting it, and keeps the original name', async () => {
    const target = await musicVideo();
    const res = await multipart('/api/image-gen/upload', { file: PNG, name: 'my-still.png', fields: { origin, target } });
    expect(res.status).toBe(200);
    expect(res.body.metadata).toMatchObject({ originalName: 'my-still.png', prompt: origin.prompt, modelId: origin.model, source: 'upload', sourceIds: origin.sourceIds });
    expect(res.body.take).toMatchObject({ kind: 'image', assetId: res.body.filename, originalName: 'my-still.png', selected: false });
    const scene = await sceneOf(target);
    expect(scene.takes.map((take) => take.assetId)).toEqual([res.body.filename]);
    expect(scene.referenceImageId ?? null).toBeNull();
  });

  it('puts a used Film take first on the active version', async () => {
    const target = await film();
    const res = await clip({ origin, target: { ...target, use: true } });
    expect(res.body.placement).toEqual({ placed: true });
    expect(res.body.take).toMatchObject({ filename: res.body.filename, label: 'Clip 2 · example-video-model', selected: true });
    expect((await shotOf(target)).takes.map((take) => take.filename)).toEqual([res.body.filename, 'old.mp4']);
  });

  it('keeps the upload and reports why when the draft is no longer the active one', async () => {
    const target = await film();
    const res = await clip({ target: { ...target, draftId: 'draft-missing' } });
    expect(res.status).toBe(200);
    expect(res.body.placement).toMatchObject({ placed: false, error: expect.stringContaining('not the active version') });
    expect(res.body.take).toBeUndefined();
    expect(existsSync(join(ROOT(), 'videos', res.body.filename))).toBe(true);
    expect((await shotOf(target)).takes.map((take) => take.filename)).toEqual(['old.mp4']);
  });

  it('keeps the upload when the Music Video shot does not exist', async () => {
    const target = await musicVideo();
    const res = await clip({ target: { ...target, sceneId: 'scene-missing' } });
    expect(res.status).toBe(200);
    expect(res.body.placement).toMatchObject({ placed: false, code: 'NOT_FOUND' });
    expect(history().some((entry) => entry.id === res.body.id)).toBe(true);
  });

  it('accepts the same fields in a JSON body', async () => {
    const target = await musicVideo();
    const res = await request(app).post('/api/image-gen/upload').send({ data: PNG.toString('base64'), origin, target: { ...target, use: true } });
    expect(res.status).toBe(200);
    expect((await sceneOf(target)).referenceImageId).toBe(res.body.filename);
  });

  it('refuses a malformed target before saving the file', async () => {
    const count = () => (existsSync(join(ROOT(), 'videos')) ? readdirSync(join(ROOT(), 'videos')).length : 0);
    const before = count();
    for (const fields of [{ target: '{not json' }, { target: { kind: 'film', workId: 'w' } }, { origin: { sourceIds: ['../x'] } }]) {
      expect((await clip(fields)).status).toBe(400);
    }
    expect(count()).toBe(before);
  });

  it('leaves an upload with neither field unchanged', async () => {
    const res = await clip();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ source: 'upload', title: 'outside-clip.mp4' });
    for (const key of ['prompt', 'modelId', 'sourceIds', 'take', 'placement']) expect(res.body).not.toHaveProperty(key);
  });
});
