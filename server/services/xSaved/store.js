/**
 * X saved-post storage: PostgreSQL rows, views, lock maps and change
 * notifications. Every other `xSaved/*` module builds on this one, so the lock
 * maps and listeners below stay single instances.
 */
import { ServerError } from '../../lib/errorHandler.js';
import { query } from '../../lib/db.js';
import { toPgJson } from '../../lib/pgJson.js';
import { normalizeXSavedWatch, replyLikesMode } from '../../lib/xSavedPosts.js';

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
  creatorReference: row.creator_reference ?? null,
  suggestions: row.suggestions || [],
  state: row.state,
  note: row.note || '',
  decidedBy: row.decided_by || '',
  actions: row.actions || [],
  triageTaskId: row.triage_task_id || null,
  firstSeenAt: row.first_seen_at,
  updatedAt: row.updated_at,
});

export const watchView = (row) => {
  const normalized = normalizeXSavedWatch(row.saved_watch);
  return {
    ...normalized,
    replyLikes: replyLikesMode(normalized),
    checkedAt: row.saved_checked_at || null,
    lastError: row.saved_check_error || '',
    baselines: Object.fromEntries(['like', 'bookmark']
      .filter((source) => typeof row.saved_baselines?.[source] === 'string')
      .map((source) => [source, row.saved_baselines[source]])),
  };
};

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
  const legacyOwnFilterOnly = updates.replyLikes === undefined
    && typeof updates.ignoreOwnReplyLikes === 'boolean'
    && updates.ignoreReplyLikes === undefined;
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

const SAVED_POST_VISIBLE = `(p.creator_reference IS NOT NULL OR p.state <> 'new' OR ${SAVED_POST_READY}
  OR (p.sources = ARRAY['like']::text[] AND p.signals->>'readable' = 'false'))`;
const PENDING_SAVED_STATES = ['new', 'triaging'];

const MEDIA_FILTERS = {
  video: `p.signals->>'hasVideo' = 'true'`,
  images: `COALESCE((p.signals->>'imageCount') ~ '^[0-9]+$' AND (p.signals->>'imageCount')::int > 0, false)`,
  software: `p.signals->>'software' = 'true'`,
};
const escapeLike = (text) => text.replace(/[\\%_]/g, '\\$&');

// Search, media and source narrow the list and the tab counts alike, so a count
// always matches what its tab lists. The search text binds as a parameter with
// LIKE wildcards (and the escape character) escaped, so it matches literally.
function pushContentFilters(filters, params, { q, media, source, reference, ageBand, minRatio } = {}) {
  if (q) {
    const pattern = params.push(`%${escapeLike(q)}%`);
    filters.push(`(p.body ILIKE $${pattern} ESCAPE '\\' OR p.author_handle ILIKE $${pattern} ESCAPE '\\')`);
  }
  if (media) filters.push(MEDIA_FILTERS[media]);
  if (source) filters.push(`$${params.push(source)}::text = ANY(p.sources)`);
  if (reference === 'any') filters.push('p.creator_reference IS NOT NULL');
  else if (reference) filters.push(`p.creator_reference->>'relevance' = $${params.push(reference)}`);
  if (ageBand) filters.push(`p.creator_reference->>'ageBand' = $${params.push(ageBand)}`);
  if (minRatio) filters.push(`jsonb_typeof(p.creator_reference->'ratio') = 'number' AND p.creator_reference->'ratio' >= to_jsonb($${params.push(Number(minRatio))}::numeric)`);
}

export async function readSavedPostRows(accountId, { state, remoteId, before, limit, q, media, source, reference, ageBand, minRatio }) {
  const params = [accountId];
  const filters = ['p.account_id = $1'];
  pushContentFilters(filters, params, { q, media, source, reference, ageBand, minRatio });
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


export async function countSavedPostTabs(accountId, contentFilters) {
  const params = [accountId];
  const filters = ['p.account_id = $1', SAVED_POST_VISIBLE];
  pushContentFilters(filters, params, contentFilters);
  const { rows } = await query(
    `SELECT p.state, COUNT(*)::int AS count ${ACCOUNT_SAVED_POSTS}
      WHERE ${filters.join(' AND ')} GROUP BY p.state`,
    params,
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

const UPSERT_SAVED_BATCH_SQL = `INSERT INTO x_saved_posts
  (account_id, remote_id, sources, source_url, author_handle, body, remote_created_at, state)
  SELECT $1, t.remote_id, ARRAY[$2::text], t.source_url, t.author_handle, t.body, t.remote_created_at, t.state
  FROM unnest(
    $3::text[], $4::text[], $5::text[], $6::text[], $7::timestamptz[], $8::text[]
  ) AS t(remote_id, source_url, author_handle, body, remote_created_at, state)
  ON CONFLICT (account_id, remote_id) DO UPDATE SET
    sources = CASE WHEN $2::text = ANY(x_saved_posts.sources) THEN x_saved_posts.sources
      ELSE array_append(x_saved_posts.sources, $2::text) END,
    state = CASE WHEN x_saved_posts.state = 'baseline' AND EXCLUDED.state = 'new' THEN 'new' ELSE x_saved_posts.state END,
    triage_task_id = CASE WHEN $2 = 'manual' AND x_saved_posts.state = 'baseline' AND EXCLUDED.state = 'new'
      THEN NULL ELSE x_saved_posts.triage_task_id END,
    updated_at = NOW()
  WHERE NOT ($2::text = ANY(x_saved_posts.sources))
    OR ($2 = 'manual' AND x_saved_posts.state = 'baseline' AND EXCLUDED.state = 'new')
  RETURNING remote_id, (xmax = 0) AS inserted, state`;

export async function upsertSavedBatch(accountId, items, source, dbQuery = query) {
  const unique = [];
  const seen = new Set();
  for (const item of items) {
    const remoteId = item?.post?.remoteId;
    if (remoteId != null) {
      if (seen.has(remoteId)) continue;
      seen.add(remoteId);
    }
    unique.push(item);
  }
  if (!unique.length) return [];
  const col = (pick) => unique.map(pick);
  const { rows } = await dbQuery(UPSERT_SAVED_BATCH_SQL, [
    accountId,
    source,
    col(({ post }) => post.remoteId),
    col(({ post }) => canonicalUrl(post.authorHandle, post.remoteId)),
    col(({ post }) => post.authorHandle || ''),
    col(({ post }) => (post.body || '').slice(0, 10_000)),
    col(({ post }) => (post.remoteCreatedAt && Number.isFinite(Date.parse(post.remoteCreatedAt)) ? post.remoteCreatedAt : null)),
    col(({ state }) => state),
  ]);
  return rows;
}

export async function upsertSaved(accountId, post, source, state, dbQuery = query) {
  const rows = await upsertSavedBatch(accountId, [{ post, state }], source, dbQuery);
  return rows[0];
}

export async function prune(accountId) {
  // An explicitly reviewed creator example is owner data, not disposable watch history.
  await query(
    `DELETE FROM x_saved_posts WHERE account_id = $1 AND state IN ('baseline','done') AND creator_reference IS NULL AND remote_id IN (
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
