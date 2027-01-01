import { createHash } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { waitForAbort } from '../../lib/testHelper.js';

const mocks = vi.hoisted(() => ({
  liveData: '',
  liveDatabase: 'portos',
  database: 'portos_rehearsal_0123456789ab_test',
  prepareDb: vi.fn(),
  replayDb: vi.fn(),
  sweepDbs: vi.fn(),
  rsync: vi.fn(),
  poolQuery: vi.fn(),
  restore: vi.fn(),
  admission: vi.fn(),
}));

vi.mock('../../lib/paths.js', async original => {
  const actual = await original();
  return { ...actual, PATHS: { ...actual.PATHS, get data() { return mocks.liveData; } } };
});
vi.mock('../../lib/db.js', async original => ({
  ...await original(),
  POOL_CONFIG: { get database() { return mocks.liveDatabase; } },
  query: mocks.poolQuery,
  withDatabaseMaintenance: mocks.admission,
}));
vi.mock('../../../scripts/rehearsal-scratch-db.js', async original => ({
  ...await original(),
  newScratchDbName: () => mocks.database,
}));
vi.mock('./rehearsalDb.js', () => ({
  REHEARSAL_DB_MAJOR: 17,
  prepareRehearsalDb: mocks.prepareDb,
  rehearseDatabase: mocks.replayDb,
  sweepRehearsalDbs: mocks.sweepDbs,
}));
vi.mock('./rsync.js', async original => ({ ...await original(), runRsync: mocks.rsync }));
vi.mock('./dbRestore.js', () => ({ restorePostgres: mocks.restore }));

import { cancelRestoreRehearsal, startRestoreRehearsal } from './rehearsal.js';
import { deleteSnapshot, listSnapshots } from './snapshots.js';

const id = '2026-01-01T00-00-00';
const source = '@legacy';
const text = 'synthetic record value';
const sql = `-- PostgreSQL database dump
CREATE TABLE public.memories (value text);
CREATE TABLE public.memory_links (value text);
COPY public.memories (value) FROM stdin;
${text}
\\.
--
-- PostgreSQL database dump complete
--
`;
const sha = data => createHash('sha256').update(data).digest('hex');
let root;
let dest;
let snapshot;
let data;

async function snapshotFixture(destination, fileCount = 2) {
  const snap = join(destination, 'snapshots', id);
  const assets = join(snap, 'data');
  await mkdir(assets, { recursive: true });
  const files = { '../portos-db.sql': sha(sql) };
  for (let index = 0; index < fileCount; index += 1) {
    const path = `asset-${String(index).padStart(2, '0')}.txt`;
    await writeFile(join(assets, path), text);
    files[path] = sha(text);
  }
  await writeFile(join(snap, 'portos-db.sql'), sql);
  await writeFile(join(snap, 'manifest.json'), JSON.stringify({
    generatedAt: '2026-01-01T00:00:00Z', fileCount: Object.keys(files).length, files,
  }));
  return { snap, assets };
}

const start = (destination = dest, onProgress = () => {}) => startRestoreRehearsal(destination, id, { source, onProgress });

beforeEach(async () => {
  vi.resetAllMocks();
  root = await mkdtemp(join(tmpdir(), 'backup-rehearsal-fixture-'));
  dest = join(root, 'backup');
  mocks.liveData = join(root, 'live');
  mocks.database = 'portos_rehearsal_0123456789ab_test';
  mocks.liveDatabase = 'portos';
  await mkdir(mocks.liveData);
  await writeFile(join(mocks.liveData, 'restore-marker.json'), text);
  ({ snap: snapshot, assets: data } = await snapshotFixture(dest));
  mocks.prepareDb.mockResolvedValue({ cli: {}, owner: 'example' });
  mocks.sweepDbs.mockResolvedValue(true);
  mocks.rsync.mockImplementation(async (_src, target, flags) => {
    expect(await readdir(target)).toEqual([]);
    expect(flags).toContain('--dry-run');
  });
  mocks.replayDb.mockImplementation(async (_, options) => {
    expect(options.database).toMatch(/^portos_rehearsal_[a-f0-9]{12}_test$/);
    expect(await readFile(options.replayPath, 'utf8')).toBe(sql);
    options.onReplay();
    options.onCleanup(true);
    return { rowCounts: { memories: 1, memory_links: 0 } };
  });
});

afterEach(async () => {
  expect(mocks.poolQuery).not.toHaveBeenCalled();
  expect(mocks.restore).not.toHaveBeenCalled();
  expect(mocks.admission).not.toHaveBeenCalled();
  expect(await readFile(join(root, 'live', 'restore-marker.json'), 'utf8')).toBe(text);
  await rm(root, { recursive: true, force: true });
});

describe('snapshot restore rehearsal', () => {
  it('proves replay and smoke checks, checks the full manifest and saves a redacted report', async () => {
    await snapshotFixture(dest, 30);
    const report = await start().completion;
    expect(report).toMatchObject({
      snapshotId: id, status: 'passed', cleanupStatus: 'cleaned', sampledCount: 30, totalManifestFiles: 30,
      checks: { manifest: 'passed', dbReplay: 'passed', schemaSmoke: 'passed', assetSample: 'passed', rsyncDryRun: 'passed' },
      rowCounts: { memories: 1, memory_links: 0 }, excludedTableData: ['restore_receipts', 'media_assets', 'conversation_text'],
      excludedDirs: expect.arrayContaining(['/browser-profile/']),
      warnings: [expect.objectContaining({ code: 'legacy_exclusions' })],
    });
    expect(Date.parse(report.completedAt)).toBeGreaterThanOrEqual(Date.parse(report.startedAt));
    expect(JSON.stringify(report)).not.toContain(text);
    await expect(lstat(dirname(mocks.replayDb.mock.calls[0][1].replayPath))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readdir(join(root, 'live'))).toEqual(['restore-marker.json']);
    expect(await listSnapshots(dest)).toEqual([expect.objectContaining({ id, rehearsal: report })]);
  });

  it('detects corruption through another hard link outside the former 24-file sample', async () => {
    await snapshotFixture(dest, 30);
    const shared = join(root, 'earlier-snapshot-asset');
    await link(join(data, 'asset-29.txt'), shared);
    try {
      await writeFile(shared, 'changed after backup');
      await expect(start().completion).resolves.toMatchObject({
        status: 'failed', sampledCount: 30, totalManifestFiles: 30,
        errors: [expect.objectContaining({ code: 'asset_checksum_mismatch' })],
      });
    } finally {
      await rm(shared);
    }
  });

  it('reports a truncated dump separately from file checks and refuses replay', async () => {
    await writeFile(join(snapshot, 'portos-db.sql'), sql.slice(0, -35));
    const report = await start().completion;
    expect(report).toMatchObject({
      status: 'failed', cleanupStatus: 'cleaned',
      errors: [expect.objectContaining({ code: 'dump_incomplete' })],
      checks: { manifest: 'failed', assetSample: 'passed', rsyncDryRun: 'passed', dbReplay: 'skipped', schemaSmoke: 'skipped' },
    });
    expect(mocks.replayDb).not.toHaveBeenCalled();
  });

  it('refuses a complete dump whose rows changed after the backup, before replay', async () => {
    // The manifest still records the original dump, so only the dump checksum can catch the altered row.
    await writeFile(join(snapshot, 'portos-db.sql'), sql.replace(text, 'altered record value'));
    const report = await start().completion;
    expect(report).toMatchObject({
      status: 'failed', cleanupStatus: 'cleaned',
      errors: [expect.objectContaining({ code: 'dump_checksum_mismatch' })],
      checks: { dbReplay: 'skipped', schemaSmoke: 'skipped' },
    });
    expect(mocks.replayDb).not.toHaveBeenCalled();
  });

  it('refuses dump transaction control before replay', async () => {
    const changed = sql.replace('-- PostgreSQL database dump\n', '-- PostgreSQL database dump\nCOMMIT;\n');
    await writeFile(join(snapshot, 'portos-db.sql'), changed);
    const path = join(snapshot, 'manifest.json');
    const manifest = JSON.parse(await readFile(path, 'utf8'));
    manifest.files['../portos-db.sql'] = sha(changed);
    await writeFile(path, JSON.stringify(manifest));
    await expect(start().completion).resolves.toMatchObject({ status: 'failed',
      errors: [expect.objectContaining({ code: 'dump_unsupported' })],
    });
    expect(mocks.replayDb).not.toHaveBeenCalled();
  });

  it.each(['missing', 'corrupt'])('reports a %s sampled asset separately from database replay', async (kind) => {
    const asset = join(data, 'asset-00.txt');
    if (kind === 'missing') await rm(asset);
    else await writeFile(asset, 'synthetic checksum mismatch');
    const report = await start().completion;
    expect(report).toMatchObject({
      status: 'failed', cleanupStatus: 'cleaned', sampledCount: 1, totalManifestFiles: 2,
      errors: [expect.objectContaining({ code: kind === 'missing' ? 'asset_missing' : 'asset_checksum_mismatch' })],
      checks: { assetSample: 'failed', dbReplay: 'passed', schemaSmoke: 'passed' },
    });
  });

  it('holds the snapshot lease and single-flight slot through cancellation cleanup', async () => {
    const entered = Promise.withResolvers();
    mocks.replayDb.mockImplementationOnce(async (_, { signal, onCleanup }) => {
      entered.resolve();
      await waitForAbort(signal);
      onCleanup(true);
      signal.throwIfAborted();
    });
    const progress = vi.fn();
    const rehearsal = start(dest, progress);
    await entered.promise;
    expect(() => start()).toThrow(expect.objectContaining({ code: 'REHEARSAL_BUSY' }));
    await expect(deleteSnapshot(dest, id, { source })).rejects.toMatchObject({ code: 'SNAPSHOT_IN_USE' });
    const [{ runId }] = progress.mock.calls[0];
    expect(cancelRestoreRehearsal('another-snapshot', runId)).toBe(false);
    expect(cancelRestoreRehearsal(id, runId)).toBe(true);
    await expect(rehearsal.completion).resolves.toMatchObject({ status: 'canceled', cleanupStatus: 'cleaned' });
    expect(cancelRestoreRehearsal(id, runId)).toBe(false);
    await expect(start().completion).resolves.toMatchObject({ status: 'passed' });
  });

  it('keeps the file checks in the report when the PostgreSQL image download fails', async () => {
    mocks.prepareDb.mockResolvedValueOnce({ error: 'docker_image_download_failed' });
    await expect(start().completion).resolves.toMatchObject({
      status: 'failed', cleanupStatus: 'cleaned',
      errors: [expect.objectContaining({ code: 'docker_image_download_failed' })],
      checks: { manifest: 'passed', assetSample: 'passed', rsyncDryRun: 'passed', dbReplay: 'failed', schemaSmoke: 'skipped' },
    });
    expect(mocks.replayDb).not.toHaveBeenCalled();
  });

  it('reports a cancel during the image download as canceled, not as a failed download', async () => {
    const entered = Promise.withResolvers();
    mocks.prepareDb.mockImplementationOnce(async (_, { signal, onPull }) => {
      onPull();
      entered.resolve();
      await waitForAbort(signal);
      signal.throwIfAborted();
    });
    const progress = vi.fn();
    const rehearsal = start(dest, progress);
    await entered.promise;
    const [{ runId }] = progress.mock.calls.at(-1);
    expect(cancelRestoreRehearsal(id, runId)).toBe(true);
    await expect(rehearsal.completion).resolves.toMatchObject({
      status: 'canceled', cleanupStatus: 'cleaned', errors: [],
      checks: { manifest: 'passed', assetSample: 'passed', rsyncDryRun: 'passed' },
    });
    expect(mocks.replayDb).not.toHaveBeenCalled();
  });

  it('shows the image download stage only when a pull runs', async () => {
    const progress = vi.fn();
    await start(dest, progress).completion;
    expect(progress.mock.calls.map(([frame]) => frame.stage)).not.toContain('databaseImage');

    mocks.prepareDb.mockImplementationOnce(async (_, { onPull }) => {
      onPull();
      return { cli: {}, owner: 'example' };
    });
    const pulled = vi.fn();
    await expect(start(dest, pulled).completion).resolves.toMatchObject({ status: 'passed' });
    expect(pulled.mock.calls.map(([frame]) => frame.stage)).toContain('databaseImage');
  });

  it('reports missing scratch CREATEDB without consulting the live database', async () => {
    mocks.replayDb.mockImplementationOnce(async (_, { onCleanup }) => {
      onCleanup(true);
      return { error: 'scratch_createdb' };
    });
    await expect(start().completion).resolves.toMatchObject({
      status: 'failed', cleanupStatus: 'cleaned', checks: { dbReplay: 'failed', schemaSmoke: 'skipped' },
      errors: [expect.objectContaining({ code: 'scratch_createdb', message: expect.stringMatching(/could not create/i) })],
    });
  });

  it.each(['live database name', 'invalid database name', 'temp in live data', 'backup in live data'])(
    'refuses %s before creating rehearsal storage', async condition => {
      let destination = dest;
      if (condition === 'live database name') mocks.liveDatabase = mocks.database;
      if (condition === 'invalid database name') mocks.database = 'portos';
      if (condition === 'temp in live data') mocks.liveData = tmpdir();
      if (condition === 'backup in live data') {
        destination = join(mocks.liveData, 'nested-backup');
        ({ snap: snapshot } = await snapshotFixture(destination));
      }
      await expect(start(destination).completion).rejects.toMatchObject({ code: 'REHEARSAL_UNSAFE_TARGET' });
      expect(mocks.rsync).not.toHaveBeenCalled();
      expect(mocks.prepareDb).not.toHaveBeenCalled();
      await expect(lstat(join(snapshot, 'restore-rehearsal.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  it.skipIf(process.platform === 'win32')('checks a recorded symlink by target text, including when both targets have equal bytes', async () => {
    const manifestPath = join(snapshot, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    const alias = join(data, 'alias');
    await symlink('asset-00.txt', alias);
    await writeFile(manifestPath, JSON.stringify({
      ...manifest, pathStyle: 'posix', links: { alias: sha('asset-00.txt') },
    }));
    await expect(start().completion).resolves.toMatchObject({
      status: 'passed', sampledCount: 3, checks: { assetSample: 'passed' },
    });

    await rm(alias);
    await symlink('asset-01.txt', alias);
    await expect(start().completion).resolves.toMatchObject({
      status: 'failed', errors: [expect.objectContaining({ code: 'asset_checksum_mismatch' })],
    });
  });

  it.skipIf(process.platform === 'win32')('rehearses historical manifests after bytes under a directory link change', async () => {
    const external = join(root, 'external');
    await mkdir(external);
    const outside = join(external, 'outside.txt');
    await writeFile(outside, 'changed external bytes');
    await symlink(external, join(data, 'alias'), 'dir');
    const manifestPath = join(snapshot, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    manifest.files['alias/outside.txt'] = sha('original external bytes');
    await writeFile(manifestPath, JSON.stringify({
      ...manifest, fileCount: manifest.fileCount + 1, pathStyle: 'posix', links: { alias: sha(external) },
    }));
    await expect(start().completion).resolves.toMatchObject({
      status: 'passed', totalManifestFiles: 3, sampledCount: 3, checks: { manifest: 'passed', assetSample: 'passed' },
    });
  });

  it.skipIf(process.platform === 'win32')('refuses a sampled symlink that would read outside the archive', async () => {
    await rm(join(data, 'asset-00.txt'));
    await symlink(join(mocks.liveData, 'restore-marker.json'), join(data, 'asset-00.txt'));
    const report = await start().completion;
    expect(report.errors).toEqual([expect.objectContaining({ code: 'asset_unreadable' })]);
  });
});
