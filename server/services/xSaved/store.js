/**
 * X saved-post storage: PostgreSQL rows, views, lock maps and change
 * notifications. Every other `xSaved/*` module builds on this one, so the lock
 * maps and listeners below stay single instances.
 */
import { ServerError } from '../../lib/errorHandler.js';
import { query } from '../../lib/db.js';
import { toPgJson } from '../../lib/pgJson.js';
import { normalizeXSavedWatch } from '../../lib/xSavedPosts.js';

export const MAX_ACTIONS_PER_POST = 20;
const MAX_POSTS_PER_ACCOUNT = 1_000;
export const SAVED_POST_PAGE_SIZE = 200;
export const postLocks = new Map();
export const mindBoardLocks = new Map();
const listeners = new Set();

/** Subscribe to `(accountId)` after any saved-post change; returns an unsubscribe. */
export function onXSavedChanged(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export const notify = (accountId) => {
  for (const listener of listeners) {
    try { listener(accountId); } catch (error) { console.error(`❌ X saved-post listener failed: ${error?.message || error}`); }
  }
};

export const withLock = async (locks, key, fn) => {
  const previous = locks.get(key) || Promise.resolve();
  const run = previous.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  locks.set(key, tail);
  try { return await run; } finally { if (locks.get(key) === tail) locks.delete(key); }
};

export const postKey = (accountId, remoteId) => `${accountId}:${remoteId}`;

export const postView = (row) => ({
  accountId: row.account_id,
  remoteId: row.remote_id,
  sources: row.sources || [],
  sourceUrl: row.source_url,
  authorHandle: row.author_handle,
  body: row.body,
  remoteCreatedAt: row.remote_created_at,
  signals: row.signals || {},
  suggestions: row.suggestions || [],
  state: row.state,
  note: row.note || '',
  decidedBy: row.decided_by || '',
  actions: row.actions || [],
  triageTaskId: row.triage_task_id || null,
  firstSeenAt: row.first_seen_at,
  updatedAt: row.updated_at,
});

export const watchView = (row) => ({
  ...normalizeXSavedWatch(row.saved_watch),
  checkedAt: row.saved_checked_at || null,
  lastError: row.saved_check_error || '',
  baselines: Object.fromEntries(['like', 'bookmark']
    .filter((source) => typeof row.saved_baselines?.[source] === 'string')
    .map((source) => [source, row.saved_baselines[source]])),
});

export async function getAccountRow(accountId) {
  const { rows } = await query('SELECT * FROM x_accounts WHERE id = $1', [accountId]);
  return rows[0] || null;
}

export async function requireAccountRow(accountId) {
  const row = await getAccountRow(accountId);
  if (!row) throw new ServerError('X account not found', { status: 404, code: 'NOT_FOUND' });
  return row;
}

export async function getSavedWatch(accountId) {
  return watchView(await requireAccountRow(accountId));
}

export async function updateSavedWatch(accountId, updates) {
  const row = await requireAccountRow(accountId);
  const legacyOwnFilterOnly = typeof updates.ignoreOwnReplyLikes === 'boolean' && updates.ignoreReplyLikes === undefined;
  const next = normalizeXSavedWatch({
    ...normalizeXSavedWatch(row.saved_watch), ...updates,
    ...(legacyOwnFilterOnly ? { ignoreReplyLikes: false } : {}),
  });
  const { rows } = await query(
    'UPDATE x_accounts SET saved_watch = $2, updated_at = NOW() WHERE id = $1 RETURNING *',
    [accountId, toPgJson(next)],
  );
  notify(accountId);
  return watchView(rows[0]);
}


// These predicates share aliases across list and triage queries. Keep stored
// likes reversible; a bookmark or manual save always overrides the filter.
export const ACCOUNT_SAVED_POSTS = 'FROM x_saved_posts p JOIN x_accounts a ON a.id = p.account_id';
// Match normalizeXSavedWatch: the new default is source posts. A previous
// explicit opt-out stays opted out until the operator chooses another policy.
const IGNORE_OWN_REPLIES = `a.saved_watch->'ignoreOwnReplyLikes' IS DISTINCT FROM 'false'::jsonb`;
const IGNORE_ANY_REPLY = `CASE
  WHEN a.saved_watch->'ignoreReplyLikes' = 'true'::jsonb THEN true
  WHEN a.saved_watch->'ignoreReplyLikes' = 'false'::jsonb THEN false
  ELSE ${IGNORE_OWN_REPLIES}
END`;
const OWN_REPLY = `(lower(p.signals#>>'{replyParent,authorHandle}') = lower(a.username)) IS TRUE`;
const HAS_REPLY_PARENT = `(p.signals#>>'{replyParent,statusId}' ~ '^[0-9]+$') IS TRUE`;
// A like is not triage-ready until it is readable and the reply filters pass.
// Explicit bookmarks and manually saved links always pass.
export const SAVED_POST_READY = `NOT (p.sources = ARRAY['like']::text[] AND (
  ((${IGNORE_ANY_REPLY}) AND ${HAS_REPLY_PARENT})
  OR ((${IGNORE_OWN_REPLIES}) AND ${OWN_REPLY})
  OR p.signals->>'readable' IS DISTINCT FROM 'true'
))`;

// A completed block leaves the item in the operator inbox. Transient guard
// failures retry after unheld items, so neither can starve the next batch.
export const AUTOMATION_READY = `${SAVED_POST_READY} AND p.signals#>>'{screeningHold,blocked}' IS DISTINCT FROM 'true'`;
export const AUTOMATION_ORDER = "(p.signals->'screeningHold' IS NOT NULL), p.first_seen_at ASC";

const SAVED_POST_VISIBLE = `(p.state <> 'new' OR ${SAVED_POST_READY}
  OR (p.sources = ARRAY['like']::text[] AND p.signals->>'readable' = 'false'))`;
const PENDING_SAVED_STATES = ['new', 'triaging'];

export async function readSavedPostRows(accountId, { state, remoteId, before, limit }) {
  const params = [accountId];
  const filters = ['p.account_id = $1'];
  if (state) {
    filters.push(`p.state = ANY($${params.push(state === 'pending' ? PENDING_SAVED_STATES : [state])}::text[])`);
  }
  if (remoteId) filters.push(`p.remote_id = $${params.push(remoteId)}`);
  else filters.push(SAVED_POST_VISIBLE);
  if (before) {
    params.push(before.at, before.id);
    filters.push(`(p.first_seen_at, p.remote_id) < ($${params.length - 1}::timestamptz, $${params.length})`);
  }
  // Build the cursor in SQL so JavaScript's millisecond precision cannot skip rows.
  const { rows } = await query(
    `SELECT p.*, to_char(p.first_seen_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at
       ${ACCOUNT_SAVED_POSTS} WHERE ${filters.join(' AND ')}
       ORDER BY p.first_seen_at DESC, p.remote_id DESC LIMIT $${params.push(limit)}`,
    params,
  );
  return rows;
}


export async function listSavedPosts(accountId, { limit = SAVED_POST_PAGE_SIZE, ...filters } = {}) {
  await requireAccountRow(accountId);
  const rows = await readSavedPostRows(accountId, { ...filters, limit });
  return (await reconcileListedRows(rows)).map(postView);
}


export async function countSavedPostTabs(accountId) {
  const { rows } = await query(
    `SELECT p.state, COUNT(*)::int AS count ${ACCOUNT_SAVED_POSTS}
      WHERE p.account_id = $1 AND ${SAVED_POST_VISIBLE} GROUP BY p.state`,
    [accountId],
  );
  const states = Object.fromEntries(rows.map(({ state, count }) => [state, count]));
  return {
    pending: PENDING_SAVED_STATES.reduce((sum, state) => sum + (states[state] ?? 0), 0),
    baseline: states.baseline ?? 0,
    done: states.done ?? 0,
    all: rows.reduce((sum, { count }) => sum + count, 0),
  };
}


export async function getPostRow(accountId, remoteId) {
  const { rows } = await query('SELECT * FROM x_saved_posts WHERE account_id = $1 AND remote_id = $2', [accountId, remoteId]);
  return rows[0] || null;
}

export const savedPostNotFound = () => new ServerError('Saved X post not found', { status: 404, code: 'NOT_FOUND' });

export async function requirePostRow(accountId, remoteId) {
  const row = await getPostRow(accountId, remoteId);
  if (!row) throw savedPostNotFound();
  return row;
}

const canonicalUrl = (handle, remoteId) => `https://x.com/${handle || 'i'}/status/${remoteId}`;

export async function upsertSaved(accountId, post, source, state, dbQuery = query) {
  const { rows } = await dbQuery(
    `INSERT INTO x_saved_posts (account_id, remote_id, sources, source_url, author_handle, body, remote_created_at, state)
     VALUES ($1, $2, ARRAY[$3::text], $4, $5, $6, $7, $8)
     ON CONFLICT (account_id, remote_id) DO UPDATE SET
       sources = CASE WHEN $3::text = ANY(x_saved_posts.sources) THEN x_saved_posts.sources
         ELSE array_append(x_saved_posts.sources, $3::text) END,
       state = CASE WHEN x_saved_posts.state = 'baseline' AND $8 = 'new' THEN 'new' ELSE x_saved_posts.state END,
       triage_task_id = CASE WHEN $3 = 'manual' AND x_saved_posts.state = 'baseline' AND $8 = 'new'
         THEN NULL ELSE x_saved_posts.triage_task_id END,
       updated_at = NOW()
     WHERE NOT ($3::text = ANY(x_saved_posts.sources))
       OR ($3 = 'manual' AND x_saved_posts.state = 'baseline' AND $8 = 'new')
     RETURNING (xmax = 0) AS inserted, state`,
    [accountId, post.remoteId, source, canonicalUrl(post.authorHandle, post.remoteId), post.authorHandle || '',
      (post.body || '').slice(0, 10_000), post.remoteCreatedAt && Number.isFinite(Date.parse(post.remoteCreatedAt)) ? post.remoteCreatedAt : null, state],
  );
  return rows[0];
}

export async function prune(accountId) {
  await query(
    `DELETE FROM x_saved_posts WHERE account_id = $1 AND state IN ('baseline','done') AND remote_id IN (
       SELECT remote_id FROM x_saved_posts WHERE account_id = $1 ORDER BY first_seen_at DESC OFFSET $2)`,
    [accountId, MAX_POSTS_PER_ACCOUNT],
  );
}

export const writeActions = async (accountId, remoteId, actions) => {
  const { rows } = await query(
    'UPDATE x_saved_posts SET actions = $3, updated_at = NOW() WHERE account_id = $1 AND remote_id = $2 RETURNING *',
    [accountId, remoteId, toPgJson(actions)],
  );
  notify(accountId);
  return rows[0];
};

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

export const reconcileListedRows = (rows) => Promise.all(rows.map(async (row) => {
  if (!(row.actions || []).some(isPendingDownload)) return row;
  const current = await withLock(postLocks, postKey(row.account_id, row.remote_id),
    async () => reconcilePendingDownloads(await getPostRow(row.account_id, row.remote_id)));
  return current ? { ...row, actions: current.actions, updated_at: current.updated_at } : row;
}));
