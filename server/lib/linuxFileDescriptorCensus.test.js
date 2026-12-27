import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { countLinuxFileDescriptors } from './linuxFileDescriptorCensus.js';

let root;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'fd-census-')); });
afterEach(() => rm(root, { recursive: true, force: true }));
async function proc(pid, label, counts) {
  await mkdir(join(root, String(pid), 'fd'), { recursive: true });
  await writeFile(join(root, String(pid), 'comm'), label);
  for (let i = 0; i < counts; i++) {
    // Numeric directory entries are counted; target path is never resolved/read.
    if (process.platform === 'win32') await writeFile(join(root, String(pid), 'fd', String(i)), '');
    else await symlink('/not-a-real/private-socket-target', join(root, String(pid), 'fd', String(i)));
  }
}
it('counts only descriptor directory entries and a bounded short process label', async () => {
  await proc(123, 'worker\n', 3);
  await proc(456, 'runner:bad/path\n', 5);
  const result = countLinuxFileDescriptors({ root });
  expect(result.rows).toEqual([{ pid: 456, name: 'runner?bad?path', count: 5 }, { pid: 123, name: 'worker', count: 3 }]);
  expect(result).toMatchObject({ scanned: 2, skipped: 0, partial: false });
  expect(JSON.stringify(result)).not.toContain('private-socket-target');
});
it('reports partial coverage when caps prevent an exact count', async () => {
  await proc(123, 'worker', 4);
  await proc(456, 'helper', 1);
  const result = countLinuxFileDescriptors({ root, maxPerProcess: 3 });
  expect(result).toMatchObject({ partial: true, scanned: 1, skipped: 1, rows: [{ pid: 456, name: 'helper', count: 1 }] });
  expect(countLinuxFileDescriptors({ root, maxProcesses: 1 }).partial).toBe(true);
});
