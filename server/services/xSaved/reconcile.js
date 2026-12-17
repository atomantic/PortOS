/**
 * X saved-post reconciliation: settle what a read can find stale on a row (a
 * finished download, an investigation whose CoS task ended, a finished triage
 * task) before the row is listed or acted on.
 */
import { query } from '../../lib/db.js';
import { isOpenXSavedTaskAction, settleXSavedTaskEntry } from '../../lib/xSavedPosts.js';
import { getPostRow, notify, postKey, postLocks, withLock, writeActions } from './store.js';

// A download is accepted long before its video exists: its entry stays
// `pending` until the downloader reports the terminal outcome (or a later read
// finds the job gone), and only `done` means the library holds the video.
const DOWNLOAD_CANCELED = 'The download was canceled before its video reached the library. Run Download video again to retry.';
const DOWNLOAD_LOST = 'The download stopped before its video reached the library (PortOS restarted or lost the job). Run Download video again to retry.';
export const STILL_RUNNING = Object.freeze({ outcome: 'running' });

export const isPendingDownload = (entry) => entry?.action === 'download-video' && entry.status === 'pending' && typeof entry.ref?.videoId === 'string';

/** The settled form of a pending download entry for a downloader outcome, or the same entry while the job runs. */
function settleDownloadEntry(entry, { outcome, error } = STILL_RUNNING) {
  if (outcome === 'running') return entry;
  const settledAt = new Date().toISOString();
  if (outcome === 'complete') return { ...entry, status: 'done', settledAt };
  const reason = outcome === 'failed' ? error || 'The download failed.' : outcome === 'canceled' ? DOWNLOAD_CANCELED : DOWNLOAD_LOST;
  return { ...entry, status: 'failed', settledAt, error: reason.slice(0, 300) };
}

/** Settle a post's pending downloads by `outcomeFor(videoId)`; call under the post lock. Returns the current row. */
export async function settlePendingDownloads(row, outcomeFor) {
  let changed = false;
  const actions = [];
  for (const entry of row.actions || []) {
    const next = isPendingDownload(entry) ? settleDownloadEntry(entry, await outcomeFor(entry.ref.videoId)) : entry;
    if (next !== entry) changed = true;
    actions.push(next);
  }
  if (!changed) return row;
  return (await writeActions(row.account_id, row.remote_id, actions)) || row;
}

/**
 * Settle pending downloads whose job already finished or no longer exists,
 * from the active jobs and the library inventory; call under the post lock.
 * An unreadable library leaves them pending: unknown is not failed.
 */
export async function reconcilePendingDownloads(row) {
  if (!row || !(row.actions || []).some(isPendingDownload)) return row;
  const { getVideoDownloadOutcome } = await import('../videoDownload.js');
  return settlePendingDownloads(row, getVideoDownloadOutcome).catch((error) => {
    console.warn(`⚠️ Saved X post ${row.remote_id}: could not check its pending download: ${error?.message || error}`);
    return row;
  });
}

/** A CoS task by id: null when it is gone, undefined when the lookup failed (unknown is not gone). */
export const lookupTask = async (getTaskById, taskId) => {
  try { return await getTaskById(taskId); } catch { return undefined; }
};

export const TRIAGE_UNDECIDED_NOTE = 'The triage agent finished without a decision.';
const TRIAGE_OPEN_STATUSES = ['pending', 'in_progress', 'blocked'];
// Only a task that is gone or finished releases its posts; an unreadable lookup (undefined) keeps them held.
export const isTriageTaskFinished = (task) => task !== undefined && !(task && TRIAGE_OPEN_STATUSES.includes(task.status));

/** Per-row form of `releaseFinishedTriage` for reads and retries; call under the post lock. Returns the current row. */
async function reconcileFinishedTriageRow(row) {
  if (!row || row.state !== 'triaging' || !row.triage_task_id) return row;
  const { getTaskById } = await import('../cos/cosTaskStore.js');
  if (!isTriageTaskFinished(await lookupTask(getTaskById, row.triage_task_id))) return row;
  const { rows } = await query(
    `UPDATE x_saved_posts SET state = 'new', note = CASE WHEN note = '' THEN $4 ELSE note END, updated_at = NOW()
     WHERE account_id = $1 AND remote_id = $2 AND state = 'triaging' AND triage_task_id = $3 RETURNING *`,
    [row.account_id, row.remote_id, row.triage_task_id, TRIAGE_UNDECIDED_NOTE],
  );
  if (!rows[0]) return (await getPostRow(row.account_id, row.remote_id)) || row;
  notify(row.account_id);
  return rows[0];
}


/** Settle one row's matching open actions from `task`; call under the post lock. Returns the current row. */
export async function settleRowTaskActions(row, { action, taskId, studyId }, task) {
  let changed = false;
  const actions = [];
  for (const entry of row.actions || []) {
    if (!isOpenXSavedTaskAction(entry) || entry.action !== action || entry.ref?.taskId !== taskId
        || (action === 'study-video-style' && entry.ref?.studyId !== studyId)) {
      actions.push(entry);
      continue;
    }
    let renderExists = false;
    if (action === 'study-video-style' && task?.status === 'completed' && entry.study) {
      const { getHistoryItem } = await import('../videoGen/history.js');
      const item = await getHistoryItem(entry.study.videoHistoryId).catch(() => undefined);
      // An unreadable history leaves the study open for the next check rather than failing it.
      if (item === undefined) { actions.push(entry); continue; }
      renderExists = Boolean(item);
    }
    const next = settleXSavedTaskEntry(entry, task, { renderExists });
    if (next !== entry) changed = true;
    actions.push(next);
  }
  return changed ? writeActions(row.account_id, row.remote_id, actions) : row;
}

/**
 * Settle a row's open investigations from their CoS tasks' current records;
 * call under the post lock. A failed lookup leaves the entry open (only null
 * means the task vanished). Returns the current row.
 */
export async function reconcilePendingTaskActions(row) {
  if (!row || !(row.actions || []).some(isOpenXSavedTaskAction)) return row;
  const { getTaskById } = await import('../cos/cosTaskStore.js');
  let current = row;
  for (const entry of (row.actions || []).filter(isOpenXSavedTaskAction)) {
    const { action, ref: { taskId, studyId } = {} } = entry;
    if (typeof taskId !== 'string' || (action === 'study-video-style' && typeof studyId !== 'string')) continue;
    const task = await lookupTask(getTaskById, taskId);
    if (task === undefined) continue;
    current = await settleRowTaskActions(current, { action, taskId, studyId }, task);
  }
  return current;
}

const needsRowReconcile = (row) => (row.actions || []).some((entry) => isPendingDownload(entry) || isOpenXSavedTaskAction(entry))
  || (row.state === 'triaging' && Boolean(row.triage_task_id));

/** Settle everything a read can find stale on a row (downloads, investigations, a finished triage); call under the post lock. */
export const reconcileRow = async (row) => reconcileFinishedTriageRow(await reconcilePendingTaskActions(await reconcilePendingDownloads(row)));

export const reconcileListedRows = (rows) => Promise.all(rows.map(async (row) => {
  if (!needsRowReconcile(row)) return row;
  const current = await withLock(postLocks, postKey(row.account_id, row.remote_id),
    async () => reconcileRow(await getPostRow(row.account_id, row.remote_id)));
  return current ? { ...row, actions: current.actions, state: current.state, note: current.note, updated_at: current.updated_at } : row;
}));
