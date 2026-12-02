/**
 * Backup subprocess supervision: the idle/wall-clock watchdog for rsync, tar
 * and pg tools, rsync binary resolution and the rsync runner.
 */

import { spawn } from '../../lib/childProcess.js';
import { killWithEscalation } from '../../lib/killWithEscalation.js';
import { lstat, readdir, stat } from 'fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { BACKUP_CREDENTIAL_RSYNC_FILTERS, isOsMetadataFile, RESTORE_CREDENTIAL_RSYNC_EXCLUDES } from './excludes.js';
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

const OPENRSYNC_ERROR = /^rsync(?:\(\d+\))?: error: (.+): ([a-z_]+) \((\d+)\)(?: in .+)?\s*:\s*(.+)$/;
const GNU_PARTIAL_SUMMARY = /^rsync error: some files(?:\/attrs)? were not transferred \(see previous errors\) \(code 23\) at \w+\.c\(\d+\)(?: \[[-\w=.]+\])?$/;
const MISSING_SOURCE_OPS = new Set(['open', 'stat', 'lstat', 'readlink']);

function pathWithin(root, path) {
  if (!path || !isAbsolute(path)) return null;
  const rel = relative(root, path);
  return !rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? null : rel;
}

// Backup passes read a live tree even while coordinated publications are paused.
// Restore and rehearsal keep the strict default for an exact transfer.
export function runRsync(srcDir, destDir, flags = [], { idleTimeoutMs, allowVanishedSources = false, signal, collectChanges = true, filesFrom } = {}) {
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
    const listFlags = filesFrom ? ['--from0', '--files-from=-'] : [];
    const args = ['--archive', '--itemize-changes', '--progress', ...flags, ...listFlags, srcDir + '/', destDir];
    // Keep the diagnostics used to distinguish ENOENT from other I/O errors stable.
    const env = allowVanishedSources ? { ...process.env, LC_ALL: 'C' } : undefined;
    const proc = spawn(resolveRsyncBinary(), args, { shell: false, ...(env && { env }) });

    const changed = [];
    const affectedPaths = new Set();
    let stderrTail = '';
    let sawVanishedSource = false;
    let sawOtherError = false;
    let fileListError;
    const watchdog = watchBackupProcess(proc, { label: 'backup rsync', idleTimeoutMs });

    let killTimer;
    const cancel = () => {
      killTimer = killWithEscalation(proc, { label: 'backup rsync', stillRunning: () => true });
    };
    signal?.addEventListener('abort', cancel, { once: true });

    const stdoutReader = createLineReader((line) => {
      if (line.startsWith('>') || line.startsWith('<')) {
        changed.push(line);
      }
    });
    proc.stdout.on('data', (chunk) => {
      watchdog.markActivity();
      if (collectChanges) stdoutReader.push(chunk);
    });

    const stderrReader = createLineReader((line) => {
      if (!line.trim() || GNU_PARTIAL_SUMMARY.test(line)) return;
      const openrsync = line.match(OPENRSYNC_ERROR);
      const vanished = line.match(/^file has vanished: "(.+)"$/);
      const path = openrsync?.[1] ?? vanished?.[1] ?? line.match(/^rsync: .*?"(.+?)"/)?.[1];
      const destinationPath = pathWithin(destDir, path);
      const sourcePath = destinationPath ? null : pathWithin(srcDir, path);
      const affectedPath = sourcePath ?? destinationPath;
      if (affectedPath) affectedPaths.add(affectedPath);
      if (sourcePath && (vanished || (openrsync && MISSING_SOURCE_OPS.has(openrsync[2])
          && openrsync[3] === '2' && openrsync[4] === 'No such file or directory'))) {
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

    proc.on('close', (code) => {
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
        if (stderrTail.trim()) console.error(`❌ Backup rsync (code ${code}): ${JSON.stringify(stderrTail.trim())}`);
        const reason = code === 24 ? ' (source files vanished during transfer)' : '';
        const examples = affectedPaths.values().take(5).map(path => JSON.stringify(path)).toArray().join(', ');
        const details = ` (${affectedPaths.size} identified path(s))${examples ? `: ${examples}` : ''}`;
        reject(Object.assign(new Error(`rsync exited with code ${code}${reason}${details}`), { exitCode: code }));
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

    if (filesFrom) {
      proc.stdin.on('error', error => { fileListError = error; });
      proc.stdin.end(filesFrom);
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

export async function readReferenceTypes(dataDir) {
  const entries = await readdir(dataDir, { recursive: true, withFileTypes: true });
  const types = new Map();
  for (const entry of entries) {
    const key = typeKey(join(relative(dataDir, entry.parentPath), entry.name));
    const type = entryType(entry);
    // A conservative collision on a case-sensitive volume may request a full copy.
    types.set(key, types.has(key) && types.get(key) !== type ? 'ambiguous' : type);
  }
  return types;
}

// openrsync errors on file/directory type changes, and can follow a basis
// symlink when looking up a child. Compare directory entries in batches,
// descending only into directories present in both trees (never excluded caches).
export async function referenceTypesChanged(srcDir, types) {
  const dirs = [''];
  for (let index = 0; index < dirs.length;) {
    const batch = dirs.slice(index, index + 32);
    index += batch.length;
    const matches = await Promise.all(batch.map(async dir => {
      const entries = await readdir(join(srcDir, dir), { withFileTypes: true });
      for (const entry of entries) {
        const path = join(dir, entry.name);
        const type = types.get(typeKey(path));
        if (!type) continue;
        if (entryType(entry) !== type) return false;
        if (entry.isDirectory()) dirs.push(path);
      }
      return true;
    }));
    if (matches.includes(false)) return true;
  }
  return false;
}

export async function reconcileBackupFiles(srcDir, destDir, excludeFlags, bulkStartedAt, reference) {
  // Bulk used --compare-dest. Only this final inventory can create hard links:
  // an archive-mode pass over an existing shared inode can chmod the older snapshot.
  const flags = reference ? [...excludeFlags, ...RESTORE_CREDENTIAL_RSYNC_EXCLUDES, '-ii', `--link-dest=${reference.dataDir}`] : excludeFlags;
  const liveSource = { allowVanishedSources: true };
  let changed = await runRsync(srcDir, destDir, [...flags, '--delete'], liveSource);
  if (reference) {
    // Credential restore requires nlink === 1, including on the source. Never
    // link credentials, even briefly: a failed run must leave its basis usable.
    changed = changed.concat(await runRsync(srcDir, destDir, [...excludeFlags, ...BACKUP_CREDENTIAL_RSYNC_FILTERS], liveSource));
  }
  // The destination tree is rsync's in-scope inventory. Use source timestamps:
  // the destination filesystem or rsync protocol may round its copy's mtime.
  const filesFrom = await recentBackupFiles(srcDir, destDir, bulkStartedAt - 2000, reference);
  if (!filesFrom) return changed;
  // Snapshot data is immutable once shared. Force a new temporary file and
  // rsync's normal rename. Never request --inplace or supply a basis here.
  const forced = await runRsync(srcDir, destDir, [...excludeFlags, '--ignore-times', '--no-implied-dirs'], { ...liveSource, filesFrom });
  return changed.concat(forced);
}

const lstatIfPresent = path => lstat(path).catch(error => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
  throw error;
});

async function recentBackupFiles(srcDir, destDir, cutoff, reference) {
  try {
    const entries = await readdir(destDir, { recursive: true, withFileTypes: true });
    const paths = entries.filter(entry => entry.isFile() && !isOsMetadataFile(entry.name))
      .map(entry => join(relative(destDir, entry.parentPath), entry.name));
    const recent = [];
    for (let offset = 0; offset < paths.length; offset += 64) {
      const batch = await Promise.all(paths.slice(offset, offset + 64).map(async path => {
        const info = await lstatIfPresent(join(srcDir, path));
        // An atomic replacement can preserve an older mtime even though it
        // happened during the bulk pass. ctime catches those replacements too.
        if (!info?.isFile()) return null;
        let recopy = Math.max(info.mtimeMs, info.ctimeMs) >= cutoff;
        if (reference) {
          const copied = await lstatIfPresent(join(destDir, path));
          if (!copied?.isFile()) return null;
          const [start, finish] = reference.window;
          // openrsync can link an equal-size/mtime basis even when its mode differs.
          // A backdated replacement after the reference cut may also have the
          // same size and mtime. Source ctime is independent of destination links.
          recopy ||= (info.mtimeMs >= start && info.mtimeMs <= finish)
            || info.mode !== copied.mode || info.uid !== copied.uid || info.gid !== copied.gid;
          if (!recopy && info.ctimeMs >= start) {
            // Leave a changed, already-copied large file outside the cut. Only
            // rsync's equal-size/whole-second basis could supply stale bytes.
            const basis = copied.nlink > 1 ? copied : await lstatIfPresent(join(reference.dataDir, path));
            recopy = basis?.isFile() && basis.size === info.size
              && Math.floor(basis.mtimeMs / 1000) === Math.floor(info.mtimeMs / 1000);
          }
        }
        return recopy ? `./${path.split(sep).join('/')}` : null;
      }));
      recent.push(...batch.filter(path => path !== null));
    }
    return recent.length ? `${recent.join('\0')}\0` : null;
  } catch (error) {
    const code = /^E[A-Z0-9]+$/.test(error?.code) ? error.code : 'UNKNOWN';
    throw new Error(`Backup delta inventory failed (${code})`);
  }
}
