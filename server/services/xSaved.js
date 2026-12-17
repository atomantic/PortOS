/**
 * Watch the owner's X likes and bookmarks, keep a triage inbox of them, and run the approved actions chosen for each post.
 *
 * Storage: `db-primary` — `x_saved_posts` plus the `saved_*` columns on
 * `x_accounts`, machine-local and never federated. Each install reads its own
 * signed-in managed browser, so a peer replaying this inbox would download the
 * same media and queue the same agent work twice.
 *
 * Reads go through the closed X browser reader (`integrations/x`) and X's
 * public syndication endpoint; nothing here writes to X. Actions reuse the
 * existing PortOS paths: the video downloader, the mood-board X post importer
 * and CoS tasks. The first check of an account records what is already saved
 * as `baseline`, so turning the watch on never floods the queue with old likes.
 */
import { randomUUID } from 'node:crypto';
import { ServerError } from '../lib/errorHandler.js';
import { query, withTransaction } from '../lib/db.js';
import { toPgJson } from '../lib/pgJson.js';
import { fetchPublicText } from '../lib/safeUrlFetch.js';
import { buildSyndicationUrl, parseXPostUrl } from '../lib/xPostMedia.js';
import { xSavedExternalVideoSchema } from '../lib/xValidation.js';
import {
  DEFAULT_X_SAVED_WATCH,
  X_SAVED_ACTIONS,
  X_SAVED_SIGNALS_VERSION,
  deriveXSavedSignals,
  isOpenXSavedStudy,
  isOpenXSavedTaskAction,
  isXSavedWatchDue,
  normalizeXSavedWatch,
  settleXSavedTaskEntry,
  suggestXSavedActions,
} from '../lib/xSavedPosts.js';
import { executeXBrowserRead } from '../integrations/x/index.js';
import { normalizeXSavedFrontier, X_SAVED_FRONTIER_SIZE } from '../integrations/x/browserReader.js';
import { buildXSavedResearchPrompt, buildXSavedStylePrompt, buildXSavedTriagePrompt } from './xSavedPrompts.js';

const MAX_POSTS_PER_ACCOUNT = 1_000;
const SAVED_POST_PAGE_SIZE = 200;
const MAX_ENRICH_PER_CHECK = 25;
const MAX_SYNDICATION_ATTEMPTS = 5;
const MAX_ACTIONS_PER_POST = 20;
const MAX_TRIAGE_BATCH = 30;
const FETCH_TIMEOUT_MS = 15_000;
const JSON_HEADERS = { 'User-Agent': 'Mozilla/5.0 (compatible; PortOS/1.0)', Accept: 'application/json' };
const checksInFlight = new Map();
const postLocks = new Map();
const mindBoardLocks = new Map();
const listeners = new Set();

/** Subscribe to `(accountId)` after any saved-post change; returns an unsubscribe. */
export function onXSavedChanged(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
const notify = (accountId) => {
  for (const listener of listeners) {
    try { listener(accountId); } catch (error) { console.error(`❌ X saved-post listener failed: ${error?.message || error}`); }
  }
};

const withLock = async (locks, key, fn) => {
  const previous = locks.get(key) || Promise.resolve();
  const run = previous.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  locks.set(key, tail);
  try { return await run; } finally { if (locks.get(key) === tail) locks.delete(key); }
};

const postKey = (accountId, remoteId) => `${accountId}:${remoteId}`;

const postView = (row) => ({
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

// Screen the complete preview (including nested context and every link) before
// any excerpting. A prior pass is never authority for a refreshed preview.
// Only the verdict code survives a refusal, never guard output or a second copy
// of the text. A successful preview refresh replaces signals and allows retry.
async function screenSavedPost(post) {
  const { screeningHold, ...signals } = post.signals;
  const { body, authorHandle, sourceUrl, suggestions } = post;
  const content = JSON.stringify({ body, authorHandle, sourceUrl, signals, suggestions });
  const verdict = await import('./untrustedContent.js')
    .then(({ screenUntrustedContent }) => screenUntrustedContent({ source: 'x-saved', content }))
    .catch(() => null);
  const safe = verdict?.ok === true && verdict.safe === true;
  const hold = safe ? null : {
    blocked: verdict?.screening?.ok === true,
    code: verdict?.code || 'untrusted-content-screening-failed',
  };
  if (screeningHold?.code !== hold?.code || screeningHold?.blocked !== hold?.blocked) {
    // A slow scan must not attach its verdict to a different preview or
    // overwrite a newer decision on the same post.
    const { rowCount } = await query(
      `UPDATE x_saved_posts SET signals = $3, updated_at = NOW()
       WHERE account_id = $1 AND remote_id = $2 AND signals = $4 AND body = $5`,
      [post.accountId, post.remoteId, toPgJson(hold ? { ...signals, screeningHold: hold } : signals), toPgJson(post.signals), body],
    );
    if (rowCount) notify(post.accountId);
  }
  return safe ? { ...post, signals } : null;
}

export async function requireScreenedSavedPost(post) {
  const screened = await screenSavedPost(post);
  if (!screened) throw new ServerError('Abuse Guard held this saved X post for review', { status: 409, code: 'X_SAVED_SCREENING_HELD' });
  return screened;
}

// Guard scans may start a classifier process. Keep them serial within a batch.
async function screenedPosts(posts) {
  const accepted = [];
  for (const post of posts) {
    const screened = await screenSavedPost(post);
    if (screened) accepted.push(screened);
  }
  return accepted;
}

const watchView = (row) => ({
  ...normalizeXSavedWatch(row.saved_watch),
  checkedAt: row.saved_checked_at || null,
  lastError: row.saved_check_error || '',
  baselines: Object.fromEntries(['like', 'bookmark']
    .filter((source) => typeof row.saved_baselines?.[source] === 'string')
    .map((source) => [source, row.saved_baselines[source]])),
});

async function getAccountRow(accountId) {
  const { rows } = await query('SELECT * FROM x_accounts WHERE id = $1', [accountId]);
  return rows[0] || null;
}

async function requireAccountRow(accountId) {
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
const ACCOUNT_SAVED_POSTS = 'FROM x_saved_posts p JOIN x_accounts a ON a.id = p.account_id';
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
const SAVED_POST_READY = `NOT (p.sources = ARRAY['like']::text[] AND (
  ((${IGNORE_ANY_REPLY}) AND ${HAS_REPLY_PARENT})
  OR ((${IGNORE_OWN_REPLIES}) AND ${OWN_REPLY})
  OR p.signals->>'readable' IS DISTINCT FROM 'true'
))`;

// A completed block leaves the item in the operator inbox. Transient guard
// failures retry after unheld items, so neither can starve the next batch.
const AUTOMATION_READY = `${SAVED_POST_READY} AND p.signals#>>'{screeningHold,blocked}' IS DISTINCT FROM 'true'`;
const AUTOMATION_ORDER = "(p.signals->'screeningHold' IS NOT NULL), p.first_seen_at ASC";

const SAVED_POST_VISIBLE = `(p.state <> 'new' OR ${SAVED_POST_READY}
  OR (p.sources = ARRAY['like']::text[] AND p.signals->>'readable' = 'false'))`;
const PENDING_SAVED_STATES = ['new', 'triaging'];

async function readSavedPostRows(accountId, { state, remoteId, before, limit }) {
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

async function countSavedPostTabs(accountId) {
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

export async function listSavedPostPage(accountId, filters, { agent = false } = {}) {
  const [rows, counts] = await Promise.all([
    readSavedPostRows(accountId, { ...filters, limit: SAVED_POST_PAGE_SIZE + 1 }),
    countSavedPostTabs(accountId),
  ]);
  const page = rows.slice(0, SAVED_POST_PAGE_SIZE);
  const last = page.at(-1);
  const posts = (await reconcileListedRows(page)).map(postView);
  return {
    posts: agent ? await screenedPosts(posts) : posts,
    counts,
    nextBefore: rows.length > SAVED_POST_PAGE_SIZE ? `${last.cursor_at}/${last.remote_id}` : null,
  };
}

/** Count of posts waiting for a decision across enabled accounts, for the Persistent Mind's tools. */
async function getPostRow(accountId, remoteId) {
  const { rows } = await query('SELECT * FROM x_saved_posts WHERE account_id = $1 AND remote_id = $2', [accountId, remoteId]);
  return rows[0] || null;
}

const savedPostNotFound = () => new ServerError('Saved X post not found', { status: 404, code: 'NOT_FOUND' });

async function requirePostRow(accountId, remoteId) {
  const row = await getPostRow(accountId, remoteId);
  if (!row) throw savedPostNotFound();
  return row;
}

async function readSyndication(remoteId) {
  let status = null;
  const raw = await fetchPublicText(buildSyndicationUrl(remoteId), {
    timeoutMs: FETCH_TIMEOUT_MS,
    headers: JSON_HEADERS,
    acceptResponse: (response) => { status = response.status; return true; },
  }).catch(() => null);
  if (status === 403 || status === 404) return { ok: false, definite: true };
  if (raw === null) return { ok: false, definite: false };
  if (!raw.trim()) return { ok: false, definite: true };
  try {
    const json = JSON.parse(raw);
    if (!json || typeof json !== 'object' || Array.isArray(json)) return { ok: false, definite: false };
    const tombstone = json && typeof json === 'object'
      && (json.tombstone || /tombstone/i.test(json.__typename || '') || Array.isArray(json.errors));
    return tombstone ? { ok: false, definite: true } : { ok: true, json };
  } catch {
    return { ok: false, definite: false };
  }
}

// A failed backfill can preserve a past preview without claiming it was re-derived.
// Retry that version only within its budget; a new version or manual refresh can try again.
const needsSignalInspection = (versionParam) => `(
  (jsonb_typeof(signals->'v') IS DISTINCT FROM 'number' OR signals->'v' < to_jsonb(${versionParam}::int))
  AND signals->'refreshFailedVersion' IS DISTINCT FROM to_jsonb(${versionParam}::int)
)`;

/** Fetch the post's public details and store its signals and suggested checklist. */
async function enrichPost(accountId, remoteId, { refresh = false, check = false } = {}) {
  const read = await readSyndication(remoteId);
  const json = read.ok ? read.json : null;
  if (refresh && (!read.ok || json?.id_str !== remoteId || typeof json.text !== 'string')) {
    throw new ServerError('Could not refresh the saved post preview. Check whether the post is still public on X and try again.', {
      status: 502, code: 'X_SAVED_REFRESH_FAILED',
    });
  }
  const signals = deriveXSavedSignals(json);
  if (read.definite) signals.reason = 'unavailable';
  const suggestions = suggestXSavedActions(signals);
  const handle = typeof json?.user?.screen_name === 'string' && /^[A-Za-z0-9_]{1,15}$/.test(json.user.screen_name)
    ? json.user.screen_name.toLowerCase() : null;
  const body = typeof json?.text === 'string' ? json.text.replace(/\0/g, '').slice(0, 10_000) : null;
  const createdAt = typeof json?.created_at === 'string' && Number.isFinite(Date.parse(json.created_at))
    ? new Date(json.created_at).toISOString() : null;
  const { rows } = await query(
    `UPDATE x_saved_posts SET signals = CASE
         WHEN $8::boolean THEN $3::jsonb
         WHEN signals->>'readable' = 'true' THEN
           CASE WHEN $9::boolean OR syndication_attempts + 1 >= $10::integer
             THEN signals || jsonb_build_object('refreshFailedVersion', $12::int)
             ELSE signals END
         WHEN $9::boolean THEN $3::jsonb
         WHEN syndication_attempts + 1 >= $10::integer THEN $3::jsonb || '{"reason":"unreachable"}'::jsonb
         ELSE '{}'::jsonb
       END,
       suggestions = CASE WHEN $8::boolean OR signals->>'readable' IS DISTINCT FROM 'true' THEN $4::jsonb ELSE suggestions END,
       syndication_attempts = CASE
         WHEN $8::boolean OR $9::boolean OR (signals->>'readable' = 'true' AND syndication_attempts + 1 >= $10::integer) THEN 0
         ELSE syndication_attempts + 1
       END,
       author_handle = COALESCE(NULLIF(author_handle, ''), $5, ''),
       body = CASE WHEN body = '' THEN COALESCE($6, '') ELSE body END,
       remote_created_at = COALESCE(remote_created_at, $7),
       updated_at = NOW()
     WHERE account_id = $1 AND remote_id = $2 AND (
       ($11::boolean AND state = 'new' AND ${needsSignalInspection('$12')})
       OR (NOT $11::boolean AND ($8::boolean OR signals->>'readable' IS DISTINCT FROM 'true'))
     )
     RETURNING *`,
    [accountId, remoteId, toPgJson(signals), toPgJson(suggestions), handle, body, createdAt, signals.readable, read.definite,
      MAX_SYNDICATION_ATTEMPTS, check, X_SAVED_SIGNALS_VERSION],
  );
  return rows[0];
}

/** Refresh the public preview of an existing post without changing its review or sources. */
export async function refreshSavedPost(accountId, remoteId) {
  await requirePostRow(accountId, remoteId);
  const row = await enrichPost(accountId, remoteId, { refresh: true });
  if (!row) throw savedPostNotFound();
  notify(accountId);
  return postView(row);
}

const canonicalUrl = (handle, remoteId) => `https://x.com/${handle || 'i'}/status/${remoteId}`;

async function upsertSaved(accountId, post, source, state, dbQuery = query) {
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

async function prune(accountId) {
  await query(
    `DELETE FROM x_saved_posts WHERE account_id = $1 AND state IN ('baseline','done') AND remote_id IN (
       SELECT remote_id FROM x_saved_posts WHERE account_id = $1 ORDER BY first_seen_at DESC OFFSET $2)`,
    [accountId, MAX_POSTS_PER_ACCOUNT],
  );
}

/**
 * Read the account's watched likes/bookmarks in the managed browser, record
 * new posts, inspect them, and hand them to the configured triage. Overlapping
 * checks of one account join the one already running, so a scheduled tick
 * during "Check now" does not read the same pages a second time.
 */
export function checkSavedPosts(accountId, { trigger = 'manual' } = {}) {
  const running = checksInFlight.get(accountId);
  if (running) return running;
  const run = checkSavedPostsUnlocked(accountId, trigger).finally(() => checksInFlight.delete(accountId));
  checksInFlight.set(accountId, run);
  return run;
}

async function checkSavedPostsUnlocked(accountId, trigger) {
  const account = await requireAccountRow(accountId);
  const watch = normalizeXSavedWatch(account.saved_watch);
  const baselines = account.saved_baselines || {};
  const filtersReplyLikes = watch.ignoreReplyLikes || watch.ignoreOwnReplyLikes;
  const added = [];
  const recorded = [];
  const promoted = [];
  const errors = [];
  for (const source of watch.sources) {
    const checkpoint = baselines.scanFrontiers?.[source];
    // Manual checks and every eighth scheduled check use the full bounded read.
    // A timestamp or post snowflake describes when a post was authored, not when it was saved.
    const frontier = trigger === 'schedule' && baselines[source]
      && Number.isInteger(checkpoint?.shortReads) && checkpoint.shortReads < 7
      ? normalizeXSavedFrontier(checkpoint.ids) : [];
    const result = await executeXBrowserRead('saved', {
      kind: source, username: account.username,
      ...(frontier.length === X_SAVED_FRONTIER_SIZE ? { frontier } : {}),
    })
      .catch((error) => { errors.push(error?.message || String(error)); return null; });
    if (!result) continue;
    // Each source baselines on its own first successful read, so a source that
    // failed earlier or was enabled later never floods triage with old saves.
    const baseline = !baselines[source];
    const postIds = result.posts.map(post => post.remoteId);
    await withTransaction(async (client) => {
      const dbQuery = client.query;
      const { rows: knownRows } = !baseline && postIds.length ? await dbQuery(
        'SELECT remote_id, sources, state FROM x_saved_posts WHERE account_id = $1 AND remote_id = ANY($2::text[])',
        [accountId, postIds],
      ) : { rows: [] };
      const known = new Map(knownRows.map(row => [row.remote_id, row]));
      if (source === 'bookmark' && !baseline && filtersReplyLikes && result.posts.length) {
        const { rows } = await dbQuery(
          `SELECT p.remote_id ${ACCOUNT_SAVED_POSTS} WHERE p.account_id = $1 AND p.state = 'new'
             AND p.remote_id = ANY($2::text[]) AND NOT (${SAVED_POST_READY})`,
          [accountId, postIds],
        );
        promoted.push(...rows.map(post => post.remote_id));
      }
      // The feed is ordered by save time. Only an overlap in this source marks
      // the point after which deeper reads can uncover older saves.
      let recordingBaseline = baseline;
      for (const post of result.posts) {
        const previous = known.get(post.remoteId);
        if (previous?.sources.includes(source)) {
          recordingBaseline = true;
          continue;
        }
        const saved = await upsertSaved(accountId, post, source, recordingBaseline ? 'baseline' : 'new', dbQuery);
        if (recordingBaseline && saved?.inserted) recorded.push(post.remoteId);
        if (!recordingBaseline && saved?.state === 'new' && (saved.inserted || previous?.state === 'baseline')) added.push(post.remoteId);
      }
      // Commit this source's posts and scan metadata together. An empty or
      // partial top view does not suppress the next full scan.
      const ids = normalizeXSavedFrontier(postIds);
      const shortReads = ids.length === X_SAVED_FRONTIER_SIZE && frontier.length === X_SAVED_FRONTIER_SIZE
        && result.matchedFrontier === true ? checkpoint.shortReads + 1 : 0;
      await dbQuery(
        `UPDATE x_accounts SET saved_baselines = jsonb_set(saved_baselines || $2::jsonb, '{scanFrontiers}',
          COALESCE(saved_baselines->'scanFrontiers', '{}'::jsonb) || $3::jsonb) WHERE id = $1`,
        [accountId, toPgJson(baseline ? { [source]: new Date().toISOString() } : {}), toPgJson({ [source]: { ids, shortReads } })],
      );
    });
  }
  const succeeded = errors.length < watch.sources.length;
  await query(
    'UPDATE x_accounts SET saved_checked_at = NOW(), saved_check_error = $2 WHERE id = $1',
    [accountId, errors.join(' · ').slice(0, 500)],
  );
  // Inspect first-time and stale previews within the same oldest-first budget.
  const { rows: inspections } = await query(
    `SELECT remote_id, sources, signals->>'readable' IS DISTINCT FROM 'true' AS unread
       FROM x_saved_posts WHERE account_id = $1 AND state = 'new' AND ${needsSignalInspection('$3')}
     ORDER BY first_seen_at ASC, remote_id ASC LIMIT $2`,
    [accountId, MAX_ENRICH_PER_CHECK, X_SAVED_SIGNALS_VERSION],
  );
  for (const { remote_id: remoteId } of inspections) await enrichPost(accountId, remoteId, { check: true });
  await releaseFinishedTriage(accountId);
  await settleOpenTaskActions(accountId);
  await prune(accountId);
  // Every check drains pending work, so a batch above the cap continues on the
  // next quiet check; only the Mind wake waits for freshly saved posts.
  const newlyInspectedLikes = filtersReplyLikes
    ? inspections.filter(post => post.unread && post.sources?.length === 1 && post.sources[0] === 'like').map(post => post.remote_id)
    : [];
  const candidates = [...new Set([...added, ...promoted, ...newlyInspectedLikes])];
  const { rows: fresh } = candidates.length ? await query(
    `SELECT p.* ${ACCOUNT_SAVED_POSTS}
       WHERE p.account_id = $1 AND p.remote_id = ANY($2::text[]) AND p.state = 'new'
         AND p.triage_task_id IS NULL AND ${SAVED_POST_READY}`,
    [accountId, candidates],
  ) : { rows: [] };
  const triage = await dispatchTriage(accountId, account, watch, fresh);
  console.log(`🐦 X saved check @${account.username} (${trigger}): ${fresh.length} new, ${recorded.length} baseline${errors.length ? ` · ${errors.length} read error(s)` : ''}`);
  notify(accountId);
  if (!succeeded) throw new ServerError(errors[0] || 'Could not read X in the PortOS browser', { status: 502, code: 'X_SAVED_READ_FAILED' });
  return { added: fresh.length, baseline: recorded.length, errors, triage };
}

/** Add one post by URL as if it had just been saved, so any post can be put through the checklist. */
export async function addSavedPost(accountId, url) {
  await requireAccountRow(accountId);
  const { statusId } = parseXPostUrl(url);
  const handle = new URL(url).pathname.split('/').filter(Boolean)[0];
  const post = { remoteId: statusId, authorHandle: /^[A-Za-z0-9_]{1,15}$/.test(handle || '') && handle !== 'i' ? handle.toLowerCase() : '' };
  await upsertSaved(accountId, post, 'manual', 'new');
  await enrichPost(accountId, statusId);
  notify(accountId);
  return postView(await getPostRow(accountId, statusId));
}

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

/**
 * Hand new posts to the configured triage: queue one CoS triage task for the
 * batch (`agent`), wake a running Persistent Mind (`mind`), or leave them for
 * the owner (`manual`). Posts a finished triage task left undecided are not
 * re-queued automatically; they stay `new` for a person or the Mind.
 */
async function dispatchTriage(accountId, account, watch, fresh) {
  if (watch.triage === 'manual') return { mode: 'manual', queued: 0 };
  if (watch.triage === 'mind') {
    // A Mind wake is a billable turn. Only a clean, fresh save earns one.
    for (const row of fresh) {
      if (await screenSavedPost(postView(row))) return { mode: 'mind', queued: 0, woke: await wakeMindIfRunning() };
    }
    return { mode: 'mind', queued: 0, woke: false };
  }
  const { rows } = await query(
    `SELECT p.* ${ACCOUNT_SAVED_POSTS}
     WHERE p.account_id = $1 AND p.state = 'new' AND p.triage_task_id IS NULL AND ${AUTOMATION_READY}
     ORDER BY ${AUTOMATION_ORDER} LIMIT $2`,
    [accountId, MAX_TRIAGE_BATCH],
  );
  const remoteIds = (await screenedPosts(rows.map(postView))).map(post => post.remoteId);
  if (!remoteIds.length) return { mode: 'agent', queued: 0 };
  const [{ addTask }, { PORTOS_APP_ID }] = await Promise.all([import('./cos/cosTaskStore.js'), import('../lib/appIdentity.js')]);
  const task = await addTask({
    description: buildXSavedTriagePrompt({ accountId, handle: account.username, remoteIds }),
    priority: 'MEDIUM',
    // Runs in the PortOS checkout so the agent can file issues on what PortOS lacks.
    app: PORTOS_APP_ID,
    useWorktree: false,
    openPR: false,
    noCodeOutput: true,
    worktreeChangesExpected: false,
    metadata: { xSaved: { accountId, action: 'triage', remoteIds } },
  }, 'user');
  if (!task?.id) return { mode: 'agent', queued: 0 };
  if (task.duplicate) return { mode: 'agent', queued: 0, taskId: task.id, duplicate: true };
  await query(
    `UPDATE x_saved_posts SET state = 'triaging', triage_task_id = $3, updated_at = NOW()
     WHERE account_id = $1 AND remote_id = ANY($2::text[]) AND state = 'new'`,
    [accountId, remoteIds, task.id],
  );
  return { mode: 'agent', queued: remoteIds.length, taskId: task.id };
}

async function wakeMindIfRunning() {
  const supervisor = await import('./persistent/persistentMindSupervisor.js');
  const mind = await supervisor.getPersistentMindState().catch(() => null);
  // Waking never turns on a Mind the owner left off or paused.
  if (!mind?.enabled || !mind.started || mind.status === 'paused') return false;
  // A wake whose prompt would leave the signal out is a paid turn with no input
  // from it: when the owner switched the signal off, the posts only queue.
  const [{ loadState }, { normalizePersistentMindWakeSignals }] = await Promise.all([
    import('./cos/cosState.js'),
    import('../lib/persistent/persistentMindWakeSignals.js'),
  ]);
  const root = await loadState();
  if (!normalizePersistentMindWakeSignals(root?.config?.persistentMindWakeSignals).signals['x-saved'].enabled) return false;
  await supervisor.wakePersistentMind();
  return true;
}

/** A CoS task by id: null when it is gone, undefined when the lookup failed (unknown is not gone). */
const lookupTask = async (getTaskById, taskId) => {
  try { return await getTaskById(taskId); } catch { return undefined; }
};

const TRIAGE_UNDECIDED_NOTE = 'The triage agent finished without a decision.';
const TRIAGE_OPEN_STATUSES = ['pending', 'in_progress', 'blocked'];
// Only a task that is gone or finished releases its posts; an unreadable lookup (undefined) keeps them held.
const isTriageTaskFinished = (task) => task !== undefined && !(task && TRIAGE_OPEN_STATUSES.includes(task.status));

/** Return posts a finished or vanished triage task left undecided to `new`, keeping the task id so they are not re-queued. */
async function releaseFinishedTriage(accountId) {
  const { rows } = await query(
    `SELECT DISTINCT triage_task_id FROM x_saved_posts WHERE account_id = $1 AND state = 'triaging' AND triage_task_id IS NOT NULL`,
    [accountId],
  );
  if (!rows.length) return;
  const { getTaskById } = await import('./cos/cosTaskStore.js');
  for (const { triage_task_id: taskId } of rows) {
    if (!isTriageTaskFinished(await lookupTask(getTaskById, taskId))) continue;
    await query(
      `UPDATE x_saved_posts SET state = 'new', note = CASE WHEN note = '' THEN $3 ELSE note END, updated_at = NOW()
       WHERE account_id = $1 AND state = 'triaging' AND triage_task_id = $2`,
      [accountId, taskId, TRIAGE_UNDECIDED_NOTE],
    );
  }
}

/** Per-row form of `releaseFinishedTriage` for reads and retries; call under the post lock. Returns the current row. */
async function reconcileFinishedTriageRow(row) {
  if (!row || row.state !== 'triaging' || !row.triage_task_id) return row;
  const { getTaskById } = await import('./cos/cosTaskStore.js');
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

async function queuePostTask(accountId, remoteId, action, description, app, metadata = {}) {
  const { addTask } = await import('./cos/cosTaskStore.js');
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

// A download is accepted long before its video exists: its entry stays
// `pending` until the downloader reports the terminal outcome (or a later read
// finds the job gone), and only `done` means the library holds the video.
// Investigations also stay pending until their CoS task reports an outcome.
const investigationActions = new Set(['study-video-style', 'research-software']);
const SETTLED_LATER = new Set(['download-video', ...investigationActions]);
const DOWNLOAD_CANCELED = 'The download was canceled before its video reached the library. Run Download video again to retry.';
const DOWNLOAD_LOST = 'The download stopped before its video reached the library (PortOS restarted or lost the job). Run Download video again to retry.';
const STILL_RUNNING = Object.freeze({ outcome: 'running' });

const isPendingDownload = (entry) => entry?.action === 'download-video' && entry.status === 'pending' && typeof entry.ref?.videoId === 'string';
const findLastDownload = (row, matches) => (row.actions || []).findLast((entry) => entry?.action === 'download-video' && matches(entry));

/** The settled form of a pending download entry for a downloader outcome, or the same entry while the job runs. */
function settleDownloadEntry(entry, { outcome, error } = STILL_RUNNING) {
  if (outcome === 'running') return entry;
  const settledAt = new Date().toISOString();
  if (outcome === 'complete') return { ...entry, status: 'done', settledAt };
  const reason = outcome === 'failed' ? error || 'The download failed.' : outcome === 'canceled' ? DOWNLOAD_CANCELED : DOWNLOAD_LOST;
  return { ...entry, status: 'failed', settledAt, error: reason.slice(0, 300) };
}

/** Settle a post's pending downloads by `outcomeFor(videoId)`; call under the post lock. Returns the current row. */
async function settlePendingDownloads(row, outcomeFor) {
  let changed = false;
  const actions = [];
  for (const entry of row.actions || []) {
    const next = isPendingDownload(entry) ? settleDownloadEntry(entry, await outcomeFor(entry.ref.videoId)) : entry;
    if (next !== entry) changed = true;
    actions.push(next);
  }
  if (!changed) return row;
  const { rows } = await query(
    'UPDATE x_saved_posts SET actions = $3, updated_at = NOW() WHERE account_id = $1 AND remote_id = $2 RETURNING *',
    [row.account_id, row.remote_id, toPgJson(actions)],
  );
  notify(row.account_id);
  return rows[0] || row;
}

/** Record the downloader's terminal outcome on the pending entry for that job. */
function settleDownloadAction(accountId, remoteId, videoId, outcome) {
  return withLock(postLocks, postKey(accountId, remoteId), async () => {
    const row = await getPostRow(accountId, remoteId);
    if (!row) return;
    const settled = await settlePendingDownloads(row, async (id) => (id === videoId ? outcome : STILL_RUNNING));
    if (settled !== row) console.log(`🐦 Saved X post ${remoteId}: download ${outcome.outcome}`);
  });
}

/**
 * Settle pending downloads whose job already finished or no longer exists,
 * from the active jobs and the library inventory; call under the post lock.
 * An unreadable library leaves them pending: unknown is not failed.
 */
async function reconcilePendingDownloads(row) {
  if (!row || !(row.actions || []).some(isPendingDownload)) return row;
  const { getVideoDownloadOutcome } = await import('./videoDownload.js');
  return settlePendingDownloads(row, getVideoDownloadOutcome).catch((error) => {
    console.warn(`⚠️ Saved X post ${row.remote_id}: could not check its pending download: ${error?.message || error}`);
    return row;
  });
}

const needsRowReconcile = (row) => (row.actions || []).some((entry) => isPendingDownload(entry) || isOpenXSavedTaskAction(entry))
  || (row.state === 'triaging' && Boolean(row.triage_task_id));

/** Settle everything a read can find stale on a row (downloads, investigations, a finished triage); call under the post lock. */
const reconcileRow = async (row) => reconcileFinishedTriageRow(await reconcilePendingTaskActions(await reconcilePendingDownloads(row)));

const reconcileListedRows = (rows) => Promise.all(rows.map(async (row) => {
  if (!needsRowReconcile(row)) return row;
  const current = await withLock(postLocks, postKey(row.account_id, row.remote_id),
    async () => reconcileRow(await getPostRow(row.account_id, row.remote_id)));
  return current ? { ...row, actions: current.actions, state: current.state, note: current.note, updated_at: current.updated_at } : row;
}));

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
    const { startVideoDownload } = await import('./videoDownload.js');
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
    const { PORTOS_APP_ID } = await import('../lib/appIdentity.js');
    // A per-attempt id binds the study's reported result to this action entry,
    // and makes each attempt its own CoS task rather than a duplicate of an earlier one.
    const studyId = randomUUID();
    const { taskId } = await queuePostTask(accountId, row.remote_id, 'study-video-style',
      buildXSavedStylePrompt({ accountId, remoteId: row.remote_id, sourceUrl: row.source_url, videoId, pendingVideoId, studyId, note }), PORTOS_APP_ID, { studyId });
    return { taskId, studyId };
  },
  'add-to-mood-board': async ({ row, input, actor }) => {
    const moodBoards = await import('./moodBoard/index.js');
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
    const { PORTOS_APP_ID } = await import('../lib/appIdentity.js');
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
    const row = await reconcileRow(await requirePostRow(accountId, remoteId));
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

const writeActions = async (accountId, remoteId, actions) => {
  const { rows } = await query(
    'UPDATE x_saved_posts SET actions = $3, updated_at = NOW() WHERE account_id = $1 AND remote_id = $2 RETURNING *',
    [accountId, remoteId, toPgJson(actions)],
  );
  notify(accountId);
  return rows[0];
};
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
    const { getHistoryItem } = await import('./videoGen/history.js');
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
    if (row) await settleRowTaskActions(row, { action, taskId, studyId }, task);
  });
}

/** Settle one row's matching open actions from `task`; call under the post lock. Returns the current row. */
async function settleRowTaskActions(row, { action, taskId, studyId }, task) {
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
      const { getHistoryItem } = await import('./videoGen/history.js');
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
async function reconcilePendingTaskActions(row) {
  if (!row || !(row.actions || []).some(isOpenXSavedTaskAction)) return row;
  const { getTaskById } = await import('./cos/cosTaskStore.js');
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
async function settleOpenTaskActions(accountId) {
  const { rows } = await query(
    `SELECT remote_id FROM x_saved_posts WHERE account_id = $1
       AND (actions @> '[{"action":"study-video-style","status":"pending"}]'::jsonb
         OR actions @> '[{"action":"study-video-style","status":"blocked"}]'::jsonb
         OR actions @> '[{"action":"research-software","status":"pending"}]'::jsonb)`,
    [accountId],
  );
  for (const { remote_id: remoteId } of rows) {
    await withLock(postLocks, postKey(accountId, remoteId), async () => reconcilePendingTaskActions(await getPostRow(accountId, remoteId)));
  }
}

/** Check every enabled account whose interval has elapsed. Used by the scheduler. */
export async function checkDueSavedWatches(now = Date.now()) {
  const { rows } = await query(`SELECT * FROM x_accounts WHERE enabled = TRUE AND (saved_watch->>'enabled')::boolean IS TRUE`);
  for (const row of rows) {
    if (!isXSavedWatchDue(normalizeXSavedWatch(row.saved_watch), row.saved_checked_at, now)) continue;
    await checkSavedPosts(row.id, { trigger: 'schedule' }).catch((error) => {
      console.log(`⚠️ X saved check @${row.username} skipped: ${error?.message || error}`);
    });
  }
}

// The Persistent Mind's queue: undecided posts of accounts whose triage it
// owns. A post is one row per account however many lists it is on, so a post
// both liked and bookmarked is one item.
const MIND_QUEUE = `${ACCOUNT_SAVED_POSTS}
  WHERE p.state = 'new' AND COALESCE(a.saved_watch->>'triage', '${DEFAULT_X_SAVED_WATCH.triage}') = 'mind'
    AND ${AUTOMATION_READY}`;

/** Oldest-first posts waiting for the Persistent Mind, with the queue's full size. */
export async function listMindSavedPosts({ limit = 20 } = {}) {
  const [{ rows }, count] = await Promise.all([
    query(`SELECT p.*, a.username, a.saved_watch->'allowMindRenders' = 'true'::jsonb AS allow_mind_renders ${MIND_QUEUE} ORDER BY ${AUTOMATION_ORDER} LIMIT $1`, [limit]),
    query(`SELECT COUNT(*)::int AS count ${MIND_QUEUE}`),
  ]);
  const posts = await screenedPosts((await reconcileListedRows(rows)).map(row => ({
    ...postView(row), account: row.username, allowMindRenders: row.allow_mind_renders === true,
  })));
  return {
    total: Math.max(posts.length, count.rows[0].count - (rows.length - posts.length)),
    posts: posts.map(post => ({ ...post, body: post.body.slice(0, 600) })),
  };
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
    const { queueMindMediaDraft } = await import('./persistent/mindMediaDrafts.js');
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
