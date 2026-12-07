/** Incremental snapshot contracts exercised with native rsync, tar and temporary install/destination trees. */
import { authorityBodies, machineHost, snapshotCutSeam, testDataRoot } from './backup.test.fixture.js';
import { execFileSync, spawn as spawnChild, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, vi } from 'vitest';
import * as fs from 'fs/promises';
import { spawn } from '../lib/childProcess.js';
import { deleteSnapshot, getState, listSnapshots, openSnapshotStream, restoreSnapshot, runBackup } from './backup.js';
import { RESTORE_CREDENTIAL_FILES } from './backup/excludes.js';
import * as identities from './backup/directoryIdentity.js';
import { snapshotDeletionPath } from './backup/snapshots.js';
import { copyBackupCredentials, linkBackupFiles, reconcileBackupFiles } from './backup/rsync.js';

const fixture = 'incremental-fixture';
const textHash = text => createHash('sha256').update(text).digest('hex');
const old = new Date('2000-01-01T00:00:00.000Z');
const source = () => join(testDataRoot(), fixture);
const excludes = ['/backup/', '/workflow-maintenance/'];
const snapshotDir = (root, id) => join(root, 'snapshots', machineHost, id);
const stored = (root, id, name) => join(snapshotDir(root, id), 'data', fixture, name);
const native = await vi.importActual('fs/promises');
const nativeRsync = await vi.importActual('./backup/rsync.js');
const nativeSpawn = (await vi.importActual('../lib/childProcess.js')).spawn;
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

describe.skipIf(!rsyncAvailable)('incremental snapshots', () => {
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

  authorityBodies.it('links the unchanged tree and restores and downloads it after pruning its reference', async () => {
    await put('sample.bin', 'synthetic media');
    const first = await nextRun();
    expect(first.manifest).toMatchObject({ incremental: false, incrementalReason: 'no_eligible_reference' });
    const originalInode = await inode(stored(dest, first.snapshotId, 'sample.bin'));
    spawn.mockClear();
    snapshotCutSeam.wrap = async (acquire, ...args) => {
      const invocations = spawn.mock.calls.map(([, argv]) => argv);
      expect(invocations).toHaveLength(2);
      expect(invocations[1].some(flag => flag.startsWith('--link-dest='))).toBe(true);
      return acquire(...args);
    };
    const second = await nextRun({ retentionCount: 1 });
    snapshotCutSeam.wrap = null;
    expect(spawn).toHaveBeenCalledTimes(2);
    const stats = { incremental: true, filesCopied: 0, filesLinked: 1, hashesReused: 1, deltaFiles: 0 };
    expect(second).toMatchObject({ ...stats, prunedSnapshots: 1, manifest: stats });
    await expect(getState()).resolves.toMatchObject(stats);
    await expect(inode(stored(dest, second.snapshotId, 'sample.bin'))).resolves.toBe(originalInode);
    await expect(native.access(snapshotDir(dest, first.snapshotId))).rejects.toMatchObject({ code: 'ENOENT' });
    fs.readFile.mockClear();
    await expect(listSnapshots(dest)).resolves.toMatchObject([{
      id: second.snapshotId, createdAt: second.manifest.generatedAt, fileCount: second.manifest.fileCount,
    }]);
    expect(fs.readFile.mock.calls.some(([path]) => String(path).endsWith('manifest.json'))).toBe(false);

    const stream = await openSnapshotStream(dest, second.snapshotId);
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    expect(execFileSync('tar', ['-xzO', '-f', '-', `${second.snapshotId}/data/${fixture}/sample.bin`], {
      input: Buffer.concat(chunks), encoding: 'utf8',
    })).toBe('synthetic media');
    await put('sample.bin', 'overwritten live fixture');
    await expect(restoreSnapshot(dest, second.snapshotId, { dryRun: false, subdirFilter: fixture }))
      .resolves.toMatchObject({ verification: { status: 'verified' } });
    await expect(native.readFile(join(source(), 'sample.bin'), 'utf8')).resolves.toBe('synthetic media');
  });

  authorityBodies.it('fully restores POSIX names and the recorded symlink target', async context => {
    if (process.platform === 'win32') context.skip('Requires POSIX names and symlinks.');
    // Full restore refreshes runtime owners and writes their files into this
    // suite's temporary install. Keep them out of the next backup fixture.
    context.onTestFinished(async () => {
      for (const name of ['agents', 'database-authority.json', 'voice-timers.json']) {
        await native.rm(join(testDataRoot(), name), { recursive: true, force: true });
      }
    });
    const records = {
      'a\\b.txt': 'literal backslash',
      'a/b.txt': 'nested path',
      'line\nbreak.txt': 'newline',
      '-example.txt': 'leading dash',
    };
    await native.mkdir(join(source(), 'a'));
    for (const [name, bytes] of Object.entries(records)) await put(name, bytes);
    await native.symlink('-example.txt', join(source(), 'alias'));

    const backup = await nextRun();
    expect(backup).toMatchObject({ status: 'ok', manifest: { pathStyle: 'posix', fileCount: 4 } });
    expect(backup.manifest.links).toHaveProperty([fixture + '/alias'], textHash('-example.txt'));
    await native.rm(source(), { recursive: true });
    await expect(restoreSnapshot(dest, backup.snapshotId, { dryRun: false })).resolves.toMatchObject({
      verification: { status: 'verified', checkedFiles: 5 },
    });
    for (const [name, bytes] of Object.entries(records)) {
      await expect(native.readFile(join(source(), name), 'utf8')).resolves.toBe(bytes);
    }
    await expect(native.readlink(join(source(), 'alias'))).resolves.toBe('-example.txt');

    await native.unlink(stored(dest, backup.snapshotId, 'alias'));
    await native.symlink('line\nbreak.txt', stored(dest, backup.snapshotId, 'alias'));
    await expect(restoreSnapshot(dest, backup.snapshotId)).rejects.toMatchObject({ code: 'BACKUP_FILE_INTEGRITY_FAILED' });
  });

  authorityBodies.it('finishes a backup when native rsync loses a source during the bulk copy', async () => {
    await put('a-large.bin', Buffer.alloc(4 * 1024 * 1024, 42));
    await put('z-vanished.txt', 'temporary synthetic file');
    let removed = false;
    let exitCode;
    spawn.mockImplementationOnce((bin, args, options) => {
      const proc = nativeSpawn(bin, ['--bwlimit=2048', ...args], options);
      proc.stdout.on('data', chunk => {
        // The initial file list already exists when rsync itemizes this file.
        // Throttling keeps the large transfer ahead of the small file's open.
        if (!removed && chunk.toString().includes('a-large.bin')) {
          rmSync(join(source(), 'z-vanished.txt'));
          removed = true;
        }
      });
      proc.once('close', code => { exitCode = code; });
      return proc;
    });

    const result = await nextRun();
    expect(removed).toBe(true);
    expect([23, 24]).toContain(exitCode);
    expect(result).toMatchObject({ status: 'ok', manifest: { fileCount: 1 } });
    await expect(native.access(stored(dest, result.snapshotId, 'z-vanished.txt')))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  authorityBodies.it('completes twenty native backups while source directories and links vanish', async context => {
    if (process.platform !== 'darwin') context.skip('Exercises the macOS system openrsync.');
    vi.stubEnv('PORTOS_RSYNC', '/usr/bin/rsync');
    await put('stable.txt', 'always present');
    // Briefly hold each state so openrsync can observe both sides of the
    // churn without the fixture continuously flooding filesystem events.
    const startChurn = program => spawnChild(process.execPath, ['-e', `
      const pulse = new Int32Array(new SharedArrayBuffer(4));
      const dwell = () => Atomics.wait(pulse, 0, 0, 5);
      ${program}
    `, source()], { stdio: ['ignore', 'pipe', 'ignore'] });
    const churn = [
      startChurn(`
        const { mkdirSync, rmdirSync, unlinkSync, writeFileSync } = require('node:fs');
        const { join } = require('node:path');
        const paths = Array.from({ length: 48 }, (_, i) => join(process.argv[1], 'directory ' + i));
        let started = false;
        while (true) {
          for (const path of paths) {
            mkdirSync(path);
            writeFileSync(join(path, 'record'), 'synthetic');
          }
          if (!started) { process.stdout.write('ready'); started = true; }
          dwell();
          for (const path of paths) {
            unlinkSync(join(path, 'record'));
            rmdirSync(path);
          }
          dwell();
        }
      `),
      startChurn(`
        const { symlinkSync, unlinkSync } = require('node:fs');
        const { join } = require('node:path');
        const paths = Array.from({ length: 48 }, (_, i) => join(process.argv[1], 'symbolic link ' + i));
        let started = false;
        while (true) {
          for (const path of paths) symlinkSync('stable.txt', path);
          if (!started) { process.stdout.write('ready'); started = true; }
          dwell();
          for (const path of paths) unlinkSync(path);
          dwell();
        }
      `),
    ];
    const closed = churn.map(proc => once(proc, 'close'));
    try {
      await Promise.all(churn.map((proc, i) => Promise.race([
        once(proc.stdout, 'data'),
        closed[i].then(() => { throw new Error('Source churn fixture exited during startup'); }),
      ])));
      let sawDirectory = false;
      let sawSymlink = false;
      for (let i = 0; i < 20; i++) {
        // Drain the current backup after a timeout without starting another.
        if (context.signal.aborted) return;
        const result = await nextRun({ retentionCount: 1 });
        expect(result.status).toBe('ok');
        await expect(native.readFile(stored(dest, result.snapshotId, 'stable.txt'), 'utf8')).resolves.toBe('always present');
        sawDirectory ||= Object.keys(result.manifest.files).some(path => path.startsWith(`${fixture}/directory `));
        sawSymlink ||= Object.keys(result.manifest.links ?? {}).some(path => path.startsWith(`${fixture}/symbolic link `));
      }
      expect(sawDirectory).toBe(true);
      expect(sawSymlink).toBe(true);
      expect(churn.every(proc => proc.exitCode === null)).toBe(true);
    } finally {
      for (const proc of churn) proc.kill();
      await Promise.all(closed);
    }
  }, 30_000);

  authorityBodies.it('counts three files rewritten at the publication cut', async () => {
    // Keep the parent directory outside the recopy window so only changes to
    // the three existing files are under test.
    const names = ['one.txt', 'two words.txt', 'three.txt'];
    for (const name of names) await put(name, 'before');
    snapshotCutSeam.wrap = async (acquire, ...args) => {
      for (const name of names) await put(name, 'final bytes', new Date());
      return acquire(...args);
    };

    const result = await runBackup(dest, null, { excludePaths: excludes });
    expect(result).toMatchObject({ deltaFiles: 3, manifest: { deltaFiles: 3 } });
    for (const name of names) {
      await expect(native.readFile(stored(dest, result.snapshotId, name), 'utf8')).resolves.toBe('final bytes');
    }
  });

  for (const subdirFilter of [null, fixture]) {
    authorityBodies.it(`previews and replaces directory/file conflicts in ${subdirFilter ? 'a scoped' : 'a full'} restore`, async context => {
      context.onTestFinished(async () => {
        for (const name of ['agents', 'database-authority.json', 'voice-timers.json']) {
          await native.rm(join(testDataRoot(), name), { recursive: true, force: true });
        }
      });
      await put('as-file', 'snapshot file');
      await native.mkdir(join(source(), 'as-directory'));
      await put('as-directory/child', 'snapshot child');
      const backup = await nextRun();
      await native.unlink(join(source(), 'as-file'));
      await native.mkdir(join(source(), 'as-file'));
      await put('as-file/live-only', 'live data');
      await native.rm(join(source(), 'as-directory'), { recursive: true });
      await put('as-directory', 'live file');

      spawn.mockClear();
      const preview = await restoreSnapshot(dest, backup.snapshotId, { subdirFilter });
      expect(spawn.mock.lastCall[1]).toEqual(expect.arrayContaining(['--dry-run', '--force']));
      expect(preview).toMatchObject({
        verification: { status: 'verified' },
        typeConflicts: expect.arrayContaining([
          { path: `${fixture}/as-file`, liveType: 'directory', snapshotType: 'file' },
          { path: `${fixture}/as-directory`, liveType: 'file', snapshotType: 'directory' },
        ]),
      });
      await expect(native.readFile(join(source(), 'as-file/live-only'), 'utf8')).resolves.toBe('live data');
      await expect(restoreSnapshot(dest, backup.snapshotId, { dryRun: false, subdirFilter })).resolves.toMatchObject({
        typeConflicts: preview.typeConflicts,
      });
      expect(spawn.mock.lastCall[1]).not.toContain('--force');
      await expect(native.readFile(join(source(), 'as-file'), 'utf8')).resolves.toBe('snapshot file');
      await expect(native.readFile(join(source(), 'as-directory/child'), 'utf8')).resolves.toBe('snapshot child');
    });
  }

  authorityBodies.it('refuses to replace a live parent outside a narrow restore scope', async () => {
    await native.mkdir(join(source(), 'parent'));
    await put('parent/record', 'snapshot bytes');
    const backup = await nextRun();
    await native.rm(join(source(), 'parent'), { recursive: true });
    await put('parent', 'keep this live file');

    const subdirFilter = `${fixture}/parent/record`;
    for (const dryRun of [true, false]) {
      await expect(restoreSnapshot(dest, backup.snapshotId, { dryRun, subdirFilter }))
        .rejects.toMatchObject({ code: 'BACKUP_RESTORE_TYPE_CONFLICT', message: expect.stringContaining(`${fixture}/parent`) });
    }
    await expect(native.readFile(join(source(), 'parent'), 'utf8')).resolves.toBe('keep this live file');
  });

  authorityBodies.it('refuses to replace a live directory containing protected records', async context => {
    const calendar = join(testDataRoot(), 'calendar');
    context.onTestFinished(() => native.rm(calendar, { force: true, recursive: true }));
    await native.writeFile(calendar, 'snapshot file');
    const backup = await nextRun();
    await native.unlink(calendar);
    await native.mkdir(calendar);
    const protectedRecord = join(calendar, 'google-auth');
    await native.writeFile(protectedRecord, 'protected local bytes');

    for (const dryRun of [true, false]) {
      await expect(restoreSnapshot(dest, backup.snapshotId, { dryRun, subdirFilter: 'calendar' }))
        .rejects.toMatchObject({ code: 'BACKUP_RESTORE_TYPE_CONFLICT', message: expect.stringContaining('calendar/google-auth') });
    }
    await expect(native.readFile(protectedRecord, 'utf8')).resolves.toBe('protected local bytes');
  });

  authorityBodies.it('replaces a conflicting live directory containing a 0o500 subdirectory and sibling file inside a 0o500 parent', async context => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      context.skip('The runner cannot enforce POSIX directory permissions for this process.');
    }
    const parentDir = join(source(), 'ro-parent');
    await native.mkdir(parentDir);
    await put('ro-parent/as-file', 'snapshot file');
    const backup = await nextRun();

    await native.unlink(join(parentDir, 'as-file'));
    const liveDir = join(parentDir, 'as-file');
    const roSub = join(liveDir, 'ro-sub');
    await native.mkdir(roSub, { recursive: true });
    await put('ro-parent/as-file/sibling.txt', 'live sibling');
    await put('ro-parent/as-file/ro-sub/nested.txt', 'live nested');
    await native.chmod(roSub, 0o500);
    await native.chmod(parentDir, 0o500);
    try {
      await expect(restoreSnapshot(dest, backup.snapshotId, { dryRun: false, subdirFilter: fixture })).resolves.toMatchObject({
        typeConflicts: [{ path: `${fixture}/ro-parent/as-file`, liveType: 'directory', snapshotType: 'file' }],
      });
      await expect(native.readFile(join(parentDir, 'as-file'), 'utf8')).resolves.toBe('snapshot file');
    } finally {
      await native.chmod(parentDir, 0o700).catch(() => {});
      await native.chmod(liveDir, 0o700).catch(() => {});
      await native.chmod(roSub, 0o700).catch(() => {});
    }
  });

  authorityBodies.it('aborts with beforeTransfer: true, zero sibling deletion, and restored parent mode when conflict removal cannot be prepared', async context => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      context.skip('The runner cannot enforce POSIX directory permissions for this process.');
    }
    const parentDir = join(source(), 'ro-parent');
    await native.mkdir(parentDir);
    await put('ro-parent/as-file', 'snapshot file');
    const backup = await nextRun();

    await native.unlink(join(parentDir, 'as-file'));
    const liveDir = join(parentDir, 'as-file');
    const roSub = join(liveDir, 'ro-sub');
    await native.mkdir(roSub, { recursive: true });
    await put('ro-parent/as-file/sibling.txt', 'must survive');
    await put('ro-parent/as-file/ro-sub/nested.txt', 'live nested');
    await native.chmod(roSub, 0o500);
    await native.chmod(parentDir, 0o500);
    try {
      fs.access.mockImplementation((path, mode) => {
        if (path === roSub) return Promise.reject(Object.assign(new Error('Permission denied'), { code: 'EACCES' }));
        return native.access(path, mode);
      });

      await expect(restoreSnapshot(dest, backup.snapshotId, { dryRun: false, subdirFilter: fixture })).rejects.toMatchObject({
        code: 'BACKUP_RESTORE_TYPE_CONFLICT',
        beforeTransfer: true,
      });
      await expect(native.readFile(join(liveDir, 'sibling.txt'), 'utf8')).resolves.toBe('must survive');
      await expect(native.readFile(join(roSub, 'nested.txt'), 'utf8')).resolves.toBe('live nested');
      expect((await native.stat(parentDir)).mode & 0o777).toBe(0o500);
    } finally {
      await native.chmod(parentDir, 0o700).catch(() => {});
      await native.chmod(liveDir, 0o700).catch(() => {});
      await native.chmod(roSub, 0o700).catch(() => {});
    }
  });

  authorityBodies.it('still fails on a real rsync source permission error', async context => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      context.skip('The runner cannot enforce POSIX read permissions for this process.');
    }
    await native.mkdir(join(source(), 'unreadable'));
    await put('unreadable/record', 'synthetic file');
    const unreadable = join(source(), 'unreadable');
    await native.chmod(unreadable, 0o000);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    let snapshotId;
    try {
      await expect(nextRun()).rejects.toThrow(/rsync exited with code 23/);
      const snapshots = await listSnapshots(dest);
      expect(snapshots).toMatchObject([{ failed: true, fileCount: 0 }]);
      snapshotId = snapshots[0].id;
      const state = await getState();
      expect(state).toMatchObject({ status: 'error' });
      expect(state.error).toContain(join(fixture, 'unreadable'));
      expect(state.error).not.toContain(testDataRoot());
      expect(state.error).not.toContain(dest);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('Permission denied'));
    } finally {
      await native.chmod(unreadable, 0o700);
      if (snapshotId) {
        // openrsync can create the unreadable directory in the partial output.
        await native.chmod(stored(dest, snapshotId, 'unreadable'), 0o700).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
      }
    }
  });

  authorityBodies.it('handles files deleted after bulk copy and restores with destination-only AppleDouble files', async () => {
    await put('media.txt', 'synthetic media');
    await put('removed.txt', 'present until after the delete pass');
    const lstat = vi.spyOn(fs, 'lstat').mockImplementation(native.lstat);
    spawn.mockImplementationOnce((bin, args, options) => {
      const proc = nativeSpawn(bin, args, options);
      proc.once('close', code => {
        if (code !== 0) return;
        rmSync(join(source(), 'removed.txt'));
        writeFileSync(join(args.at(-1), fixture, '._media.txt'), 'synthetic AppleDouble');
      });
      return proc;
    });

    const result = await nextRun();
    expect(result.status).toBe('ok');
    expect(lstat.mock.calls.some(([path]) => String(path).endsWith('._media.txt'))).toBe(false);
    expect(result.manifest.files).toHaveProperty([join(fixture, 'media.txt')], textHash('synthetic media'));
    expect(result.manifest.files).not.toHaveProperty([join(fixture, '._media.txt')]);
    await expect(native.access(stored(dest, result.snapshotId, 'removed.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(native.access(stored(dest, result.snapshotId, '._media.txt'))).resolves.toBeUndefined();
    await put('media.txt', 'changed live fixture');
    await expect(restoreSnapshot(dest, result.snapshotId, { dryRun: false, subdirFilter: fixture }))
      .resolves.toMatchObject({ verification: { status: 'verified' } });
    await expect(native.readFile(join(source(), 'media.txt'), 'utf8')).resolves.toBe('synthetic media');
    await expect(native.access(join(source(), '._media.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  authorityBodies.it('recopies reference-window appends and same-mode chmod files before pausing writes', async context => {
    if (process.platform === 'win32') context.skip('Requires POSIX file modes and names.');
    const touched = 'record\\[old]';
    await put(touched, 'unchanged bytes');
    await put('neighbor', 'keep linked');
    await put('journal', 'before');
    await new Promise(resolve => setTimeout(resolve, 20));
    vi.setSystemTime(vi.getRealSystemTime() + 2000);
    const stamp = new Date();
    snapshotCutSeam.wrap = async (acquire, ...args) => {
      await native.appendFile(join(source(), 'journal'), ' and during');
      await native.utimes(join(source(), 'journal'), stamp, stamp);
      return acquire(...args);
    };
    const first = await runBackup(dest, null, { excludePaths: excludes });
    await native.chmod(join(source(), touched), 0o644);
    spawn.mockClear();
    snapshotCutSeam.wrap = async (acquire, ...args) => {
      const [, argv] = spawn.mock.calls.find(([, flags]) => flags.some(flag => flag.startsWith('--link-dest=')));
      const stage = argv.at(-1);
      expect(await inode(join(stage, fixture, touched))).not.toBe(await inode(stored(dest, first.snapshotId, touched)));
      await expect(native.readFile(join(stage, fixture, 'journal'), 'utf8')).resolves.toBe('before and during');
      return acquire(...args);
    };
    const second = await nextRun();
    expect(second).toMatchObject({
      deltaFiles: 0, preCutRecopied: 2, filesLinked: 1, manifest: {
        preCutRecopied: 2,
        files: {
          [fixture + '/' + touched]: textHash('unchanged bytes'),
          [fixture + '/journal']: textHash('before and during'),
        },
      },
    });
    await expect(getState()).resolves.toMatchObject({ preCutRecopied: 2 });
    await expect(inode(stored(dest, second.snapshotId, 'neighbor'))).resolves.toBe(await inode(stored(dest, first.snapshotId, 'neighbor')));
    snapshotCutSeam.wrap = null;
    await expect(restoreSnapshot(dest, first.snapshotId, { dryRun: true })).resolves.toMatchObject({ verification: { status: 'verified' } });
  });

  authorityBodies.it('copies a fully restored subtree before the cut even when its directory identity changed', async context => {
    context.onTestFinished(async () => {
      for (const name of ['agents', 'database-authority.json', 'voice-timers.json']) {
        await native.rm(join(testDataRoot(), name), { recursive: true, force: true });
      }
    });
    await native.mkdir(join(source(), 'nested'));
    await put('nested/record', 'restored bytes');
    const first = await nextRun();
    await native.rm(source(), { recursive: true });
    await expect(restoreSnapshot(dest, first.snapshotId, { dryRun: false })).resolves.toMatchObject({ verification: { status: 'verified' } });
    const second = await nextRun({ excludePaths: [...excludes, '/voice-timers.json'] });
    expect(second).toMatchObject({
      incremental: true, filesCopied: 1, deltaFiles: 0, preCutRecopied: 1,
      manifest: { files: { [fixture + '/nested/record']: textHash('restored bytes') } },
    });
    await expect(native.readFile(stored(dest, second.snapshotId, 'nested/record'), 'utf8')).resolves.toBe('restored bytes');
  });

  authorityBodies.it('preserves reference bytes and modes through changes, window collisions and delta failure', async () => {
    const firstTime = new Date(Date.now() + 60_000);
    await put('stable', 'stable');
    await put('window', 'old', firstTime);
    await put('changed', 'before');
    await put('mode', 'private');
    await native.chmod(join(source(), 'mode'), 0o644);
    const first = await nextRun();
    const prior = name => stored(dest, first.snapshotId, name);
    await put('changed', 'longer after');
    await put('window', 'new', firstTime);
    await native.chmod(join(source(), 'mode'), 0o600);
    reconcileBackupFiles.mockImplementationOnce(async (...args) => {
      await expect(deleteSnapshot(dest, first.snapshotId)).rejects.toMatchObject({ code: 'SNAPSHOT_IN_USE' });
      await nativeRsync.reconcileBackupFiles(...args);
      throw new Error('synthetic cut failure');
    });
    await expect(nextRun()).rejects.toThrow('synthetic cut failure');
    await expect(native.readFile(prior('window'), 'utf8')).resolves.toBe('old');
    if (process.platform !== 'win32') expect((await native.stat(prior('mode'))).mode & 0o777).toBe(0o644);

    const next = await nextRun();
    const current = name => stored(dest, next.snapshotId, name);
    if (process.platform !== 'win32') expect(next.manifest.hashesReused).toBe(1);
    expect(await inode(current('stable'))).toBe(await inode(prior('stable')));
    const changedFiles = [['window', 'new'], ['changed', 'longer after']];
    if (process.platform !== 'win32') changedFiles.push(['mode', 'private']);
    for (const [name, content] of changedFiles) {
      expect(await inode(current(name))).not.toBe(await inode(prior(name)));
      expect(next.manifest.files[join(fixture, name)]).toBe(textHash(content));
    }
    if (process.platform !== 'win32') expect((await native.stat(current('mode'))).mode & 0o777).toBe(0o600);
    if (process.platform !== 'win32') expect((await native.stat(prior('mode'))).mode & 0o777).toBe(0o644);
    await expect(native.readFile(prior('changed'), 'utf8')).resolves.toBe('before');
  });

  authorityBodies.it('reconciles changes made after linking and keeps the reference intact', async context => {
    if (process.platform === 'win32') context.skip('Requires POSIX modes and file symlinks.');
    const { withBackupAssetPublication } = await import('../lib/backupSnapshotBoundary.js');
    vi.useRealTimers();
    const stamp = new Date(Math.floor(Date.now() / 1000) * 1000);
    await put('mode', 'mode bytes');
    await put('private', 'original');
    await native.chmod(join(source(), 'mode'), 0o644);
    await put('rewrite', 'old', stamp);
    await put('remove', 'removed');
    await put('rename', 'renamed');
    await native.mkdir(join(source(), 'dir-to-file'));
    await put(join('dir-to-file', 'old'), 'old child');
    await put('file-to-dir', 'old file');
    await native.symlink('mode', join(source(), 'link'));
    // Keep the untouched file outside the reference window's clock slack.
    await new Promise(resolve => setTimeout(resolve, 2100));
    const first = await runBackup(dest, null, { excludePaths: excludes });
    const reference = name => stored(dest, first.snapshotId, name);
    const referenceInode = await inode(reference('mode'));
    await put('private', 'private bytes');
    await native.chmod(join(source(), 'private'), 0o644);
    let privateInode;

    snapshotCutSeam.wrap = async (acquire, ...args) => {
      const [, argv] = spawn.mock.calls.find(([, flags]) => flags.some(flag => flag.startsWith('--link-dest=')));
      const stage = argv.at(-1);
      expect(await inode(join(stage, fixture, 'mode'))).toBe(referenceInode);
      const privatePath = join(stage, fixture, 'private');
      privateInode = await inode(privatePath);
      await withBackupAssetPublication(async () => {
        await native.chmod(join(source(), 'private'), 0o600);
        await native.chmod(join(source(), 'mode'), 0o600);
        await put('rewrite', 'new', stamp);
        await native.unlink(join(source(), 'remove'));
        await native.rename(join(source(), 'rename'), join(source(), 'renamed'));
        await native.rm(join(source(), 'dir-to-file'), { recursive: true });
        await put('dir-to-file', 'new file');
        await native.unlink(join(source(), 'file-to-dir'));
        await native.mkdir(join(source(), 'file-to-dir', 'new-tree'), { recursive: true });
        await put(join('file-to-dir', 'new-tree', 'child'), 'new child');
        await put(join('file-to-dir', 'new-tree', 'excluded'), 'ignored');
        await native.unlink(join(source(), 'link'));
        await native.symlink('rewrite', join(source(), 'link'));
      });
      return acquire(...args);
    };
    const second = await runBackup(dest, null, { excludePaths: [...excludes, `/${fixture}/file-to-dir/new-tree/excluded`] });
    const current = name => stored(dest, second.snapshotId, name);

    expect(second).toMatchObject({ status: 'ok', incremental: true, deltaFiles: expect.any(Number) });
    expect(second.deltaFiles).toBeGreaterThan(0);
    expect(second.manifest.deltaFiles).toBe(second.deltaFiles);
    expect(await inode(current('mode'))).not.toBe(referenceInode);
    expect(await inode(current('private'))).toBe(privateInode);
    expect((await native.stat(current('private'))).mode & 0o777).toBe(0o600);
    expect((await native.stat(current('mode'))).mode & 0o777).toBe(0o600);
    expect((await native.stat(reference('mode'))).mode & 0o777).toBe(0o644);
    await expect(native.readlink(current('link'))).resolves.toBe('rewrite');
    await expect(native.readlink(reference('link'))).resolves.toBe('mode');
    for (const [name, bytes] of Object.entries({
      mode: 'mode bytes', rewrite: 'new', renamed: 'renamed', 'dir-to-file': 'new file', 'file-to-dir/new-tree/child': 'new child',
    })) {
      await expect(native.readFile(current(name), 'utf8')).resolves.toBe(bytes);
    }
    for (const name of ['remove', 'rename', 'file-to-dir/new-tree/excluded']) {
      await expect(native.access(current(name))).rejects.toMatchObject({ code: 'ENOENT' });
    }
    for (const [path, digest] of Object.entries(first.manifest.files)) {
      expect(textHash(await native.readFile(join(snapshotDir(dest, first.snapshotId), 'data', path)))).toBe(digest);
    }
  });

  authorityBodies.it('captures directory swaps and rotations across linking and later backups', async () => {
    const special = process.platform === 'win32' ? 'alternate' : 'other*[1]';
    for (const [dir, bytes] of [['current', 'aaa'], [special, 'bbb'], ['incoming', 'ccc']]) {
      await native.mkdir(join(source(), dir, 'nested'), { recursive: true });
      await put(join(dir, 'nested', 'same'), bytes);
      await put(join(dir, 'nested', bytes), bytes);
    }
    await put('unrelated', 'fixed');
    const rename = (from, to) => native.rename(join(source(), from), join(source(), to));
    const swap = async () => {
      await rename('current', 'holding');
      await rename(special, 'current');
      await rename('holding', special);
    };
    const snapshots = [];
    async function verify() {
      const result = await nextRun();
      expect(result.status).toBe('ok');
      // Compare every name and digest, including disappeared and added paths.
      const tree = {};
      for (const entry of await native.readdir(source(), { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const path = join(entry.parentPath, entry.name);
        tree[relative(testDataRoot(), path)] = textHash(await native.readFile(path));
      }
      expect(result.manifest.files).toEqual(tree);
      snapshots.push(result);
      for (const { snapshotId, manifest } of snapshots) {
        for (const [path, digest] of Object.entries(manifest.files)) {
          expect(textHash(await native.readFile(join(snapshotDir(dest, snapshotId), 'data', path)))).toBe(digest);
        }
      }
      expect(await inode(stored(dest, result.snapshotId, 'unrelated')))
        .toBe(await inode(stored(dest, snapshots[0].snapshotId, 'unrelated')));
    }
    await verify();
    // Read the stage immediately after linking, before the cut can repair it.
    await swap();
    linkBackupFiles.mockImplementationOnce(async (...args) => {
      const changes = await nativeRsync.linkBackupFiles(...args);
      await expect(native.access(join(args[1], fixture, 'current', 'nested', 'same')))
        .rejects.toMatchObject({ code: 'ENOENT' });
      return changes;
    });
    await verify();
    snapshotCutSeam.wrap = async (acquire, ...args) => {
      snapshotCutSeam.wrap = null;
      await swap();
      await rename('incoming', 'rotated');
      await rename('current', 'incoming');
      await rename('rotated', 'current');
      // Match the fixture's synthetic clock for namespace additions.
      await native.utimes(source(), new Date(), new Date());
      return acquire(...args);
    };
    await verify();
    linkBackupFiles.mockImplementationOnce(async (...args) => {
      const changes = await nativeRsync.linkBackupFiles(...args);
      await swap();
      await rename('incoming', 'new-name');
      await native.utimes(source(), new Date(), new Date());
      return changes;
    });
    await verify();
    await verify();
  });

  authorityBodies.it('captures backdated regular-file replacement across backups and after linking', async () => {
    vi.useRealTimers();
    await put('file', 'one');
    await put('incoming', 'two');
    const run = () => runBackup(dest, null, { excludePaths: excludes });
    const first = await run();
    await native.rename(join(source(), 'incoming'), join(source(), 'file'));
    const second = await run();
    snapshotCutSeam.wrap = async (acquire, ...args) => {
      await put('replacement', 'tri');
      await native.rename(join(source(), 'replacement'), join(source(), 'file'));
      return acquire(...args);
    };
    const third = await run();
    for (const [snapshot, bytes] of [[first, 'one'], [second, 'two'], [third, 'tri']]) {
      expect(snapshot.manifest.files[join(fixture, 'file')]).toBe(textHash(bytes));
      await expect(native.readFile(stored(dest, snapshot.snapshotId, 'file'), 'utf8')).resolves.toBe(bytes);
    }
  });

  authorityBodies.it('falls back to a fresh subtree when a filesystem supplies no directory inode', async () => {
    vi.useRealTimers();
    const dir = join(source(), 'tree');
    await native.mkdir(dir);
    await put('tree/file', 'old');
    const identify = identities.directoryIdentity;
    vi.spyOn(identities, 'directoryIdentity').mockImplementation(info =>
      identify(info?.isDirectory() ? { ino: 0n, isDirectory: () => true } : info));
    const run = () => runBackup(dest, null, { excludePaths: excludes });
    const first = await run();
    expect(first.manifest.identity).toBe('unavailable');
    await put('tree/file', 'new');
    await native.utimes(dir, old, old);
    const next = await run();
    expect(next.manifest.identity).toBe('unavailable');
    expect(next.manifest.files[join(fixture, 'tree', 'file')]).toBe(textHash('new'));
    await expect(native.readFile(stored(dest, first.snapshotId, 'tree/file'), 'utf8')).resolves.toBe('old');
  });

  authorityBodies.it('captures a native atomic directory exchange before the cut', async context => {
    if (process.platform !== 'darwin') context.skip('Uses the macOS renamex_np exchange operation.');
    for (const [dir, bytes] of [['left', 'one'], ['right', 'two']]) {
      await native.mkdir(join(source(), dir));
      await put(join(dir, 'same'), bytes);
    }
    const first = await nextRun();
    snapshotCutSeam.wrap = async (acquire, ...args) => {
      execFileSync('python3', ['-c',
        'import ctypes, os, sys; lib = ctypes.CDLL(None, use_errno=True); '
        + 'assert lib.renamex_np(os.fsencode(sys.argv[1]), os.fsencode(sys.argv[2]), 2) == 0, ctypes.get_errno()',
        join(source(), 'left'), join(source(), 'right')]);
      return acquire(...args);
    };
    const next = await nextRun();
    for (const [dir, before, after] of [['left', 'one', 'two'], ['right', 'two', 'one']]) {
      const name = join(dir, 'same');
      expect(next.manifest.files[join(fixture, name)]).toBe(textHash(after));
      await expect(native.readFile(stored(dest, next.snapshotId, name), 'utf8')).resolves.toBe(after);
      await expect(native.readFile(stored(dest, first.snapshotId, name), 'utf8')).resolves.toBe(before);
    }
  });

  authorityBodies.it('reconciles stale entries in read-only staging directories across linking and the cut', async context => {
    if (process.platform === 'win32' || process.getuid?.() === 0) context.skip('Requires enforced POSIX directory permissions.');
    const paths = ['after-bulk', 'after-link', 'replace/nested', 'replace'];
    const mode = async path => (await native.stat(path)).mode & 0o777;
    for (const path of paths) await native.mkdir(join(source(), path), { recursive: true });
    const originalFiles = {
      'after-bulk/stable': 'linked bytes',
      'after-link/obsolete': 'removed during the cut',
      'replace/nested/stable': 'old subtree bytes',
    };
    for (const [path, bytes] of Object.entries(originalFiles)) {
      await put(path, bytes);
      await native.chmod(join(source(), path), 0o444);
    }
    for (const path of paths) await native.chmod(join(source(), path), 0o555);

    const stages = new Set();
    try {
      const first = await nextRun();
      const prior = path => stored(dest, first.snapshotId, path);
      stages.add(prior(''));

      // New since the reference, so the bulk pass has to materialize it.
      const bulkDir = join(source(), 'after-bulk');
      await native.chmod(bulkDir, 0o755);
      await put('after-bulk/obsolete', 'removed before linking');
      await native.chmod(bulkDir, 0o555);
      const link = nativeRsync.linkBackupFiles;
      linkBackupFiles.mockImplementationOnce(async (src, stage, ...args) => {
        stages.add(join(stage, fixture));
        const staged = join(stage, fixture, 'after-bulk', 'obsolete');
        await expect(native.readFile(staged, 'utf8')).resolves.toBe('removed before linking');
        await native.chmod(bulkDir, 0o755);
        await native.unlink(join(bulkDir, 'obsolete'));
        await native.chmod(bulkDir, 0o555);
        return link(src, stage, ...args);
      });
      snapshotCutSeam.wrap = async (acquire, ...args) => {
        const dir = join(source(), 'after-link');
        await native.chmod(dir, 0o755);
        await native.unlink(join(dir, 'obsolete'));
        await put('after-link/added', 'copied during the cut');
        await native.chmod(dir, 0o555);
        const stamp = new Date();
        await native.utimes(dir, stamp, stamp);
        for (const path of ['replace', 'replace/nested']) await native.chmod(join(source(), path), 0o755);
        await native.rm(join(source(), 'replace'), { recursive: true });
        await put('replace', 'replacement file');
        return acquire(...args);
      };

      const second = await nextRun();
      const current = path => stored(dest, second.snapshotId, path);
      expect(second).toMatchObject({ status: 'ok', incremental: true });
      for (const path of ['after-bulk', 'after-link']) {
        expect(await mode(current(path))).toBe(0o555);
        await expect(native.access(current(`${path}/obsolete`))).rejects.toMatchObject({ code: 'ENOENT' });
      }
      await expect(native.readFile(current('after-link/added'), 'utf8')).resolves.toBe('copied during the cut');
      expect((await native.stat(current('after-link'))).mtimeMs)
        .toBe((await native.stat(join(source(), 'after-link'))).mtimeMs);
      await expect(native.readFile(current('replace'), 'utf8')).resolves.toBe('replacement file');
      expect(await inode(current('after-bulk/stable'))).toBe(await inode(prior('after-bulk/stable')));
      for (const path of paths) expect(await mode(prior(path))).toBe(0o555);
      for (const [path, bytes] of Object.entries(originalFiles)) {
        await expect(native.readFile(prior(path), 'utf8')).resolves.toBe(bytes);
        expect(await mode(prior(path))).toBe(0o444);
      }
    } finally {
      for (const root of [source(), ...stages]) {
        for (const path of paths) {
          const target = join(root, path);
          const info = await native.lstat(target).catch(error => {
            if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
            throw error;
          });
          if (info?.isDirectory()) await native.chmod(target, 0o755);
        }
      }
    }
  });

  authorityBodies.it('serializes concurrent deletions of snapshots sharing the same inode', async () => {
    await put('media', 'survivor');
    const first = await nextRun();
    const second = await nextRun();
    const third = await nextRun();
    const original = snapshotDir(dest, first.snapshotId);
    const sibling = snapshotDir(dest, second.snapshotId);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const reachedSibling = Promise.withResolvers();
    const originalRemnant = snapshotDeletionPath(original);
    const firstManifest = join(originalRemnant, 'manifest.json');
    const secondManifest = join(snapshotDeletionPath(sibling), 'manifest.json');
    const unlink = fs.unlink.getMockImplementation();
    fs.unlink.mockImplementation(async (path, ...args) => {
      if (path === firstManifest) {
        entered.resolve();
        await release.promise;
      }
      if (path === secondManifest) await expect(native.stat(originalRemnant)).rejects.toMatchObject({ code: 'ENOENT' });
      return native.unlink(path, ...args);
    });
    fs.stat.mockImplementation(async (path, ...args) => {
      if (path === sibling) reachedSibling.resolve();
      return native.stat(path, ...args);
    });
    const removeFirst = deleteSnapshot(dest, first.snapshotId);
    await entered.promise;
    const removeSecond = deleteSnapshot(dest, second.snapshotId);
    try {
      try { await reachedSibling.promise; } finally { release.resolve(); }
      await Promise.all([removeFirst, removeSecond]);
    } finally {
      fs.unlink.mockImplementation(unlink);
    }
    await expect(native.readFile(stored(dest, third.snapshotId, 'media'), 'utf8')).resolves.toBe('survivor');
  });

  authorityBodies.it('copies a credential created after the credential-only pass was skipped', async () => {
    const root = testDataRoot();
    const credential = join(root, 'Settings.json');
    await put('stable', 'always present');
    await nextRun();

    snapshotCutSeam.wrap = async (acquire, ...args) => {
      expect(spawn.mock.calls.some(([, flags]) => flags.includes('--exclude=*'))).toBe(false);
      await native.writeFile(credential, '{}', { mode: 0o600 });
      // The test clock runs ahead of the filesystem clock.
      const now = new Date();
      await native.utimes(root, now, now);
      return acquire(...args);
    };
    spawn.mockClear();
    try {
      const next = await nextRun();
      expect(next.status).toBe('ok');
      const copied = join(snapshotDir(dest, next.snapshotId), 'data', 'Settings.json');
      await expect(native.readFile(copied, 'utf8')).resolves.toBe('{}');
      expect((await native.stat(copied)).nlink).toBe(1);
    } finally {
      await native.rm(credential, { force: true });
    }
  });

  authorityBodies.it('keeps credential inodes independent through failure and restores them while both snapshots exist', async () => {
    const root = testDataRoot();
    await native.mkdir(join(root, 'private'), { recursive: true });
    try {
      for (const name of RESTORE_CREDENTIAL_FILES) {
        await native.writeFile(join(root, name), '{}', { mode: 0o600 });
        await native.utimes(join(root, name), old, old);
      }
      await put('media', 'shareable');
      const first = await nextRun();
      const path = (snapshotId, name) => join(snapshotDir(dest, snapshotId), 'data', name);
      const failed = new Error('synthetic transfer failure');
      // Abort after linking, before the credential-only pass.
      spawn.mockImplementation((bin, args, options) => {
        if (args.includes('--exclude=*')) throw failed;
        return nativeSpawn(bin, args, options);
      });
      await expect(nextRun()).rejects.toThrow(failed);
      spawn.mockImplementation(nativeSpawn);
      for (const name of RESTORE_CREDENTIAL_FILES) expect((await native.stat(path(first.snapshotId, name))).nlink).toBe(1);
      await expect(restoreSnapshot(dest, first.snapshotId, { dryRun: true, subdirFilter: 'private/api-keys.json' }))
        .resolves.toMatchObject({ verification: { status: 'verified' } });
      const second = await nextRun();
      expect(second).toMatchObject({ filesLinked: 1, filesCopied: RESTORE_CREDENTIAL_FILES.length });
      for (const name of RESTORE_CREDENTIAL_FILES) {
        const original = path(first.snapshotId, name);
        const current = path(second.snapshotId, name);
        expect(await inode(original)).not.toBe(await inode(current));
        expect((await native.stat(current)).nlink).toBe(1);
      }
      await native.writeFile(join(root, 'private', 'api-keys.json'), '{"example":"local"}');
      await expect(restoreSnapshot(dest, second.snapshotId, { dryRun: false, subdirFilter: 'private/api-keys.json' }))
        .resolves.toMatchObject({ verification: { status: 'verified' } });
      expect(await native.readFile(join(root, 'private', 'api-keys.json'), 'utf8')).toBe('{}');
      const excluded = await nextRun({ excludePaths: [...excludes, '/private/', '/settings.json'] });
      await expect(native.access(path(excluded.snapshotId, 'private/api-keys.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(native.access(path(excluded.snapshotId, 'settings.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      for (const name of RESTORE_CREDENTIAL_FILES) rmSync(join(root, name), { force: true });
      rmSync(join(root, 'private'), { recursive: true, force: true });
    }
  });

  authorityBodies.it('rehashes unproven entries and covers a legacy capture spanning UTC midnight', async () => {
    const noon = new Date(Date.now() + 86400000);
    noon.setUTCHours(12, 0, 0, 0);
    vi.setSystemTime(noon);
    const morning = new Date(+noon - 3600_000);
    await put('same-day', 'old', morning);
    for (const name of ['valid', 'invalid', 'missing']) await put(name, name);
    const first = await nextRun();
    const path = join(snapshotDir(dest, first.snapshotId), 'manifest.json');
    const legacy = JSON.parse(await native.readFile(path, 'utf8'));
    await native.unlink(join(snapshotDir(dest, first.snapshotId), 'directory-identities.json'));
    delete legacy.identity;
    delete legacy.startedAt;
    delete legacy.finishedAt;
    delete legacy.status;
    const afterMidnight = new Date(+noon + 13 * 3600_000);
    legacy.generatedAt = afterMidnight.toISOString();
    vi.setSystemTime(afterMidnight);
    await native.writeFile(path, JSON.stringify(legacy));
    await expect(restoreSnapshot(dest, first.snapshotId, { dryRun: true, subdirFilter: join(fixture, 'valid') }))
      .resolves.toMatchObject({ verification: { status: 'verified' } });
    delete legacy.files[join(fixture, 'missing')];
    legacy.files[join(fixture, 'invalid')] = 'incomplete digest';
    await native.writeFile(path, JSON.stringify(legacy));
    await put('same-day', 'new', morning);
    const second = await nextRun();
    expect(second).toMatchObject({ filesLinked: 3, filesCopied: 1, hashesReused: 1 });
    for (const name of ['missing', 'invalid']) {
      expect(second.manifest.files[join(fixture, name)]).toBe(textHash(name));
    }
    expect(second.manifest.files[join(fixture, 'same-day')]).toBe(textHash('new'));
  });

  authorityBodies.it('skips newer degraded, failed and interrupted candidates and keeps other machines separate', async () => {
    await put('sample', 'original');
    const first = await nextRun();
    for (const [index, marker] of ['degraded', '.failed', '.in-progress', 'other-machine'].entries()) {
      const id = `2099-01-0${index + 1}T00-00-00`;
      const dir = marker === 'other-machine' ? join(dest, 'snapshots', 'example-peer', id) : snapshotDir(dest, id);
      await native.mkdir(join(dir, 'data'), { recursive: true });
      const manifest = { ...first.manifest, status: marker === 'degraded' ? 'degraded' : 'ok' };
      await native.writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest));
      if (marker.startsWith('.')) await native.writeFile(join(dir, marker), 'synthetic-previous-process');
    }
    const next = await nextRun();
    expect(next.hashesReused).toBe(1);
    expect(await inode(stored(dest, next.snapshotId, 'sample'))).toBe(await inode(stored(dest, first.snapshotId, 'sample')));
  });

  authorityBodies.it('completes file/directory type changes across snapshots', async () => {
    await put('was-file', 'payload');
    await native.mkdir(join(source(), 'was-dir'));
    await put(join('was-dir', 'child'), 'child');
    const first = await nextRun();
    // Change types after preflight, just as the bulk child starts.
    spawn.mockImplementationOnce((bin, args, options) => {
      rmSync(join(source(), 'was-dir'), { recursive: true });
      writeFileSync(join(source(), 'was-dir'), 'now-file');
      rmSync(join(source(), 'was-file'));
      mkdirSync(join(source(), 'was-file'));
      writeFileSync(join(source(), 'was-file', 'new-child'), 'new');
      return nativeSpawn(bin, args, options);
    });
    const next = await nextRun();
    expect(next).toMatchObject({ incremental: true, manifest: { referenceTypeConflicts: 2 } });
    await expect(native.readFile(stored(dest, next.snapshotId, 'was-dir'), 'utf8')).resolves.toBe('now-file');
    await expect(native.readFile(stored(dest, next.snapshotId, join('was-file', 'new-child')), 'utf8')).resolves.toBe('new');
    await expect(native.readFile(stored(dest, first.snapshotId, 'was-file'), 'utf8')).resolves.toBe('payload');
  });

  authorityBodies.it('retries linking with a local exclusion after type drift interrupts it', async context => {
    if (process.platform === 'win32') context.skip('Requires POSIX file modes.');
    await put('stable', 'stable');
    await native.chmod(join(source(), 'stable'), 0o644);
    await put('swap', 'original file');
    const first = await nextRun();
    const reference = name => stored(dest, first.snapshotId, name);

    linkBackupFiles.mockImplementationOnce(async (_src, snapshotData) => {
      await native.link(reference('stable'), join(snapshotData, fixture, 'stable'));
      await native.chmod(join(source(), 'stable'), 0o600);
      await native.unlink(join(source(), 'swap'));
      await native.mkdir(join(source(), 'swap'));
      await put(join('swap', 'child'), 'replacement directory');
      await native.chmod(join(snapshotData, fixture), 0o555);
      throw Object.assign(new Error('synthetic type drift'), { exitCode: 11 });
    });
    const second = await nextRun();
    const current = name => stored(dest, second.snapshotId, name);
    expect(second).toMatchObject({ status: 'ok', incremental: true, manifest: { referenceTypeConflicts: 1 } });
    expect(await inode(current('stable'))).not.toBe(await inode(reference('stable')));
    expect((await native.stat(reference('stable'))).mode & 0o777).toBe(0o644);
    expect((await native.stat(current('stable'))).mode & 0o777).toBe(0o600);
    await expect(native.readFile(reference('swap'), 'utf8')).resolves.toBe('original file');
    await expect(native.readFile(current('swap/child'), 'utf8')).resolves.toBe('replacement directory');
  });

  authorityBodies.it('copies a directory replacing a reference symlink without importing its external target', async () => {
    await native.mkdir(join(dest, 'external'));
    const external = join(dest, 'external', 'file');
    await native.writeFile(external, 'bad');
    await native.utimes(external, old, old);
    await put('stable', 'keeps its link');
    const path = join(source(), 'dir');
    await native.symlink(join(dest, 'external'), path, 'junction');
    const first = await nextRun();
    await native.unlink(path);
    await native.mkdir(path);
    await put(join('dir', 'file'), 'new');
    await put(join('dir', 'excluded'), 'must stay excluded');
    const next = await nextRun({ excludePaths: [...excludes, `/${fixture}/dir/excluded`] });
    expect(next).toMatchObject({ incremental: true, filesLinked: 1, manifest: { referenceTypeConflicts: 1 } });
    await expect(inode(stored(dest, next.snapshotId, 'stable'))).resolves.toBe(await inode(stored(dest, first.snapshotId, 'stable')));
    await expect(native.access(stored(dest, next.snapshotId, 'dir/excluded'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(native.readFile(stored(dest, next.snapshotId, join('dir', 'file')), 'utf8')).resolves.toBe('new');
    expect((await native.lstat(stored(dest, first.snapshotId, 'dir'))).isSymbolicLink()).toBe(true);
    await expect(native.readFile(external, 'utf8')).resolves.toBe('bad');
  });

  authorityBodies.it('uses a full copy when the volume refuses hard links', async () => {
    await put('sample', 'complete');
    const first = await nextRun();
    vi.spyOn(fs, 'link').mockRejectedValueOnce(Object.assign(new Error('private path'), { code: 'EOPNOTSUPP' }));
    const second = await nextRun();
    const stats = { incremental: false, incrementalReason: 'hard_link_unavailable (EOPNOTSUPP)', hashesReused: 0, filesCopied: 1, filesLinked: 0 };
    expect(second.manifest).toMatchObject(stats);
    await expect(getState()).resolves.toMatchObject(stats);
    const path = stored(dest, second.snapshotId, 'sample');
    expect(await inode(path)).not.toBe(await inode(stored(dest, first.snapshotId, 'sample')));
    await expect(native.readFile(path, 'utf8')).resolves.toBe('complete');
  });
});
