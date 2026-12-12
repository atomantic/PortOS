import { afterEach, beforeEach, expect, it } from 'vitest';
import { lstat, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTempDataRoot } from '../../server/lib/mockPathsDataRoot.js';
import migration from './495-remove-legacy-loop-output.js';

let rootDir;
const data = (...parts) => join(rootDir, 'data', ...parts);

beforeEach(() => {
  rootDir = createTempDataRoot('portos-legacy-loop-output-');
});

afterEach(async () => {
  await rm(rootDir, { recursive: true, force: true });
});

it('removes output for existing and deleted loops and removes the empty directory', async () => {
  const loops = JSON.stringify([{ id: 'abcdef01', status: 'running' }]);
  await mkdir(data('loops'), { recursive: true });
  await mkdir(data('runs', 'example-run'), { recursive: true });
  await writeFile(data('loops.json'), loops);
  await writeFile(data('loops', 'abcdef01-1.txt'), 'existing loop output');
  await writeFile(data('loops', 'abcdef02-37.txt'), 'deleted loop output');
  await writeFile(data('runs', 'example-run', 'output.txt'), 'provider output');

  await expect(migration.up({ rootDir })).resolves.toEqual({ removed: 2 });
  await expect(lstat(data('loops'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(data('loops.json'), 'utf8')).toBe(loops);
  expect(await readFile(data('runs', 'example-run', 'output.txt'), 'utf8')).toBe('provider output');
  await expect(migration.up({ rootDir })).resolves.toEqual({ removed: 0 });
});

it('preserves unrelated files and directories even when their names look similar', async () => {
  await mkdir(data('loops', 'abcdef01-2.txt'), { recursive: true });
  await writeFile(data('loops', 'abcdef01-1.txt'), 'existing loop output');
  await writeFile(data('loops', 'abcdef01-notes.txt'), 'other file');

  await expect(migration.up({ rootDir })).resolves.toEqual({ removed: 1 });
  expect((await readdir(data('loops'))).sort()).toEqual(['abcdef01-2.txt', 'abcdef01-notes.txt']);
});

it('does not follow a linked output directory', async () => {
  const otherDir = data('other');
  await mkdir(otherDir, { recursive: true });
  await writeFile(join(otherDir, 'abcdef01-1.txt'), 'other file');
  await symlink(otherDir, data('loops'), 'junction');

  await expect(migration.up({ rootDir })).resolves.toEqual({ removed: 0 });
  expect(await readFile(join(otherDir, 'abcdef01-1.txt'), 'utf8')).toBe('other file');
});
