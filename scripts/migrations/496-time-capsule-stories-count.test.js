import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createTempDataRoot } from '../../server/lib/mockPathsDataRoot.js';
import migration from './496-time-capsule-stories-count.js';

let rootDir;
const dir = () => join(rootDir, 'data', 'digital-twin', 'snapshots');
const read = async (name) => JSON.parse(await readFile(join(dir(), name), 'utf8'));

beforeEach(async () => {
  rootDir = createTempDataRoot('portos-capsule-stories-');
  await mkdir(dir(), { recursive: true });
});
afterEach(() => rm(rootDir, { recursive: true, force: true }));

it('recomputes story counts in snapshot files and index, idempotently', async () => {
  const stories = { version: 1, stories: [{ id: 'a' }, { id: 'b' }], usedPrompts: [], deletedStories: [] };
  const summary = { storiesCount: 0, goalsCount: 1 };
  await writeFile(join(dir(), 's1.json'), JSON.stringify({ id: 's1', summary, data: { 'autobiography/stories.json': stories } }));
  await writeFile(join(dir(), 's2.json'), JSON.stringify({ id: 's2', summary, data: {} }));
  await writeFile(join(dir(), 'index.json'), JSON.stringify({ snapshots: [{ id: 's1', summary }, { id: 's2', summary }] }));

  await expect(migration.up({ rootDir })).resolves.toEqual({ updated: 1 });
  expect((await read('s1.json')).summary).toEqual({ storiesCount: 2, goalsCount: 1 });
  expect((await read('s2.json')).summary.storiesCount).toBe(0);
  const index = await read('index.json');
  expect(index.snapshots.map((s) => s.summary.storiesCount)).toEqual([2, 0]);
  await expect(migration.up({ rootDir })).resolves.toEqual({ updated: 0 });
});

it('is a no-op without snapshots', async () => {
  await expect(migration.up({ rootDir })).resolves.toEqual({ updated: 0 });
});
