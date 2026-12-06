import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fsOverrides = vi.hoisted(() => ({ access: null, chmod: null }));
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    access: (...args) => (fsOverrides.access ? fsOverrides.access(actual.access, ...args) : actual.access(...args)),
    chmod: (...args) => (fsOverrides.chmod ? fsOverrides.chmod(actual.chmod, ...args) : actual.chmod(...args)),
  };
});

import { planRestoreTypeConflicts, removeRestoreTypeConflicts } from './restoreTypeConflicts.js';

const actualFs = await vi.importActual('fs/promises');

describe('restoreTypeConflicts', () => {
  let root;
  let srcDir;
  let destDir;

  beforeEach(async () => {
    fsOverrides.access = null;
    fsOverrides.chmod = null;
    root = mkdtempSync(join(tmpdir(), 'portos-type-conflicts-'));
    srcDir = join(root, 'snapshot');
    destDir = join(root, 'live');
    await actualFs.mkdir(srcDir, { recursive: true });
    await actualFs.mkdir(destDir, { recursive: true });
  });

  afterEach(async () => {
    fsOverrides.access = null;
    fsOverrides.chmod = null;
    // Restore write bits so cleanup succeeds even if a test leaves 0o500 dirs behind.
    const relax = async (dir) => {
      await actualFs.chmod(dir, 0o700).catch(() => {});
      const entries = await actualFs.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (entry.isDirectory()) await relax(join(dir, entry.name));
      }
    };
    if (root) {
      await relax(root);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('prepares and removes a conflicting live directory containing a 0o500 subdirectory and sibling file', async () => {
    await actualFs.writeFile(join(srcDir, 'target'), 'snapshot file');
    const targetDir = join(destDir, 'target');
    const roSub = join(targetDir, 'ro-sub');
    await actualFs.mkdir(roSub, { recursive: true });
    await actualFs.writeFile(join(targetDir, 'sibling.txt'), 'sibling bytes');
    await actualFs.writeFile(join(roSub, 'nested.txt'), 'nested bytes');
    await actualFs.chmod(roSub, 0o500);
    await actualFs.chmod(targetDir, 0o500);

    const conflicts = await planRestoreTypeConflicts(srcDir, destDir, null);
    expect(conflicts).toHaveLength(1);

    await removeRestoreTypeConflicts(destDir, conflicts);
    await expect(actualFs.lstat(targetDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('makes a 0o500 live parent writable before removing a conflicting directory or file and leaves it writable on success', async (context) => {
    if (process.platform === 'win32') context.skip('POSIX directory modes are not enforced on Windows.');
    await actualFs.mkdir(join(srcDir, 'parent/as-dir'), { recursive: true });
    await actualFs.writeFile(join(srcDir, 'parent/as-file'), 'snapshot file');
    await actualFs.writeFile(join(srcDir, 'parent/as-dir/child'), 'snapshot child');

    const parentDir = join(destDir, 'parent');
    const asFileDir = join(parentDir, 'as-file');
    await actualFs.mkdir(join(asFileDir, 'ro-sub'), { recursive: true });
    await actualFs.writeFile(join(asFileDir, 'ro-sub/leaf'), 'leaf');
    await actualFs.writeFile(join(asFileDir, 'sibling'), 'sibling');
    await actualFs.writeFile(join(parentDir, 'as-dir'), 'live file');
    await actualFs.chmod(join(asFileDir, 'ro-sub'), 0o500);
    await actualFs.chmod(parentDir, 0o500);

    const conflicts = await planRestoreTypeConflicts(srcDir, destDir, 'parent');
    expect(conflicts).toHaveLength(2);

    await removeRestoreTypeConflicts(destDir, conflicts);
    await expect(actualFs.lstat(asFileDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(actualFs.lstat(join(parentDir, 'as-dir'))).rejects.toMatchObject({ code: 'ENOENT' });
    // Parent stays writable so the subsequent rsync --archive pass can populate it and restore its mode.
    expect((await actualFs.stat(parentDir)).mode & 0o200).toBe(0o200);
  });

  it('keeps beforeTransfer: true, deletes zero siblings, and restores a 0o500 parent when subtree preparation fails', async (context) => {
    if (process.platform === 'win32') context.skip('POSIX directory modes are not enforced on Windows.');
    await actualFs.mkdir(join(srcDir, 'parent'), { recursive: true });
    await actualFs.writeFile(join(srcDir, 'parent/target'), 'snapshot file');

    const parentDir = join(destDir, 'parent');
    const targetDir = join(parentDir, 'target');
    const roSub = join(targetDir, 'ro-sub');
    const siblingFile = join(targetDir, 'sibling.txt');
    await actualFs.mkdir(roSub, { recursive: true });
    await actualFs.writeFile(siblingFile, 'must remain untouched');
    await actualFs.writeFile(join(roSub, 'nested.txt'), 'nested bytes');
    await actualFs.chmod(roSub, 0o500);
    await actualFs.chmod(parentDir, 0o500);

    const conflicts = await planRestoreTypeConflicts(srcDir, destDir, 'parent');

    fsOverrides.chmod = (orig, path, mode) => {
      if (path === roSub) return Promise.reject(Object.assign(new Error('Operation not permitted'), { code: 'EPERM' }));
      return orig(path, mode);
    };

    await expect(removeRestoreTypeConflicts(destDir, conflicts)).rejects.toMatchObject({
      code: 'BACKUP_RESTORE_TYPE_CONFLICT',
      beforeTransfer: true,
    });
    // Sibling and nested files must remain untouched because preparation failed before any unlink.
    await expect(actualFs.readFile(siblingFile, 'utf8')).resolves.toBe('must remain untouched');
    await expect(actualFs.readFile(join(roSub, 'nested.txt'), 'utf8')).resolves.toBe('nested bytes');
    // The 0o500 parent directory mode must be restored when conflict removal aborts before rsync.
    expect((await actualFs.stat(parentDir)).mode & 0o777).toBe(0o500);
  });

  it('keeps beforeTransfer: true and deletes zero siblings when parent chmod fails', async (context) => {
    if (process.platform === 'win32') context.skip('POSIX directory modes are not enforced on Windows.');
    await actualFs.mkdir(join(srcDir, 'parent'), { recursive: true });
    await actualFs.writeFile(join(srcDir, 'parent/target'), 'snapshot file');

    const parentDir = join(destDir, 'parent');
    const targetDir = join(parentDir, 'target');
    const siblingFile = join(targetDir, 'sibling.txt');
    await actualFs.mkdir(targetDir, { recursive: true });
    await actualFs.writeFile(siblingFile, 'must remain untouched');
    await actualFs.chmod(parentDir, 0o500);

    const conflicts = await planRestoreTypeConflicts(srcDir, destDir, 'parent');

    fsOverrides.chmod = (orig, path, mode) => {
      if (path === parentDir) return Promise.reject(Object.assign(new Error('Operation not permitted'), { code: 'EPERM' }));
      return orig(path, mode);
    };

    await expect(removeRestoreTypeConflicts(destDir, conflicts)).rejects.toMatchObject({
      code: 'BACKUP_RESTORE_TYPE_CONFLICT',
      beforeTransfer: true,
    });
    await expect(actualFs.readFile(siblingFile, 'utf8')).resolves.toBe('must remain untouched');
    expect((await actualFs.stat(parentDir)).mode & 0o777).toBe(0o500);
  });

  it('switches to beforeTransfer: false once a prior conflict was removed and still restores modified parent modes', async (context) => {
    if (process.platform === 'win32') context.skip('POSIX directory modes are not enforced on Windows.');
    await actualFs.mkdir(join(srcDir, 'parent'), { recursive: true });
    await actualFs.writeFile(join(srcDir, 'parent/first'), 'snapshot first');
    await actualFs.writeFile(join(srcDir, 'parent/second'), 'snapshot second');

    const parentDir = join(destDir, 'parent');
    const firstDir = join(parentDir, 'first');
    const secondDir = join(parentDir, 'second');
    const blockedSub = join(secondDir, 'ro-sub');
    await actualFs.mkdir(firstDir, { recursive: true });
    await actualFs.writeFile(join(firstDir, 'a.txt'), 'a');
    await actualFs.mkdir(blockedSub, { recursive: true });
    await actualFs.writeFile(join(secondDir, 'sibling.txt'), 'keep');
    await actualFs.chmod(blockedSub, 0o500);
    await actualFs.chmod(parentDir, 0o500);

    const conflicts = await planRestoreTypeConflicts(srcDir, destDir, 'parent');
    // Ensure deterministic order: first succeeds, second fails during preparation.
    conflicts.sort((a, b) => a.finding.path.localeCompare(b.finding.path));

    fsOverrides.access = (orig, path, mode) => {
      if (path === blockedSub) return Promise.reject(Object.assign(new Error('Permission denied'), { code: 'EACCES' }));
      return orig(path, mode);
    };

    await expect(removeRestoreTypeConflicts(destDir, conflicts)).rejects.toMatchObject({
      code: 'BACKUP_RESTORE_TYPE_CONFLICT',
      beforeTransfer: false,
    });
    await expect(actualFs.lstat(firstDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(actualFs.readFile(join(secondDir, 'sibling.txt'), 'utf8')).resolves.toBe('keep');
    expect((await actualFs.stat(parentDir)).mode & 0o777).toBe(0o500);
  });
});
