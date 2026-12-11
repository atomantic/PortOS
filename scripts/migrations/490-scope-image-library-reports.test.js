import { expect, it, onTestFinished } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import migration from './490-scope-image-library-reports.js';

it('adds PNG-only coverage to saved legacy image library reports without rewriting other data', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'image-library-coverage-'));
  onTestFinished(() => rm(rootDir, { recursive: true, force: true }));
  const dir = join(rootDir, 'data');
  await mkdir(dir);
  const path = join(dir, 'media-holders.json');
  expect(await migration.up({ rootDir })).toEqual({ updated: 0 });
  await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });

  const legacy = { at: '2026-05-22T00:00:00Z', mtimes: {}, checked: [], complete: true };
  const store = {
    version: 1,
    holdings: {},
    releases: [],
    reports: {
      older: { image: { imageLibrary: legacy, mediaCollections: legacy } },
      newer: { image: { imageLibrary: { ...legacy, extensions: ['.png', '.jpg'] } } },
    },
  };
  await writeFile(path, JSON.stringify(store));
  expect(await migration.up({ rootDir })).toEqual({ updated: 1 });
  expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({
    ...store,
    reports: { ...store.reports, older: { image: { imageLibrary: { ...legacy, extensions: ['.png'] }, mediaCollections: legacy } } },
  });
  expect(await migration.up({ rootDir })).toEqual({ updated: 0 });
});
