import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const world = vi.hoisted(() => ({
  imageDir: '',
  images: [],
  probes: 0,
  sidecarActive: 0,
  sidecarMaxActive: 0,
  sidecarCalls: 0,
  failCall: null,
  stepMs: 0,
  throwCall: null,
  attached: [],
  errors: [],
  depthSaved: 0,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal();
  // Only the depth venv path reports as present; no real runtime is touched.
  return { ...actual, existsSync: (p) => String(p).includes('venv-depth-map') || actual.existsSync(p) };
});
vi.mock('../../lib/childProcess.js', () => ({
  // The probe is a child process: it answers on a later tick, as a real one does.
  execFile: (...args) => {
    world.probes += 1;
    setImmediate(() => args.at(-1)(null, { stdout: '{"ready":true}\n', stderr: '' }));
  },
}));
vi.mock('../../lib/hfCache.js', () => ({ findCachedRepoFiles: vi.fn(async () => ['/hf/snapshot/config.json', '/hf/snapshot/model.safetensors']) }));
vi.mock('../../lib/runtimeEnv.js', async (original) => ({ ...await original(), usesInstallSidecars: () => true }));
vi.mock('../../lib/pathSafety.js', async (original) => ({
  ...await original(),
  resolveImageInputPath: (key) => (key ? join(world.imageDir, key) : null),
}));
// Stand-in for scripts/ml/run_depth_map.py at the process boundary: a left-to-right ramp at the requested size.
vi.mock('../../lib/sidecarProcess.js', async (original) => ({
  ...await original(),
  runSidecarProcess: vi.fn(async ({ args }) => {
    const { writeFileSync } = await import('node:fs');
    const arg = (name) => args[args.indexOf(name) + 1];
    const call = ++world.sidecarCalls;
    world.sidecarActive += 1;
    if (world.stepMs) vi.setSystemTime(Date.now() + world.stepMs);
    world.sidecarMaxActive = Math.max(world.sidecarMaxActive, world.sidecarActive);
    try {
      // The process runs for a while: other requests get their turn while it is alive.
      await new Promise((resolve) => setImmediate(resolve));
      if (call === world.throwCall) throw new Error('runner crashed');
      if (call === world.failCall) return { ok: false, reason: 'the runner refused the image' };
      const width = Number(arg('--output-width'));
      const height = Number(arg('--output-height'));
      const out = Buffer.alloc(width * height * 2);
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) out.writeUInt16LE(Math.round((x / (width - 1)) * 65535), (y * width + x) * 2);
      writeFileSync(arg('--output'), out);
      return { ok: true, stdout: `RESULT:${JSON.stringify({ ok: true, device: 'cpu' })}\n` };
    } finally {
      world.sidecarActive -= 1;
    }
  }),
}));
vi.mock('../imageGen/localGallery.js', () => ({
  saveUploadedGalleryImage: vi.fn(async () => ({ filename: `depth-${++world.depthSaved}.png` })),
}));
vi.mock('../catalogDB/ingredients.js', () => ({ getIngredient: vi.fn(async (id) => ({ id, name: 'Lamp', type: 'object' })) }));
vi.mock('../catalogDB/identityAccess.js', () => ({ assertCatalogIdentityWritable: vi.fn(async () => {}) }));
vi.mock('../catalogDB/media.js', () => ({
  listMediaForIngredient: vi.fn(async () => world.images),
  attachGeneratedMedia: vi.fn(async (ingredientId, filename, row) => { world.attached.push({ ingredientId, filename, row }); }),
  attachSurfaceMapMedia: vi.fn(),
  updateMediaLibrary: vi.fn(),
}));
vi.mock('../../lib/errorHandler.js', async (original) => ({
  ...await original(),
  emitErrorEvent: vi.fn((_req, error) => { world.errors.push(error); }),
}));

// Reloaded per test: the runtime's probe verdict and the run queue are module state.
let generateCatalogSurfaceMap;
let listLocalDepthRuns;
let __testing;

const ID = 'lamp-0001-0000-0000-000000000000';
const KEYS = Array.from({ length: 10 }, (_, i) => `view-${i}.png`);
const GROUP_STEP_MS = 30_000;
let logSpy;

beforeAll(async () => {
  world.imageDir = mkdtempSync(join(tmpdir(), 'surface-map-test-'));
  for (const key of KEYS) {
    const data = Buffer.alloc(64 * 48 * 3, 128);
    await sharp(data, { raw: { width: 64, height: 48, channels: 3 } }).png().toFile(join(world.imageDir, key));
  }
});

afterAll(() => rmSync(world.imageDir, { recursive: true, force: true }));

beforeEach(async () => {
  vi.resetModules();
  ({ generateCatalogSurfaceMap, listLocalDepthRuns, __testing } = await import('./catalogSurfaceMaps.js'));
  world.images = KEYS.map((mediaKey) => ({ mediaKey, kind: 'portrait', deleted: false }));
  world.probes = 0;
  world.sidecarActive = 0;
  world.sidecarMaxActive = 0;
  world.sidecarCalls = 0;
  world.failCall = null;
  world.throwCall = null;
  world.stepMs = 0;
  world.attached.length = 0;
  world.errors.length = 0;
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.allSettled([...__testing.localRuns.values()]);
  logSpy.mockRestore();
});

const requestDepth = (mediaKey) => generateCatalogSurfaceMap(ID, { mediaKey, type: 'depth', mode: 'local-depth' });
const finished = () => Promise.all([...__testing.localRuns.values()]);

describe('generateCatalogSurfaceMap local depth', () => {
  it('runs ten images one depth process at a time and files a map for each', async () => {
    const started = await Promise.all(KEYS.map(requestDepth));
    expect(started).toEqual(KEYS.map(() => expect.objectContaining({
      started: true,
      local: true,
      serverEpoch: __testing.getServerEpoch(),
      runId: expect.any(String),
      revision: expect.any(Number),
      startedAt: expect.any(Number),
    })));
    expect(new Set(started.map((s) => s.runId)).size).toBe(KEYS.length);
    expect(started.map((s) => s.revision)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    await finished();
    expect(world.sidecarCalls).toBe(10);
    expect(world.sidecarMaxActive).toBe(1);
    expect(world.attached.map((a) => a.row.library.derivedFrom.mediaKey).sort()).toEqual([...KEYS].sort());
    expect(world.attached.every((a) => a.row.role === 'map:depth')).toBe(true);
    expect(world.errors).toEqual([]);
  });

  it('checks the package once for the group, even when the group outlasts the 60 s probe window', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // Each run takes 30 s of model time, so the group spans well past the 60 s probe window.
    world.stepMs = GROUP_STEP_MS;

    await Promise.all(KEYS.map(requestDepth));
    await finished();
    expect(world.sidecarCalls).toBe(10);
    expect(world.probes).toBe(1);
    expect(world.attached).toHaveLength(10);
    expect(world.errors).toEqual([]);
  });

  it('reports a failed estimate in the middle and still files the rest', async () => {
    world.failCall = 3;
    world.throwCall = 6;
    await Promise.all(KEYS.map(requestDepth));
    await finished();
    expect(world.attached).toHaveLength(8);
    expect(world.errors).toHaveLength(2);
    expect(world.errors.map((e) => e.code)).toEqual(['DEPTH_MAP_FAILED', 'DEPTH_MAP_FAILED']);
    expect(world.errors[0].message).toContain('the runner refused the image');
    expect(world.errors[1].message).toContain('runner crashed');
    expect(world.probes).toBe(1);
    expect(world.sidecarMaxActive).toBe(1);
  });

  it('runs a repeated request for the same image once, including while it waits in the queue', async () => {
    const [first, duplicate, other] = await Promise.all([requestDepth(KEYS[0]), requestDepth(KEYS[0]), requestDepth(KEYS[1])]);
    expect(duplicate).toEqual(first);
    expect(other.runId).not.toBe(first.runId);
    expect(other.revision).toBeGreaterThan(first.revision);
    await finished();
    expect(world.sidecarCalls).toBe(2);
    expect(world.attached.map((a) => a.row.library.derivedFrom.mediaKey)).toEqual([KEYS[0], KEYS[1]]);
  });

  it('emits correlated local-depth running, completion, and failure events on catalogEvents', async () => {
    const { catalogEvents } = await import('./catalogEvents.js');
    const events = [];
    const listener = (payload) => events.push(payload);
    catalogEvents.on('local-depth', listener);
    try {
      world.failCall = 2;
      const [firstAck, secondAck] = await Promise.all([requestDepth(KEYS[0]), requestDepth(KEYS[1])]);
      await finished();
      expect(events).toEqual([
        expect.objectContaining({
          serverEpoch: firstAck.serverEpoch,
          runId: firstAck.runId,
          revision: firstAck.revision,
          ingredientId: ID,
          mediaKey: KEYS[0],
          status: 'running',
          startedAt: expect.any(Number),
        }),
        expect.objectContaining({
          serverEpoch: secondAck.serverEpoch,
          runId: secondAck.runId,
          revision: secondAck.revision,
          ingredientId: ID,
          mediaKey: KEYS[1],
          status: 'running',
          startedAt: expect.any(Number),
        }),
        expect.objectContaining({
          serverEpoch: firstAck.serverEpoch,
          runId: firstAck.runId,
          revision: expect.any(Number),
          ingredientId: ID,
          mediaKey: KEYS[0],
          status: 'completed',
          filename: expect.stringMatching(/^depth-\d+\.png$/),
          check: { ok: true, reasons: [] },
        }),
        expect.objectContaining({
          serverEpoch: secondAck.serverEpoch,
          runId: secondAck.runId,
          revision: expect.any(Number),
          ingredientId: ID,
          mediaKey: KEYS[1],
          status: 'failed',
          error: expect.stringContaining('the runner refused the image'),
        }),
      ]);
      expect(events[2].revision).toBeGreaterThan(firstAck.revision);
      expect(events[3].revision).toBeGreaterThan(secondAck.revision);
    } finally {
      catalogEvents.off('local-depth', listener);
    }
  });

  it('tracks active runs and bounded short-TTL recent outcomes in listLocalDepthRuns', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    world.failCall = 2;

    await Promise.all([requestDepth(KEYS[0]), requestDepth(KEYS[1])]);
    expect(listLocalDepthRuns(ID).runs).toEqual([
      expect.objectContaining({ ingredientId: ID, mediaKey: KEYS[0], status: 'running', startedAt: 1_000_000 }),
      expect.objectContaining({ ingredientId: ID, mediaKey: KEYS[1], status: 'running', startedAt: 1_000_000 }),
    ]);
    expect(listLocalDepthRuns('other-ingredient').runs).toEqual([]);

    await finished();
    const settled = listLocalDepthRuns(ID).runs;
    expect(settled).toEqual([
      expect.objectContaining({
        ingredientId: ID,
        mediaKey: KEYS[1],
        status: 'failed',
        error: expect.stringContaining('the runner refused the image'),
        endedAt: expect.any(Number),
      }),
      expect.objectContaining({
        ingredientId: ID,
        mediaKey: KEYS[0],
        status: 'completed',
        filename: expect.stringMatching(/^depth-\d+\.png$/),
        check: { ok: true, reasons: [] },
        endedAt: expect.any(Number),
      }),
    ]);

    // Retrying a failed image replaces the stale failure once it starts and settles.
    world.failCall = null;
    await requestDepth(KEYS[1]);
    expect(listLocalDepthRuns(ID).runs.filter((r) => r.mediaKey === KEYS[1])).toEqual([
      expect.objectContaining({ ingredientId: ID, mediaKey: KEYS[1], status: 'running' }),
    ]);
    await finished();
    expect(listLocalDepthRuns(ID).runs.find((r) => r.mediaKey === KEYS[1])).toEqual(
      expect.objectContaining({ ingredientId: ID, mediaKey: KEYS[1], status: 'completed' }),
    );

    // Recent outcomes expire after the 10-minute TTL.
    expect(listLocalDepthRuns(ID, Date.now() + 10 * 60 * 1000).runs).toEqual([]);
  });

  it('caps recent terminal outcomes at 20 entries', async () => {
    const ids = ['ing-a', 'ing-b', 'ing-c'];
    for (const ingredientId of ids) {
      await Promise.all(KEYS.slice(0, 8).map((mediaKey) => generateCatalogSurfaceMap(ingredientId, { mediaKey, type: 'depth', mode: 'local-depth' })));
    }
    await finished();
    const total = ids.reduce((sum, ingredientId) => sum + listLocalDepthRuns(ingredientId).runs.length, 0);
    expect(total).toBe(20);
  });

  it('rotates serverEpoch and resets revision across a new server lifetime', async () => {
    const first = await requestDepth(KEYS[0]);
    await finished();
    const beforeRestart = listLocalDepthRuns(ID);
    expect(beforeRestart.serverEpoch).toBe(first.serverEpoch);
    expect(beforeRestart.revision).toBeGreaterThan(0);

    __testing.resetLocalDepthRuns();
    const afterRestart = listLocalDepthRuns(ID);
    expect(afterRestart.serverEpoch).not.toBe(first.serverEpoch);
    expect(afterRestart.revision).toBe(0);
    expect(afterRestart.runs).toEqual([]);

    const retry = await requestDepth(KEYS[0]);
    expect(retry.serverEpoch).toBe(afterRestart.serverEpoch);
    expect(retry.revision).toBe(1);
    await finished();
  });
});
