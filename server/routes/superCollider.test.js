import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { findFfmpeg, findFfmpegWithLimiterLatency } from '../lib/ffmpeg/discovery.js';
import { runFfmpegProcess } from '../lib/ffmpeg/process.js';
import { PATHS } from '../lib/paths.js';
import { publishSuperColliderTake } from '../services/musicCode.js';
import { JSON_BODY_LIMIT } from '../lib/uploadLimits.js';
import { MUSIC_CODE_MAX } from '../lib/musicCodeLimits.js';
import { cancelJob, enqueueJob, getJob } from '../services/mediaJobQueue/index.js';
import { getSuperColliderStatus, setupSuperColliderRuntime } from '../services/superColliderRuntime.js';
import { readSuperColliderPreview } from '../services/superColliderRender.js';
import router from './superCollider.js';

vi.mock('../services/mediaJobQueue/index.js', () => ({
  enqueueJob: vi.fn(async () => ({ jobId: 'job-1', position: 1, status: 'queued' })),
  getJob: vi.fn(() => null),
  cancelJob: vi.fn(),
  attachSseClient: vi.fn(() => false),
}));
vi.mock('../services/superColliderRuntime.js', () => ({
  getSuperColliderStatus: vi.fn(),
  setupSuperColliderRuntime: vi.fn(),
}));
vi.mock('../services/superColliderRender.js', async (importOriginal) => ({
  ...await importOriginal(),
  readSuperColliderPreview: vi.fn(async () => null),
}));

vi.mock('../lib/ffmpeg/discovery.js', () => ({
  findFfmpeg: vi.fn(async () => 'ffmpeg'),
  findFfmpegWithLimiterLatency: vi.fn(async () => 'ffmpeg'),
}));
vi.mock('../lib/ffmpeg/process.js', async (importOriginal) => ({
  ...await importOriginal(),
  runFfmpegProcess: vi.fn(async ({ args }) => {
    for (const arg of args.filter((value) => value.includes('.sc-bounce-') && value.endsWith('.wav'))) {
      writeFileSync(arg, 'encoded audio');
    }
    return { ok: true };
  }),
}));
vi.mock('../services/musicCode.js', () => ({
  publishSuperColliderTake: vi.fn(async () => ({ track: { id: 'track-1' }, filename: 'take.wav', durationSec: 8 })),
}));

const app = express();
app.use(express.json({ limit: JSON_BODY_LIMIT }));
app.use('/api/music/supercollider', router);
app.use(errorMiddleware);

const READY = { state: 'ready', ready: true, message: 'ready', action: null };
const SOURCE = 'Pbind(\\degree, Pseq([0, 2, 4], inf), \\dur, 0.5)';
const scratch = mkdtempSync(join(tmpdir(), 'portos-sc-route-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

beforeEach(() => {
  vi.clearAllMocks();
  getSuperColliderStatus.mockResolvedValue(READY);
});

describe('POST /api/music/supercollider/render', () => {
  it('queues a job carrying a frozen copy of the source, its hash and an explicit seed', async () => {
    const res = await request(app).post('/api/music/supercollider/render').send({ code: SOURCE, durationSec: 30, seed: 7 });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ jobId: 'job-1', status: 'queued', seed: 7 });
    expect(enqueueJob).toHaveBeenCalledWith({ kind: 'supercollider', params: {
      source: SOURCE, sourceHash: res.body.sourceHash, durationSec: 30, seed: 7, tempoBpm: 120,
    } });
    expect(res.body.sourceHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('requests a part preview through the same contained queue with the caller’s saved seed', async () => {
    const res = await request(app).post('/api/music/supercollider/render')
      .send({ code: SOURCE, durationSec: 30, seed: 7, mixParts: true, tempoBpm: 92.5 });
    expect(res.status).toBe(202);
    expect(enqueueJob).toHaveBeenCalledWith({ kind: 'supercollider', params: {
      source: SOURCE, sourceHash: res.body.sourceHash, durationSec: 30, seed: 7, mixParts: true, tempoBpm: 92.5,
    } });
  });

  it('accepts a 300-second stereo render and picks a seed when omitted', async () => {
    const res = await request(app).post('/api/music/supercollider/render').send({ code: SOURCE, durationSec: 300 });
    expect(res.status).toBe(202);
    expect(Number.isInteger(res.body.seed)).toBe(true);
    expect(enqueueJob.mock.calls[0][0].params.seed).toBe(res.body.seed);
  });

  it.each([
    ['a duration under the take window', { code: SOURCE, durationSec: 3 }],
    ['a duration over the take window', { code: SOURCE, durationSec: 301 }],
    ['tempo below range', { code: SOURCE, durationSec: 10, tempoBpm: 39.9 }],
    ['tempo above range', { code: SOURCE, durationSec: 10, tempoBpm: 240.1 }],
    ['numeric string tempo', { code: SOURCE, durationSec: 10, tempoBpm: '92' }],
    ['a part duration that cannot fit even two parts', { code: SOURCE, durationSec: 153, mixParts: true }],
    ['a fractional duration', { code: SOURCE, durationSec: 10.5 }],
    ['empty source', { code: '   ', durationSec: 10 }],
    ['oversized source', { code: 'x'.repeat(MUSIC_CODE_MAX + 1), durationSec: 10 }],
    // Paths and format belong to the trusted runner; the request cannot name them.
    ['a caller-chosen output path', { code: SOURCE, durationSec: 10, outputPath: '/etc/passwd' }],
  ])('rejects %s', async (_label, body) => {
    const res = await request(app).post('/api/music/supercollider/render').send(body);
    expect(res.status).toBe(400);
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it('refuses with the setup action instead of queuing when the runtime is not ready', async () => {
    getSuperColliderStatus.mockResolvedValue({ state: 'docker-stopped', ready: false, message: 'Docker is installed but its engine is not reachable.', action: 'Start Docker' });
    const res = await request(app).post('/api/music/supercollider/render').send({ code: SOURCE, durationSec: 10 });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'SUPERCOLLIDER_UNAVAILABLE', context: { state: 'docker-stopped', action: 'Start Docker' } });
    expect(enqueueJob).not.toHaveBeenCalled();
  });
});

describe('SuperCollider render jobs', () => {
  it('cancels only SuperCollider jobs, and reports a finished one as a conflict', async () => {
    getJob.mockReturnValue({ id: 'job-1', kind: 'video' });
    expect((await request(app).post('/api/music/supercollider/renders/job-1/cancel')).status).toBe(404);
    expect(cancelJob).not.toHaveBeenCalled();

    getJob.mockReturnValue({ id: 'job-1', kind: 'supercollider' });
    cancelJob.mockResolvedValueOnce({ ok: true, status: 'canceling' });
    const canceling = await request(app).post('/api/music/supercollider/renders/job-1/cancel');
    expect(canceling.body).toEqual({ ok: true, status: 'canceling' });

    cancelJob.mockResolvedValueOnce({ ok: false, code: 'ALREADY_TERMINAL', status: 'completed', error: 'Job is already completed' });
    expect((await request(app).post('/api/music/supercollider/renders/job-1/cancel')).status).toBe(409);
  });

  it('serves a validated preview as WAV and 404s one that never passed', async () => {
    expect((await request(app).get('/api/music/supercollider/renders/job-1/audio')).status).toBe(404);

    const wavPath = join(scratch, 'job-1.wav');
    writeFileSync(wavPath, Buffer.from('RIFF----WAVE'));
    readSuperColliderPreview.mockResolvedValueOnce({ wavPath, preview: { jobId: 'job-1' } });
    const res = await request(app).get('/api/music/supercollider/renders/job-1/audio');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^audio\/wav/);
  });
});

describe('POST /api/music/supercollider/setup', () => {
  const frames = (text) => text.split('\n\n').filter(Boolean).map((frame) => JSON.parse(frame.replace(/^data: /, '')));

  it('streams setup output and finishes with the ready status', async () => {
    setupSuperColliderRuntime.mockImplementation(async ({ onLine }) => {
      onLine('Step 1/9 : FROM debian');
      return { outcome: 'ready', built: true, probed: true, status: READY };
    });
    const res = await request(app).post('/api/music/supercollider/setup').send({ rebuild: true });
    expect(setupSuperColliderRuntime).toHaveBeenCalledWith(expect.objectContaining({ rebuild: true }));
    const events = frames(res.text);
    expect(events).toContainEqual({ type: 'log', message: 'Step 1/9 : FROM debian' });
    expect(events.at(-1)).toMatchObject({ type: 'complete', built: true, status: { state: 'ready' } });
  });

  it('ends with an actionable error, never readiness, when Docker is unavailable', async () => {
    const status = { state: 'docker-missing', ready: false, message: 'Docker is not installed.', action: 'Install Docker' };
    setupSuperColliderRuntime.mockResolvedValue({ outcome: 'docker-unavailable', error: null, status });
    const res = await request(app).post('/api/music/supercollider/setup').send({});
    expect(frames(res.text).at(-1)).toMatchObject({ type: 'error', outcome: 'docker-unavailable', message: 'Docker is not installed.', status });
  });
});

describe('POST /api/music/supercollider/renders/:jobId/bounce', () => {
  const endpoint = '/api/music/supercollider/renders/job-1/bounce';
  const partA = { index: 0, gain: 1.5, muted: false };
  const partB = { index: 1, gain: 1, muted: true };
  const preview = {
    partCount: 2, source: '// PortOS parts: Pad, Bass\n' + SOURCE,
    measurement: { channels: 4, durationMs: 8000, sampleRate: 48000 },
    settings: { tempoBpm: 92.5 },
  };
  const wavPath = join(scratch, 'job-bounce.wav');
  beforeEach(() => {
    writeFileSync(wavPath, 'validated preview');
    readSuperColliderPreview.mockResolvedValue({ preview, wavPath });
  });

  it('applies an unnormalized, peak-limited stereo mix and publishes a Track take', async () => {
    const res = await request(app).post(endpoint).send({ mode: 'mix', trackId: 'track-1', parts: [partB, partA] });
    expect(res.body).toMatchObject({ track: { id: 'track-1' }, audioFilename: 'take.wav' });
    expect(findFfmpegWithLimiterLatency).toHaveBeenCalled();
    const { args } = runFfmpegProcess.mock.calls[0][0];
    expect(args.slice(args.indexOf('-i'), args.indexOf('-i') + 2)).toEqual(['-i', wavPath]);
    expect(args[args.indexOf('-filter_complex') + 1]).toBe(
      '[0:a]asplit=2[pair0][pair1];[pair0]pan=stereo|c0=c0|c1=c1,volume=1.5[part0];'
      + '[pair1]pan=stereo|c0=c2|c1=c3,volume=0[part1];[part0][part1]amix=inputs=2:normalize=0,alimiter=limit=0.8414:level=disabled:latency=1[mix]',
    );
    expect(args).toEqual(expect.arrayContaining(['[mix]', '48000', 'pcm_s16le']));
    expect(publishSuperColliderTake).toHaveBeenCalledWith(expect.objectContaining({
      trackId: 'track-1', partMix: [partA, partB], preview, durationMs: 8000,
    }));
  });

  it('publishes a library-only mix when there is no Track target', async () => {
    const res = await request(app).post(endpoint).send({ mode: 'mix', parts: [partA, partB] });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ audioFilename: expect.stringMatching(/-mix\.wav$/), durationSec: 8 });
    expect(publishSuperColliderTake).not.toHaveBeenCalled();
    rmSync(join(PATHS.music, res.body.audioFilename));
  });

  it('exports named, unprocessed pairs to their own library files', async () => {
    const res = await request(app).post(endpoint).send({ mode: 'stems' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      { index: 0, name: 'Pad', audioFilename: expect.stringMatching(/-part-1\.wav$/), durationSec: 8 },
      { index: 1, name: 'Bass', audioFilename: expect.stringMatching(/-part-2\.wav$/), durationSec: 8 },
    ]);
    expect(findFfmpeg).toHaveBeenCalled();
    const { args } = runFfmpegProcess.mock.calls[0][0];
    expect(args[args.indexOf('-filter_complex') + 1]).toBe(
      '[0:a]asplit=2[pair0][pair1];[pair0]pan=stereo|c0=c0|c1=c1[part0];[pair1]pan=stereo|c0=c2|c1=c3[part1]',
    );
    expect(args).toEqual(expect.arrayContaining(['[part0]', '[part1]', '48000', 'pcm_f32le']));
    expect(publishSuperColliderTake).not.toHaveBeenCalled();
    for (const { audioFilename } of res.body) rmSync(join(PATHS.music, audioFilename));
  });

  it.each([
    [{ mode: 'mix', parts: [partA, { ...partB, index: 2 }] }],
    [{ mode: 'mix', parts: [partA, { ...partB, gain: 2.01 }] }],
    [{ mode: 'mix', parts: [partA, partA] }],
    [{ mode: 'stems', filename: 'user-supplied.wav' }],
  ])('rejects invalid bounce options before starting FFmpeg', async (body) => {
    const res = await request(app).post(endpoint).send(body);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(runFfmpegProcess).not.toHaveBeenCalled();
  });

  it('rejects expired and stereo previews before starting FFmpeg', async () => {
    readSuperColliderPreview.mockResolvedValueOnce(null).mockResolvedValueOnce({ preview: {}, wavPath });
    const missing = await request(app).post(endpoint).send({ mode: 'stems' });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('SUPERCOLLIDER_PREVIEW_NOT_FOUND');
    const stereo = await request(app).post(endpoint).send({ mode: 'stems' });
    expect(stereo.status).toBe(409);
    expect(stereo.body.code).toBe('SUPERCOLLIDER_NOT_MULTIPART');
    expect(runFfmpegProcess).not.toHaveBeenCalled();
  });
});
