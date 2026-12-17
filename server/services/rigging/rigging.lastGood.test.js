/**
 * A refused re-rig or failed re-animation must not hide the earlier published result
 * (#23656): the stage stays `ready` with the failure in `error`, the published fields
 * survive, and a first attempt that never published still reads `failed`.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { root } = vi.hoisted(() => ({ root: { dir: '' } }));
vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const original = await importOriginal();
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join: j } = await import('node:path');
  root.dir = mkdtempSync(j(tmpdir(), 'rig-last-good-'));
  return { ...original, PATHS: { ...original.PATHS, imageTo3d: root.dir } };
});
vi.mock('../imageTo3d/db.js', () => ({ getModel: vi.fn(), mutateModel: vi.fn() }));
vi.mock('../../lib/databaseMaintenanceJournal.js', () => ({ assertDatabaseAdmission: () => {} }));

const store = await import('../imageTo3d/db.js');
const { rigImageTo3dModel } = await import('./autoSkin.js');
const { retargetImageTo3dModel } = await import('./retarget.js');

const MODEL_ID = 'image3d-example';
const RIG_URL = `/data/image-to-3d/${MODEL_ID}/rig/rig-old/character.rigged.glb`;
const RETARGET_URL = `/data/image-to-3d/${MODEL_ID}/retarget/rt-old/character.animated.glb`;
const refused = () => Object.assign(new Error('Rig refused: too many unweighted vertices'), { code: 'RIGGING_GATE_FAILED', context: { reason: 'unweighted', metrics: { unweighted: 9 } } });

let current;
const rig = (run) => rigImageTo3dModel(MODEL_ID, {}, { run, now: () => 't' });
const retarget = (run) => retargetImageTo3dModel(MODEL_ID, { clip: 'walk.glb' }, {
  run, resolveClip: () => '/clips/walk.glb', now: () => 't',
});
const putFile = (url) => {
  const disk = join(root.dir, url.slice('/data/image-to-3d/'.length));
  mkdirSync(join(disk, '..'), { recursive: true });
  writeFileSync(disk, 'x');
};

afterAll(() => rmSync(root.dir, { recursive: true, force: true }));

beforeEach(() => {
  vi.clearAllMocks();
  rmSync(join(root.dir, MODEL_ID), { recursive: true, force: true });
  current = { id: MODEL_ID, status: 'ready', assetPath: '/model.glb', rig: null, retarget: null };
  store.getModel.mockImplementation(async () => current);
  store.mutateModel.mockImplementation(async (_id, mutate) => {
    current = mutate(current);
    return current;
  });
});

describe('rig failure', () => {
  it('keeps the earlier rig ready and usable for animation when a re-rig is refused', async () => {
    putFile(RIG_URL);
    const published = { status: 'ready', rigId: 'rig-old', assetPath: RIG_URL, sha256: 'a', bytes: 1, summary: { bones: 52 }, skeletonHint: 'mixamo' };
    current.rig = published;

    await expect(rig(async () => { throw refused(); })).rejects.toMatchObject({ code: 'RIGGING_GATE_FAILED' });

    expect(current.rig).toMatchObject({
      status: 'ready', rigId: 'rig-old', assetPath: RIG_URL, summary: { bones: 52 },
      reason: 'unweighted', metrics: { unweighted: 9 },
    });
    expect(current.rig.error).toMatch(/Rig refused/);
    // Animating with the earlier rig is still allowed.
    await expect(retarget(async () => { throw new Error('stop here'); })).rejects.toThrow('stop here');
  });

  it('reads failed when the first rig never published', async () => {
    await expect(rig(async () => { throw refused(); })).rejects.toBeTruthy();
    expect(current.rig).toMatchObject({ status: 'failed', reason: 'unweighted' });
  });

  it('reads failed when the earlier rig files are gone from disk', async () => {
    current.rig = { status: 'ready', rigId: 'rig-old', assetPath: RIG_URL };
    await expect(rig(async () => { throw refused(); })).rejects.toBeTruthy();
    expect(current.rig.status).toBe('failed');
  });
});

describe('retarget failure', () => {
  const publishedRetarget = { status: 'ready', retargetId: 'rt-old', rigId: 'rig-old', clipFile: 'idle.glb', mode: 'strict', assetPath: RETARGET_URL, summary: { clip: 'Idle' } };

  beforeEach(() => {
    current.rig = { status: 'ready', rigId: 'rig-old', skeletonHint: 'mixamo' };
  });

  it('keeps the earlier animation and its clip when a new retarget fails', async () => {
    putFile(RETARGET_URL);
    current.retarget = publishedRetarget;

    await expect(retarget(async () => { throw new Error('worker exited 1'); })).rejects.toThrow('worker exited 1');

    expect(current.retarget).toMatchObject({
      status: 'ready', retargetId: 'rt-old', clipFile: 'idle.glb', mode: 'strict', assetPath: RETARGET_URL,
    });
    expect(current.retarget.error).toMatch(/worker exited 1/);
  });

  it('reads failed and records the clip when nothing was published', async () => {
    await expect(retarget(async () => { throw new Error('worker exited 1'); })).rejects.toBeTruthy();
    expect(current.retarget).toMatchObject({ status: 'failed', clipFile: 'walk.glb' });
  });
});
