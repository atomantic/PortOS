/**
 * The CATEGORY_BUSY gate on a whole-directory purge (issue #3342).
 *
 * Everything here runs against a throwaway temp root — `PATHS.data` is
 * redirected before `dataManager.js` captures it, so no case can reach the
 * install's real `data/`. The SuperCollider probe reads test queue and lock
 * state. Other probes are stubbed and covered in `dataManagerBusy.test.js`.
 */

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePathsProxy } from '../lib/mockPathsDataRoot.js';

const TEST_DATA_ROOT = mkdtempSync(join(tmpdir(), 'datamanager-busy-gate-test-'));

// The data overview sizes database tables; answer them as empty.
vi.mock('../lib/db.js', async (load) => (await import('../lib/mockPathsDataRoot.js')).mockEmptyDatabase(await load()));
vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return makePathsProxy(actual, { dataRoot: TEST_DATA_ROOT });
});

const idle = () => Promise.resolve({ busy: false, reason: null });

vi.mock('./dataManagerBusy.js', async (importOriginal) => ({
  supercolliderBusy: (await importOriginal()).supercolliderBusy,
  federatedMediaInboxBusy: vi.fn(idle),
  imageCleanTmpBusy: vi.fn(idle),
  modelTestsBusy: vi.fn(idle),
  trainingRunsBusy: vi.fn(idle),
  updateDetachedBusy: vi.fn(idle),
}));

const { imageCleanTmpBusy, modelTestsBusy, trainingRunsBusy, updateDetachedBusy } = await import('./dataManagerBusy.js');
const { purgeCategory, getDataOverview, getCategoryDetail, CATEGORIES } = await import('./dataManager.js');
const { withUpdateControlLock } = await import('./updateControlActivity.js');

const { archive, queue, setRunningJob, resetQueueStateForTests } = await import('./mediaJobQueue/state.js');
const { acquireSoftwareJob } = await import('./softwareJobLock.js');
const { setupSuperColliderRuntime } = await import('./superColliderRuntime.js');

afterAll(() => rmSync(TEST_DATA_ROOT, { recursive: true, force: true }));

const dataPath = (...parts) => join(TEST_DATA_ROOT, ...parts);

const seed = (category, file = 'work.tmp') => {
  mkdirSync(dataPath(category), { recursive: true });
  writeFileSync(dataPath(category, file), 'x');
};

beforeEach(() => {
  rmSync(TEST_DATA_ROOT, { recursive: true, force: true });
  seed('image-clean-tmp', 'init-0000.png');
  seed('training-runs', 'run-0001');
  seed('update-detached', 'pid');
  seed('screenshots', 'shot.png');
  seed('supercollider/jobs/example/out', 'render.wav');
  resetQueueStateForTests();
  seed('model-tests/sandboxes/run-0001', 'cart-totals.js');
  seed('model-tests', 'coding-trials.json');
  imageCleanTmpBusy.mockReset().mockImplementation(idle);
  modelTestsBusy.mockReset().mockImplementation(idle);
  trainingRunsBusy.mockReset().mockImplementation(idle);
  updateDetachedBusy.mockReset().mockImplementation(idle);
});

const busyWith = (reason) => () => Promise.resolve({ busy: true, reason });

describe('purgeCategory — CATEGORY_BUSY refusal', () => {
  it('serializes an update launch against the final control-directory purge', async () => {
    let releaseProbe, enteredProbe;
    const entered = new Promise(resolve => { enteredProbe = resolve; });
    const pause = new Promise(resolve => { releaseProbe = resolve; });
    updateDetachedBusy.mockImplementation(async () => { enteredProbe(); await pause; return { busy: false }; });
    const purge = purgeCategory('update-detached');
    await entered;
    let launched = false;
    const launch = withUpdateControlLock(async () => { launched = true; seed('update-detached', 'new-attempt'); });
    await Promise.resolve();
    expect(launched).toBe(false);
    releaseProbe();
    await Promise.all([purge, launch]);
    expect(existsSync(dataPath('update-detached', 'new-attempt'))).toBe(true);
  });
  const cases = [
    ['image-clean-tmp', () => imageCleanTmpBusy, 'init-0000.png', 'an image render is in flight'],
    ['update-detached', () => updateDetachedBusy, 'pid', 'an update is running'],
    ['model-tests', () => modelTestsBusy, 'sandboxes/run-0001/cart-totals.js', 'a capability sandbox test is running'],
  ];

  it.each(cases)('refuses the whole-category purge for %s while its probe reports busy', async (key, probe, file, reason) => {
    probe().mockImplementation(busyWith(reason));
    await expect(purgeCategory(key)).rejects.toMatchObject({ status: 409, code: 'CATEGORY_BUSY', message: reason });
    expect(existsSync(dataPath(key, file))).toBe(true);
  });

  it.each(cases)('purges %s normally once its probe goes idle', async (key, _probe, file) => {
    const result = await purgeCategory(key);
    expect(result).toEqual({ category: key, subPath: null });
    expect(existsSync(dataPath(key, file))).toBe(false);
    expect(existsSync(dataPath(key))).toBe(true);
  });

  it('purges model-tests sandboxes but keeps the saved coding trial scores', async () => {
    await purgeCategory('model-tests');
    expect(existsSync(dataPath('model-tests', 'sandboxes'))).toBe(false);
    expect(existsSync(dataPath('model-tests', 'coding-trials.json'))).toBe(true);
  });

  it('refuses legacy training purge even while idle; maintenance requires its own preview', async () => {
    await expect(purgeCategory('training-runs')).rejects.toMatchObject({ status: 403 });
    expect(existsSync(dataPath('training-runs', 'run-0001'))).toBe(true);
  });

  it('leaves a category with no busyCheck completely unaffected', async () => {
    expect(CATEGORIES.screenshots.busyCheck).toBeUndefined();
    await purgeCategory('screenshots');
    expect(existsSync(dataPath('screenshots', 'shot.png'))).toBe(false);
  });

  // "Could not verify" and "nothing is running" must not collapse into the same
  // answer — the purge is irreversible.
  it('fails closed when the probe throws', async () => {
    imageCleanTmpBusy.mockImplementation(() => Promise.reject(new Error('queue unavailable')));
    await expect(purgeCategory('image-clean-tmp')).rejects.toMatchObject({ status: 409, code: 'CATEGORY_BUSY' });
    expect(existsSync(dataPath('image-clean-tmp', 'init-0000.png'))).toBe(true);
  });

  it('fails closed when the probe returns a shape it cannot read', async () => {
    imageCleanTmpBusy.mockImplementation(() => Promise.resolve({ reason: 'no busy flag' }));
    await expect(purgeCategory('image-clean-tmp')).rejects.toMatchObject({ code: 'CATEGORY_BUSY' });
    expect(existsSync(dataPath('image-clean-tmp', 'init-0000.png'))).toBe(true);
  });

  it('supplies a fallback reason when a busy probe names none', async () => {
    imageCleanTmpBusy.mockImplementation(() => Promise.resolve({ busy: true }));
    await expect(purgeCategory('image-clean-tmp')).rejects.toThrow(/Something is using data\/image-clean-tmp/);
  });
});

describe('SuperCollider purge protection', () => {
  const scratchFile = dataPath('supercollider', 'jobs', 'example', 'out', 'render.wav');

  async function expectBusy(reason) {
    await expect(purgeCategory('supercollider')).rejects.toMatchObject({
      status: 409, code: 'CATEGORY_BUSY', message: expect.stringMatching(reason),
    });
    expect(existsSync(scratchFile)).toBe(true);
    const state = { busy: true, busyReason: expect.stringMatching(reason) };
    expect((await getDataOverview()).categories.find(category => category.key === 'supercollider')).toMatchObject(state);
    await expect(getCategoryDetail('supercollider')).resolves.toMatchObject(state);
  }

  it.each([
    ['queued', job => queue.push(job)],
    ['running', setRunningJob],
  ])('protects scratch for a %s SuperCollider render', async (status, addJob) => {
    addJob({ id: 'example', kind: 'supercollider', status });
    await expectBusy(/render is queued or running/);
  });

  it('protects scratch from rebuild admission until the software job releases its lock', async () => {
    const rebuild = acquireSoftwareJob('supercollider', { label: 'A SuperCollider rebuild' });
    try {
      await expectBusy(/setup or rebuild is running/);
    } finally {
      rebuild.release();
    }
    await expect(purgeCategory('supercollider')).resolves.toEqual({ category: 'supercollider', subPath: null });
    expect(existsSync(scratchFile)).toBe(false);
  });

  it('protects scratch during direct runtime setup', async () => {
    const probe = Promise.withResolvers();
    const setup = setupSuperColliderRuntime({ docker: { capture: () => probe.promise }, dataDir: TEST_DATA_ROOT });
    try {
      await expectBusy(/setup or rebuild is running/);
    } finally {
      probe.resolve({ success: false, stdout: '', stderr: 'Docker unavailable' });
      await setup;
    }
    await expect(getCategoryDetail('supercollider')).resolves.toMatchObject({ busy: false, busyReason: null });
  });

  it('purges idle scratch even with completed SuperCollider jobs and other work active', async () => {
    archive.push({ id: 'old', kind: 'supercollider', status: 'completed' });
    queue.push({ id: 'other', kind: 'image', status: 'queued' });
    const unrelated = acquireSoftwareJob('blender', { label: 'A Blender install' });
    try {
      await expect(purgeCategory('supercollider')).resolves.toEqual({ category: 'supercollider', subPath: null });
      expect(existsSync(scratchFile)).toBe(false);
    } finally {
      unrelated.release();
    }
  });
});

describe('busy state on the read paths', () => {
  it('ships busy + busyReason on the overview so the button can go before the click', async () => {
    trainingRunsBusy.mockImplementation(busyWith('2 LoRA training run(s) queued or running'));
    const { categories } = await getDataOverview();
    const training = categories.find(c => c.key === 'training-runs');
    expect(training).toMatchObject({ busy: true, busyReason: '2 LoRA training run(s) queued or running' });
    expect(categories.find(c => c.key === 'screenshots')).toMatchObject({ busy: false, busyReason: null });
  });

  it('never leaks the busyCheck function into the payload', async () => {
    const { categories } = await getDataOverview();
    expect(categories.every(c => !('busyCheck' in c))).toBe(true);
    const detail = await getCategoryDetail('training-runs');
    expect('busyCheck' in detail).toBe(false);
  });

  it('reports the same busy state on the category detail', async () => {
    updateDetachedBusy.mockImplementation(busyWith('a self-update is running'));
    const detail = await getCategoryDetail('update-detached');
    expect(detail).toMatchObject({ busy: true, busyReason: 'a self-update is running' });
  });
});
