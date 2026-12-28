import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

vi.mock('../services/modelDeduplication.js', () => ({ rectifyModelDuplicates: vi.fn() }));
const deduplication = await import('../services/modelDeduplication.js');

const lifecycle = vi.hoisted(() => ({ onDisconnect: null, stopRun: vi.fn(async () => true) }));

vi.mock('../services/systemResources.js', () => ({
  getSystemResourceReport: vi.fn(),
  getTrackedModelInventory: vi.fn(),
  triageSystemResources: vi.fn(),
}));
vi.mock('../lib/sseDownload.js', () => ({
  onClientDisconnect: vi.fn((_req, _res, callback) => { lifecycle.onDisconnect = callback; }),
}));
vi.mock('../services/runner.js', () => ({
  stopRun: lifecycle.stopRun,
}));

vi.mock('../services/spaceRecovery/spaceRecovery.js', () => ({
  peekSpaceRecovery: vi.fn(() => ({ level: 'low', plan: null })), refreshSpacePlan: vi.fn(), recoverSpace: vi.fn(async () => ({ recovery: { results: [] }, state: {} })),
}));
vi.mock('../services/spaceRecovery/diskReclaim.js', () => ({
  listDiskReclaim: vi.fn(async () => ({ categories: [] })),
  freeDiskReclaimCategory: vi.fn(async (id) => ({ result: { id, status: 'cleared' }, catalog: { categories: [] } })),
}));
const reclaim = await import('../services/spaceRecovery/diskReclaim.js');
vi.mock('../services/cos/cosState.js', () => ({ loadConfig: vi.fn(async () => ({ resourceGuard: {} })) }));
const space = await import('../services/spaceRecovery/spaceRecovery.js');
vi.mock('../services/apps.js', () => ({ getActiveApps: vi.fn(async () => []) }));
vi.mock('../lib/spotlightIndexing.js', async (importOriginal) => ({ ...(await importOriginal()), checkSpotlightIndexing: vi.fn(async () => ({ supported: false })) }));
vi.mock('../lib/backup/timeMachineQuickExclusions.js', () => ({
  checkTimeMachineExclusions: vi.fn(async () => ({ supported: true, folders: [] })),
  addTimeMachineExclusions: vi.fn(async () => ({ supported: true, folders: [] })),
  includeInTimeMachine: vi.fn(async () => ({ supported: true, folders: [] })),
}));
const timeMachine = await import('../lib/backup/timeMachineQuickExclusions.js');
const apps = await import('../services/apps.js');
const spotlight = await import('../lib/spotlightIndexing.js');

const resources = await import('../services/systemResources.js');
const { default: routes } = await import('./systemResources.js');

const makeApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/system-resources', routes);
  app.use(errorMiddleware);
  return app;
};

describe('system resources routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    lifecycle.onDisconnect = null;
  });

  it('checks Spotlight across the PortOS checkout, its data, every active app checkout and every harness state folder', async () => {
    apps.getActiveApps.mockResolvedValue([
      { id: 'a1', name: 'Example App', repoPath: '/example/code/example-app' },
      { id: 'a2', name: 'No Checkout' },
    ]);
    const response = await request(makeApp()).post('/api/system-resources/spotlight').send({});
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ supported: false });
    const { dirs } = spotlight.checkSpotlightIndexing.mock.calls[0][0];
    expect(dirs.slice(0, 4).map((d) => d.label)).toEqual(['PortOS', 'PortOS data', 'Example App', 'PortOS runtimes']);
    expect(dirs[2].path).toBe('/example/code/example-app');
    expect(dirs.filter((d) => d.kind === 'tool').map((d) => d.label)).toEqual(expect.arrayContaining(['Claude Code', 'Codex', 'OpenCode']));
  });

  it('reads space recovery without a scan and recovers only allowlisted ids', async () => {
    const base = '/api/system-resources/recovery';
    expect((await request(makeApp()).get(base)).body).toEqual({ level: 'low', plan: null });
    expect(space.refreshSpacePlan).not.toHaveBeenCalled();
    for (const ids of [[], ['/example/home'], ['cache:../documents'], ['data:videos']]) {
      expect((await request(makeApp()).post(base).send({ ids })).status).toBe(400);
    }
    expect(space.recoverSpace).not.toHaveBeenCalled();
    expect((await request(makeApp()).post(base).send({ ids: ['cache:uv'] })).status).toBe(200);
    expect(space.recoverSpace).toHaveBeenCalledExactlyOnceWith(['cache:uv'], { config: { resourceGuard: {} } });
  });

  it('scans reclaim categories on request and frees only allowlisted ids', async () => {
    const base = '/api/system-resources/reclaim';
    expect((await request(makeApp()).post(`${base}/scan`).send({})).body).toEqual({ categories: [] });
    for (const body of [{}, { id: '/etc' }, { id: '..%2F..' }, { id: 'data:../x' }, { id: 'cache:uv', path: '/x' }]) {
      expect((await request(makeApp()).post(base).send(body)).status).toBe(400);
    }
    expect(reclaim.freeDiskReclaimCategory).not.toHaveBeenCalled();
    expect((await request(makeApp()).post(base).send({ id: 'data-cache:lane-health' })).status).toBe(200);
    expect(reclaim.freeDiskReclaimCategory).toHaveBeenCalledExactlyOnceWith('data-cache:lane-health');
  });

  it('checks exclusions explicitly and accepts only server-issued folder IDs for adding', async () => {
    const base = '/api/system-resources/time-machine';
    expect((await request(makeApp()).post(`${base}/check`).send({})).status).toBe(200);
    expect(timeMachine.checkTimeMachineExclusions).toHaveBeenCalledTimes(1);
    expect(timeMachine.addTimeMachineExclusions).not.toHaveBeenCalled();
    expect((await request(makeApp()).post(`${base}/exclusions`).send({ ids: ['/example/cache'] })).status).toBe(400);
    expect(timeMachine.addTimeMachineExclusions).not.toHaveBeenCalled();
    const ids = ['a'.repeat(64)];
    expect((await request(makeApp()).post(`${base}/exclusions`).send({ ids })).status).toBe(200);
    expect(timeMachine.addTimeMachineExclusions).toHaveBeenCalledExactlyOnceWith(ids, expect.objectContaining({ installRoot: expect.any(String) }));
    expect((await request(makeApp()).post(`${base}/inclusions`).send({ id: '/example/data' })).status).toBe(400);
    expect((await request(makeApp()).post(`${base}/inclusions`).send({ id: ids[0] })).status).toBe(200);
    expect(timeMachine.includeInTimeMachine).toHaveBeenCalledExactlyOnceWith(ids[0], expect.objectContaining({ installRoot: expect.any(String) }));
  });

  it('runs a fresh report only when explicitly requested', async () => {
    resources.getSystemResourceReport.mockResolvedValue({ generatedAt: '2026-08-16T00:00:00.000Z' });
    const response = await request(makeApp()).post('/api/system-resources/report').send({});
    expect(response.status).toBe(200);
    expect(resources.getSystemResourceReport).toHaveBeenCalledWith({ force: true });
  });

  // The manifest read is the one route here that runs no scan — that is what lets
  // Models → Status call it on arrival. A regression that routed it through the
  // report instead would put a multi-store disk walk on every page load.
  it('serves the tracked model inventory without touching the scan', async () => {
    resources.getTrackedModelInventory.mockResolvedValue({
      inventorySource: 'manifest',
      reconciledAt: '2026-08-16T00:00:00.000Z',
      models: { downloaded: [], loaded: [], totals: {} },
    });
    const response = await request(makeApp()).get('/api/system-resources/models/manifest');
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ inventorySource: 'manifest' });
    expect(resources.getSystemResourceReport).not.toHaveBeenCalled();
  });

  it('rejects report input instead of accepting filesystem hints', async () => {
    const response = await request(makeApp()).post('/api/system-resources/report').send({ path: '/example' });
    expect(response.status).toBe(400);
    expect(resources.getSystemResourceReport).not.toHaveBeenCalled();
  });

  it('normalizes optional picker values before AI triage', async () => {
    resources.triageSystemResources.mockResolvedValue({ triage: { summary: 'Healthy' } });
    const response = await request(makeApp()).post('/api/system-resources/triage').send({
      providerId: 'codex',
      model: '  ',
      effort: '',
    });
    expect(response.status).toBe(200);
    expect(resources.triageSystemResources).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'codex',
      model: undefined,
      effort: undefined,
      onRunCreated: expect.any(Function),
      onRunSettled: expect.any(Function),
    }));
  });

  it('stops active and late-created AI runs after a client disconnect', async () => {
    let hooks;
    resources.triageSystemResources.mockImplementation(async (input) => {
      hooks = input;
      input.onRunCreated('run-active');
      return { triage: { summary: 'Healthy' } };
    });

    const response = await request(makeApp()).post('/api/system-resources/triage').send({ providerId: 'codex' });
    expect(response.status).toBe(200);

    lifecycle.onDisconnect();
    hooks.onRunCreated('run-late');
    await Promise.resolve();

    expect(lifecycle.stopRun).toHaveBeenCalledWith('run-active');
    expect(lifecycle.stopRun).toHaveBeenCalledWith('run-late');
    hooks.onRunSettled('run-active');
    hooks.onRunSettled('run-late');
  });

  it('rejects unsupported effort and unknown fields', async () => {
    const badEffort = await request(makeApp()).post('/api/system-resources/triage').send({
      providerId: 'codex', effort: 'turbo',
    });
    const extra = await request(makeApp()).post('/api/system-resources/triage').send({
      providerId: 'codex', path: '/private/example',
    });
    expect(badEffort.status).toBe(400);
    expect(extra.status).toBe(400);
    expect(resources.triageSystemResources).not.toHaveBeenCalled();
  });
});

it('validates duplicate requests and replaces a verified weight through the route', async () => {
  const fs = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const actual = await vi.importActual('../services/modelDeduplication.js');
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'dedupe-route-')));
  const local = join(root, 'local');
  const external = join(root, 'pinokio');
  await fs.mkdir(local);
  await fs.mkdir(external);
  const sourcePath = join(local, 'example.gguf');
  const targetPath = join(external, 'example.gguf');
  const bytes = Buffer.alloc(10 * 1024 * 1024, 3);
  await fs.writeFile(sourcePath, bytes);
  await fs.writeFile(targetPath, bytes);
  deduplication.rectifyModelDuplicates.mockImplementation((pairs) => actual.rectifyModelDuplicates(pairs, {
    roots: { local: [local], external: [external] },
  }));
  const app = makeApp();
  const invalid = await request(app).post('/api/system-resources/duplicates/rectify').send({ pairs: [] });
  expect(invalid.status).toBe(400);
  const badMode = await request(app).post('/api/system-resources/duplicates/rectify').send({
    pairs: [{ sourcePath, targetPath }], mode: 'symlink',
  });
  expect(badMode.status).toBe(400);
  const escaped = await request(app).post('/api/system-resources/duplicates/rectify').send({
    pairs: [{ sourcePath, targetPath: join(root, 'outside.gguf') }],
  });
  expect(escaped.status).toBe(400);
  const result = await request(app).post('/api/system-resources/duplicates/rectify').send({
    pairs: [{ sourcePath, targetPath }],
  });
  expect(result.status).toBe(200);
  expect(result.body.success).toBe(true);
  expect((await fs.stat(sourcePath)).ino).toBe((await fs.stat(targetPath)).ino);
  await fs.rm(root, { recursive: true, force: true });
});
