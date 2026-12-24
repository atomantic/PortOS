import { describe, it, expect, vi, afterAll, beforeEach } from 'vitest';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

const root = () => lazyTempDataRoot('portos-reference-delete-');
vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-reference-delete-') }));

const { deleteReferenceRepo } = await import('./referenceRepos.js');
const { invalidateCache } = await import('./apps.js');

const REMOVED = '11111111-1111-4111-8111-111111111111';
const IN_USE = '22222222-2222-4222-8222-222222222222';
const ORPHAN = '33333333-3333-4333-8333-333333333333';
const URL = 'https://example.com/upstream.git';

const clone = (name) => join(root(), 'cos', 'reference-repos', name);
const makeDir = (path) => { mkdirSync(path, { recursive: true }); writeFileSync(join(path, 'file'), 'x'); };
const seed = (refs) => {
  writeFileSync(join(root(), 'apps.json'), JSON.stringify({
    apps: {
      'app-1': { name: 'One', referenceRepos: refs },
      'app-2': { name: 'Two', archived: true, referenceRepos: [{ id: IN_USE, repoUrl: URL }] },
    },
  }));
  invalidateCache();
};

beforeEach(() => {
  rmSync(clone(''), { recursive: true, force: true });
  [REMOVED, IN_USE, ORPHAN, 'not-a-uuid'].forEach((name) => makeDir(clone(name)));
});
afterAll(cleanupTempDataRoots);

describe('deleteReferenceRepo clone cleanup', () => {
  it('deletes the removed clone and unreferenced UUID folders, keeping ones in use', async () => {
    seed([{ id: REMOVED, repoUrl: URL }]);
    await deleteReferenceRepo('app-1', REMOVED);
    expect(existsSync(clone(REMOVED))).toBe(false);
    expect(existsSync(clone(ORPHAN))).toBe(false);
    expect(existsSync(clone(IN_USE))).toBe(true);
    expect(existsSync(clone('not-a-uuid'))).toBe(true);
  });

  it('leaves a local-path reference untouched, even inside the managed folder', async () => {
    const outside = join(root(), 'checkout');
    makeDir(outside);
    seed([{ id: REMOVED, repoUrl: outside }]);
    await deleteReferenceRepo('app-1', REMOVED);
    expect(existsSync(join(outside, 'file'))).toBe(true);

    makeDir(clone(ORPHAN));
    seed([{ id: REMOVED, repoUrl: clone(ORPHAN) }]);
    await deleteReferenceRepo('app-1', REMOVED);
    expect(existsSync(clone(ORPHAN))).toBe(true);
  });
});
