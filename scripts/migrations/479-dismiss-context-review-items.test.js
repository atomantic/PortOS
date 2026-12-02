import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import migration from './479-dismiss-context-review-items.js';

let rootDir;
let path;

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'context-review-items-'));
  path = join(rootDir, 'data/review/items.json');
});

afterEach(async () => {
  await rm(rootDir, { recursive: true, force: true });
});

it('dismisses only pending items in the three retired categories and records the migration', async () => {
  const retired = ['client-error', 'health-issue', 'warning'].map(category => ({
    id: category, status: 'pending', metadata: { category, referenceId: 'keep-this' },
  }));
  const preserved = [
    { id: 'brief', status: 'pending', type: 'briefing' },
    { id: 'done', status: 'completed', metadata: { category: 'client-error' } },
    { id: 'ignored', status: 'dismissed', metadata: { category: 'warning' } },
  ];
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify([...retired, ...preserved]));

  expect(await migration.up({ rootDir })).toEqual({ dismissed: 3 });
  const output = JSON.parse(await readFile(path, 'utf8'));
  expect(output).toEqual([
    ...retired.map(item => ({
      ...item,
      status: 'dismissed',
      updatedAt: expect.any(String),
      metadata: { ...item.metadata, dismissedByMigration: '479-dismiss-context-review-items' },
    })),
    ...preserved,
  ]);
  const writtenAt = (await stat(path)).mtimeMs;
  expect(await migration.up({ rootDir })).toEqual({ dismissed: 0 });
  expect((await stat(path)).mtimeMs).toBe(writtenAt);
});

it('is a no-op with no store or no matching items', async () => {
  expect(await migration.up({ rootDir })).toEqual({ dismissed: 0 });
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });

  await mkdir(dirname(path), { recursive: true });
  const original = '[{"id":"keep","status":"pending","type":"briefing"}]';
  await writeFile(path, original);
  expect(await migration.up({ rootDir })).toEqual({ dismissed: 0 });
  expect(await readFile(path, 'utf8')).toBe(original);
});
