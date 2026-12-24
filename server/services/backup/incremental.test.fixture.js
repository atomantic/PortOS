import { authorityBodies, machineHost, snapshotCutSeam, testDataRoot } from '../backup.test.fixture.js';
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { spawn, spawnSync } from '../../lib/childProcess.js';
import { runBackup } from '../backup.js';
import { copyBackupCredentials, linkBackupFiles, reconcileBackupFiles } from './rsync.js';

const fixture = 'incremental-fixture';
const textHash = text => createHash('sha256').update(text).digest('hex');
const old = new Date('2000-01-01T00:00:00.000Z');
const source = () => join(testDataRoot(), fixture);
const excludes = ['/backup/', '/workflow-maintenance/'];
const snapshotDir = (root, id) => join(root, 'snapshots', machineHost, id);
const stored = (root, id, name) => join(snapshotDir(root, id), 'data', fixture, name);
const native = await vi.importActual('node:fs/promises');
const nativeRsync = await vi.importActual('./rsync.js');
const nativeSpawn = (await vi.importActual('../../lib/childProcess.js')).spawn;
const rsyncAvailable = spawnSync('rsync', ['--version']).error?.code !== 'ENOENT';
let dest;

async function put(name, bytes, stamp = old) {
  const path = join(source(), name);
  await native.writeFile(path, bytes);
  await native.utimes(path, stamp, stamp);
}

const nextRun = options => {
  vi.setSystemTime(Date.now() + 60_000);
  return runBackup(dest, null, { excludePaths: excludes, ...options });
};
const inode = async path => (await native.lstat(path, { bigint: true })).ino;

function useIncrementalSnapshotFixture() {
  beforeEach(async () => {
    // Keep real filesystem ctimes outside the synthetic bulk-copy window.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 3600_000);
    vi.stubEnv('MEMORY_BACKEND', 'file');
    vi.stubEnv('PORTOS_RSYNC', 'rsync');
    spawn.mockImplementation(nativeSpawn);
    copyBackupCredentials.mockImplementation(nativeRsync.copyBackupCredentials);
    linkBackupFiles.mockImplementation(nativeRsync.linkBackupFiles);
    reconcileBackupFiles.mockImplementation(nativeRsync.reconcileBackupFiles);
    fs.stat.mockImplementation(native.stat);
    dest = await native.mkdtemp(join(tmpdir(), 'portos-incremental-'));
    await native.mkdir(source(), { recursive: true });
  });
  afterEach(async () => {
    await authorityBodies.drain();
    vi.useRealTimers();
    snapshotCutSeam.wrap = null;
    rmSync(source(), { recursive: true, force: true });
    if (dest) rmSync(dest, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
}

export { dest, excludes, fixture, inode, native, nativeRsync, nativeSpawn, nextRun, old, put, rsyncAvailable, snapshotDir, source, stored, textHash, useIncrementalSnapshotFixture };
