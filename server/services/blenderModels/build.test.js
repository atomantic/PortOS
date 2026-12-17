/**
 * The build workflow's settle-then-review ordering: a review that throws after the build was recorded complete
 * must never rewrite that build as failed.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ root: '', model: null, review: null }));

vi.mock('../../lib/backupSnapshotBoundary.js', () => ({ withBackupAssetPublication: (fn) => fn() }));
vi.mock('../blenderWorkspace/jobLog.js', () => ({ openBlenderJobLogFile: async () => ({ write: () => {}, close: async () => {} }) }));
vi.mock('../blenderWorkspace/sourceTree.js', () => ({ walkSourceTree: async () => [] }));
vi.mock('../blenderWorkspace/treeHash.js', () => ({ hashSourceEntries: async () => ({ tree: 'hash' }) }));
vi.mock('./driver.js', () => ({
  requireBlenderModelTool: async () => ({ version: '4.0' }),
  runBlenderModelDriver: async () => ({ ok: true }),
}));
vi.mock('./review.js', () => ({
  pruneBlenderModelReviews: async () => {},
  startBlenderModelReview: (...args) => h.review(...args),
}));
vi.mock('./report.js', () => ({
  collectBlenderModelFacts: () => ({ add: () => {}, facts: () => ({ saved: null, start: null }) }),
  buildBlenderModelReport: () => ({ blenderVersion: '4.0', counts: { error: 0, warning: 0 }, publishable: true, describe: null, checks: { bake: null } }),
}));
vi.mock('./store.js', () => ({
  getModel: async () => h.model,
  mutateModel: async (_id, fn) => { h.model = fn(h.model) ?? h.model; return h.model; },
  announceBlenderModel: () => {},
  listBuildingModelIds: async () => [],
}));
vi.mock('./workspace.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    blenderModelBuildDir: (_id, buildId) => join(h.root, 'builds', buildId),
    blenderModelBuildsDir: () => join(h.root, 'builds'),
    blenderModelSrcDir: () => join(h.root, 'src'),
    blenderModelWorkspaceDir: () => h.root,
  };
});

const ID = 'bmodel-00000000-0000-4000-8000-000000000000';
const { startBlenderModelBuild, __resetBlenderModelBuildsForTests } = await import('./build.js');
const { settleBlenderModelJobs, registry, ownerOf } = await import('./jobs.js');

beforeEach(() => {
  h.root = mkdtempSync(join(tmpdir(), 'blender-build-'));
  mkdirSync(join(h.root, 'src'));
  writeFileSync(join(h.root, 'src', 'model.py'), '');
  h.model = { id: ID, builds: [] };
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  __resetBlenderModelBuildsForTests();
  vi.restoreAllMocks();
  rmSync(h.root, { recursive: true, force: true });
});

describe('startBlenderModelBuild review hand-off', () => {
  it('keeps a completed build complete when superseding an older review throws', async () => {
    h.review = vi.fn(async () => {});
    // An older review whose work rejects while it gives way to this build's review.
    const older = registry.create(ownerOf(ID), { kind: 'review', buildId: 'older' });
    older.done = Promise.reject(new Error('older review exploded'));
    older.done.catch(() => {});
    const { build } = await startBlenderModelBuild(ID, { quality: 'draft' });
    await settleBlenderModelJobs(ID);
    expect(h.review).toHaveBeenCalled();
    expect(h.model.builds.find((b) => b.id === build.id)).toMatchObject({ status: 'complete', error: null });
  });
});
