/**
 * Backup subprocess supervision: the idle/wall-clock watchdog for rsync, tar
 * and pg tools, rsync binary resolution and the rsync runner.
 */

import { treeEntryPath, walkTree } from '../../lib/walkTree.js';
import { spawn } from '../../lib/childProcess.js';
import { killWithEscalation } from '../../lib/killWithEscalation.js';
import { lstat as lstatCallback, realpathSync } from 'node:fs';
import { access, chmod, constants, lstat, mkdir, readdir, rmdir, stat, unlink, utimes } from 'fs/promises';
import { dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from 'node:path';
import { BACKUP_CREDENTIAL_RSYNC_FILTERS, isOsMetadataFile, RESTORE_CREDENTIAL_RSYNC_EXCLUDES } from './excludes.js';
import { directoryIdentity, sameDirectory } from './directoryIdentity.js';
import { createLineReader } from '../../lib/streamLines.js';

// Backups and restores can legitimately run for hours on large or remote
// volumes, so a short elapsed-time cap would turn healthy work into failure.
// Treat ten minutes with no observable progress as a stall, while retaining a
// generous hard ceiling for a process that stays noisy forever.
export const BACKUP_PROCESS_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const BACKUP_PROCESS_WALL_TIMEOUT_MS = 4 * 60 * 60 * 1000;
const BACKUP_PROCESS_PROGRESS_POLL_MS = 30 * 1000;

// =============================================================================
// INTERNAL HELPERS
// =============================================================================

// Whole minutes for realistic deadlines ("10 minutes"), seconds below one
// minute, so the timeout message stays truthful under an override either way.
const describeIdleDuration = (ms) => {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} seconds`;
  const minutes = Math.round(ms / 60_000);
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
};

class BackupProcessTimeoutError extends Error {
  constructor(label, timeoutKind, idleTimeoutMs = BACKUP_PROCESS_IDLE_TIMEOUT_MS) {
    const duration = timeoutKind === 'idle' ? `${describeIdleDuration(idleTimeoutMs)} without progress` : '4 hours';
    super(`${label} timed out after ${duration}`);
    this.name = 'BackupProcessTimeoutError';
    this.code = 'BACKUP_PROCESS_TIMEOUT';
    this.timeoutKind = timeoutKind;
  }
}

/**
 * Watch a backup subprocess for both stalled progress and runaway wall time.
 * The watchdog only starts termination; callers still settle from `close`, so
 * the backup lock and snapshot markers cannot clear while the child may write.
 *
 * pg_dump writes directly to `progressPath` and is normally silent. Polling its
 * growing output file lets a healthy large dump reset the idle timer without
 * adding verbose flags or buffering its SQL in memory.
 *
 * `idleTimeoutMs` overrides the default idle deadline for a caller whose
 * process can legitimately stay silent longer — restoreSnapshot derives one
 * from the largest in-scope file because a single file's `--checksum` digest
 * emits no output until it finishes (#7302). Callers that can produce regular
 * output leave the tight default so a genuinely wedged child is still caught
 * quickly.
 * `wallOnly` disables the idle timer and progress polling so a streaming download
 * subject to browser backpressure is not killed as stalled, while still
 * enforcing the 4-hour wall-time ceiling.
 */
export function watchBackupProcess(proc, { label, progressPath = null, idleTimeoutMs, wallOnly = false } = {}) {
  // Internal callers only, but a non-positive or non-numeric override would
  // silently disarm (0, NaN) or tighten (-1) the deadline — fall back instead.
  const idleDeadlineMs = Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0
    ? idleTimeoutMs
    : BACKUP_PROCESS_IDLE_TIMEOUT_MS;
  let finished = false;
  let timeoutError = null;
  let idleTimer = null;
  let escalationTimer = null;
  let progressPoll = null;
  let progressPollInFlight = false;
  let lastProgressSize = 0;

  const startTermination = (timeoutKind) => {
    if (finished || timeoutError || proc.exitCode !== null || proc.signalCode !== null) return;
    timeoutError = new BackupProcessTimeoutError(label, timeoutKind, idleDeadlineMs);
    console.warn(`⚠️ ${timeoutError.message} — terminating child process`);
    try {
      escalationTimer = killWithEscalation(proc, {
        label,
        stillRunning: () => !finished,
      });
    } catch (err) {
      // Keep the caller pending if termination itself fails. Releasing a backup
      // lock while its child may still mutate files or the database is unsafe.
      console.error(`❌ ${label} timeout termination failed: ${err.message}`);
    }
  };

  const armIdleTimer = () => {
    if (wallOnly) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => startTermination('idle'), idleDeadlineMs);
    idleTimer.unref?.();
  };

  const markActivity = () => {
    if (!finished && !timeoutError) armIdleTimer();
  };

  armIdleTimer();
  const wallTimer = setTimeout(() => startTermination('wall'), BACKUP_PROCESS_WALL_TIMEOUT_MS);
  wallTimer.unref?.();

  if (!wallOnly && progressPath) {
    progressPoll = setInterval(() => {
      if (finished || timeoutError || progressPollInFlight) return;
      progressPollInFlight = true;
      stat(progressPath)
        .then((info) => {
          if (info.size > lastProgressSize) {
            lastProgressSize = info.size;
            markActivity();
          }
        })
        // A missing or temporarily unreadable file is no progress. The idle
        // deadline remains authoritative and will terminate the child.
        .catch(() => {})
        .finally(() => { progressPollInFlight = false; });
    }, BACKUP_PROCESS_PROGRESS_POLL_MS);
    progressPoll.unref?.();
  }

  return {
    markActivity,
    getTimeoutError: () => timeoutError,
    finish: () => {
      if (finished) return false;
      finished = true;
      if (idleTimer) clearTimeout(idleTimer);
      clearTimeout(wallTimer);
      if (progressPoll) clearInterval(progressPoll);
      if (escalationTimer) clearTimeout(escalationTimer);
      return true;
    },
  };
}

export function resolveRsyncBinary(env = process.env) {
  const override = typeof env.PORTOS_RSYNC === 'string' ? env.PORTOS_RSYNC.trim() : '';
  // A bare command lets spawn resolve rsync through PATH on macOS, Linux,
  // Windows/MSYS, and non-standard Unix layouts. PORTOS_RSYNC remains the
  // explicit escape hatch for bundled or custom installations.
  return override || 'rsync';
}

const OPENRSYNC_ERROR = /^rsync(?:\(\d+\))?: error: (.+): ([a-z_]+) \((\d+)\)(?: in (.+))?\s*:\s*(.+)$/;
const OPENRSYNC_DIAGNOSTIC = /^rsync(?:\(\d+\))?: (?:warning|error): (.+): ([a-z_]+|\(l\)stat|could not stat|unreadable directory): (.+)$/;
const OPENRSYNC_DIRECTORY_OPEN = /^rsync(?:\(\d+\))?: error: open (.+): (.+)$/;
const GNU_PARTIAL_SUMMARY = /^rsync error: some files(?:\/attrs)? were not transferred \(see previous errors\) \(code 23\) at \w+\.c\(\d+\)(?: \[[-\w=.]+\])?$/;
const FILE_LIST_SOURCE_OPS = new Set(['could not stat', 'unreadable directory', 'readlink', 'stat', '(l)stat']);
const MISSING_SOURCE_OPS = new Set([...FILE_LIST_SOURCE_OPS, 'open', 'lstat', 'opendir']);
// openrsync uses seven attribute positions, GNU rsync uses nine. An
// unchanged entry reported by -ii has only spaces or dots in those positions.
const ITEMIZED_CHANGE = /^([<>ch.*])([fdLDS])(\S{7}|\S{9}| {7}| {9}) (.+)$/;

function parseRsyncDiagnostic(line) {
  const summary = line.match(/^file has vanished: "(.+)"$/);
  if (summary) return { path: summary[1], vanished: true };

  const numbered = line.match(OPENRSYNC_ERROR);
  if (numbered) {
    const [, path, operation, errno, cwd, reason] = numbered;
    return { path, cwd, missingSource: errno === '2' && reason === 'No such file or directory' && MISSING_SOURCE_OPS.has(operation) };
  }

  const diagnostic = line.match(OPENRSYNC_DIAGNOSTIC);
  if (diagnostic) {
    const [, path, operation, reason] = diagnostic;
    return {
      path,
      missingSource: reason === 'No such file or directory' && MISSING_SOURCE_OPS.has(operation),
      sourceList: FILE_LIST_SOURCE_OPS.has(operation),
    };
  }
  const opening = line.match(OPENRSYNC_DIRECTORY_OPEN);
  if (opening) return { path: opening[1], missingSource: opening[2] === 'No such file or directory', sourceList: true };

  return { path: line.match(/^rsync: .*?"(.+?)"/)?.[1] };
}

function pathWithin(root, path) {
  if (!path) return null;
  const rel = relative(root, resolvePath(root, path));
  return !rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? null : rel;
}

// Backup passes read a live tree even while coordinated publications are paused.
// Restore and rehearsal keep the strict default for an exact transfer.
export function runRsync(srcDir, destDir, flags = [], { idleTimeoutMs, allowVanishedSources = false, signal, collectChanges = true, onItemizedChange, filesFrom, excludeFrom, referencePass = false } = {}) {
  return new Promise((resolve, reject) => {
    // `--itemize-changes` emits only after each file finishes. `--progress` is
    // also supported by macOS's bundled rsync 2.6.9 and emits within a large
    // file, giving the idle watchdog evidence that a slow transfer is healthy.
    // Both report only TRANSFERRING files, so a caller that adds `--checksum`
    // must also pass `-ii` or its scan of an unchanged tree is silent for the
    // whole digest and the watchdog kills it — see restoreSnapshot. Even `-ii`
    // is a per-file heartbeat, so a caller expecting one very large file may
    // widen the idle deadline via `idleTimeoutMs` (see restoreSnapshot).
    signal?.throwIfAborted();
    const listFlags = filesFrom || excludeFrom ? ['--from0', filesFrom ? '--files-from=-' : '--exclude-from=-'] : [];
    const args = ['--archive', '--itemize-changes', '--progress', ...flags, ...listFlags, srcDir + '/', destDir];
    // Keep the diagnostics used to distinguish ENOENT from other I/O errors stable.
    const env = allowVanishedSources ? { ...process.env, LC_ALL: 'C' } : undefined;
    const proc = spawn(resolveRsyncBinary(), args, { shell: false, ...(env && { env }) });

    const scanningSourceFileList = Boolean(filesFrom) && !flags.includes('--delete');
    const changed = [];
    const affectedPaths = new Set();
    let stderrTail = '';
    let sawVanishedSource = false;
    let sawOtherError = false;
    let fileListError;
    let physicalSource;
    const watchdog = watchBackupProcess(proc, { label: 'backup rsync', idleTimeoutMs });

    let killTimer;
    const cancel = () => {
      killTimer = killWithEscalation(proc, { label: 'backup rsync', stillRunning: () => true });
    };
    signal?.addEventListener('abort', cancel, { once: true });

    const stdoutReader = createLineReader((line) => {
      const itemized = line.match(ITEMIZED_CHANGE);
      if (!itemized) return;
      const [, update, type, attributes, name] = itemized;
      if (update === '.' && /^[. ]+$/.test(attributes)) return;
      onItemizedChange?.(name);
      if (collectChanges && (update === '>' || update === '<' || (update !== '.' && type !== 'd'))) {
        changed.push(line);
      }
    }, { splitRe: /[\r\n]+/ });
    proc.stdout.on('data', (chunk) => {
      watchdog.markActivity();
      if (collectChanges || onItemizedChange) stdoutReader.push(chunk);
    });

    const stderrReader = createLineReader((line) => {
      if (!line.trim() || GNU_PARTIAL_SUMMARY.test(line)) return;
      const { path, cwd, vanished, missingSource, sourceList } = parseRsyncDiagnostic(line);
      const absolute = Boolean(path && isAbsolute(path));
      const destinationPath = absolute ? pathWithin(destDir, path) : null;
      const sourcePath = destinationPath ? null : pathWithin(srcDir, path);
      const affectedPath = destinationPath ?? sourcePath;
      if (affectedPath) affectedPaths.add(affectedPath);
      // In a non-delete files-from pass the source list diagnostics can be
      // relative. A numbered open failure may instead identify its cwd.
      let confirmedSource = absolute || (scanningSourceFileList && sourceList);
      if (allowVanishedSources && sourcePath && !confirmedSource && missingSource && cwd) {
        if (physicalSource === undefined) {
          try { physicalSource = realpathSync(srcDir); }
          catch { physicalSource = null; }
        }
        confirmedSource = cwd === physicalSource || cwd === resolvePath(srcDir);
      }
      if (sourcePath && (vanished || (confirmedSource && missingSource))) {
        sawVanishedSource = true;
      } else {
        sawOtherError = true;
      }
    });
    proc.stderr.on('data', (chunk) => {
      watchdog.markActivity();
      stderrReader.push(chunk);
      stderrTail = (stderrTail + chunk).slice(-4096);
    });

    proc.on('close', (code, terminationSignal) => {
      signal?.removeEventListener('abort', cancel);
      clearTimeout(killTimer);
      if (!watchdog.finish()) return;
      if (signal?.aborted) { reject(signal.reason); return; }
      const timeoutError = watchdog.getTimeoutError();
      if (timeoutError) {
        reject(timeoutError);
        return;
      }
      stderrReader.flush();
      // GNU rsync reports vanished sources as 24. openrsync reports a generic
      // partial transfer (23); require positive evidence and reject any mixed error.
      if (code === 0 || (allowVanishedSources && (code === 24 || (code === 23 && sawVanishedSource && !sawOtherError)))) {
        if (fileListError) { reject(new Error('rsync could not read the backup file list')); return; }
        stdoutReader.flush();
        resolve(changed);
      } else {
        const failure = terminationSignal ? `was terminated by ${terminationSignal}` : `exited with code ${code}`;
        // The backup coordinator decides whether an exit 11 against a basis
        // was recoverable. Its final error is logged if the fallback is refused.
        if (stderrTail.trim() && !(referencePass && code === 11)) {
          console.error(`❌ Backup rsync ${failure}: ${JSON.stringify(stderrTail.trim())}`);
        }
        const reason = code === 24 ? ' (source files vanished during transfer)' : '';
        const examples = affectedPaths.values().take(5).map(path => JSON.stringify(path)).toArray().join(', ');
        const details = examples ? ` (${affectedPaths.size} identified path(s)): ${examples}` : '';
        reject(Object.assign(new Error(`rsync ${failure}${reason}${details}`), { exitCode: code }));
      }
    });

    proc.on('error', (err) => {
      // A timeout does not settle until `close`: the child may still be alive
      // after an error from a failed termination attempt.
      if (watchdog.getTimeoutError() || !watchdog.finish()) return;
      console.error(`❌ Backup rsync spawn error: ${JSON.stringify(err.message)}`);
      const code = /^E[A-Z0-9]+$/.test(err.code) ? err.code : 'UNKNOWN';
      reject(new Error(`rsync spawn error (${code})`));
    });

    if (filesFrom || excludeFrom) {
      proc.stdin.on('error', error => { fileListError = error; });
      proc.stdin.end(filesFrom ?? excludeFrom);
    }
  });
}

function entryType(entry) {
  if (entry.isDirectory()) return 'directory';
  if (entry.isFile()) return 'file';
  if (entry.isSymbolicLink()) return 'symlink';
  return 'special';
}

const typeKey = path => path.normalize('NFC').toLowerCase();

const INVENTORY_BATCH_SIZE = 128;
const SOURCE_STAT_BATCH_SIZE = 256;

// Filesystem messages can contain private absolute paths.
export function backupFilesystemFailure(operation, error) {
  const code = /^E[A-Z0-9]+$/.test(error?.code) ? error.code : 'UNKNOWN';
  return new Error(`Backup ${operation} failed (${code})`);
}

async function makeStagingDirectoryWritable(path) {
  const info = await lstatIfPresent(path);
  if (info?.isDirectory() && !(info.mode & 0o200)) await chmod(path, info.mode | 0o200);
}

async function makeStagingDirectoriesWritable(paths, { checkAccess = false } = {}) {
  for (let offset = 0; offset < paths.length; offset += INVENTORY_BATCH_SIZE) {
    const batch = paths.slice(offset, offset + INVENTORY_BATCH_SIZE);
    const results = await Promise.allSettled(batch.map(async path => {
      await makeStagingDirectoryWritable(path);
      if (checkAccess) await access(path, constants.W_OK | constants.X_OK);
    }));
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }
}

async function prepareStagingTree(root) {
  try {
    const dirs = (await walkTree(root)).filter(entry => entry.isDirectory()).map(treeEntryPath);
    await makeStagingDirectoriesWritable([root, ...dirs]);
  } catch (error) {
    throw backupFilesystemFailure('staging permissions', error);
  }
}

export async function prepareBackupTreeRemoval(root) {
  if (!(await lstat(root)).isDirectory()) {
    throw Object.assign(new Error('Backup removal root is not a directory'), { code: 'ENOTDIR' });
  }
  const entries = await walkTree(root);
  const dirs = entries.filter(entry => entry.isDirectory()).map(treeEntryPath);
  await makeStagingDirectoriesWritable([root, ...dirs], { checkAccess: true });

  // Recursive rm can chmod files on Windows after an unlink refusal. Unlink
  // leaf entries directly, and keep paths relative so the prepared tree can
  // be detached from the snapshot inventory by a same-directory rename.
  const files = entries.filter(entry => !entry.isDirectory()).map(entry => relative(root, treeEntryPath(entry)));
  const children = dirs.map(dir => relative(root, dir)).sort((a, b) => b.length - a.length);
  return async (preparedRoot = root) => {
    for (const file of files) await unlink(join(preparedRoot, file));
    for (const dir of children) await rmdir(join(preparedRoot, dir));
    await rmdir(preparedRoot);
  };
}

export async function removeBackupStagingTree(root) {
  const removeTree = await prepareBackupTreeRemoval(root);
  await removeTree();
}

export async function readReferenceInventory(dataDir) {
  const entries = (await walkTree(dataDir))
    .filter(entry => !isOsMetadataFile(entry.name));
  const inventory = new Map();
  for (let offset = 0; offset < entries.length; offset += INVENTORY_BATCH_SIZE) {
    const batch = await Promise.all(entries.slice(offset, offset + INVENTORY_BATCH_SIZE).map(async entry => {
      const path = join(relative(dataDir, entry.parentPath), entry.name);
      const type = entryType(entry);
      if (type !== 'file') return { path, type };
      const { mode, uid, gid } = await lstat(join(dataDir, path));
      return { path, type, mode, uid, gid };
    }));
    for (const item of batch) {
      const key = typeKey(item.path);
      const previous = inventory.get(key);
      // Colliding names of one type can still link. Check the staged file's
      // actual metadata rather than guessing which spelling supplied it.
      if (!previous) inventory.set(key, item);
      else inventory.set(key, { type: previous.type === item.type ? item.type : 'ambiguous' });
    }
  }
  return inventory;
}

// openrsync errors on file/directory type changes, and can follow a basis
// symlink when looking up a child. Compare directory entries in batches,
// descending only into directories present in both trees (never excluded caches).
export async function inspectBackupReference(srcDir, reference) {
  const { inventory, identities } = reference;
  reference.privateTrees = new Set();
  reference.beforeLink = new Map();
  const dirs = [''];
  for (let index = 0; index < dirs.length;) {
    const batch = dirs.slice(index, index + 32);
    index += batch.length;
    const matches = await Promise.all(batch.map(async dir => {
      const source = join(srcDir, dir);
      const info = await lstatIfPresent(source, { bigint: true });
      if (!info) return true;
      if (!info.isDirectory()) return false;
      const id = directoryIdentity(info);
      reference.beforeLink.set(dir, id);
      if (requiresPrivateTree(identities, dir, id, info, reference.window[0])) reference.privateTrees.add(dir);
      const entries = await readdir(source, { withFileTypes: true }).catch(error => {
        if (dir && error.code === 'ENOENT') return [];
        if (dir && error.code === 'ENOTDIR') return null;
        throw error;
      });
      if (!entries) return false;
      for (const entry of entries) {
        const path = join(dir, entry.name);
        const type = inventory.get(typeKey(path))?.type;
        if (!type) continue;
        if (entryType(entry) !== type) return false;
        if (entry.isDirectory()) dirs.push(path);
      }
      return true;
    }));
    if (matches.includes(false)) return 'reference_entry_changed_type';
  }
  return reference.privateTrees.has('') ? 'source_root_replaced' : null;
}

// The only pass allowed to link to the basis starts with private output.
export async function linkBackupFiles(srcDir, destDir, excludeFlags, reference) {
  // openrsync can neither unlink through a read-only staged directory nor
  // reliably apply a directory-only --chmod rule. Archive mode restores
  // source permissions on surviving directories after reconciliation.
  await prepareStagingTree(destDir);
  // Keep the directory itself in the staging inventory so the cut can
  // replace it. Its children must never acquire links from the old basis.
  const patterns = [...reference.privateTrees].map(path =>
    '/' + path.split(sep).join('/').replace(/[\\*?[]/g, '\\$&') + '/*');
  const excludeFrom = patterns.length ? patterns.join('\0') + '\0' : undefined;
  return runRsync(srcDir, destDir, [
    ...excludeFlags, ...RESTORE_CREDENTIAL_RSYNC_EXCLUDES, '-ii', `--link-dest=${reference.dataDir}`, '--delete',
  ], { allowVanishedSources: true, excludeFrom, referencePass: true });
}

export async function refreshPrivateBackup(srcDir, destDir, excludeFlags) {
  await prepareStagingTree(destDir);
  return runRsync(srcDir, destDir, [...excludeFlags, '--delete', '--ignore-times'], { allowVanishedSources: true });
}

export async function copyBackupCredentials(srcDir, destDir, excludeFlags) {
  // Credential restore requires nlink === 1 even on the source snapshot.
  // Only the root and the private parent can contain existing directories
  // modified by this pass. The previous passes exclude the credentials.
  try {
    const entries = await readdir(destDir, { withFileTypes: true });
    const parents = entries.filter(entry => entry.isDirectory() && entry.name.toLowerCase() === 'private');
    await makeStagingDirectoriesWritable([destDir, ...parents.map(treeEntryPath)]);
  } catch (error) {
    throw backupFilesystemFailure('credential staging permissions', error);
  }
  return runRsync(srcDir, destDir, [...excludeFlags, ...BACKUP_CREDENTIAL_RSYNC_FILTERS], { allowVanishedSources: true });
}

const lstatIfPresent = (path, options) => lstat(path, options).catch(error => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
  throw error;
});

const changedSince = (info, cutoff) => Math.max(info.mtimeMs, info.ctimeMs) >= cutoff;
const fileMetadataDiffers = (source, copy) => source.mode !== copy.mode || source.uid !== copy.uid || source.gid !== copy.gid;

// Read the new snapshot's in-scope names while writers are still admitted.
// Reference metadata was read before the copy so this step needs no per-file
// destination stats that would displace the recently accessed source metadata.
export async function readBackupInventory(srcDir, destDir, reference, sourceRoot, bulkStartedAt) {
  const snapshot = await lstat(destDir, { bigint: true });
  if (!snapshot.isDirectory()) {
    throw Object.assign(new Error('Backup snapshot data directory is unavailable'), { code: 'ENOTDIR' });
  }
  const directories = new Map();
  const entries = await walkTree(destDir);
  for (const entry of entries) {
    if (isOsMetadataFile(entry.name)) continue;
    const parent = relative(destDir, entry.parentPath);
    const path = join(parent, entry.name);
    const basis = reference?.inventory.get(typeKey(path));
    const item = { path, sourcePath: join(srcDir, path), name: entry.name, type: entryType(entry), basis };
    const siblings = directories.get(parent);
    if (siblings) siblings.push(item);
    else directories.set(parent, [item]);
  }
  const beforeCut = new Map([['', directoryIdentity(sourceRoot)]]);
  // The stage supplies the rsync-filtered namespace, including empty dirs.
  const dirs = entries.filter(entry => entry.isDirectory() && !isOsMetadataFile(entry.name));
  for (let offset = 0; offset < dirs.length; offset += INVENTORY_BATCH_SIZE) {
    await Promise.all(dirs.slice(offset, offset + INVENTORY_BATCH_SIZE).map(async entry => {
      const path = relative(destDir, treeEntryPath(entry));
      const info = await lstatIfPresent(join(srcDir, path), { bigint: true });
      // A directory first observed after copying may itself have moved
      // during the copy. Its children can have arbitrarily old timestamps.
      if (!info?.isDirectory()) return;
      const id = directoryIdentity(info);
      const trusted = reference?.beforeLink.has(path)
        ? !requiresPrivateTree(reference.beforeLink, path, id, info, bulkStartedAt - 2000)
        : Number(info.ctimeMs) < bulkStartedAt - 2000;
      if (trusted) beforeCut.set(path, id);
    }));
  }
  return { dev: snapshot.dev, ino: snapshot.ino, directories, beforeCut };
}

// Use one batch completion for the hot source scan. Most entries need only
// their stat result, with no per-entry async filesystem follow-up.
function readSourceStats(batch) {
  return new Promise((resolve, reject) => {
    const stats = new Array(batch.length);
    let pending = batch.length;
    const record = (index, info) => {
      stats[index] = info;
      if (--pending === 0) resolve(stats);
    };
    for (let index = 0; index < batch.length; index++) {
      const item = batch[index];
      if (item.absent) {
        record(index, null);
        continue;
      }
      // Only directories need full-width inode numbers. Keep the regular-file
      // hot path on the native numeric Stats representation.
      const bigint = !item.type || item.type === 'directory';
      lstatCallback(item.sourcePath, { bigint }, (error, info) => {
        if (error && error.code !== 'ENOENT' && error.code !== 'ENOTDIR') reject(error);
        else record(index, info ?? null);
      });
    }
  });
}

function requiresPrivateTree(records, path, id, source, cutoff) {
  if (!records) return false;
  if (!records.has(path)) return true;
  const prior = records.get(path);
  return prior && id ? !sameDirectory(prior, id) : Number(source.ctimeMs) >= cutoff;
}

async function inspectBackupDirectory(item, source, cutoff, inventory, reference) {
  const { path, sourcePath, basis } = item;
  const basisType = basis?.type;
  const id = directoryIdentity(source);
  if ((basisType && basisType !== 'directory')
      || requiresPrivateTree(inventory.beforeCut, path, id, source, cutoff)
      || (reference && requiresPrivateTree(reference.identities, path, id, source, reference.window[0]))
      || reference?.privateTrees.has(path)) {
    // A directory move preserves its descendants' times. Replace the whole
    // staged subtree, including any files resolved through a prior symlink.
    return { remove: true, transfer: 'tree' };
  }
  const snapshot = inventory.directories.get(path) ?? [];
  if (source.mtimeMs < cutoff && source.ctimeMs < cutoff) return { children: snapshot };
  const liveNames = new Set(await readdir(sourcePath));
  const children = snapshot.map(child => liveNames.delete(child.name) ? child : { ...child, absent: true });
  for (const name of liveNames) {
    if (!isOsMetadataFile(name)) {
      children.push({ path: join(path, name), sourcePath: join(sourcePath, name) });
    }
  }
  return { children, transfer: path ? 'directory' : null };
}

async function planBackupFileTransfer(item, source, destDir, recent, inReferenceWindow, reference) {
  const copied = await lstatIfPresent(join(destDir, item.path));
  if (copied?.nlink === 1 && fileMetadataDiffers(source, copied)) {
    // A checksum preserves the private inode for metadata-only differences
    // and still copies bytes if a same-size rewrite also changed the mode.
    return { transfer: 'metadata' };
  }
  let suspectBytes = recent || inReferenceWindow;
  if (!suspectBytes && reference && source.ctimeMs >= reference.window[0]) {
    // A backdated replacement can match the reference's size/mtime even
    // when rsync made a private copy of that basis.
    const basis = copied?.nlink > 1 ? copied : await lstatIfPresent(join(reference.dataDir, item.path));
    suspectBytes = basis?.isFile() && basis.size === source.size
      && Math.floor(basis.mtimeMs / 1000) === Math.floor(source.mtimeMs / 1000);
  }
  if (suspectBytes || (copied && fileMetadataDiffers(source, copied))) {
    return { transfer: 'copy', unlinkFirst: copied?.nlink > 1 };
  }
  return null;
}

function inspectBackupEntry(item, source, destDir, cutoff, reference, inventory) {
  const { path, type: previousType, basis } = item;
  const type = previousType === 'file' && source?.isFile() ? previousType : source && entryType(source);
  if (!path && type !== 'directory') {
    throw Object.assign(new Error('Backup source directory is unavailable'), { code: 'ENOTDIR' });
  }
  if (!source) return previousType ? { remove: true } : null;
  if (path && type !== previousType) return { remove: Boolean(previousType), transfer: type === 'directory' ? 'tree' : 'copy' };
  if (type === 'directory') return inspectBackupDirectory(item, source, cutoff, inventory, reference);

  const recent = changedSince(source, cutoff);
  if (type !== 'file') {
    return recent ? { transfer: 'copy', unlinkFirst: true } : null;
  }
  const inReferenceWindow = reference && source.mtimeMs >= reference.window[0] && source.mtimeMs <= reference.window[1];
  const possibleBasisMatch = reference && source.ctimeMs >= reference.window[0];
  // Only linking can preserve earlier metadata. A mismatch with the reference
  // may still have been resolved in the bulk pass, so inspect the actual copy.
  const referenceMetadataDiffers = basis?.type === 'file' && fileMetadataDiffers(source, basis);
  if (recent || inReferenceWindow || possibleBasisMatch || referenceMetadataDiffers) {
    return planBackupFileTransfer(item, source, destDir, recent, inReferenceWindow, reference);
  }
  return null;
}

function filesFrom(paths) {
  return paths.map(path => `./${path.split(sep).join('/')}`).sort().join('\0') + '\0';
}

function itemizedPath(name) {
  const path = name.replace(/\/$/, '');
  if (!path.includes('\\#')) return path;
  // rsync escapes control bytes and literal escape prefixes as \#ooo.
  const bytes = path.split(/\\#([0-7]{3})/).map((part, index) => (
    index % 2 ? Buffer.from([Number.parseInt(part, 8)]) : Buffer.from(part)
  ));
  return Buffer.concat(bytes).toString();
}

async function restoreScopedDirectoryMetadata(destDir, paths, directoryStats) {
  try {
    for (const path of paths) {
      const target = join(destDir, path);
      const source = directoryStats.get(path);
      const staged = await lstatIfPresent(target);
      if (!source || !staged?.isDirectory()) continue;
      const mtimeMs = typeof source.mtimeNs === 'bigint' ? Number(source.mtimeNs) / 1e6 : source.mtimeMs;
      if (staged.mtimeMs !== mtimeMs) await utimes(target, staged.atime, new Date(Math.round(mtimeMs)));
      if (staged.mode !== Number(source.mode)) await chmod(target, Number(source.mode));
    }
  } catch (error) {
    throw backupFilesystemFailure('scoped directory metadata', error);
  }
}

export async function reconcileBackupFiles(srcDir, destDir, excludeFlags, bulkStartedAt, reference, inventory) {
  const cutStartedAt = Date.now();
  const queue = [{ path: '', sourcePath: srcDir, type: 'directory' }];
  const removals = [];
  const trees = [];
  const copies = [];
  const metadataUpdates = [];
  const directories = new Set();
  const directoryStats = new Map();
  const writeDirectories = new Set();
  const touched = new Set();
  const cutoff = bulkStartedAt - 2000;
  try {
    const { dev, ino } = await lstat(destDir, { bigint: true });
    if (dev !== inventory.dev || ino !== inventory.ino) {
      throw Object.assign(new Error('Backup snapshot inventory no longer belongs to this destination'), { code: 'ESTALE' });
    }
    // Descend only through directories present on both sides. In particular,
    // never resolve a child through a source directory replaced by a symlink.
    for (let index = 0; index < queue.length;) {
      const batch = queue.slice(index, index + SOURCE_STAT_BATCH_SIZE);
      index += batch.length;
      const stats = await readSourceStats(batch);
      const inspected = [];
      for (let offset = 0; offset < batch.length; offset++) {
        const item = batch[offset];
        const source = stats[offset];
        if (source?.isDirectory()) directoryStats.set(item.path, source);
        const result = inspectBackupEntry(item, source, destDir, cutoff, reference, inventory);
        if (result) inspected.push({ item, result });
      }
      if (!inspected.length) continue;
      const results = await Promise.all(inspected.map(async ({ item, result }) => ({ item, result: await result })));
      for (const { item: { path, type }, result } of results) {
        if (!result) continue;
        const { children, remove, transfer, unlinkFirst } = result;
        for (const child of children ?? []) queue.push(child);
        if (remove || unlinkFirst) removals.push({ path, directory: type === 'directory' });
        if (transfer === 'tree') trees.push(path);
        if (transfer === 'copy') copies.push(path);
        if (transfer === 'metadata') metadataUpdates.push(path);
        if (transfer === 'directory') directories.add(path);
        if (remove || transfer) {
          const parent = dirname(path);
          if (remove || transfer !== 'directory') writeDirectories.add(parent);
          if (parent !== '.') directories.add(parent);
        }
      }
    }
    await makeStagingDirectoriesWritable([...writeDirectories].map(path => join(destDir, path)));
    for (const { path, directory } of removals) {
      const target = join(destDir, path);
      if (directory) {
        await removeBackupStagingTree(target);
        if (!path) await mkdir(target, { mode: 0o700 });
      } else await unlink(target);
      touched.add(path.split(sep).join('/'));
    }
  } catch (error) {
    throw backupFilesystemFailure('delta inventory', error);
  }

  const flags = [...excludeFlags, '--no-implied-dirs', '--out-format=%i %n'];
  const onItemizedChange = name => touched.add(itemizedPath(name));
  const changed = [];
  const transfer = async (paths, ...options) => {
    if (!paths.length) return;
    const itemized = await runRsync(srcDir, destDir, [...flags, ...options], {
      allowVanishedSources: true, filesFrom: filesFrom(paths), onItemizedChange,
    });
    for (const line of itemized) changed.push(line);
  };
  // A recursive transfer is safe only for roots with no remaining destination entry.
  await transfer(trees, '-r', '--ignore-times');
  await transfer(metadataUpdates, '--checksum');
  await transfer([...copies, ...directories], '--ignore-times');
  // openrsync itemizes directory updates in a nonrecursive files-from pass
  // without applying their modes or timestamps. Finalize them after all writes.
  await restoreScopedDirectoryMetadata(destDir, directories, directoryStats);
  const observed = new Map();
  for (const [path, info] of directoryStats) observed.set(path, directoryIdentity(info));
  return { changed, deltaFiles: touched.size, directoryCapture: { sourceRoot: srcDir, observed, cutStartedAt } };
}
