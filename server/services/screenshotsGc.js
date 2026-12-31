/**
 * Retention sweep for task uploads: `data/screenshots` (issue #8461) and
 * `data/cos/attachments` (issue #28074).
 *
 * `data/screenshots` is the hand-off point for images an AI reads from disk:
 * shell image drops (`shell-<id>-<name>`, pasted into a PTY once and never read
 * again), CoS task screenshots (`POST /api/screenshots`, referenced from a
 * task's `metadata.screenshots[]`), and vision-test / universe-describe inputs.
 * Persistent Mind attachments share the directory but own their lifecycle.
 * `data/cos/attachments` holds the files attached to CoS tasks
 * (`POST /api/attachments`, referenced from `metadata.attachments[]`).
 *
 * Screenshot rules:
 * - `shell-*` files older than 7 days are removed — single-use PTY hand-offs.
 * - Mind attachments and pending markers are excluded regardless of age.
 * - Every other file older than 30 days is removed unless a CoS task that is
 *   neither completed nor failed still lists it in `metadata.screenshots[]`.
 *
 * Attachment rule: a file older than 30 days is removed unless such a task
 * still lists it in `metadata.attachments[]`, by `path` or by `filename`.
 *
 * Fail closed: if the task store can't be read, the sweep deletes nothing in
 * either folder — "couldn't read the references" must never collapse into "no
 * references". A pass also defers while a backup or restore holds its cut: a
 * restored file can be back before the task row that lists it.
 *
 * Runs outside the request lifecycle, so the handler owns its rejections.
 */

import { readdir, stat } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { backupSnapshotCutPending, withBackupAssetPublication } from '../lib/backupSnapshotBoundary.js';
import { PATHS, unlinkGuarded } from '../lib/fileUtils.js';
import { isPersistentMindScreenshotEntry } from '../lib/persistent/persistentMindAttachmentOwnership.js';
import { createSweepScheduler } from './sweepScheduler.js';
import { getAllTasks } from './cos/cosTaskStore.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const SHELL_DROP_MAX_AGE_MS = 7 * DAY_MS;
const TASK_FILE_MAX_AGE_MS = 30 * DAY_MS;
const SHELL_DROP_PREFIX = 'shell-';
const TERMINAL_TASK_STATUSES = new Set(['completed', 'failed']);

const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const INITIAL_DELAY_MS = 10 * 60 * 1000;

// A task reference is either the API URL (`/api/screenshots/<encoded name>`)
// the upload route hands back, or a filesystem path from an older client.
const referenceBasename = (ref) => {
  const name = basename(ref);
  try { return decodeURIComponent(name); } catch { return name; }
};

// Entries are `{ path, filename }` objects. A bare string counts too, and both
// the raw and decoded names are held: a doubtful match must keep the file.
const attachmentNames = (entry) => (typeof entry === 'string' ? [entry] : [entry?.path, entry?.filename])
  .filter((value) => typeof value === 'string' && value)
  .flatMap((value) => [basename(value), referenceBasename(value)]);

/**
 * Basenames of screenshots and attachments still listed by a live (not
 * completed/failed) task, from one read of the task store. Throws when the store
 * is unreadable — callers must treat that as "unknown", not "empty".
 */
async function collectReferencedFiles(readTasks) {
  const { user, cos } = await readTasks();
  const screenshots = new Set();
  const attachments = new Set();
  for (const task of [...(user?.tasks ?? []), ...(cos?.tasks ?? [])]) {
    if (TERMINAL_TASK_STATUSES.has(task?.status)) continue;
    const refs = task?.metadata?.screenshots;
    for (const ref of Array.isArray(refs) ? refs : []) {
      if (typeof ref === 'string' && ref) screenshots.add(referenceBasename(ref));
    }
    // `flat` also accepts a lone entry that was never wrapped in an array.
    for (const name of [task?.metadata?.attachments].flat().flatMap(attachmentNames)) attachments.add(name);
  }
  return { screenshots, attachments };
}

// Regular files only; a folder that does not exist yet has none.
const listFiles = async (dir) => {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isFile()).map((e) => e.name);
};

async function sweepFolder({ dir, names, maxAgeMs, isReferenced }, now, result) {
  for (const name of names) {
    const info = await stat(join(dir, name)).catch(() => null);
    if (!info) continue;
    if (now - info.mtimeMs < maxAgeMs(name)) {
      result.keptYoung += 1;
      continue;
    }
    if (isReferenced(name)) {
      result.keptReferenced += 1;
      continue;
    }
    const removed = await unlinkGuarded(join(dir, name)).then(() => true).catch(() => false);
    if (removed) result.deleted += 1;
  }
}

/**
 * One GC pass over both folders (underscore: exported as a test hook). Returns
 * combined counts, plus `skipped: true` when the task store was unreadable or
 * `deferred: true` during a backup cut; neither touches a file.
 */
export async function _sweepScreenshots(options) {
  if (backupSnapshotCutPending()) return { deleted: 0, keptReferenced: 0, keptYoung: 0, deferred: true };
  return withBackupAssetPublication(() => sweepTaskUploads(options));
}

async function sweepTaskUploads({
  now = Date.now(),
  dir = PATHS.screenshots,
  attachmentsDir = PATHS.cosAttachments,
  readTasks = getAllTasks,
} = {}) {
  // List before reading tasks: a file uploaded after the listing is not a candidate.
  const screenshots = (await listFiles(dir)).filter((name) => !isPersistentMindScreenshotEntry(name));
  const attachments = await listFiles(attachmentsDir);
  const result = { deleted: 0, keptReferenced: 0, keptYoung: 0 };
  if (screenshots.length === 0 && attachments.length === 0) return result;

  let referenced;
  try {
    referenced = await collectReferencedFiles(readTasks);
  } catch (err) {
    console.error(`❌ Task uploads GC skipped: task store unreadable: ${err.message}`);
    return { ...result, skipped: true };
  }

  const isShellDrop = (name) => name.startsWith(SHELL_DROP_PREFIX);
  await sweepFolder({
    dir,
    names: screenshots,
    maxAgeMs: (name) => (isShellDrop(name) ? SHELL_DROP_MAX_AGE_MS : TASK_FILE_MAX_AGE_MS),
    isReferenced: (name) => !isShellDrop(name) && referenced.screenshots.has(name),
  }, now, result);
  await sweepFolder({
    dir: attachmentsDir,
    names: attachments,
    maxAgeMs: () => TASK_FILE_MAX_AGE_MS,
    isReferenced: (name) => referenced.attachments.has(name),
  }, now, result);
  return result;
}

const runSweep = async () => {
  const result = await _sweepScreenshots().catch((err) => {
    console.error(`❌ Task uploads GC failed: ${err.message}`);
    return null;
  });
  if (result?.deleted > 0) {
    console.log(`🧹 Task uploads GC: removed ${result.deleted}, kept ${result.keptReferenced} referenced, ${result.keptYoung} recent`);
  }
};

export const {
  start: startScreenshotsGc,
  stop: stopScreenshotsGc,
} = createSweepScheduler({
  id: 'screenshots-gc',
  intervalMs: SWEEP_INTERVAL_MS,
  initialDelayMs: INITIAL_DELAY_MS,
  handler: runSweep,
  source: 'screenshotsGc',
});
