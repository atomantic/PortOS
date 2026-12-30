vi.mock('../services/portosModelBenchmarks.js', () => ({
  modelComparisonBilling: provider => provider.id === 'ollama' ? 'local' : 'free',
  runPortosModelBenchmark: vi.fn(),
}));

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { closeLoopbackServer, request, startLoopbackServer } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { PATHS } from '../lib/paths.js';
import { createModelPerformanceBenchmarkRoutes } from './modelPerformanceBenchmarks.js';
import { runPortosModelBenchmark } from '../services/portosModelBenchmarks.js';

let dir;
let originalData;
let app;
let providerService;
let publicObservation;
let portosObservation;

beforeEach(async () => {
  vi.clearAllMocks();
  originalData = PATHS.data;
  dir = await mkdtemp(join(tmpdir(), 'portos-performance-benchmarks-test-'));
  PATHS.data = dir;
  const seed = JSON.parse(await readFile(join(PATHS.root, 'data.reference/model-comparison.json'), 'utf8'));
  publicObservation = seed.observations[0];
  portosObservation = {
    ...publicObservation,
    id: 'portos:00000000-0000-4000-8000-000000000001',
    benchmark: 'PortOS Task Bench v1 (deterministic)',
    billing: 'local',
  };
  providerService = {
    getAllProviders: vi.fn().mockResolvedValue({ providers: [
      { id: 'opencode-zen', name: 'OpenCode Zen', type: 'api', endpoint: 'https://opencode.ai/zen/v1', apiKey: 'example-private-key', envVars: { PRIVATE: 'example-secret' }, enabled: true, models: ['opencode/example-model'] },
      { id: 'disabled', enabled: false, models: ['hidden'] },
    ] }),
    fetchProviderModelCatalog: vi.fn().mockResolvedValue({ models: ['new-example-model'], contextWindows: {} }),
  };
  app = express();
  app.use(express.json());
  app.use('/performance', createModelPerformanceBenchmarkRoutes(providerService));
  app.use(errorMiddleware);
});

afterEach(async () => {
  PATHS.data = originalData;
  await rm(dir, { recursive: true, force: true });
});

it('shows only this machine’s PortOS runs and leaves provider discovery explicit', async () => {
  await writeFile(join(dir, 'model-comparison.json'), JSON.stringify({
    schemaVersion: 1,
    observations: [publicObservation, portosObservation],
  }));

  const result = await request(app).get('/performance');
  expect(result.status).toBe(200);
  expect(result.body.observations).toEqual([portosObservation]);
  expect(result.body.inventory).toEqual([{
    id: 'opencode-zen', name: 'OpenCode Zen', type: 'api', billing: 'free', canBenchmark: true,
    benchmarkUnavailableReason: null, canDiscover: true,
    models: [{ model: 'opencode/example-model', efforts: [] }],
  }]);
  expect(JSON.stringify(result.body)).not.toContain('example-private-key');
  expect(JSON.stringify(result.body)).not.toContain('example-secret');
  expect(providerService.fetchProviderModelCatalog).not.toHaveBeenCalled();
});

it('discovers and runs only after explicit Performance actions', async () => {
  runPortosModelBenchmark.mockResolvedValue({ observation: portosObservation, complete: true });

  const discovery = await request(app).post('/performance/discover').send({ providerId: 'opencode-zen' });
  expect(discovery.status).toBe(200);
  expect(discovery.body.models).toEqual([{ model: 'new-example-model', efforts: [] }]);
  expect(providerService.fetchProviderModelCatalog).toHaveBeenCalledTimes(1);

  const run = await request(app).post('/performance/run').send({ providerId: 'opencode-zen', model: 'opencode/example-model' });
  expect(run.status).toBe(200);
  expect(run.body).toEqual({ observation: portosObservation, complete: true });
  expect(runPortosModelBenchmark).toHaveBeenCalledWith(expect.objectContaining({
    provider: expect.objectContaining({ id: 'opencode-zen' }),
    model: 'opencode/example-model',
    effort: null,
    signal: expect.any(AbortSignal),
  }));

  expect((await request(app).post('/performance/run').send({ providerId: 'opencode-zen', model: 'not-configured' })).status).toBe(400);
  expect((await request(app).post('/performance/run').send({ providerId: 'disabled', model: 'hidden' })).status).toBe(400);
  expect(runPortosModelBenchmark).toHaveBeenCalledTimes(1);
});

const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

// A real HTTP server with the production error middleware and a socket-emitting app, so a hang-up goes through asyncHandler.
async function startRunServer() {
  const io = { emit: vi.fn() };
  const responseClosed = deferred();
  const server = express();
  server.set('io', io);
  server.use(express.json());
  server.use((_req, res, next) => {
    res.once('close', () => responseClosed.resolve());
    next();
  });
  server.use('/performance', createModelPerformanceBenchmarkRoutes(providerService));
  server.use(errorMiddleware);
  const listening = await startLoopbackServer(server);
  return {
    io,
    responseClosed: responseClosed.promise,
    port: listening.address().port,
    close: () => closeLoopbackServer(listening),
  };
}

// Sends a run request over a raw socket; the caller hangs up with `hangUp()` once the server has started work.
function postRun(port, body) {
  const req = http.request({
    host: '127.0.0.1',
    port,
    path: '/performance/run',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
  }, () => {});
  req.on('error', () => {});
  req.end(JSON.stringify(body));
  return req;
}

it('treats a client hang-up during the run as a cancel, not a 502 fault', async () => {
  const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  const cancelLog = deferred();
  const log = vi.spyOn(console, 'log').mockImplementation(message => {
    if (String(message).includes('Request canceled')) cancelLog.resolve();
  });
  const runStarted = deferred();
  runPortosModelBenchmark.mockImplementationOnce(({ signal }) => new Promise((_resolve, reject) => {
    runStarted.resolve();
    // Mirrors the service, which rejects with the abort reason (an AbortError) once the signal fires.
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const server = await startRunServer();
  try {
    const req = postRun(server.port, { providerId: 'opencode-zen', model: 'opencode/example-model' });
    await runStarted.promise;
    req.destroy();
    await server.responseClosed;
    await cancelLog.promise;

    expect(errorLog).not.toHaveBeenCalled();
    expect(server.io.emit).not.toHaveBeenCalledWith('error:occurred', expect.anything());
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Request canceled [POST /performance/run]'));
  } finally {
    await server.close();
    errorLog.mockRestore();
    log.mockRestore();
  }
});

it('starts no provider call when the client hangs up while the catalog lookup is pending', async () => {
  const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  const cancelLog = deferred();
  const log = vi.spyOn(console, 'log').mockImplementation(message => {
    if (String(message).includes('Request canceled')) cancelLog.resolve();
  });
  const lookupStarted = deferred();
  const lookup = deferred();
  providerService.fetchProviderModelCatalog.mockImplementationOnce(async () => {
    lookupStarted.resolve();
    await lookup.promise;
    return { models: ['new-example-model'], contextWindows: {} };
  });
  const server = await startRunServer();
  try {
    // 'new-example-model' is not configured yet, so the run first refreshes the catalog.
    const req = postRun(server.port, { providerId: 'opencode-zen', model: 'new-example-model' });
    await lookupStarted.promise;
    req.destroy();
    await server.responseClosed;
    lookup.resolve();
    await cancelLog.promise;

    expect(runPortosModelBenchmark).not.toHaveBeenCalled();
    expect(errorLog).not.toHaveBeenCalled();
    expect(server.io.emit).not.toHaveBeenCalledWith('error:occurred', expect.anything());
  } finally {
    await server.close();
    errorLog.mockRestore();
    log.mockRestore();
  }
});
