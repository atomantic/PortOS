import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../lib/mockPathsDataRoot.js';
import { request, waitForAbort } from '../lib/testHelper.js';

const root = () => lazyTempDataRoot('tracks-stems-route-');
const music = () => join(root(), 'music');
vi.mock('../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: root }));
vi.mock('../services/tracks/index.js', async (importOriginal) => ({ ...await importOriginal(), getTrack: vi.fn() }));
vi.mock('../services/stemSeparation/demucsRuntime.js', () => ({ ensureDemucsRuntime: async () => 'fixture-python' }));
vi.mock('../lib/cudaCapability.js', () => ({ getCudaCapability: async () => ({ status: 'unavailable' }) }));
vi.mock('../lib/streamingSpawn.js', () => ({ runStreamingCommand: vi.fn() }));

const { authGate, hostControlRouteGate } = await import('../services/authGate.js');
const { createSession, setPassword } = await import('../services/auth.js');
const { getTrack } = await import('../services/tracks/index.js');
const { runStreamingCommand } = await import('../lib/streamingSpawn.js');
const { default: tracksRoutes } = await import('./tracks.js');

const tracks = '/api/tracks';
const activePath = `${tracks}/track-1/stems`;
const alternatePath = `${tracks}/track-2/stems`;
const jobUrl = (jobId, action) => `${tracks}/stems/separate/${jobId}/${action}`;
const terminal = (response) => response.text.trim().split('\n\n').map((line) => JSON.parse(line.slice('data: '.length)));

const renders = [
  { id: 'current', audioFilename: 'current.wav' },
  { id: 'previous', audioFilename: 'previous.wav' },
];

function appFor(remoteAddress) {
  const app = express();
  if (remoteAddress) {
    app.use((req, _res, next) => {
      Object.defineProperty(req.socket, 'remoteAddress', { value: remoteAddress });
      next();
    });
  }
  app.use(authGate, hostControlRouteGate, express.json());
  app.use(tracks, tracksRoutes);
  app.use(errorMiddleware);
  return app;
}

async function demucsDouble(_bin, args, onLine) {
  const out = args[args.indexOf('-o') + 1];
  const model = args[args.indexOf('-n') + 1];
  const dir = join(out, model, 'track');
  const filenames = args.includes('--two-stems=vocals')
    ? ['vocals', 'no_vocals']
    : ['vocals', 'drums', 'bass', 'other', ...(model === 'htdemucs_6s' ? ['guitar', 'piano'] : [])];
  onLine('25%|');
  await mkdir(dir, { recursive: true });
  await Promise.all(filenames.map((stem) => writeFile(join(dir, `${stem}.wav`), `fixture ${stem}`)));
  onLine('100%|');
  return { success: true };
}

let revision = 0;
let app;
beforeEach(async () => {
  revision++;
  app = appFor();
  await mkdir(music(), { recursive: true });
  await Promise.all([
    writeFile(join(music(), 'current.wav'), `live render ${revision}`),
    writeFile(join(music(), 'duplicate.wav'), `live render ${revision}`),
    writeFile(join(music(), 'previous.wav'), `older render ${revision}`),
  ]);
  getTrack.mockImplementation(async (id) => id === 'track-1'
    ? { id, audioFilename: 'current.wav', renders }
    : { id, audioFilename: 'duplicate.wav' });
  runStreamingCommand.mockReset().mockImplementation(demucsDouble);
});
afterAll(cleanupTempDataRoots);

describe('Track stem separation routes', () => {
  it('rejects invalid modes, malformed render queries and unknown renders', async () => {
    const invalid = await request(app).post(`${activePath}/separate`).send({ mode: '9-stem' });
    expect(invalid.status).toBe(400);
    expect((await request(app).get(`${activePath}?renderId=current&renderId=previous`)).status).toBe(400);
    expect((await request(app).post(`${activePath}/separate`).send({ mode: '6-stem', renderId: 'missing' })).status).toBe(404);
    expect(runStreamingCommand).not.toHaveBeenCalled();
  });

  it('runs the pinned sidecar with server secrets removed from its environment', async () => {
    const secrets = ['PORTOS_API_TOKEN', 'PGPASSWORD', 'PRIVACY_VAULT_KEY'];
    for (const name of secrets) vi.stubEnv(name, 'fixture-secret');
    try {
      const started = await request(app).post(`${activePath}/separate`).send({ mode: 'vocals-2' });
      await request(app).get(jobUrl(started.body.jobId, 'events'));
      const [, args, , { env }] = runStreamingCommand.mock.calls[0];
      expect(args[0]).toMatch(/separate_demucs\.py$/);
      expect(args[args.indexOf('--revision') + 1]).toMatch(/^[0-9a-f]{40}$/);
      expect(env.PYTORCH_ENABLE_MPS_FALLBACK).toBe('1');
      for (const name of secrets) expect(env).not.toHaveProperty(name);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ['vocals-2', 'htdemucs_ft', ['instrumental', 'vocals']],
    ['4-stem', 'htdemucs_ft', ['bass', 'drums', 'other', 'vocals']],
    ['6-stem', 'htdemucs_6s', ['bass', 'drums', 'guitar', 'other', 'piano', 'vocals']],
  ])('publishes all %s outputs and reuses them across filenames', async (mode, model, names) => {
    const first = await request(app).post(`${activePath}/separate`).send({ mode });
    expect(first.status).toBe(202);
    const frames = terminal(await request(app).get(jobUrl(first.body.jobId, 'events')));
    expect(frames.at(-1)).toMatchObject({ type: 'complete', mode });
    const { stems } = frames.at(-1);
    expect(Object.keys(stems).sort()).toEqual(names);
    for (const name of names) {
      const bytes = await readFile(join(music(), stems[name]), 'utf8');
      expect(bytes).toBe(`fixture ${name === 'instrumental' ? 'no_vocals' : name}`);
    }
    const [, args] = runStreamingCommand.mock.calls[0];
    expect(args[args.indexOf('-n') + 1]).toBe(model);
    expect(args.includes('--two-stems=vocals')).toBe(mode === 'vocals-2');
    const cached = await request(app).post(`${alternatePath}/separate`).send({ mode });
    expect(cached.body).toMatchObject({ jobId: expect.any(String), cached: true, stems });
    expect(runStreamingCommand).toHaveBeenCalledTimes(1);
    expect((await request(app).get(activePath)).body).toEqual({ renderId: 'current', modes: { [mode]: stems }, active: [] });
    expect((await request(app).get(`${activePath}?renderId=previous`)).body.modes).toEqual({});

    await unlink(join(music(), stems.vocals));
    expect((await request(app).get(activePath)).body.modes).toEqual({});
    const retry = await request(app).post(`${activePath}/separate`).send({ mode });
    expect(retry.body.cached).toBeUndefined();
    expect(terminal(await request(app).get(jobUrl(retry.body.jobId, 'events'))).at(-1).type).toBe('complete');
    expect(runStreamingCommand).toHaveBeenCalledTimes(2);
  });

  it('reuses a running render-and-mode job, streams progress, and cancels without publishing', async () => {
    const started = Promise.withResolvers();
    runStreamingCommand.mockImplementation(async (_bin, _args, onLine, { signal }) => {
      onLine('40%|');
      started.resolve();
      await waitForAbort(signal);
      return { success: false, error: 'cancelled' };
    });
    const kickoff = await request(app).post(`${activePath}/separate`).send({ mode: '6-stem', renderId: 'current' });
    const { jobId } = kickoff.body;
    await started.promise;
    const stream = Promise.resolve(request(app).get(jobUrl(jobId, 'events')));
    try {
      const reused = await request(app).post(`${activePath}/separate`).send({ mode: '6-stem' });
      expect(reused.body).toEqual({ jobId, reused: true });
      expect((await request(app).get(activePath)).body.active).toEqual([{ mode: '6-stem', jobId }]);
      expect((await request(app).post(jobUrl(jobId, 'cancel'))).body).toEqual({ ok: true });
      expect(terminal(await stream)).toEqual([
        expect.objectContaining({ type: 'progress', stage: 'separating', percent: 40 }),
        { type: 'canceled' },
      ]);
    } finally {
      await request(app).post(jobUrl(jobId, 'cancel'));
    }
    expect((await request(app).get(activePath)).body).toMatchObject({ modes: {}, active: [] });
    expect((await request(app).post(jobUrl(jobId, 'cancel'))).status).toBe(409);
    expect(runStreamingCommand).toHaveBeenCalledTimes(1);
  });

  it('requires host authority for kickoff and cancel while accepting an agent session', async () => {
    const remote = appFor('192.0.2.12');
    const started = Promise.withResolvers();
    runStreamingCommand.mockImplementation(async (_bin, _args, _onLine, { signal }) => {
      started.resolve();
      await waitForAbort(signal);
      return { success: false, error: 'cancelled' };
    });
    const denied = await request(remote).post(`${activePath}/separate`).send({ mode: '4-stem' });
    expect(denied.status).toBe(403);
    expect((await request(remote).post(jobUrl('missing', 'cancel'))).status).toBe(403);
    expect(runStreamingCommand).not.toHaveBeenCalled();

    await setPassword({ newPassword: 'test-instance-password' });
    const { token } = await createSession({ label: 'agent' });
    const kickoff = await request(remote).post(`${activePath}/separate`)
      .set('Authorization', `Bearer ${token}`).send({ mode: '4-stem' });
    expect(kickoff.status).toBe(202);
    await started.promise;
    const { jobId } = kickoff.body;
    const events = Promise.resolve(request(remote).get(jobUrl(jobId, 'events')).set('Authorization', `Bearer ${token}`));
    try {
      expect((await request(remote).post(jobUrl(jobId, 'cancel')).set('Authorization', 'Bearer invalid')).status).toBe(401);
    } finally {
      const canceled = await request(remote).post(jobUrl(jobId, 'cancel')).set('Authorization', `Bearer ${token}`);
      expect(canceled.status).toBe(200);
    }
    expect(terminal(await events).at(-1)).toEqual({ type: 'canceled' });
  });
});
