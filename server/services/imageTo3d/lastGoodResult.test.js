import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { root } = vi.hoisted(() => ({ root: { dir: '' } }));
vi.mock('../../lib/fileUtils.js', async () => {
  const { mkdtempSync: mk } = await import('node:fs');
  const { tmpdir: tmp } = await import('node:os');
  const { join: j } = await import('node:path');
  root.dir = mk(j(tmp(), 'last-good-'));
  return { PATHS: { imageTo3d: root.dir } };
});

const { failedAttemptPatch, isPublishedOnDisk } = await import('./lastGoodResult.js');

afterAll(() => rmSync(root.dir, { recursive: true, force: true }));

describe('isPublishedOnDisk', () => {
  it('is true only for a served path whose file exists', async () => {
    mkdirSync(join(root.dir, 'm1'), { recursive: true });
    writeFileSync(join(root.dir, 'm1', 'model.glb'), 'x');
    expect(await isPublishedOnDisk('/data/image-to-3d/m1/model.glb')).toBe(true);
    expect(await isPublishedOnDisk('/data/image-to-3d/m2/model.glb')).toBe(false);
  });

  it('refuses absent, foreign and escaping paths', async () => {
    expect(await isPublishedOnDisk(null)).toBe(false);
    expect(await isPublishedOnDisk(undefined)).toBe(false);
    expect(await isPublishedOnDisk('/mesh.glb')).toBe(false);
    expect(await isPublishedOnDisk('/data/image-to-3d/../../etc/hosts')).toBe(false);
  });
});

describe('failedAttemptPatch', () => {
  it('restores ready and keeps failure-only fields off the published record', () => {
    expect(failedAttemptPatch(true, { error: 'boom' }, { clipFile: 'new.glb' }))
      .toEqual({ status: 'ready', error: 'boom' });
  });

  it('reads failed with the failure-only fields when nothing was published', () => {
    expect(failedAttemptPatch(false, { error: 'boom' }, { clipFile: 'new.glb' }))
      .toEqual({ status: 'failed', error: 'boom', clipFile: 'new.glb' });
  });
});
