import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { mockNoPeers, mockNoPeerSync, mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';
import { findFfmpeg, findFfprobe } from '../lib/ffmpeg/discovery.js';
import { runFfmpegProcess } from '../lib/ffmpeg/process.js';

const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-daw-api-' });
vi.mock('../lib/fileUtils.js', async (original) => makeProxy(await original()));
vi.mock('../services/instances.js', async (original) => mockNoPeers(await original()));
vi.mock('../services/sharing/peerSync.js', async (original) => mockNoPeerSync(await original()));

const jobs = new Map();
const enqueueJob = vi.fn(async (job) => {
  const jobId = randomUUID();
  jobs.set(jobId, job);
  return { jobId };
});
const cancelJob = vi.fn(async () => ({ ok: true, status: 'canceled' }));
vi.mock('../services/mediaJobQueue/index.js', () => ({
  enqueueJob, cancelJob, getJob: (id) => jobs.get(id),
  attachSseClient: (id, res, { kind }) => {
    if (jobs.get(id)?.kind !== kind) return false;
    res.set('Content-Type', 'text/event-stream').end('data: {"type":"queued"}\n\n');
    return true;
  },
}));

const { PATHS } = await import('../lib/fileUtils.js');
const { createTrack } = await import('../services/tracks/index.js');
const { default: routes } = await import('./daw.js');
const app = express();
app.use(express.json());
app.use('/api/daw', routes);
app.use(errorMiddleware);
afterAll(cleanup);

const api = (method, path, body) => request(app)[method](`/api/daw${path}`).send(body);
const create = async (body) => {
  const result = await api('post', '/sessions', body);
  expect(result.status).toBe(201);
  return result.body;
};

it('creates, lists, reads, serializes patches and soft-deletes sessions', async () => {
  const { id } = await create({ title: 'API example' });
  const base = `/sessions/${id}`;
  const patches = await Promise.all([
    api('patch', base, { bpm: 132 }),
    api('patch', base, { title: 'API edit' }),
  ]);
  expect(patches.map((result) => result.status)).toEqual([200, 200]);
  expect((await api('get', base)).body).toMatchObject({ id, title: 'API edit', bpm: 132, bars: 8 });
  const list = (await api('get', '/sessions')).body;
  expect(list.find((session) => session.id === id)).toMatchObject({ title: 'API edit', laneCount: 0 });
  expect(list.find((session) => session.id === id)).not.toHaveProperty('lanes');
  expect((await api('patch', base, { bpm: 500 })).status).toBe(400);
  expect((await api('get', '/sessions?unknown=1')).status).toBe(400);
  expect((await api('delete', base)).status).toBe(200);
  expect((await api('get', base)).status).toBe(404);
  expect((await api('patch', base, { title: 'Revive' })).status).toBe(404);
});

const ffmpeg = await findFfmpeg();
const ffprobe = await findFfprobe();
it.skipIf(!ffmpeg || !ffprobe)('seeds from the active take and appends aligned stems without losing a concurrent import', async () => {
  await mkdir(PATHS.music, { recursive: true });
  const audioFilename = 'fixture.wav';
  const tone = await runFfmpegProcess({
    bin: ffmpeg,
    args: ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1', join(PATHS.music, audioFilename)],
  });
  expect(tone.ok).toBe(true);
  const track = await createTrack({ title: 'Example track', audioFilename });
  const { id } = await create({ title: 'New arrangement', trackId: track.id });
  const base = `/sessions/${id}`;
  const results = await Promise.all(['vocals', 'drums'].map((stemRole) => api('post', `${base}/import-track`, {
    trackId: track.id, stems: [{ audioFilename, stemRole }],
  })));
  expect(results.map((result) => result.status)).toEqual([200, 200]);
  const { lanes } = (await api('get', base)).body;
  expect(lanes).toHaveLength(3);
  expect(lanes.map(({ clips }) => clips[0])).toEqual(expect.arrayContaining(['vocals', 'drums'].map((stemRole) =>
    expect.objectContaining({ audioFilename, sourceTrackId: track.id, startSec: 0, durationSec: 1, stemRole }))));
  expect((await api('post', `${base}/import-track`, { trackId: track.id, stems: [{ audioFilename: '../fixture.wav', stemRole: 'lead' }] })).status).toBe(400);
});

it.skipIf(!ffmpeg || !ffprobe)('places a generated take as the only clip of its own lane', async () => {
  await mkdir(PATHS.music, { recursive: true });
  const audioFilename = 'generated.wav';
  const tone = await runFfmpegProcess({
    bin: ffmpeg,
    args: ['-y', '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000:duration=2', join(PATHS.music, audioFilename)],
  });
  expect(tone.ok).toBe(true);
  const track = await createTrack({ title: 'Generated lane', audioFilename });
  const lane = { id: 'lane-sc', name: 'Texture', kind: 'supercollider', scSource: 'Pbind(\\degree, 0)', clips: [] };
  const { id } = await create({ title: 'Generated', lanes: [lane, { id: 'lane-ai', name: 'Keys', kind: 'ai', clips: [] }] });
  const base = `/sessions/${id}`;

  const placed = await api('post', `${base}/import-track`, { trackId: track.id, laneId: 'lane-sc' });
  expect(placed.status).toBe(200);
  expect(placed.body.lanes).toHaveLength(2);
  expect(placed.body.lanes[0]).toMatchObject({
    id: 'lane-sc', kind: 'supercollider', scSource: lane.scSource,
    clips: [expect.objectContaining({ audioFilename, sourceTrackId: track.id, startSec: 0, durationSec: 2 })],
  });
  // A second take replaces the first rather than stacking clips.
  const again = await api('post', `${base}/import-track`, { trackId: track.id, laneId: 'lane-sc' });
  expect(again.body.lanes[0].clips).toHaveLength(1);
  expect(again.body.lanes[0].clips[0].id).not.toBe(placed.body.lanes[0].clips[0].id);

  expect((await api('post', `${base}/import-track`, { trackId: track.id, laneId: 'lane-missing' })).status).toBe(404);
  expect((await api('post', `${base}/import-track`, { trackId: track.id, laneId: 'lane-sc', stems: [{ audioFilename, stemRole: 'lead' }] })).status).toBe(400);
});

it('queues a frozen arrangement, opens its event stream and cancels only DAW jobs', async () => {
  const { id } = await create({ title: 'Bounce original' });
  const base = `/sessions/${id}`;
  expect((await api('post', `${base}/bounce`, { laneIds: ['missing'] })).status).toBe(400);
  const queued = await api('post', `${base}/bounce`, { range: { startSec: 1, endSec: 2 }, format: 'flac' });
  expect(queued.status).toBe(202);
  const { jobId } = queued.body;
  await api('patch', base, { title: 'Later revision' });
  expect(jobs.get(jobId)).toMatchObject({
    kind: 'daw-bounce', params: { arrangementVersion: 1, arrangement: { title: 'Bounce original' }, bounceOptions: { format: 'flac', scope: 'mix' } },
  });
  const events = await api('get', `/bounces/${jobId}/events`);
  expect(events.headers['content-type']).toMatch(/text\/event-stream/);
  expect(events.text).toContain('"type":"queued"');
  expect((await api('post', `/bounces/${jobId}/cancel`)).body).toEqual({ ok: true, status: 'canceled' });
  jobs.set('other', { kind: 'audio' });
  expect((await api('get', '/bounces/other/events')).status).toBe(404);
  expect((await api('post', '/bounces/other/cancel')).status).toBe(404);
  expect(cancelJob.mock.calls).toEqual([[jobId]]);
});

it('previews a Synth lane through the bounce renderer and reports source errors as requests', async () => {
  const source = 'import { note, song } from "portos-synth"; export default song({ bpm: 120, bars: 1 }, { lead: note("c4 e4 d4 g4") });';
  const rendered = await api('post', '/synth-render', { source });
  expect(rendered.status).toBe(200);
  expect(rendered.headers['content-type']).toMatch(/audio\/wav/);
  expect(rendered.text.slice(0, 4)).toBe('RIFF');
  expect(Number(rendered.headers['x-duration-seconds'])).toBeCloseTo(2, 1);

  const broken = await api('post', '/synth-render', { source: 'export default 1;' });
  expect(broken.status).toBe(422);
  expect(broken.body.code).toBe('DAW_SYNTH_RENDER_FAILED');
  expect((await api('post', '/synth-render', { source: ' ' })).status).toBe(400);
});
