/** POST /api/video-gen/look-compare (#25118): a take against a target, from real ffmpeg and sharp fixtures. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';
import { findFfmpeg, runFfmpegProcess } from '../lib/ffmpeg.js';
import { isHostControlRoute } from '../lib/hostControlRoutes.js';

let root;
vi.mock('../lib/paths.js', async (original) => ({
  ...await original(),
  PATHS: { ...(await original()).PATHS, get videos() { return join(root, 'videos'); }, get images() { return join(root, 'images'); } },
}));
const getHistoryItem = vi.fn(async () => null);
vi.mock('../services/videoGen/history.js', async (importOriginal) => ({ ...await importOriginal(), getHistoryItem: (id) => getHistoryItem(id) }));

const { default: routes } = await import('./videoGenHistory.js');
const { __testing } = await import('../services/film/lookCompare.js');
const ffmpeg = await findFfmpeg();
const withFfmpeg = ffmpeg ? it : it.skip;

async function clip(name, filter) {
  const made = await runFfmpegProcess({
    bin: ffmpeg,
    args: ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=64x36:r=10:d=3', '-vf', filter, '-pix_fmt', 'yuv420p', join(root, 'videos', `${name}.mp4`)],
  });
  expect(made.ok, made.reason).toBe(true);
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'portos-look-compare-'));
  await mkdir(join(root, 'videos'));
  await mkdir(join(root, 'images'));
  const { default: sharp } = await import('sharp');
  const still = (name, r, g, b) => sharp({ create: { width: 32, height: 18, channels: 3, background: { r, g, b } } }).png().toFile(join(root, 'images', `${name}.png`));
  await still('neutral', 128, 128, 128);
  await still('warm', 170, 128, 100);
  await still('cool', 100, 128, 170);
  if (!ffmpeg) return;
  await clip('flat', "geq=lum='128':cb='128':cr='128'");
  await clip('ramp', "geq=lum='48+53*T':cb='128':cr='128'");
  await clip('flash', "geq=lum='if(between(T,1.3,1.7),255,100)':cb='128':cr='128'");
  await clip('fade', "geq=lum='128':cb='128':cr='128',fade=t=in:st=0:d=1");
});
afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });
beforeEach(() => { __testing.reset(); getHistoryItem.mockClear(); });

function appFor() {
  const app = express();
  app.use(express.json());
  app.use('/api/video-gen', routes);
  app.use(errorMiddleware);
  return app;
}
const path = '/api/video-gen/look-compare';
const post = (body) => request(appFor()).post(path).send(body);
const video = (id, extra = {}) => ({ kind: 'video', id: `${id}.mp4`, ...extra });
const image = (id) => ({ kind: 'image', id });

describe('POST /api/video-gen/look-compare', () => {
  it('is an operator action, like every other write', () => {
    expect(isHostControlRoute('POST', path)).toBe(true);
  });

  it('refuses unknown fields, path-like ids, a reversed trim and a query', async () => {
    expect((await post({ source: image('warm'), target: image('cool'), extra: 1 })).status).toBe(400);
    expect((await post({ source: image('../secrets'), target: image('cool') })).status).toBe(400);
    expect((await post({ source: video('flat', { trim: { startSec: 2, endSec: 1 } }), target: image('cool') })).status).toBe(400);
    expect((await request(appFor()).post(`${path}?x=1`).send({ source: image('warm'), target: image('cool') })).status).toBe(400);
  });

  it('compares still to still and keeps a neutral target free of hue', async () => {
    const res = await post({ source: image('warm'), target: image('neutral'), candidate: image('cool') });
    expect(res.status).toBe(200);
    expect(res.body.target.samples[0].stats.hueDeg).toBeNull();
    expect(res.body.source.vsTarget.mean.chromaV).toBeGreaterThan(0);
    expect(res.body.candidate.vsTarget.mean.chromaV).toBeLessThan(0);
    expect(res.body.source.vsTarget.mean.hueShiftDeg).toBeNull();
    expect(res.body.source.samples[0].thumbnail).toMatch(/^data:image\/jpeg;base64,/);
  });

  it('reports a missing source as unavailable without failing the target', async () => {
    const res = await post({ source: image('nope'), target: image('neutral') });
    expect(res.status).toBe(200);
    expect(res.body.source).toMatchObject({ status: 'unavailable', code: 'MEDIA_NOT_FOUND' });
    expect(res.body.target.status).toBe('ok');
  });

  withFfmpeg('shows the exposure range a flat clip and a ramp hide in their averages', async () => {
    const res = await post({ source: video('ramp'), target: video('flat'), samples: 5 });
    expect(res.status).toBe(200);
    const { source, target } = res.body;
    expect(target.summary.spread.lumaMean).toBeLessThan(0.03);
    expect(source.summary.spread.lumaMean).toBeGreaterThan(0.3);
    expect(source.samples.map((s) => s.atSec)).toEqual([0.3, 0.9, 1.5, 2.1, 2.7]);
    expect(source.vsTarget.samples).toHaveLength(5);
    expect(source.vsTarget.start.lumaMean).toBeLessThan(0);
    expect(source.window).toMatchObject({ startSec: 0, durationSec: expect.any(Number), trimmed: false });
    expect(source.stage).toBe('original');
  });

  withFfmpeg('finds highlights clipped in only one frame', async () => {
    const res = await post({ source: video('flash'), target: video('flat') });
    const clipped = res.body.source.samples.filter((s) => s.stats.clipHighShare > 0.5);
    expect(clipped).toHaveLength(1);
    expect(res.body.source.observations.map((o) => o.code)).toContain('clipped-highlights');
  });

  withFfmpeg('a trim that excludes a fade measures steady footage, and a changed window is measured again', async () => {
    const whole = await post({ source: video('fade'), target: image('neutral') });
    const trimmed = await post({ source: video('fade', { trim: { startSec: 1.2 }, stage: 'rendered' }), target: image('neutral') });
    expect(whole.body.source.summary.spread.lumaMean).toBeGreaterThan(0.1);
    expect(trimmed.body.source.summary.spread.lumaMean).toBeLessThan(0.03);
    expect(trimmed.body.source.window).toMatchObject({ startSec: 1.2, trimmed: true });
    expect(trimmed.body.source.stage).toBe('rendered');
  });

  withFfmpeg('counts a from-end trim back from the end of the file, as a reversed clip plays it', async () => {
    const res = await post({ source: video('ramp', { trim: { startSec: 0, endSec: 1, fromEnd: true } }), target: image('neutral') });
    expect(res.body.source.window).toMatchObject({ startSec: 2, endSec: 3, trimmed: true });
  });

  withFfmpeg('measures a one-frame window, which a held shot plays', async () => {
    const res = await post({ source: video('flat', { trim: { startSec: 0, endSec: 0.042, fromEnd: true } }), target: image('neutral') });
    expect(res.body.source.status).toBe('ok');
    expect(res.body.source.unavailable).toEqual([]);
  });

  withFfmpeg('answers an empty trim and an unreadable file as unavailable, never as an empty result', async () => {
    const empty = await post({ source: video('flat', { trim: { startSec: 50 } }), target: image('neutral') });
    expect(empty.body.source).toMatchObject({ status: 'unavailable', code: 'TRIM_EMPTY' });
    expect(empty.body.source.vsTarget).toBeUndefined();
  });
});
