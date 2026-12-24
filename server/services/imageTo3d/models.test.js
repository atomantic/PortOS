import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { posixPath } from '../../lib/testHelper.js';

const { rm, writeFile } = vi.hoisted(() => ({
  rm: vi.fn(() => Promise.resolve()),
  writeFile: vi.fn(() => Promise.resolve()),
}));

vi.mock('../../lib/fileUtils.js', () => ({
  PATHS: { imageTo3d: '/mock/data/image-to-3d' },
  resolveGalleryImage: vi.fn((filename) => (
    filename === 'missing.png' ? null : `/mock/data/images/${filename}`
  )),
  ensureDir: vi.fn(() => Promise.resolve()),
  rmGuarded: rm,
  writeFileGuarded: writeFile,
}));

vi.mock('./targets.js', () => ({
  DEFAULT_IMAGE_TO_3D_TARGET: 'trellis2',
  detectHostCapabilities: vi.fn(() => ({ appleSilicon: true, unifiedMemoryGb: 128, cuda: false })),
  resolveTarget: vi.fn((id) => (
    id === 'trellis2'
      ? { targetId: 'trellis2', target: { id: 'trellis2', label: 'TRELLIS.2' }, available: true, reason: null }
      : { targetId: id, target: null, available: false, reason: 'unknown-target' }
  )),
  renderOptionSupportFor: vi.fn(() => null),
}));

vi.mock('./trellis2.js', () => ({
  isTrellis2Installed: vi.fn(() => true),
  // The runner returns a { promise, kill } pair (see runTrellis2Generate).
  runTrellis2Generate: vi.fn(() => ({
    promise: Promise.resolve({ assetPath: '/mock/data/image-to-3d/x/model.glb' }),
    kill: vi.fn(),
  })),
}));

// The render spawns with the central HF child env (#3032). Mock the resolver
// so the suite doesn't pull in the real settings store (which needs PATHS.data, and
// this suite mocks fileUtils down to `imageTo3d` alone).
vi.mock('../hfToken.js', () => ({
  hfChildEnv: vi.fn(async () => ({ HF_TOKEN: 'hf_from_store', HUGGINGFACE_HUB_TOKEN: 'hf_from_store' })),
}));

// Background keying reads the source with sharp — mock it so the suite never
// touches real files. Default: null = pass-through (no solid background).
vi.mock('./sourceKeying.js', () => ({
  prepareSourceImage: vi.fn(async () => null),
}));

const { claimRelease } = vi.hoisted(() => ({ claimRelease: vi.fn(async () => {}) }));
vi.mock('../../lib/heavyJobClaim.js', async () => ({
  heavyJobClaimEvents: new (await import('node:events')).EventEmitter(),
  claimHeavyLocalJob: vi.fn(async () => ({ ok: true, holder: {}, release: claimRelease })),
}));
vi.mock('../localMemory.js', async (importOriginal) => ({
  ...(await importOriginal()),
  prepareLocalMemory: vi.fn(async () => ({ unloaded: [], availableGb: 64, totalGb: 64, budgetGb: 64, blockers: [] })),
}));

vi.mock('./lastGoodResult.js', async (importOriginal) => ({
  ...(await importOriginal()),
  isPublishedOnDisk: vi.fn(() => Promise.resolve(false)),
}));
vi.mock('./db.js', () => ({
  listModels: vi.fn(),
  listModelsPage: vi.fn(),
  listGeneratingModelSummaries: vi.fn(),
  getModel: vi.fn(),
  createModel: vi.fn(),
  mutateModel: vi.fn(),
  deleteModel: vi.fn(),
  recoverInterruptedModels: vi.fn(),
}));

import { ensureDir } from '../../lib/fileUtils.js';
import { resolveTarget, renderOptionSupportFor } from './targets.js';
import { isTrellis2Installed, runTrellis2Generate } from './trellis2.js';
import { claimHeavyLocalJob, heavyJobClaimEvents } from '../../lib/heavyJobClaim.js';
import { prepareSourceImage } from './sourceKeying.js';
import { prepareLocalMemory } from '../localMemory.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import * as store from './db.js';
import { isPublishedOnDisk } from './lastGoodResult.js';
import { drainActivityNotesForTests } from '../systemActivityNotify.js';
import {
  createModel, startGeneration, getModelAsset, getModelFullMesh, getModelUsdz, saveModelUsdz,
  USDZ_MAX_BYTES, recoverInterruptedModels, deleteModel, cancelModelGeneration,
  getActiveModelOperationCount,
} from './models.js';

const draftRecord = () => ({
  id: 'image3d-example',
  name: 'Beacon',
  target: 'trellis2',
  sourceImage: { filename: 'example.png', path: '/data/images/example.png' },
  status: 'draft',
  assetPath: null,
  generationOperationId: null,
  runs: [],
});

// A render's status write is not its end: the activity note, stale-file cleanup and
// claim release all follow it, and only then does the operation leave the active set.
// A deleted record's directory removal comes after that, so wait on `rm` for it.
const waitForRenderSettled = () => vi.waitFor(() => expect(getActiveModelOperationCount()).toBe(0));

// No render outlives its test: a late one would add notes and claim releases to the next.
// (A block body, because a function returned from a hook is run as teardown.)
afterEach(async () => { await waitForRenderSettled(); });

describe('image-to-3D model orchestration', () => {
  beforeEach(() => {
    drainActivityNotesForTests();
    vi.clearAllMocks();
    claimHeavyLocalJob.mockResolvedValue({ ok: true, holder: {}, release: claimRelease });
    isTrellis2Installed.mockReturnValue(true);
    resolveTarget.mockImplementation((id) => (
      id === 'trellis2'
        ? { targetId: 'trellis2', target: { id: 'trellis2', label: 'TRELLIS.2' }, available: true, reason: null }
        : { targetId: id, target: null, available: false, reason: 'unknown-target' }
    ));
    runTrellis2Generate.mockReturnValue({
      promise: Promise.resolve({ assetPath: '/mock/data/image-to-3d/x/model.glb' }),
      kill: vi.fn(),
    });
  });

  it('rejects a source that is no longer in the gallery', async () => {
    await expect(createModel({ name: 'Missing', filename: 'missing.png' }))
      .rejects.toMatchObject({ status: 400, code: 'GALLERY_IMAGE_NOT_FOUND' });
    expect(store.createModel).not.toHaveBeenCalled();
  });

  it('refuses to persist a record when the target is not installed', async () => {
    isTrellis2Installed.mockReturnValue(false);
    await expect(createModel({ name: 'Beacon', filename: 'example.png' }))
      .rejects.toMatchObject({ status: 409, code: 'TARGET_NOT_INSTALLED' });
    expect(store.createModel).not.toHaveBeenCalled();
    expect(runTrellis2Generate).not.toHaveBeenCalled();
  });

  it('refuses when the host cannot run the target', async () => {
    resolveTarget.mockReturnValue({ targetId: 'trellis2', target: { id: 'trellis2', label: 'TRELLIS.2' }, available: false, reason: 'insufficient-memory' });
    await expect(createModel({ name: 'Beacon', filename: 'example.png' }))
      .rejects.toMatchObject({ status: 409, code: 'TARGET_UNAVAILABLE', context: { reason: 'insufficient-memory' } });
    expect(store.createModel).not.toHaveBeenCalled();
  });

  it('rejects an unknown target', async () => {
    await expect(createModel({ name: 'Beacon', filename: 'example.png', target: 'nope' }))
      .rejects.toMatchObject({ status: 400, code: 'UNKNOWN_TARGET' });
  });

  it('writes no draft for a request that an update refuses', async () => {
    store.createModel.mockResolvedValue(draftRecord());
    const admit = vi.spyOn(maintenance, 'admit').mockImplementation(() => { throw Object.assign(new Error('held'), { status: 503 }); });
    await expect(createModel({ name: 'Beacon', filename: 'example.png' })).rejects.toMatchObject({ status: 503 });
    expect(store.createModel).not.toHaveBeenCalled();
    admit.mockRestore();
  });

  it('rejects a duplicate generate while already generating', async () => {
    store.getModel.mockResolvedValue({ ...draftRecord(), status: 'generating', generationOperationId: 'op-1' });
    await expect(startGeneration('image3d-example'))
      .rejects.toMatchObject({ status: 409, code: 'MODEL_BUSY' });
    expect(runTrellis2Generate).not.toHaveBeenCalled();
  });

  it('creates the record, renders, and lands a ready mesh with an assetPath', async () => {
    let current = draftRecord();
    store.createModel.mockImplementation(async () => current);
    store.getModel.mockImplementation(async () => current);
    store.mutateModel.mockImplementation(async (_id, mutate) => {
      const next = mutate(current);
      if (next) current = next;
      return current;
    });

    const started = await createModel({ name: 'Beacon', filename: 'example.png' });
    expect(started.status).toBe('generating');

    await waitForRenderSettled();
    // Read the call back and normalize its paths — matchers compare the raw
    // received value, which is backslash-separated on Windows.
    const [generateArgs] = runTrellis2Generate.mock.calls[0];
    expect(posixPath(generateArgs.imagePath)).toBe('/mock/data/images/example.png');
    expect(posixPath(generateArgs.outputPath)).toMatch(/image-to-3d\/image3d-example\/model\.glb$/);
    // #3032: the resolved HF token (settings-stored included) rides into the child,
    // merged over process.env — without it, gated DINOv3/RMBG-2.0 pulls 401.
    expect(generateArgs.env).toMatchObject({ HF_TOKEN: 'hf_from_store', HUGGINGFACE_HUB_TOKEN: 'hf_from_store' });
    expect(claimHeavyLocalJob).toHaveBeenCalledWith(expect.objectContaining({ kind: 'image-to-3D generation' }));
    expect(claimRelease).toHaveBeenCalled();
    expect(posixPath(current.assetPath)).toBe('/data/image-to-3d/image3d-example/model.glb');
    expect(current.generationOperationId).toBeNull();
    expect(current.runs.at(-1)).toMatchObject({ status: 'completed', percent: 100 });
    expect(drainActivityNotesForTests().map((note) => note.phase)).toEqual(['start', 'completion', 'drained']);
  });

  // A new mesh makes the AR export a lie — it describes the geometry the render
  // just replaced — so a successful re-render must drop both the record's pointer
  // and the file. Cleared on SUCCESS only: a failed render leaves model.glb
  // untouched, so its USDZ still matches and must survive.
  it('clears a stale AR export when a re-render succeeds', async () => {
    let current = {
      ...draftRecord(),
      status: 'ready',
      assetPath: '/data/image-to-3d/image3d-example/model.glb',
      usdzPath: '/data/image-to-3d/image3d-example/model.usdz',
    };
    store.getModel.mockImplementation(async () => current);
    store.mutateModel.mockImplementation(async (_id, mutate) => {
      const next = mutate(current);
      if (next) current = next;
      return current;
    });

    await startGeneration('image3d-example');
    await waitForRenderSettled();
    expect(current.runs.at(-1)).toMatchObject({ status: 'completed' });
    expect(current.usdzPath).toBeNull();
    expect(rm.mock.calls.some(([path]) => posixPath(path).endsWith('/image3d-example/model.usdz'))).toBe(true);
  });

  it('marks the record failed when the render throws', async () => {
    let current = draftRecord();
    store.createModel.mockImplementation(async () => current);
    store.getModel.mockImplementation(async () => current);
    store.mutateModel.mockImplementation(async (_id, mutate) => {
      const next = mutate(current);
      if (next) current = next;
      return current;
    });
    runTrellis2Generate.mockImplementation(() => ({
      promise: Promise.reject(new Error('TRELLIS.2 generate exited 1')),
      kill: vi.fn(),
    }));

    await createModel({ name: 'Beacon', filename: 'example.png' });
    await waitForRenderSettled();
    expect(current.status).toBe('failed');
    expect(current.error).toMatch(/exited 1/);
    expect(current.runs.at(-1)).toMatchObject({ status: 'failed' });
    expect(drainActivityNotesForTests().map((note) => note.phase)).toEqual(['start', 'failure', 'drained']);
  });

  it('keeps the earlier mesh ready when a re-render fails (#23656)', async () => {
    let current = {
      ...draftRecord(), status: 'ready', assetPath: '/data/image-to-3d/image3d-example/model.glb',
      generatedAt: '2026-01-01T00:00:00Z',
    };
    store.getModel.mockImplementation(async () => current);
    store.mutateModel.mockImplementation(async (_id, mutate) => {
      const next = mutate(current);
      if (next) current = next;
      return current;
    });
    isPublishedOnDisk.mockResolvedValue(true);
    runTrellis2Generate.mockImplementation(() => ({
      promise: Promise.reject(new Error('TRELLIS.2 generate exited 1')),
      kill: vi.fn(),
    }));

    await startGeneration('image3d-example');
    await waitForRenderSettled();
    expect(current).toMatchObject({
      status: 'ready',
      assetPath: '/data/image-to-3d/image3d-example/model.glb',
      generatedAt: '2026-01-01T00:00:00Z',
      generationOperationId: null,
    });
    expect(current.error).toMatch(/exited 1/);
    expect(current.runs.at(-1)).toMatchObject({ status: 'failed' });
    await expect(getModelAsset('image3d-example')).resolves.toHaveProperty('path');
    expect(drainActivityNotesForTests().map((note) => note.phase)).toEqual(['start', 'failure', 'drained']);
  });

  it('recoverInterruptedModels never launches a render (no cold-bootstrap)', async () => {
    store.recoverInterruptedModels.mockResolvedValue({ recovered: 2 });
    const result = await recoverInterruptedModels();
    expect(result).toEqual({ recovered: 2 });
    // The whole point of boot recovery: mark interrupted renders failed-retryable
    // WITHOUT relaunching any GPU work (AGENTS.md no-cold-bootstrap policy).
    expect(runTrellis2Generate).not.toHaveBeenCalled();
  });

  it('deleting a record mid-render kills the child and leaves no orphaned GLB', async () => {
    let current = draftRecord();
    const killSpy = vi.fn();
    let rejectRender;
    runTrellis2Generate.mockReturnValue({
      promise: new Promise((_, reject) => { rejectRender = reject; }),
      kill: killSpy,
    });
    store.createModel.mockImplementation(async () => current);
    store.getModel.mockImplementation(async () => current);
    store.mutateModel.mockImplementation(async (_id, mutate) => {
      const next = mutate(current);
      if (next) current = next;
      return current;
    });
    store.deleteModel.mockImplementation(async () => {
      current = {
        ...current,
        status: current.status === 'generating' ? 'canceled' : current.status,
        deleted: true,
      };
      return { ok: true };
    });

    await createModel({ name: 'Beacon', filename: 'example.png' });
    // The render subprocess spawns inside executeRender (setImmediate) — wait until the
    // kill handle is registered before deleting.
    await vi.waitFor(() => expect(runTrellis2Generate).toHaveBeenCalled());
    expect(current.status).toBe('generating');

    await deleteModel('image3d-example');
    expect(drainActivityNotesForTests().map((note) => note.phase)).toEqual(['start', 'cancellation', 'drained']);
    // The in-flight subprocess is SIGTERM'd promptly.
    expect(killSpy).toHaveBeenCalled();
    expect(current.deleted).toBe(true);

    // The killed child settles; executeRender's finally then removes the orphaned dir.
    rejectRender(Object.assign(new Error('killed'), { code: 'TRELLIS2_GENERATE_FAILED' }));
    await vi.waitFor(() => {
      expect(rm).toHaveBeenCalled();
      const [target, opts] = rm.mock.calls.at(-1);
      expect(posixPath(target)).toBe('/mock/data/image-to-3d/image3d-example');
      expect(opts).toMatchObject({ recursive: true, force: true });
    });
  });

  describe('stopping a render', () => {
    let current;
    let killSpy;
    let rejectRender;
    let errorSpy;
    const wire = (record) => {
      current = record;
      killSpy = vi.fn(() => rejectRender(Object.assign(new Error('killed'), { code: 'TRELLIS2_GENERATE_FAILED' })));
      runTrellis2Generate.mockReturnValue({
        promise: new Promise((_, reject) => { rejectRender = reject; }),
        kill: killSpy,
      });
      store.createModel.mockImplementation(async () => current);
      store.getModel.mockImplementation(async () => current);
      store.mutateModel.mockImplementation(async (_id, mutate) => {
        const next = mutate(current);
        if (next) current = next;
        return current;
      });
      store.deleteModel.mockImplementation(async () => {
        current = { ...current, status: current.status === 'generating' ? 'canceled' : current.status, deleted: true };
        return { ok: true };
      });
    };
    beforeEach(() => { errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {}); });
    afterEach(() => errorSpy.mockRestore());

    it('kills the child, releases the accelerator claim and records the run as canceled', async () => {
      wire(draftRecord());
      await createModel({ name: 'Beacon', filename: 'example.png' });
      await vi.waitFor(() => expect(runTrellis2Generate).toHaveBeenCalled());

      expect(await cancelModelGeneration('image3d-example')).toEqual({ ok: true });
      await waitForRenderSettled();

      expect(killSpy).toHaveBeenCalled();
      expect(claimRelease).toHaveBeenCalled();
      expect(current).toMatchObject({ status: 'canceled', error: null, generationOperationId: null });
      expect(current.runs.at(-1)).toMatchObject({ status: 'canceled' });
      expect(errorSpy).not.toHaveBeenCalled();
      expect(drainActivityNotesForTests().map((note) => note.phase)).toEqual(['start', 'cancellation', 'drained']);
    });

    it('returns to ready on the earlier mesh when a re-render is canceled', async () => {
      wire({
        ...draftRecord(), status: 'ready', assetPath: '/data/image-to-3d/image3d-example/model.glb',
        generatedAt: '2026-01-01T00:00:00Z',
      });
      isPublishedOnDisk.mockResolvedValue(true);
      await startGeneration('image3d-example');
      await vi.waitFor(() => expect(runTrellis2Generate).toHaveBeenCalled());
      await cancelModelGeneration('image3d-example');
      await waitForRenderSettled();
      expect(current).toMatchObject({
        status: 'ready', assetPath: '/data/image-to-3d/image3d-example/model.glb', error: null, generationOperationId: null,
      });
      expect(current.runs.at(-1)).toMatchObject({ status: 'canceled' });
    });

    it('ends a stop that lands before the runner spawned without ever spawning it', async () => {
      wire(draftRecord());
      let releaseEnsureDir;
      ensureDir.mockImplementationOnce(() => new Promise((resolve) => { releaseEnsureDir = resolve; }));
      await createModel({ name: 'Beacon', filename: 'example.png' });
      await vi.waitFor(() => expect(ensureDir).toHaveBeenCalled());
      expect(await cancelModelGeneration('image3d-example')).toEqual({ ok: true });
      releaseEnsureDir();
      await waitForRenderSettled();
      expect(runTrellis2Generate).not.toHaveBeenCalled();
      expect(current).toMatchObject({ status: 'canceled', generationOperationId: null });
    });

    it('reports nothing to stop for an idle or unknown model', async () => {
      wire(draftRecord());
      expect(await cancelModelGeneration('image3d-example')).toEqual({ ok: false });
      store.getModel.mockResolvedValue(null);
      expect(await cancelModelGeneration('image3d-gone')).toEqual({ ok: false });
    });

    it('logs nothing to stderr when the record is deleted mid-render', async () => {
      wire(draftRecord());
      await createModel({ name: 'Beacon', filename: 'example.png' });
      await vi.waitFor(() => expect(runTrellis2Generate).toHaveBeenCalled());
      await deleteModel('image3d-example');
      await vi.waitFor(() => expect(rm).toHaveBeenCalled());
      expect(killSpy).toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    });
  });

  describe('waiting for the graphics lane', () => {
    let records;
    let renders;
    beforeEach(() => {
      records = new Map(['one', 'two'].map((id) => [id, { ...draftRecord(), id }]));
      renders = [];
      store.getModel.mockImplementation(async (id) => records.get(id));
      store.mutateModel.mockImplementation(async (id, mutate) => {
        const next = mutate(records.get(id));
        if (next) records.set(id, next);
        return records.get(id);
      });
      store.deleteModel.mockImplementation(async (id) => {
        records.set(id, { ...records.get(id), deleted: true });
        return { ok: true };
      });
      runTrellis2Generate.mockImplementation(({ outputPath }) => {
        let finish;
        let fail;
        const promise = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
        renders.push({ id: posixPath(outputPath).split('/').at(-2), finish });
        return { promise, kill: () => fail(new Error('killed')) };
      });
    });
    const started = (count) => vi.waitFor(() => expect(renders).toHaveLength(count));

    it('runs two builds one after the other, in the order they were started', async () => {
      await startGeneration('one');
      await startGeneration('two');
      await started(1);
      await vi.waitFor(() => expect(records.get('two').waitingFor).toBe('Waiting for another 3D build to finish'));
      expect(records.get('two')).toMatchObject({ status: 'generating', runs: [{ percent: null }] });
      expect(claimHeavyLocalJob).toHaveBeenCalledTimes(1);

      renders[0].finish();
      await started(2);
      expect(renders.map((render) => render.id)).toEqual(['one', 'two']);
      expect(records.get('two').waitingFor).toBeNull();
      renders[1].finish();
      await waitForRenderSettled();
      expect([...records.values()].map((record) => record.status)).toEqual(['ready', 'ready']);
    });

    it('waits for another kind of job and starts when it releases the accelerator', async () => {
      claimHeavyLocalJob.mockResolvedValueOnce({ ok: false, holder: { kind: 'local video generation' } });
      await startGeneration('one');
      await vi.waitFor(() => expect(records.get('one').waitingFor).toBe('Waiting for local video generation to finish'));
      expect(renders).toHaveLength(0);

      heavyJobClaimEvents.emit('released', {});
      await started(1);
      expect(records.get('one').waitingFor).toBeNull();
      renders[0].finish();
      await waitForRenderSettled();
      expect(records.get('one').status).toBe('ready');
    });

    it.each([
      ['stopping', (id) => cancelModelGeneration(id)],
      ['deleting', (id) => deleteModel(id)],
    ])('%s a build that waits on the accelerator lets the next one start', async (_name, end) => {
      claimHeavyLocalJob.mockResolvedValueOnce({ ok: false, holder: { kind: 'local image generation' } });
      await startGeneration('one');
      await vi.waitFor(() => expect(records.get('one').waitingFor).toBeTruthy());
      await startGeneration('two');
      await end('one');
      await started(1);
      expect(renders[0].id).toBe('two');
      renders[0].finish();
      await waitForRenderSettled();
      expect(records.get('two').status).toBe('ready');
    });

    it('stopping a build in line does not let the one behind it jump the running build', async () => {
      records.set('three', { ...draftRecord(), id: 'three' });
      await startGeneration('one');
      await startGeneration('two');
      await startGeneration('three');
      await started(1);
      await cancelModelGeneration('two');
      await vi.waitFor(() => expect(records.get('two').status).toBe('canceled'));
      expect(renders).toHaveLength(1);
      renders[0].finish();
      await started(2);
      expect(renders[1].id).toBe('three');
      renders[1].finish();
    });

    it('lets the next build start after one is refused for another reason', async () => {
      prepareLocalMemory.mockResolvedValueOnce({ unloaded: [], blockers: [{ id: 'vllm', label: 'vLLM' }] });
      await startGeneration('one');
      await startGeneration('two');
      await started(1);
      expect(records.get('one').status).toBe('failed');
      expect(renders[0].id).toBe('two');
      renders[0].finish();
    });
  });

  it('terminates a render whose delete landed before the kill handle was registered', async () => {
    // The pre-registration window: beginRender flips the record to `generating` and
    // schedules executeRender, but the kill handle isn't in activeRenders until the
    // render actually spawns. A delete arriving in that window must still stop the
    // render once it spawns — executeRender re-checks `deleted` after registering.
    let current = draftRecord();
    let rejectRender;
    const renderPromise = new Promise((_, reject) => { rejectRender = reject; });
    const killSpy = vi.fn(() => rejectRender(
      Object.assign(new Error('killed'), { code: 'TRELLIS2_GENERATE_FAILED' }),
    ));
    runTrellis2Generate.mockReturnValue({ promise: renderPromise, kill: killSpy });

    // Pause executeRender at `await ensureDir`, before it spawns/registers the handle.
    let releaseEnsureDir;
    ensureDir.mockImplementationOnce(() => new Promise((resolve) => { releaseEnsureDir = resolve; }));

    store.createModel.mockImplementation(async () => current);
    store.getModel.mockImplementation(async () => current);
    store.mutateModel.mockImplementation(async (_id, mutate) => {
      const next = mutate(current);
      if (next) current = next;
      return current;
    });
    store.deleteModel.mockImplementation(async () => {
      current = { ...current, status: 'canceled', deleted: true };
      return { ok: true };
    });

    await createModel({ name: 'Beacon', filename: 'example.png' });
    await vi.waitFor(() => expect(ensureDir).toHaveBeenCalled());
    expect(runTrellis2Generate).not.toHaveBeenCalled(); // spawn hasn't happened yet

    // Delete lands in the window — no live handle, so deleteModel can't kill directly.
    // This delete read the record before the render flipped it to `generating`,
    // so it has no operation to stop.
    store.getModel.mockResolvedValueOnce(draftRecord());
    await deleteModel('image3d-example');
    expect(killSpy).not.toHaveBeenCalled();

    // Render spawns; executeRender registers the handle, re-checks deleted, and kills it.
    releaseEnsureDir();
    await vi.waitFor(() => expect(killSpy).toHaveBeenCalled());
  });

  it('getModelAsset 409s until a mesh is rendered, then returns the download path', async () => {
    store.getModel.mockResolvedValueOnce({ ...draftRecord(), status: 'generating' });
    await expect(getModelAsset('image3d-example'))
      .rejects.toMatchObject({ status: 409, code: 'MODEL_NOT_READY' });

    store.getModel.mockResolvedValueOnce({
      ...draftRecord(), status: 'ready', name: 'My Beacon', assetPath: '/data/image-to-3d/image3d-example/model.glb',
    });
    const asset = await getModelAsset('image3d-example');
    expect(posixPath(asset.path)).toMatch(/image-to-3d\/image3d-example\/model\.glb$/);
    expect(asset.filename).toBe('my-beacon.glb');
  });

  describe('getModelFullMesh', () => {
    const ready = () => ({
      ...draftRecord(),
      status: 'ready',
      name: 'My Beacon',
      assetPath: '/data/image-to-3d/image3d-example/model.glb',
    });

    it('returns the OBJ sidecar when it is on disk', async () => {
      store.getModel.mockResolvedValueOnce(ready());
      const mesh = await getModelFullMesh('image3d-example', { exists: async () => true });
      expect(posixPath(mesh.path)).toMatch(/image-to-3d\/image3d-example\/model\.obj$/);
      expect(mesh.filename).toBe('my-beacon-full.obj');
    });

    it('404s when the sidecar was never written, rather than claiming the record is broken', async () => {
      // Every readiness check the GLB passes can pass while the OBJ is absent — it
      // is an upstream side-effect file, not something the pipeline guarantees. So
      // this has to be its own probe rather than a read of `status`.
      store.getModel.mockResolvedValueOnce(ready());
      await expect(getModelFullMesh('image3d-example', { exists: async () => false }))
        .rejects.toMatchObject({ status: 404, code: 'FULL_MESH_MISSING' });
    });

    it('409s before a render has produced anything, without probing disk', async () => {
      store.getModel.mockResolvedValueOnce({ ...draftRecord(), status: 'generating' });
      const exists = vi.fn(async () => true);
      await expect(getModelFullMesh('image3d-example', { exists }))
        .rejects.toMatchObject({ status: 409, code: 'MODEL_NOT_READY' });
      expect(exists).not.toHaveBeenCalled();
    });

    it('404s on an unknown record', async () => {
      store.getModel.mockResolvedValueOnce(null);
      await expect(getModelFullMesh('nope', { exists: async () => true }))
        .rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
    });
  });

  // The AR export is produced by the BROWSER and posted back, so these bytes are
  // untrusted input rather than something this process generated — the guards
  // below are the whole reason the store is a service function and not a bare
  // writeFile in the route.
  describe('AR (USDZ) artifact', () => {
    const ready = () => ({
      ...draftRecord(),
      status: 'ready',
      name: 'My Beacon',
      assetPath: '/data/image-to-3d/image3d-example/model.glb',
    });
    const zip = (extra = 0) => Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      Buffer.alloc(extra),
    ]);

    it('stores the export beside the GLB and records its served path', async () => {
      store.getModel.mockResolvedValueOnce(ready());
      store.mutateModel.mockImplementationOnce(async (_id, mutate) => mutate(ready()));
      const next = await saveModelUsdz('image3d-example', zip(64));
      expect(posixPath(writeFile.mock.calls[0][0]))
        .toMatch(/image-to-3d\/image3d-example\/model\.usdz$/);
      expect(next.usdzPath).toBe('/data/image-to-3d/image3d-example/model.usdz');
      expect(next.usdzGeneratedAt).toEqual(expect.any(String));
    });

    it('refuses a payload that is not a zip archive', async () => {
      // USDZ is a stored zip; anything else would be served to AR Quick Look as a
      // valid-looking file that silently fails to open on the device.
      store.getModel.mockResolvedValueOnce(ready());
      await expect(saveModelUsdz('image3d-example', Buffer.from('not a usdz')))
        .rejects.toMatchObject({ status: 400, code: 'USDZ_INVALID' });
      expect(writeFile).not.toHaveBeenCalled();
    });

    it('refuses an empty body and one past the size cap', async () => {
      store.getModel.mockResolvedValue(ready());
      await expect(saveModelUsdz('image3d-example', Buffer.alloc(0)))
        .rejects.toMatchObject({ status: 400, code: 'USDZ_INVALID' });
      await expect(saveModelUsdz('image3d-example', zip(USDZ_MAX_BYTES)))
        .rejects.toMatchObject({ status: 413, code: 'USDZ_TOO_LARGE' });
      expect(writeFile).not.toHaveBeenCalled();
    });

    it('refuses to store an export for a record with no rendered mesh', async () => {
      store.getModel.mockResolvedValueOnce({ ...draftRecord(), status: 'generating' });
      await expect(saveModelUsdz('image3d-example', zip()))
        .rejects.toMatchObject({ status: 409, code: 'MODEL_NOT_READY' });
    });

    it('404s a record that has never been exported for AR', async () => {
      // Unlike the GLB, an absent USDZ says nothing about the record's health —
      // it just means nobody has opened this model in the viewer and exported it.
      store.getModel.mockResolvedValueOnce(ready());
      await expect(getModelUsdz('image3d-example', { exists: async () => false }))
        .rejects.toMatchObject({ status: 404, code: 'USDZ_MISSING' });
    });

    it('serves the stored export with a slugged filename', async () => {
      store.getModel.mockResolvedValueOnce(ready());
      const artifact = await getModelUsdz('image3d-example', { exists: async () => true });
      expect(posixPath(artifact.path)).toMatch(/image-to-3d\/image3d-example\/model\.usdz$/);
      expect(artifact.filename).toBe('my-beacon.usdz');
    });
  });
});

describe('render options and source keying', () => {
  // The standard live-record store harness: mutations apply to `current`.
  let current;
  const wireStore = (record) => {
    current = record;
    store.createModel.mockImplementation(async () => current);
    store.getModel.mockImplementation(async () => current);
    store.mutateModel.mockImplementation(async (_id, mutate) => {
      const next = mutate(current);
      if (next) current = next;
      return current;
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    claimHeavyLocalJob.mockResolvedValue({ ok: true, holder: {}, release: claimRelease });
    isTrellis2Installed.mockReturnValue(true);
    resolveTarget.mockImplementation(() => (
      { targetId: 'trellis2', target: { id: 'trellis2', label: 'TRELLIS.2' }, available: true, reason: null }
    ));
    runTrellis2Generate.mockReturnValue({
      promise: Promise.resolve({ assetPath: '/mock/data/image-to-3d/x/model.glb' }),
      kill: vi.fn(),
    });
    prepareSourceImage.mockResolvedValue(null);
    wireStore(draftRecord());
  });

  it('rolls a fresh random seed per unpinned run and records it on the run entry', async () => {
    await createModel({ name: 'Beacon', filename: 'example.png' });
    await vi.waitFor(() => expect(current.status).toBe('ready'));

    const [generateArgs] = runTrellis2Generate.mock.calls[0];
    expect(generateArgs.steps).toBeNull();
    expect(Number.isInteger(generateArgs.seed)).toBe(true);
    expect(generateArgs.seed).toBeGreaterThanOrEqual(0);
    expect(generateArgs.seed).toBeLessThanOrEqual(2147483647);
    // The run entry records the concrete values the subprocess received.
    expect(current.runs.at(-1)).toMatchObject({
      seed: generateArgs.seed, steps: null, keyBackground: false,
    });
  });

  it('per-run options reach the runner and the run entry, and do not persist on the record', async () => {
    await createModel({ name: 'Beacon', filename: 'example.png', steps: 24, seed: 7 });
    await vi.waitFor(() => expect(current.status).toBe('ready'));

    const [generateArgs] = runTrellis2Generate.mock.calls[0];
    expect(generateArgs).toMatchObject({ steps: 24, seed: 7 });
    expect(current.runs.at(-1)).toMatchObject({ steps: 24, seed: 7 });
    // Options are per-run parameters, not a stored record preference.
    expect(current.renderOptions).toBeUndefined();
  });

  // The run entry is the reproducible record of what the subprocess RECEIVED. A target
  // whose runner drops a knob (Pixal3D has no per-phase step override) must therefore
  // record it as unset AND not hand it to the runner — logging the requested value
  // would make the ledger lie about a setting that never applied.
  it('drops an unsupported render option from BOTH the runner call and the run entry', async () => {
    renderOptionSupportFor.mockReturnValueOnce({ steps: false });
    await createModel({ name: 'Beacon', filename: 'example.png', steps: 48, seed: 7 });
    await vi.waitFor(() => expect(current.status).toBe('ready'));

    const [generateArgs] = runTrellis2Generate.mock.calls[0];
    expect(generateArgs.steps).toBeNull();
    expect(current.runs.at(-1)).toMatchObject({ steps: null, seed: 7 });
  });

  it('a re-generate without options gets defaults, not the previous run’s values', async () => {
    wireStore({
      ...draftRecord(),
      runs: [{ operationId: 'op-old', status: 'completed', steps: 24, seed: 7 }],
    });

    await startGeneration('image3d-example', { options: {} });
    await vi.waitFor(() => expect(current.status).toBe('ready'));

    const [generateArgs] = runTrellis2Generate.mock.calls[0];
    expect(generateArgs.steps).toBeNull();
    expect(Number.isInteger(generateArgs.seed)).toBe(true);
  });

  it('a keyed source image is what the render consumes', async () => {
    prepareSourceImage.mockImplementation(async ({ targetPath }) => ({
      path: targetPath, keyed: true, framed: false,
    }));

    await createModel({ name: 'Beacon', filename: 'example.png', keyBackground: true });
    await vi.waitFor(() => expect(current.status).toBe('ready'));

    const [generateArgs] = runTrellis2Generate.mock.calls[0];
    expect(posixPath(generateArgs.imagePath))
      .toBe('/mock/data/image-to-3d/image3d-example/source-keyed.png');
    expect(current.runs.at(-1).sourceKeyed).toBe(true);
  });

  // Keying writes an alpha channel, which makes TRELLIS.2 skip RMBG-2.0 — so the
  // DEFAULT has to leave the source alone, or a cast shadow the flood fill can't
  // reach survives into the mesh as geometry (#4684).
  it.each([
    ['omitted', {}],
    ['explicitly false', { keyBackground: false }],
  ])('keyBackground %s skips keying entirely', async (_label, options) => {
    await createModel({ name: 'Beacon', filename: 'example.png', ...options });
    await vi.waitFor(() => expect(current.status).toBe('ready'));

    expect(prepareSourceImage).not.toHaveBeenCalled();
    const [generateArgs] = runTrellis2Generate.mock.calls[0];
    expect(posixPath(generateArgs.imagePath)).toBe('/mock/data/images/example.png');
    expect(current.runs.at(-1).keyBackground).toBe(false);
    // `sourceKeyed` stays truthful in BOTH directions — it records what the render
    // consumed, not what was asked for.
    expect(current.runs.at(-1).sourceKeyed).toBe(false);
  });

  it('a keying failure falls back to the raw source instead of failing the render', async () => {
    prepareSourceImage.mockRejectedValue(new Error('unreadable image'));

    await createModel({ name: 'Beacon', filename: 'example.png', keyBackground: true });
    await vi.waitFor(() => expect(current.status).toBe('ready'));

    const [generateArgs] = runTrellis2Generate.mock.calls[0];
    expect(posixPath(generateArgs.imagePath)).toBe('/mock/data/images/example.png');
    expect(current.runs.at(-1).sourceKeyed).toBe(false);
  });
});
