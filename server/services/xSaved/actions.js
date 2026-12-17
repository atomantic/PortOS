/**
 * X saved-post actions: operator and agent action runners, download and CoS
 * task settlement, style-study results, and Mind draft renders.
 */
import { randomUUID } from 'node:crypto';
import { ServerError } from '../../lib/errorHandler.js';
import { query } from '../../lib/db.js';
import { toPgJson } from '../../lib/pgJson.js';
import { xSavedExternalVideoSchema } from '../../lib/xValidation.js';
import {
  X_SAVED_ACTIONS,
  isOpenXSavedStudy,
  isOpenXSavedTaskAction,
  normalizeXSavedWatch,
  settleXSavedTaskEntry,
} from '../../lib/xSavedPosts.js';
import { buildXSavedResearchPrompt, buildXSavedStylePrompt } from '../xSavedPrompts.js';
import {
  MAX_ACTIONS_PER_POST, STILL_RUNNING, getPostRow, isPendingDownload, mindBoardLocks, notify, postKey,
  postLocks, postView, reconcilePendingDownloads, requireAccountRow, requirePostRow, settlePendingDownloads,
  withLock, writeActions,
} from './store.js';
import { requireScreenedSavedPost } from './triage.js';

/** Update a post's triage state or note. `decidedBy` records who closed it. */
export async function updateSavedPost(accountId, remoteId, { state, note }, { actor = 'operator' } = {}) {
  return withLock(postLocks, postKey(accountId, remoteId), async () => {
    const row = await requirePostRow(accountId, remoteId);
    if (actor !== 'operator') await requireScreenedSavedPost(postView(row));
    const { rows } = await query(
      `UPDATE x_saved_posts SET state = $3, note = $4, decided_by = $5,
         triage_task_id = CASE WHEN $3 = 'new' THEN NULL ELSE triage_task_id END, updated_at = NOW()
       WHERE account_id = $1 AND remote_id = $2 RETURNING *`,
      [accountId, remoteId, state ?? row.state, (note ?? row.note ?? '').slice(0, 2_000), state === 'done' ? actor : row.decided_by || ''],
    );
    notify(accountId);
    return postView(rows[0]);
  });
}


async function queuePostTask(accountId, remoteId, action, description, app, metadata = {}) {
  const { addTask } = await import('../cos/cosTaskStore.js');
  const task = await addTask({
    description,
    priority: 'MEDIUM',
    ...(app ? { app } : {}),
    useWorktree: false,
    openPR: false,
    noCodeOutput: true,
    worktreeChangesExpected: false,
    metadata: { xSaved: { accountId, action, remoteIds: [remoteId], ...metadata } },
  }, 'user');
  if (!task?.id) throw new ServerError('The CoS task could not be queued', { status: 500, code: 'TASK_NOT_QUEUED' });
  return { taskId: task.id, duplicate: task.duplicate === true };
}


// Investigations also stay pending until their CoS task reports an outcome.
const investigationActions = new Set(['study-video-style', 'research-software']);
const SETTLED_LATER = new Set(['download-video', ...investigationActions]);

const findLastDownload = (row, matches) => (row.actions || []).findLast((entry) => entry?.action === 'download-video' && matches(entry));

/** Record the downloader's terminal outcome on the pending entry for that job. */
function settleDownloadAction(accountId, remoteId, videoId, outcome) {
  return withLock(postLocks, postKey(accountId, remoteId), async () => {
    const row = await getPostRow(accountId, remoteId);
    if (!row) return;
    const settled = await settlePendingDownloads(row, async (id) => (id === videoId ? outcome : STILL_RUNNING));
    if (settled !== row) console.log(`🐦 Saved X post ${remoteId}: download ${outcome.outcome}`);
  });
}



function automaticInvestigationSkip(row, action, actor, note) {
  if (actor === 'operator' || !investigationActions.has(action)) return null;
  // Running investigations and legacy done receipts occupy the same slot.
  // Blocked or failed attempts can be retried.
  const existing = (row.actions || []).findLast(entry =>
    investigationActions.has(entry.action) && ['pending', 'done'].includes(entry.status) && entry.ref?.taskId);
  if (existing) return {
    reason: 'investigation-already-queued',
    existingAction: existing.action,
    ref: { taskId: existing.ref.taskId },
    note: 'This post already has an investigation. Use its result instead of queueing another.',
  };

  const signals = row.signals || {};
  if (action === 'research-software' && signals.readable && (signals.hasVideo || signals.externalVideo?.provider === 'youtube')
      && !note.trim() && ![signals, signals.quotedPost].some(item => item?.software || item?.repos?.length)) {
    return {
      reason: 'no-software-evidence',
      note: 'Provide a note explaining the software subject you found, or choose a style study if useful.',
    };
  }
  return null;
}

const ACTION_RUNNERS = {
  'download-video': async ({ row, accountId }) => {
    let url = row.source_url;
    if (row.signals?.readable && !row.signals.hasVideo) {
      const external = xSavedExternalVideoSchema.safeParse(row.signals.externalVideo);
      if (!external.success) throw new ServerError('This post has no video', { status: 400, code: 'NO_VIDEO' });
      url = external.data.url;
    }
    const { startVideoDownload } = await import('../videoDownload.js');
    const { jobId } = await startVideoDownload(url, {
      onSettled: (outcome, videoId) => settleDownloadAction(accountId, row.remote_id, videoId, outcome),
    });
    return { videoId: jobId };
  },
  'study-video-style': async ({ row, accountId, note }) => {
    // Only a settled download is an artifact; a pending one is handed over as
    // pending so the study waits for it instead of looking for a missing file.
    const videoId = findLastDownload(row, (entry) => entry.status === 'done')?.ref?.videoId || null;
    const pendingVideoId = videoId ? null : findLastDownload(row, isPendingDownload)?.ref?.videoId || null;
    const { PORTOS_APP_ID } = await import('../../lib/appIdentity.js');
    // A per-attempt id binds the study's reported result to this action entry,
    // and makes each attempt its own CoS task rather than a duplicate of an earlier one.
    const studyId = randomUUID();
    const { taskId } = await queuePostTask(accountId, row.remote_id, 'study-video-style',
      buildXSavedStylePrompt({ accountId, remoteId: row.remote_id, sourceUrl: row.source_url, videoId, pendingVideoId, studyId, note }), PORTOS_APP_ID, { studyId });
    return { taskId, studyId };
  },
  'add-to-mood-board': async ({ row, input, actor }) => {
    const moodBoards = await import('../moodBoard/index.js');
    let boardId = input.boardId;
    let created = false;
    if (!boardId) {
      const name = input.boardName;
      const target = async () => {
        const existing = actor === 'mind' ? (await moodBoards.listBoardNames()).find(board => board.name.trim().toLowerCase() === name.toLowerCase()) : null;
        if (existing) return existing;
        created = true;
        return moodBoards.createBoard({ name, description: '' });
      };
      const board = actor === 'mind' ? await withLock(mindBoardLocks, name.toLowerCase(), target) : await target();
      boardId = board.id;
    }
    const { added, alreadyPresent } = await moodBoards.importXPost(boardId, { url: row.source_url });
    return { boardId, added, created, ...(alreadyPresent && { alreadyPresent: true }) };
  },
  'research-software': async ({ row, accountId, note }) => {
    const { PORTOS_APP_ID } = await import('../../lib/appIdentity.js');
    const quotedPost = row.signals?.quotedPost;
    // CoS deduplicates blocked tasks by description title. Derive a new title
    // from the last failed task so a retry queues and repeats still deduplicate.
    const retryOfTaskId = (row.actions || []).findLast(entry =>
      entry.action === 'research-software' && entry.status === 'failed' && entry.ref?.taskId)?.ref.taskId;
    return queuePostTask(accountId, row.remote_id, 'research-software',
      buildXSavedResearchPrompt({
        accountId,
        remoteId: row.remote_id,
        retryOfTaskId,
        sourceUrl: row.source_url,
        note,
        repos: (row.signals?.repos || []).map((repo) => repo.slug),
        quotedPost: quotedPost ? {
          statusId: quotedPost.statusId,
          url: quotedPost.url,
          repositories: (quotedPost.repos || []).map((repo) => repo.slug),
          software: Boolean(quotedPost.software),
        } : null,
      }),
      PORTOS_APP_ID);
  },
  'just-liked': async () => ({}),
};

/**
 * Run one approved action for a saved post and record its outcome on the
 * post. A failure is recorded and rethrown so the caller sees the reason. A
 * download or CoS handoff is recorded `pending` and settled on the same entry.
 */
export async function runSavedPostAction(accountId, remoteId, input, { actor = 'operator' } = {}) {
  if (!X_SAVED_ACTIONS.includes(input.action)) throw new ServerError('Unknown action', { status: 400, code: 'VALIDATION_ERROR' });
  if (input.action === 'add-to-mood-board' && !input.boardId && !input.boardName) {
    throw new ServerError('Choose a mood board or name a new one', { status: 400, code: 'VALIDATION_ERROR' });
  }
  return withLock(postLocks, postKey(accountId, remoteId), async () => {
    const row = await reconcilePendingDownloads(await requirePostRow(accountId, remoteId));
    if (actor !== 'operator' || investigationActions.has(input.action)) await requireScreenedSavedPost(postView(row));
    const entry = { action: input.action, actor, at: new Date().toISOString(), note: (input.note || '').slice(0, 500) };
    const skip = automaticInvestigationSkip(row, input.action, actor, entry.note);
    if (skip) return { post: postView(row), result: { ...entry, status: 'skipped', ...skip } };

    // One running study per post: a second agent run would spend a render on the
    // same question. A blocked study does not hold the post, so it can be retried.
    if (input.action === 'study-video-style' && (row.actions || []).some((entry) => entry.action === 'study-video-style' && entry.status === 'pending')) {
      throw new ServerError('A style study for this post is still running', { status: 409, code: 'STUDY_IN_PROGRESS' });
    }
    let failure = null;
    try {
      entry.ref = await ACTION_RUNNERS[input.action]({ row, accountId, input, actor, note: entry.note });
      entry.status = SETTLED_LATER.has(input.action) ? 'pending' : 'done';
    } catch (error) {
      failure = error;
      entry.status = 'failed';
      entry.error = (error?.message || String(error)).slice(0, 300);
    }
    const actions = [...(row.actions || []), entry].slice(-MAX_ACTIONS_PER_POST);
    const closes = input.action === 'just-liked' && !failure;
    const { rows } = await query(
      `UPDATE x_saved_posts SET actions = $3,
         state = CASE WHEN $4 THEN 'done' ELSE state END,
         decided_by = CASE WHEN $4 THEN $5 ELSE decided_by END,
         note = CASE WHEN $4 AND $6 <> '' THEN $6 ELSE note END,
         updated_at = NOW()
       WHERE account_id = $1 AND remote_id = $2 RETURNING *`,
      [accountId, remoteId, toPgJson(actions), closes, actor, entry.note],
    );
    notify(accountId);
    if (failure) throw failure;
    return { post: postView(rows[0]), result: entry };
  });
}


const findStudyIndex = (row, studyId) => (row.actions || [])
  .findIndex((entry) => entry.action === 'study-video-style' && entry.ref?.studyId === studyId);

/**
 * Record a style study's structured result: its reusable prompt and the Video
 * Gen history id of the test render. The study stays open until its CoS task
 * settles, so the result only shows as done once the task completes. A render
 * id that does not resolve is refused, and a settled study accepts only a
 * replay of the result it already has.
 */
export async function reportStyleStudyResult(accountId, remoteId, studyId, { prompt, videoHistoryId }) {
  return withLock(postLocks, postKey(accountId, remoteId), async () => {
    const row = await requirePostRow(accountId, remoteId);
    const index = findStudyIndex(row, studyId);
    if (index === -1) throw new ServerError('Style study not found', { status: 404, code: 'NOT_FOUND' });
    const entry = row.actions[index];
    if (!isOpenXSavedStudy(entry)) {
      if (entry.study?.prompt === prompt && entry.study?.videoHistoryId === videoHistoryId) return { post: postView(row), result: entry };
      throw new ServerError('This style study has already settled', { status: 409, code: 'STUDY_SETTLED' });
    }
    const { getHistoryItem } = await import('../videoGen/history.js');
    if (!(await getHistoryItem(videoHistoryId))) {
      throw new ServerError('Video Gen history has no render with that id', { status: 422, code: 'RENDER_NOT_FOUND' });
    }
    const actions = [...row.actions];
    actions[index] = { ...entry, study: { prompt, videoHistoryId, reportedAt: new Date().toISOString() } };
    return { post: postView(await writeActions(accountId, remoteId, actions)), result: actions[index] };
  });
}

/**
 * Settle a post's open actions from their CoS task's current record.
 * Match the action and task id, plus the attempt id for style studies.
 */
async function settleTaskActions({ accountId, remoteId, action, taskId, studyId }, task) {
  return withLock(postLocks, postKey(accountId, remoteId), async () => {
    const row = await getPostRow(accountId, remoteId);
    if (!row) return;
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
    if (changed) await writeActions(accountId, remoteId, actions);
  });
}

/** Settle investigation actions from the `tasks:changed` listener. */
export function settleXSavedTaskChange(change) {
  const task = change?.task;
  const meta = task?.metadata?.xSaved;
  if (change?.action === 'added' || !investigationActions.has(meta?.action) || typeof task?.id !== 'string') return null;
  const { accountId, action, studyId } = meta;
  const remoteId = Array.isArray(meta.remoteIds) ? meta.remoteIds[0] : null;
  if (typeof accountId !== 'string' || typeof remoteId !== 'string'
      || (action === 'study-video-style' && typeof studyId !== 'string')) return null;
  return settleTaskActions({ accountId, remoteId, action, taskId: task.id, studyId }, task);
}

/** Reconcile open investigations whose task changed or vanished while nothing was listening. */
export async function settleOpenTaskActions(accountId) {
  const { rows } = await query(
    `SELECT remote_id, actions FROM x_saved_posts WHERE account_id = $1
       AND (actions @> '[{"action":"study-video-style","status":"pending"}]'::jsonb
         OR actions @> '[{"action":"study-video-style","status":"blocked"}]'::jsonb
         OR actions @> '[{"action":"research-software","status":"pending"}]'::jsonb)`,
    [accountId],
  );
  if (!rows.length) return;
  const { getTaskById } = await import('../cos/cosTaskStore.js');
  for (const row of rows) {
    for (const entry of (row.actions || []).filter(isOpenXSavedTaskAction)) {
      const { action, ref: { taskId, studyId } = {} } = entry;
      if (typeof taskId !== 'string' || (action === 'study-video-style' && typeof studyId !== 'string')) continue;
      // Leave lookup failures open for the next check; only null means the task vanished.
      const task = await getTaskById(taskId).catch(() => undefined);
      if (task === undefined) continue;
      await settleTaskActions({ accountId, remoteId: row.remote_id, action, taskId, studyId }, task);
    }
  }
}


/** Queue one approved draft per saved post through the shared Mind policy. */
export async function queueSavedPostRender(accountId, remoteId, { kind, backend, prompt, review = false }) {
  return withLock(postLocks, `${accountId}:${remoteId}`, async () => {
    const account = await requireAccountRow(accountId);
    const watch = normalizeXSavedWatch(account.saved_watch);
    if (watch.triage !== 'mind' || !watch.allowMindRenders) {
      throw new ServerError('Mind draft renders are off for this X account. Record a note instead.', { status: 403, code: 'X_SAVED_RENDER_DISABLED' });
    }
    const row = await requirePostRow(accountId, remoteId);
    const existing = (row.actions || []).find(entry => entry.ref?.mediaJobId || entry.ref?.proposalId);
    if (existing) return { status: existing.ref.proposalId ? 'already-proposed' : 'already-queued', ...existing.ref, link: existing.ref.proposalId ? '/review' : '/media/history' };
    if (row.state !== 'new') {
      throw new ServerError('Only a post still awaiting Mind triage can queue a draft', { status: 409, code: 'X_SAVED_POST_NOT_PENDING' });
    }
    await requireScreenedSavedPost(postView(row));
    const { queueMindMediaDraft } = await import('../persistent/mindMediaDrafts.js');
    const receipt = await queueMindMediaDraft({ kind, backend, prompt, accountId, remoteId, review, allowHosted: watch.allowMindHostedRenders });
    const ref = receipt.proposalId ? { proposalId: receipt.proposalId, kind, backend: receipt.backend } : { mediaJobId: receipt.mediaJobId, kind, backend: receipt.backend };
    const entry = { action: `${receipt.proposalId ? 'propose' : 'render'}-${kind}`, status: 'done', actor: 'mind', at: new Date().toISOString(), ref };
    await query(
      'UPDATE x_saved_posts SET actions = $3, updated_at = NOW() WHERE account_id = $1 AND remote_id = $2',
      [accountId, remoteId, toPgJson([...(row.actions || []), entry].slice(-MAX_ACTIONS_PER_POST))],
    );
    notify(accountId);
    return { status: receipt.status, ...ref, link: receipt.link };
  });
}
