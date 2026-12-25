import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { convertMetaHumanFbxToGlb } from './metahumanFbxConverter.js';

describe('convertMetaHumanFbxToGlb', () => {
  it('returns 503 when the Blender rigging runtime is not installed', async () => {
    await expect(
      convertMetaHumanFbxToGlb('/tmp/character.fbx', { resolvePython: () => null }),
    ).rejects.toMatchObject({ status: 503, code: 'BLENDER_RUNTIME_UNAVAILABLE' });
  });

  it('invokes the Blender worker with the job JSON and reads the converted GLB bytes', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'portos-mh-conv-test-'));
    try {
      const fakeGlb = Uint8Array.from([0x67, 0x6c, 0x54, 0x46]);
      const runWorker = vi.fn(async ({ jobFile }) => {
        const { readFile } = await import('node:fs/promises');
        const job = JSON.parse(await readFile(jobFile, 'utf8'));
        expect(job.inputFbx).toBe('/tmp/test.fbx');
        await writeFile(job.outputGlb, fakeGlb);
        return { code: 0, tail: '' };
      });
      const bytes = await convertMetaHumanFbxToGlb('/tmp/test.fbx', {
        resolvePython: () => '/opt/blender/python',
        runWorker,
        tempRoot,
      });
      expect(runWorker).toHaveBeenCalledTimes(1);
      expect([...bytes]).toEqual([...fakeGlb]);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
