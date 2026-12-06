/** Plan and resolve file-restore type conflicts inside the selected scope. */

import { access, chmod, constants, lstat, readdir, realpath, rm, stat } from 'fs/promises';
import { dirname, join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { isOsMetadataFile, isRestorePreservedPath, RESTORE_CREDENTIAL_FILES } from './excludes.js';
import { prepareBackupTreeRemoval } from './rsync.js';

const entryAt = path => lstat(path).catch(error => {
  if (error.code === 'ENOENT') return null;
  throw error;
});

const entryType = entry => entry.isDirectory() ? 'directory' : entry.isSymbolicLink() ? 'symbolic link' : 'file';
const protectedPath = path => isRestorePreservedPath(path)
  || RESTORE_CREDENTIAL_FILES.includes(path.toLowerCase());

function conflictError(path, reason, { cause, beforeTransfer = true } = {}) {
  return Object.assign(new ServerError(`Cannot replace live entry ${JSON.stringify(path)}: ${reason}`, {
    status: 409, code: 'BACKUP_RESTORE_TYPE_CONFLICT',
  }), { beforeTransfer, cause });
}

async function checkReplaceableDirectory(root, path, device) {
  const directory = join(root, path);
  const current = await entryAt(directory);
  if (!current?.isDirectory()) return;
  // Recursive removal must stay on the filesystem containing the live entry.
  if (current.dev !== device) throw conflictError(path, 'the directory is a mount point');
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const child = `${path}/${entry.name}`;
    if (protectedPath(child)) throw conflictError(path, `it contains protected data at ${JSON.stringify(child)}`);
    if (entry.isDirectory()) await checkReplaceableDirectory(root, child, device);
  }
}

export async function planRestoreTypeConflicts(srcDir, destDir, scope) {
  let pending;
  if (scope) {
    const parts = scope.split('/');
    let ancestor = '';
    let blockedAncestor;
    for (const part of parts.slice(0, -1)) {
      ancestor = ancestor ? `${ancestor}/${part}` : part;
      if (!(await entryAt(join(srcDir, ancestor)))?.isDirectory()) return [];
      if (blockedAncestor) continue;
      const live = await entryAt(join(destDir, ancestor));
      if (!live) return [];
      if (!live.isDirectory()) blockedAncestor = ancestor;
    }
    if (!await entryAt(join(srcDir, scope))) return [];
    if (blockedAncestor) throw conflictError(blockedAncestor, 'it blocks a narrower restore scope');
    pending = [scope];
  } else {
    const [sourceRoot, liveRoot] = await Promise.all([entryAt(srcDir), entryAt(destDir)]);
    if (!sourceRoot?.isDirectory() || !liveRoot?.isDirectory()) return [];
    pending = await readdir(srcDir);
  }

  const conflicts = [];
  while (pending.length > 0) {
    const path = pending.pop();
    if (protectedPath(path) || isOsMetadataFile(path.split('/').at(-1))) continue;
    const [source, live] = await Promise.all([entryAt(join(srcDir, path)), entryAt(join(destDir, path))]);
    if (!source || !live) continue;
    if (source.isDirectory() && live.isDirectory()) {
      for (const name of await readdir(join(srcDir, path))) pending.push(`${path}/${name}`);
    } else if (source.isDirectory() !== live.isDirectory()) {
      if (live.isDirectory()) {
        try {
          await checkReplaceableDirectory(destDir, path, (await stat(dirname(join(destDir, path)))).dev);
        } catch (error) {
          if (error.code === 'BACKUP_RESTORE_TYPE_CONFLICT') throw error;
          throw conflictError(path, `could not inspect the live directory (${error.code})`, { cause: error });
        }
      }
      conflicts.push({ finding: { path, liveType: entryType(live), snapshotType: entryType(source) }, live });
    }
  }
  return conflicts;
}

export async function removeRestoreTypeConflicts(destDir, conflicts) {
  if (conflicts.length === 0) return;
  const root = await realpath(destDir);
  const modifiedParents = new Map();
  let mutated = false;
  let completed = false;
  try {
    for (const { finding: { path }, live } of conflicts) {
      const target = join(destDir, path);
      try {
        // Check again under the restore owners before recursive removal.
        const parent = dirname(target);
        if (await realpath(parent) !== dirname(join(root, path))) {
          throw Object.assign(new Error('Live parent changed'), { code: 'ESTALE' });
        }
        const current = await entryAt(target);
        if (!current) continue;
        if (current.dev !== live.dev || current.ino !== live.ino || current.isDirectory() !== live.isDirectory()) {
          throw Object.assign(new Error('Live entry changed'), { code: 'ESTALE' });
        }
        const parentStat = await stat(parent);
        let removeTree = null;
        if (current.isDirectory()) {
          await checkReplaceableDirectory(destDir, path, parentStat.dev);
        }
        if (!(parentStat.mode & 0o200)) {
          await chmod(parent, parentStat.mode | 0o200);
          if (!modifiedParents.has(parent)) modifiedParents.set(parent, parentStat.mode);
        }
        await access(parent, constants.W_OK | constants.X_OK);
        if (current.isDirectory()) {
          removeTree = await prepareBackupTreeRemoval(target);
        }
        mutated = true;
        if (removeTree) await removeTree();
        else await rm(target);
      } catch (error) {
        if (error.code === 'BACKUP_RESTORE_TYPE_CONFLICT') {
          if (mutated) error.beforeTransfer = false;
          throw error;
        }
        // Earlier replacements or a partial recursive removal can already have
        // changed live data. Let the restore coordinator reconcile its caches.
        throw conflictError(path, `could not remove the conflicting entry (${error.code})`, {
          cause: error, beforeTransfer: !mutated,
        });
      }
    }
    completed = true;
  } finally {
    if (!completed) {
      for (const [parent, mode] of modifiedParents) {
        await chmod(parent, mode).catch(() => {});
      }
    }
  }
}
