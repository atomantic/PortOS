/**
 * Concurrency bound regression tests for backup snapshot discovery, manifest
 * fingerprinting, inventory listing, and retention pruning.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const fsTracker = vi.hoisted(() => ({
  active: false,
  delayMs: 5,
  inFlight: { readdir: 0, stat: 0, access: 0, lstat: 0, open: 0, total: 0 },
  peak: { readdir: 0, stat: 0, access: 0, lstat: 0, open: 0, total: 0 },
  calls: { readdir: 0, stat: 0, access: 0, lstat: 0, open: 0 },
  reset(delayMs = 5) {
    this.active = false;
    this.delayMs = delayMs;
    for (const key of Object.keys(this.inFlight)) this.inFlight[key] = 0;
    for (const key of Object.keys(this.peak)) this.peak[key] = 0;
    for (const key of Object.keys(this.calls)) this.calls[key] = 0;
  },
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  const wrap = (name, fn) => async (...args) => {
    if (!fsTracker.active) return fn(...args);
    fsTracker.inFlight[name] += 1;
    fsTracker.inFlight.total += 1;
    fsTracker.calls[name] += 1;
    if (fsTracker.inFlight[name] > fsTracker.peak[name]) fsTracker.peak[name] = fsTracker.inFlight[name];
    if (fsTracker.inFlight.total > fsTracker.peak.total) fsTracker.peak.total = fsTracker.inFlight.total;
    try {
      await new Promise((resolve) => setTimeout(resolve, fsTracker.delayMs));
      return await fn(...args);
    } finally {
      fsTracker.inFlight[name] -= 1;
      fsTracker.inFlight.total -= 1;
    }
  };
  return {
    ...actual,
    readdir: wrap('readdir', actual.readdir),
    stat: wrap('stat', actual.stat),
    access: wrap('access', actual.access),
    lstat: wrap('lstat', actual.lstat),
    open: wrap('open', actual.open),
  };
});

vi.mock('../../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('backup-scan-concurrency-'),
}));

vi.mock('../memory/memoryBackend.js', () => ({
  getBackendName: () => 'postgres',
}));

import { readSnapshotSummaries, SNAPSHOT_SCAN_CONCURRENCY } from './snapshotIndex.js';
import { listSnapshots, MACHINE_HOST, pruneOldSnapshots } from './snapshots.js';

const FAKE_HASH = 'a'.repeat(64);

function makeRehearsalReport(snapshotId) {
  return {
    snapshotId,
    startedAt: '2026-06-01T00:00:00.000Z',
    completedAt: '2026-06-01T00:01:00.000Z',
    status: 'passed',
    checks: {
      manifest: 'passed',
      dbReplay: 'passed',
      schemaSmoke: 'passed',
      assetSample: 'passed',
      rsyncDryRun: 'passed',
    },
    sampledCount: 1,
    totalManifestFiles: 1,
    excludedDirs: [],
    customExcludeCount: 0,
    cleanupStatus: 'cleaned',
    rowCounts: { memories: 1, memory_links: 0 },
    errors: [],
    warnings: [],
  };
}

function seedSnapshot(snapshotDir, id, createdAt, { withRehearsal = false } = {}) {
  mkdirSync(join(snapshotDir, 'data'), { recursive: true });
  writeFileSync(join(snapshotDir, 'manifest.json'), JSON.stringify({
    generatedAt: createdAt,
    fileCount: 1,
    pathStyle: 'posix',
    files: { '../portos-db.sql': FAKE_HASH },
    links: {},
  }));
  writeFileSync(join(snapshotDir, 'portos-db.sql'), '-- PostgreSQL database dump complete\n');
  if (withRehearsal) {
    writeFileSync(join(snapshotDir, 'restore-rehearsal.json'), JSON.stringify(makeRehearsalReport(id)));
  }
}

describe('backup snapshot scan concurrency bounds', () => {
  let destPath;
  let originalMemoryBackend;

  beforeEach(() => {
    fsTracker.reset(5);
    destPath = mkdtempSync(join(tmpdir(), 'portos-backup-concurrency-'));
    originalMemoryBackend = process.env.MEMORY_BACKEND;
    delete process.env.MEMORY_BACKEND;
  });

  afterEach(() => {
    fsTracker.active = false;
    if (originalMemoryBackend === undefined) delete process.env.MEMORY_BACKEND;
    else process.env.MEMORY_BACKEND = originalMemoryBackend;
    rmSync(destPath, { recursive: true, force: true });
  });

  afterAll(cleanupTempDataRoots);

  it('uses a default concurrency bound of 8', () => {
    expect(SNAPSHOT_SCAN_CONCURRENCY).toBe(8);
  });

  it('caps concurrent stat calls during readSnapshotSummaries', async () => {
    const count = 24;
    const nsDir = join(destPath, 'snapshots', MACHINE_HOST);
    const items = [];
    for (let i = 0; i < count; i += 1) {
      const id = `2026-06-${String(i + 1).padStart(2, '0')}T00-00-00`;
      const snapshotDir = join(nsDir, id);
      const createdAt = `2026-06-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`;
      seedSnapshot(snapshotDir, id, createdAt);
      items.push({
        id,
        source: MACHINE_HOST,
        key: `${MACHINE_HOST}/${id}`,
        snapshotDir,
        currentSource: true,
        manifestPath: join(snapshotDir, 'manifest.json'),
      });
    }

    fsTracker.active = true;
    const summaries = await readSnapshotSummaries(destPath, async () => items);
    fsTracker.active = false;

    expect(summaries).toHaveLength(count);
    expect(summaries.map((s) => s.id)).toEqual(items.map((s) => s.id));
    expect(fsTracker.calls.stat).toBeGreaterThanOrEqual(count);
    expect(fsTracker.peak.stat).toBeGreaterThan(1);
    expect(fsTracker.peak.stat).toBeLessThanOrEqual(SNAPSHOT_SCAN_CONCURRENCY);
  });

  it('caps concurrent readdir calls during discoverSnapshots across root directories', async () => {
    const count = 24;
    const snapshotsRoot = join(destPath, 'snapshots');
    for (let i = 0; i < count; i += 1) {
      const id = `2026-05-${String(i + 1).padStart(2, '0')}T00-00-00`;
      seedSnapshot(join(snapshotsRoot, id), id, `2026-05-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`);
    }

    fsTracker.active = true;
    const snapshots = await listSnapshots(destPath);
    fsTracker.active = false;

    expect(snapshots).toHaveLength(count);
    expect(fsTracker.calls.readdir).toBeGreaterThanOrEqual(count + 1);
    expect(fsTracker.peak.readdir).toBeGreaterThan(1);
    expect(fsTracker.peak.readdir).toBeLessThanOrEqual(SNAPSHOT_SCAN_CONCURRENCY);
  });

  it('caps concurrent snapshotState and readRehearsalReport syscalls during listSnapshots', async () => {
    const count = 24;
    const nsDir = join(destPath, 'snapshots', MACHINE_HOST);
    const expectedIds = [];
    for (let i = 0; i < count; i += 1) {
      const id = `2026-06-${String(i + 1).padStart(2, '0')}T00-00-00`;
      const createdAt = `2026-06-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`;
      seedSnapshot(join(nsDir, id), id, createdAt, { withRehearsal: true });
      expectedIds.push(id);
    }

    fsTracker.active = true;
    const snapshots = await listSnapshots(destPath);
    fsTracker.active = false;

    expect(snapshots).toHaveLength(count);
    expect(snapshots.map((s) => s.id)).toEqual([...expectedIds].reverse());
    expect(snapshots.every((s) => s.rehearsal?.status === 'passed')).toBe(true);
    expect(fsTracker.peak.open).toBeGreaterThan(1);
    expect(fsTracker.peak.open).toBeLessThanOrEqual(SNAPSHOT_SCAN_CONCURRENCY);
    expect(fsTracker.peak.access).toBeGreaterThan(1);
    expect(fsTracker.peak.access).toBeLessThanOrEqual(SNAPSHOT_SCAN_CONCURRENCY * 3);
    expect(fsTracker.peak.total).toBeLessThanOrEqual(SNAPSHOT_SCAN_CONCURRENCY * 3);
  });

  it('caps concurrent snapshotState and retention eligibility checks during pruneOldSnapshots', async () => {
    const count = 24;
    const retentionCount = 10;
    const nsDir = join(destPath, 'snapshots', MACHINE_HOST);
    const ids = [];
    for (let i = 0; i < count; i += 1) {
      const id = `2026-06-${String(i + 1).padStart(2, '0')}T00-00-00`;
      const createdAt = `2026-06-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`;
      seedSnapshot(join(nsDir, id), id, createdAt);
      ids.push(id);
    }

    fsTracker.active = true;
    const { pruned } = await pruneOldSnapshots(destPath, retentionCount);
    fsTracker.active = false;

    expect(pruned).toBe(count - retentionCount);
    expect(fsTracker.peak.access).toBeGreaterThan(1);
    expect(fsTracker.peak.access).toBeLessThanOrEqual(SNAPSHOT_SCAN_CONCURRENCY * 3);
    expect(fsTracker.peak.lstat).toBeGreaterThan(1);
    expect(fsTracker.peak.lstat).toBeLessThanOrEqual(SNAPSHOT_SCAN_CONCURRENCY);
    expect(fsTracker.peak.total).toBeLessThanOrEqual(SNAPSHOT_SCAN_CONCURRENCY * 3);

    const remaining = await listSnapshots(destPath);
    expect(remaining.map((s) => s.id)).toEqual(ids.slice(count - retentionCount).reverse());
  });
});
