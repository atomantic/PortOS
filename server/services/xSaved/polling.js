/**
 * X saved-post polling: read the owner's likes and bookmarks in the managed
 * browser, enrich previews from X's public syndication endpoint (with the public
 * FxTwitter and VxTwitter embed APIs as fallbacks), and drive the scheduled
 * watch checks.
 */
import { ServerError } from '../../lib/errorHandler.js';
import { query, withTransaction } from '../../lib/db.js';
import { toPgJson } from '../../lib/pgJson.js';
import { fetchPublicText } from '../../lib/safeUrlFetch.js';
import { buildXPostLookupUrls, parseXPostResponse, parseXPostUrl } from '../../lib/xPostMedia.js';
import {
  X_SAVED_SIGNALS_VERSION,
  deriveXSavedSignals,
  isXSavedWatchDue,
  normalizeXSavedWatch,
  suggestXSavedActions,
  xSavedPostFromFallback,
} from '../../lib/xSavedPosts.js';
import { executeXBrowserRead } from '../../integrations/x/index.js';
import { normalizeXSavedFrontier, X_SAVED_FRONTIER_SIZE } from '../../integrations/x/browserReader.js';
import { settleOpenTaskActions } from './actions.js';
import {
  ACCOUNT_SAVED_POSTS, SAVED_POST_READY, getPostRow, notify, postView, prune, requireAccountRow,
  requirePostRow, savedPostNotFound, upsertSaved, upsertSavedBatch,
} from './store.js';
import { dispatchTriage, releaseFinishedTriage } from './triage.js';

const MAX_ENRICH_PER_CHECK = 25;
const MAX_SYNDICATION_ATTEMPTS = 5;
const FETCH_TIMEOUT_MS = 15_000;
const JSON_HEADERS = { 'User-Agent': 'Mozilla/5.0 (compatible; PortOS/1.0)', Accept: 'application/json' };
const checksInFlight = new Map();

// The lookup body cap matches the mood-board importer; a post payload is a few KiB.
const MAX_LOOKUP_BYTES = 1024 * 1024;

async function fetchLookup(url) {
  let status = null;
  const raw = await fetchPublicText(url, {
    timeoutMs: FETCH_TIMEOUT_MS,
    headers: JSON_HEADERS,
    maxBytes: MAX_LOOKUP_BYTES,
    blockPrivate: true,
    acceptResponse: (response) => { status = response.status; return true; },
  }).catch(() => null);
  return { status, raw };
}

// One endpoint's verdict: `{ json }` for a readable post, `{ gone: true }` when the endpoint
// confirms the post is deleted or private, `{}` when it says nothing either way.
function readLookup(source, { status, raw }, remoteId) {
  if (source === 'syndication') {
    // X refuses direct syndication requests with 403 for public posts too, so only a 404,
    // an empty body or a tombstone from X confirms the post is gone.
    if (status === 404) return { gone: true };
    if (raw === null) return {};
    if (!raw.trim()) return { gone: true };
    let json;
    try { json = JSON.parse(raw); } catch { return {}; }
    if (!json || typeof json !== 'object' || Array.isArray(json)) return {};
    const tombstone = json.tombstone || /tombstone/i.test(json.__typename || '') || Array.isArray(json.errors);
    return tombstone ? { gone: true } : { json };
  }
  // FxTwitter answers a deleted post with 404 and a protected one with 401. VxTwitter answers
  // both with an HTML page or a bot challenge, so it can only ever supply a post.
  if (source === 'fxtwitter' && (status === 404 || status === 401)) return { gone: true };
  const parsed = raw === null ? null : parseXPostResponse(raw, source);
  const json = parsed?.ok ? xSavedPostFromFallback(parsed.json, source) : null;
  return json?.id_str === remoteId ? { json } : {};
}

/**
 * Read a post's public details from X's syndication endpoint, falling back to the public
 * FxTwitter and VxTwitter embed APIs when it refuses, errors or tombstones. `definite` marks a
 * post that no endpoint could read and at least one confirmed gone.
 */
async function readPublicPost(remoteId) {
  let gone = false;
  for (const { source, url } of buildXPostLookupUrls(remoteId)) {
    const read = readLookup(source, await fetchLookup(url), remoteId);
    if (read.json) return { ok: true, json: read.json };
    gone ||= Boolean(read.gone);
  }
  return { ok: false, definite: gone };
}

// A failed backfill can preserve a past preview without claiming it was re-derived.
// Retry that version only within its budget; a new version or manual refresh can try again.
const needsSignalInspection = (versionParam) => `(
  (jsonb_typeof(signals->'v') IS DISTINCT FROM 'number' OR signals->'v' < to_jsonb(${versionParam}::int))
  AND signals->'refreshFailedVersion' IS DISTINCT FROM to_jsonb(${versionParam}::int)
)`;

/** Fetch the post's public details and store its signals and suggested checklist. */
async function enrichPost(accountId, remoteId, { refresh = false, check = false } = {}) {
  const read = await readPublicPost(remoteId);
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
       ($11::boolean AND state IN ('new', 'baseline') AND ${needsSignalInspection('$12')})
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
  let signedOut = false;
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
      .catch((error) => { errors.push(error?.message || String(error)); signedOut ||= error?.code === 'X_LOGIN_REQUIRED'; return null; });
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
      const pending = [];
      const seen = new Set();
      for (const post of result.posts) {
        const previous = known.get(post.remoteId);
        if (previous?.sources.includes(source)) {
          recordingBaseline = true;
          continue;
        }
        if (post.remoteId != null) {
          if (seen.has(post.remoteId)) continue;
          seen.add(post.remoteId);
        }
        pending.push({ post, state: recordingBaseline ? 'baseline' : 'new', recordingBaseline, previous });
      }
      if (pending.length) {
        const savedRows = await upsertSavedBatch(accountId, pending, source, dbQuery);
        const savedById = new Map(savedRows.map((row) => [row.remote_id, row]));
        for (const { post, recordingBaseline: isBaseline, previous } of pending) {
          const saved = savedById.get(post.remoteId);
          if (isBaseline && saved?.inserted) recorded.push(post.remoteId);
          if (!isBaseline && saved?.state === 'new' && (saved.inserted || previous?.state === 'baseline')) added.push(post.remoteId);
        }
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
  // Inspect first-time and stale previews within the same oldest-first budget;
  // spend any unused budget on uninspected baseline posts without changing their state.
  const { rows: inspections } = await query(
    `SELECT remote_id, sources, signals->>'readable' IS DISTINCT FROM 'true' AS unread
       FROM x_saved_posts WHERE account_id = $1 AND state = 'new' AND ${needsSignalInspection('$3')}
     ORDER BY first_seen_at ASC, remote_id ASC LIMIT $2`,
    [accountId, MAX_ENRICH_PER_CHECK, X_SAVED_SIGNALS_VERSION],
  );
  const remainingBudget = MAX_ENRICH_PER_CHECK - inspections.length;
  const { rows: baselineInspections } = remainingBudget > 0 ? await query(
    `SELECT remote_id FROM x_saved_posts WHERE account_id = $1 AND state = 'baseline' AND ${needsSignalInspection('$3')}
     ORDER BY first_seen_at ASC, remote_id ASC LIMIT $2`,
    [accountId, remainingBudget, X_SAVED_SIGNALS_VERSION],
  ) : { rows: [] };
  let enriched = 0;
  for (const { remote_id: remoteId } of [...inspections, ...baselineInspections]) {
    if (await enrichPost(accountId, remoteId, { check: true })) enriched += 1;
  }
  const released = await releaseFinishedTriage(accountId);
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
  console.log(`🐦 X saved check account ${accountId} (${trigger}): ${fresh.length} new, ${recorded.length} baseline${errors.length ? ` · ${errors.length} read error(s)` : ''}`);
  const changed = added.length > 0 || recorded.length > 0 || promoted.length > 0 || enriched > 0 || released > 0 || Boolean(triage?.queued);
  if (changed) notify(accountId);
  if (!succeeded) throw new ServerError(errors[0] || 'Could not read X in the PortOS browser', { status: 502, code: signedOut ? 'X_LOGIN_REQUIRED' : 'X_SAVED_READ_FAILED' });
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


/** Check every enabled account whose interval has elapsed. Used by the scheduler. */
export async function checkDueSavedWatches(now = Date.now()) {
  const { rows } = await query(`SELECT * FROM x_accounts WHERE enabled = TRUE AND (saved_watch->>'enabled')::boolean IS TRUE`);
  for (const row of rows) {
    if (!isXSavedWatchDue(normalizeXSavedWatch(row.saved_watch), row.saved_checked_at, now)) continue;
    await checkSavedPosts(row.id, { trigger: 'schedule' }).catch((error) => {
      console.log(`⚠️ X saved check account ${row.id} skipped: ${error?.message || error}`);
    });
  }
}
