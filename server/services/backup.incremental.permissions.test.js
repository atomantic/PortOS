/** Incremental snapshot contracts exercised with native rsync, tar and temporary install/destination trees. */
import { authorityBodies, snapshotCutSeam, testDataRoot } from './backup.test.fixture.js';
import { join } from 'node:path';
import { describe, expect, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { getState, listSnapshots } from './backup.js';
import { restoreSnapshot } from './backup/restore.js';
import { linkBackupFiles } from './backup/rsync.js';
import { dest, fixture, inode, native, nativeRsync, nextRun, put, rsyncAvailable, source, stored, useIncrementalSnapshotFixture } from './backup/incremental.test.fixture.js';

describe.skipIf(!rsyncAvailable || process.platform === 'win32' || process.getuid?.() === 0)('incremental snapshots', () => {
  useIncrementalSnapshotFixture();

  authorityBodies.it('replaces a conflicting live directory containing a 0o500 subdirectory and sibling file inside a 0o500 parent', async () => {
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

  authorityBodies.it('aborts with beforeTransfer: true, zero sibling deletion, and restored parent mode when conflict removal cannot be prepared', async () => {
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

  authorityBodies.it('still fails on a real rsync source permission error', async () => {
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

  authorityBodies.it('reconciles stale entries in read-only staging directories across linking and the cut', async () => {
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
});
