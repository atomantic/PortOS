import { createHash, randomUUID } from 'node:crypto';
import { query, withTransaction } from '../lib/db.js';
import { executeXBrowserRead } from '../integrations/x/index.js';
import { openXHandoff } from './xBrowser.js';
import { ServerError } from '../lib/errorHandler.js';
import { mapPgConstraintErrors } from '../lib/pgConstraintErrors.js';
import { toPgJson } from '../lib/pgJson.js';
import { computeAgeGrowth } from '../lib/x/ageGrowth.js';
import { appendBrowserObservations, readAgeObservations } from './x/ageMetrics.js';
import { hydrateDraftAttachments, validateDraftAttachments } from './x/draftMedia.js';
import {
  collectTagSuggestions,
  computeBatchReview,
  computeFollowerDelta,
  detectBreakoutPosts,
  matchDraftsToPosts,
} from '../lib/x/growth.js';

const USERNAME_PATTERN = /^[A-Za-z0-9_]{1,15}$/;
const DRAFT_STATES = new Set(['draft', 'pending_review', 'approved', 'rejected', 'opened']);
const MAX_DRAFT_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_INTEGER = 2_147_483_647;
const X_STATUS_URL = /^https:\/\/x\.com\/(?:(?:[A-Za-z0-9_]{1,15}|i)\/)?status\/\d+$/;
const syncLocks = new Map();
const draftOpenLocks = new Map();
const draftDeleteLocks = new Set();

const normalizeUsername = (value) => {
  const username = String(value || '').trim().replace(/^@/, '');
  if (!USERNAME_PATTERN.test(username)) throw new Error('Invalid X username');
  return username.toLowerCase();
};
const safeUsername = (value) => {
  const username = String(value || '').trim().replace(/^@/, '').toLowerCase();
  return USERNAME_PATTERN.test(username) ? username : '';
};

const boundedText = (value, max) => typeof value === 'string' ? value.replace(/\0/g, '').slice(0, max) : '';
const normalizeTag = (value) => {
  if (value === null || value === undefined) return null;
  const trimmed = boundedText(String(value), 80).trim();
  return trimmed || null;
};
const stableHash = (value) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const safeDate = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;

const accountView = (row) => ({
  id: row.id,
  label: row.label,
  username: row.username,
  enabled: row.enabled,
  notes: row.notes || '',
  profileSnapshot: row.profile_snapshot || {},
  lastSyncAt: row.last_sync_at,
  lastError: row.last_error || '',
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const postView = (row) => ({
  id: row.id,
  accountId: row.account_id,
  remoteId: row.remote_id,
  kind: row.kind,
  body: row.body,
  sourceUrl: row.source_url,
  remoteCreatedAt: row.remote_created_at,
  impressions: row.impressions,
  engagements: row.engagements,
  replies: row.replies,
  reposts: row.reposts,
  likes: row.likes,
  bookmarks: row.bookmarks,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const draftView = (row, attachments = []) => ({
  id: row.id,
  accountId: row.account_id,
  accountLabel: row.account_label || '',
  username: row.username || '',
  body: row.body,
  attachments,
  pillar: row.pillar ?? null,
  format: row.format ?? null,
  hookType: row.hook_type ?? null,
  publishedRemoteId: row.published_remote_id ?? null,
  state: row.state,
  reviewNote: row.review_note || '',
  result: row.result || {},
  approvedAt: row.approved_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const snapshotView = (row) => ({
  date: row.snapshot_date instanceof Date ? row.snapshot_date.toISOString().slice(0, 10) : String(row.snapshot_date || '').slice(0, 10),
  followers: row.followers,
  following: row.following,
  postCount: row.post_count,
  capturedAt: row.captured_at,
});

async function hydrateDraftRow(row) {
  const attachments = await hydrateDraftAttachments(row.attachments);
  return draftView(row, attachments);
}

const accountSelect = 'SELECT * FROM x_accounts';

export async function listAccounts() {
  const result = await query(`${accountSelect} ORDER BY created_at ASC`);
  return result.rows.map(accountView);
}

export async function getAccount(id) {
  const result = await query(`${accountSelect} WHERE id=$1`, [id]);
  return result.rows[0] ? accountView(result.rows[0]) : null;
}

async function getAccountRow(id, client = { query }) {
  const result = await client.query('SELECT * FROM x_accounts WHERE id=$1', [id]);
  return result.rows[0] || null;
}

const ACCOUNT_CONSTRAINT_MESSAGES = {
  conflict: 'An X account with that username already exists',
  missing: 'X account not found',
};

export async function createAccount({ label, username, enabled = true, notes = '' }) {
  const id = randomUUID();
  await mapPgConstraintErrors(() => query(
    `INSERT INTO x_accounts (id,label,username,enabled,notes)
     VALUES ($1,$2,$3,$4,$5)`,
    [id, boundedText(label, 120).trim(), normalizeUsername(username), enabled, boundedText(notes, 4_000)],
  ), ACCOUNT_CONSTRAINT_MESSAGES);
  console.log(`🐦 Added X account ${id}`);
  return getAccount(id);
}

export async function updateAccount(id, updates) {
  const sets = ['updated_at = NOW()'];
  const params = [id];
  const add = (column, value) => {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  };
  if (updates.label != null) add('label', boundedText(updates.label, 120).trim());
  if (updates.username != null) add('username', normalizeUsername(updates.username));
  if (updates.enabled != null) add('enabled', updates.enabled);
  if (updates.notes != null) add('notes', boundedText(updates.notes, 4_000));

  const { rows } = await mapPgConstraintErrors(() => query(
    `UPDATE x_accounts SET ${sets.join(', ')} WHERE id = $1 RETURNING *`,
    params,
  ), ACCOUNT_CONSTRAINT_MESSAGES);
  return rows[0] ? accountView(rows[0]) : null;
}

export async function deleteAccount(id) {
  const result = await query('DELETE FROM x_accounts WHERE id=$1', [id]);
  return result.rowCount > 0;
}

// A browser read that returns an app shell, a rate-limit interstitial, or a page that rendered
// late still resolves successfully with an empty profile. Reporting that as `false` manufactures
// the shadowban verdict the feature exists to avoid — so an unread profile page means `null`
// ("Unknown") for every check that a failed read could have silently emptied. A positive
// observation is self-validating and stays `true` even when the profile page came back blank.
export function deriveXDiagnostics({ accountUsername, profile = {}, latest = {}, people = {} }) {
  const configured = normalizeUsername(accountUsername);
  const profileUsername = safeUsername(profile.username);
  const profileRead = Boolean(profileUsername);

  const peopleHandles = Array.isArray(people.handles) ? people.handles.map(safeUsername) : null;
  const observedInPeopleSearch = people.exactMatch === true || Boolean(peopleHandles?.includes(configured));
  // A People-search page that actually rendered always returns at least one @handle link, so an
  // empty handle list is a shell — not "nobody by that name."
  const peopleRead = observedInPeopleSearch || (peopleHandles !== null && peopleHandles.length > 0);

  const latestPosts = Array.isArray(latest.posts) ? latest.posts : null;
  const matchingPosts = (latestPosts || []).filter((post) => safeUsername(post.authorHandle) === configured);
  // Zero results in Latest search is indistinguishable from a shell on its own, so the profile
  // read is the corroborating signal: if that page rendered, an empty Latest search is a real
  // observation; if it did not, the whole browser session is suspect and this stays unknown.
  const latestRead = latestPosts !== null && (latestPosts.length > 0 || profileRead);

  return {
    profileRead,
    peopleRead,
    latestRead,
    profilePublic: profileRead ? profileUsername === configured : null,
    profileHandleMatches: profileRead ? profileUsername === configured : null,
    appearsInPeopleSearch: peopleRead ? observedInPeopleSearch : null,
    recentPostsInLatestSearch: latestRead ? matchingPosts.length > 0 : null,
    latestSearchPostCount: latestRead ? matchingPosts.length : null,
    recommendationEligibility: 'unknown',
    checkedAt: new Date().toISOString(),
  };
}

// A read that came back as a shell must leave a trace: clearing `last_error` on the same write
// that persists three Unknowns hides the reason they are unknown.
export function buildXReadError({ profileRead, peopleRead, latestRead }) {
  const unread = [!profileRead && 'profile page', !peopleRead && 'account search', !latestRead && 'Latest search'].filter(Boolean);
  return unread.length ? `Could not read the X ${unread.join(', ')} — those checks are unknown, not negative. Retry the diagnostic.` : '';
}

const safeMetric = (value) => Number.isInteger(value) && value >= 0 && value <= MAX_INTEGER ? value : null;

const normalizeRemotePost = (post) => {
  const sourceUrl = boundedText(post?.sourceUrl, 2_000);
  return {
    remoteId: boundedText(post?.remoteId, 80),
    kind: post?.kind === 'reply' ? 'reply' : 'post',
    body: boundedText(post?.body, 40_000),
    sourceUrl: X_STATUS_URL.test(sourceUrl) ? sourceUrl : '',
    authorHandle: safeUsername(post?.authorHandle),
    remoteCreatedAt: safeDate(post?.remoteCreatedAt),
    impressions: safeMetric(post?.impressions),
    engagements: safeMetric(post?.engagements),
    replies: safeMetric(post?.replies) ?? 0,
    reposts: safeMetric(post?.reposts) ?? 0,
    likes: safeMetric(post?.likes) ?? 0,
    bookmarks: safeMetric(post?.bookmarks) ?? 0,
  };
};

// A profile timeline also lists reposts of other authors. An unreadable handle is unknown, not a mismatch.
const isForeignPost = (post, username) => Boolean(post.authorHandle) && post.authorHandle !== username;

// Splits normalized posts into the account's own and the foreign ids, before the 100 cap so reposts can't crowd real posts out.
const mergePosts = (username, ...lists) => {
  const byId = new Map(lists.flat().map(normalizeRemotePost).filter((post) => /^\d+$/.test(post.remoteId)).map((post) => [post.remoteId, post]));
  const all = [...byId.values()];
  return {
    posts: all.filter((post) => !isForeignPost(post, username)).slice(0, 100),
    foreignIds: all.filter((post) => isForeignPost(post, username)).map((post) => post.remoteId),
  };
};

const UPSERT_POSTS_SQL = `INSERT INTO x_posts
  (id,account_id,remote_id,kind,body,source_url,remote_created_at,impressions,engagements,replies,reposts,likes,bookmarks,content_hash,author_handle)
  SELECT t.id,$1,t.remote_id,t.kind,t.body,t.source_url,t.remote_created_at,
    t.impressions,t.engagements,t.replies,t.reposts,t.likes,t.bookmarks,t.content_hash,t.author_handle
  FROM unnest(
    $2::uuid[],$3::text[],$4::text[],$5::text[],$6::text[],$7::timestamptz[],
    $8::integer[],$9::integer[],$10::integer[],$11::integer[],$12::integer[],$13::integer[],$14::text[],$15::text[]
  ) AS t(id,remote_id,kind,body,source_url,remote_created_at,impressions,engagements,replies,reposts,likes,bookmarks,content_hash,author_handle)
  ON CONFLICT (account_id,remote_id) DO UPDATE SET kind=EXCLUDED.kind,body=EXCLUDED.body,
    source_url=EXCLUDED.source_url,remote_created_at=EXCLUDED.remote_created_at,
    impressions=EXCLUDED.impressions,engagements=EXCLUDED.engagements,replies=EXCLUDED.replies,
    reposts=EXCLUDED.reposts,likes=EXCLUDED.likes,bookmarks=EXCLUDED.bookmarks,
    content_hash=EXCLUDED.content_hash,author_handle=EXCLUDED.author_handle,received_at=NOW(),updated_at=NOW()`;

const LINK_DRAFTS_SQL = `UPDATE x_drafts SET published_remote_id=m.remote_id,updated_at=NOW()
  FROM unnest($1::uuid[],$2::text[]) AS m(draft_id,remote_id)
  WHERE x_drafts.id=m.draft_id AND x_drafts.account_id=$3 AND x_drafts.published_remote_id IS NULL`;

async function syncAccountUnlocked(accountId) {
  const account = await getAccountRow(accountId);
  if (!account) return null;
  if (!account.enabled) throw new ServerError('Selected X account is disabled', { status: 409 });

  const receive = async (kind) => ({ source: `browser-${kind}`, result: await executeXBrowserRead(kind, { username: account.username }), receivedAt: new Date().toISOString() });
  const [profileRead, latestRead, peopleResult] = await Promise.all([
    receive('profile'),
    receive('latest'),
    executeXBrowserRead('people', { username: account.username }),
  ]);
  const profileResult = profileRead.result;
  const latestResult = latestRead.result;
  const profile = profileResult.profile || {};
  const latestPosts = Array.isArray(latestResult.posts) ? latestResult.posts : [];
  const people = peopleResult || {};
  const diagnostics = deriveXDiagnostics({ accountUsername: account.username, profile, latest: { posts: latestPosts }, people });
  const snapshot = {
    profile,
    diagnostics,
    peopleSearch: { exactMatch: people.exactMatch === true },
    latestSearch: { postCount: diagnostics.latestSearchPostCount },
  };
  const { posts, foreignIds } = mergePosts(safeUsername(account.username), profileResult.posts || [], latestPosts);
  const readError = buildXReadError(diagnostics);
  if (readError) console.warn(`⚠️ X read for account ${accountId} came back empty — reporting affected visibility checks as unknown`);

  let linkedDrafts = 0;
  await withTransaction(async (client) => {
    // Rows an older sync stored for someone else's repost; only ids seen in this read are purged.
    if (foreignIds.length) await client.query('DELETE FROM x_posts WHERE account_id=$1 AND remote_id = ANY($2)', [accountId, foreignIds]);
    // One round trip for the whole timeline batch (up to 100 deduplicated rows).
    if (posts.length > 0) {
      const col = (pick) => posts.map(pick);
      await client.query(UPSERT_POSTS_SQL, [
        accountId,
        col(() => randomUUID()), col((post) => post.remoteId), col((post) => post.kind), col((post) => post.body),
        col((post) => post.sourceUrl), col((post) => post.remoteCreatedAt), col((post) => post.impressions),
        col((post) => post.engagements), col((post) => post.replies), col((post) => post.reposts),
        col((post) => post.likes), col((post) => post.bookmarks), col((post) => stableHash(post.body)),
        col((post) => post.authorHandle || null),
      ]);
    }
    await appendBrowserObservations(client, accountId, safeUsername(account.username), posts, [profileRead, latestRead]);
    const followers = safeMetric(profile.followers);
    const following = safeMetric(profile.following);
    const postCount = safeMetric(profile.postCount);
    if (diagnostics.profileRead && (followers !== null || following !== null || postCount !== null)) {
      await client.query(
        `INSERT INTO x_follower_snapshots (id,account_id,snapshot_date,followers,following,post_count,captured_at)
         VALUES ($1,$2,CURRENT_DATE,$3,$4,$5,NOW())
         ON CONFLICT (account_id,snapshot_date) DO UPDATE SET
           followers=COALESCE(EXCLUDED.followers,x_follower_snapshots.followers),
           following=COALESCE(EXCLUDED.following,x_follower_snapshots.following),
           post_count=COALESCE(EXCLUDED.post_count,x_follower_snapshots.post_count),
           captured_at=NOW()`,
        [randomUUID(), accountId, followers, following, postCount],
      );
    }
    const originalPosts = posts.filter((post) => post.kind !== 'reply');
    if (originalPosts.length > 0) {
      const openedResult = await client.query(
        `SELECT id,body,created_at,updated_at,published_remote_id
         FROM x_drafts WHERE account_id=$1 AND (state='opened' OR published_remote_id IS NOT NULL)`,
        [accountId],
      );
      const alreadyLinked = new Set(openedResult.rows.map((row) => row.published_remote_id).filter(Boolean));
      const unlinkedOpened = openedResult.rows
        .filter((row) => !row.published_remote_id)
        .map((row) => ({ id: row.id, body: row.body, createdAt: row.created_at, updatedAt: row.updated_at }));
      const matches = matchDraftsToPosts({ drafts: unlinkedOpened, posts: originalPosts, alreadyLinkedRemoteIds: alreadyLinked });
      if (matches.length > 0) {
        const linkResult = await client.query(LINK_DRAFTS_SQL, [
          matches.map((match) => match.draftId),
          matches.map((match) => match.remoteId),
          accountId,
        ]);
        linkedDrafts = linkResult?.rowCount ?? matches.length;
      }
    }
    await client.query(
      `UPDATE x_accounts SET profile_snapshot=$2,last_sync_at=NOW(),last_error=$3,updated_at=NOW() WHERE id=$1`,
      [accountId, snapshot, readError],
    );
  });
  const [nextAccount, nextPosts] = await Promise.all([getAccount(accountId), listPosts(accountId)]);
  return { account: nextAccount, posts: nextPosts, ingested: posts.length, diagnostics, linkedDrafts };
}

export async function syncAccount(accountId) {
  if (syncLocks.has(accountId)) return syncLocks.get(accountId);
  const run = syncAccountUnlocked(accountId)
    .catch(async (error) => {
      await query('UPDATE x_accounts SET last_error=$2,updated_at=NOW() WHERE id=$1', [accountId, boundedText(error.message, 2_000)]).catch(() => {});
      throw error;
    })
    .finally(() => syncLocks.delete(accountId));
  syncLocks.set(accountId, run);
  return run;
}

export async function listPosts(accountId) {
  const result = await query('SELECT * FROM x_posts WHERE account_id=$1 ORDER BY COALESCE(remote_created_at,received_at) DESC LIMIT 100', [accountId]);
  return result.rows.map(postView);
}

export async function openAccountDestination(accountId, kind) {
  const account = await getAccountRow(accountId);
  if (!account) return null;
  if (!account.enabled) throw new ServerError('Selected X account is disabled', { status: 409 });
  if (!['profile', 'latest', 'people', 'settings'].includes(kind)) throw new Error('Unsupported X handoff destination');
  const value = kind === 'settings' ? '' : account.username;
  return openXHandoff({ kind, value });
}

export async function listDrafts(accountId) {
  const result = await query(
    `SELECT d.*, a.label AS account_label, a.username
     FROM x_drafts d JOIN x_accounts a ON a.id=d.account_id
     WHERE d.account_id=$1 ORDER BY d.created_at DESC LIMIT 100`,
    [accountId],
  );
  return Promise.all(result.rows.map(hydrateDraftRow));
}

export async function createDraft({ accountId, body, attachments, pillar, format, hookType }) {
  const account = await getAccountRow(accountId);
  if (!account) throw new ServerError('X account not found', { status: 404 });
  const storedAttachments = attachments !== undefined ? await validateDraftAttachments(attachments) : [];
  const result = await query(
    'INSERT INTO x_drafts (id,account_id,body,attachments,pillar,format,hook_type) VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7) RETURNING *',
    [randomUUID(), accountId, boundedText(body, 4_000).trim(), toPgJson(storedAttachments),
      normalizeTag(pillar), normalizeTag(format), normalizeTag(hookType)],
  );
  return hydrateDraftRow({ ...result.rows[0], account_label: account.label, username: account.username });
}

async function updatedDraftView(id, row) {
  if (!row) {
    const exists = await query('SELECT 1 FROM x_drafts WHERE id=$1', [id]);
    if (!exists.rows[0]) throw new ServerError('X draft not found', { status: 404 });
    return null;
  }
  const account = await getAccountRow(row.account_id);
  return hydrateDraftRow({ ...row, account_label: account?.label, username: account?.username });
}

export async function updateDraft(id, { body, attachments, pillar, format, hookType } = {}) {
  const storedAttachments = attachments !== undefined ? await validateDraftAttachments(attachments) : undefined;
  const sets = [];
  const params = [id];
  if (body !== undefined) {
    params.push(boundedText(body, 4_000).trim());
    sets.push(`body=$${params.length}`);
  }
  if (storedAttachments !== undefined) {
    params.push(toPgJson(storedAttachments));
    sets.push(`attachments=$${params.length}::jsonb`);
  }
  if (pillar !== undefined) {
    params.push(normalizeTag(pillar));
    sets.push(`pillar=$${params.length}`);
  }
  if (format !== undefined) {
    params.push(normalizeTag(format));
    sets.push(`format=$${params.length}`);
  }
  if (hookType !== undefined) {
    params.push(normalizeTag(hookType));
    sets.push(`hook_type=$${params.length}`);
  }
  sets.push("state='draft'", "review_note=''", 'approved_at=NULL', 'updated_at=NOW()');
  const result = await query(
    `UPDATE x_drafts SET ${sets.join(',')}
     WHERE id=$1 AND state IN ('draft','rejected') RETURNING *`,
    params,
  );
  return updatedDraftView(id, result.rows[0]);
}

export async function linkDraftToPost(id, publishedRemoteId) {
  const normalized = publishedRemoteId ? boundedText(String(publishedRemoteId), 25).trim() : null;
  const result = await query(
    'UPDATE x_drafts SET published_remote_id=$2,updated_at=NOW() WHERE id=$1 RETURNING *',
    [id, normalized || null],
  );
  const row = result.rows[0];
  if (!row) throw new ServerError('X draft not found', { status: 404 });
  const account = await getAccountRow(row.account_id);
  return hydrateDraftRow({ ...row, account_label: account?.label, username: account?.username });
}

export async function getAccountGrowth(accountId, { nowMs = Date.now() } = {}) {
  const [postsResult, draftsResult, snapshotsResult] = await Promise.all([
    query(`SELECT * FROM x_posts WHERE account_id=$1 AND kind='post' ORDER BY COALESCE(remote_created_at,received_at) DESC`, [accountId]),
    query('SELECT id,pillar,format,hook_type,published_remote_id FROM x_drafts WHERE account_id=$1', [accountId]),
    query('SELECT snapshot_date,followers,following,post_count,captured_at FROM x_follower_snapshots WHERE account_id=$1 ORDER BY snapshot_date DESC LIMIT 90', [accountId]),
  ]);

  const originalPosts = postsResult.rows.map(postView);
  const drafts = draftsResult.rows.map((row) => ({
    id: row.id,
    pillar: row.pillar ?? null,
    format: row.format ?? null,
    hookType: row.hook_type ?? null,
    publishedRemoteId: row.published_remote_id ?? null,
  }));
  const draftsByRemoteId = new Map();
  for (const draft of drafts) {
    if (draft.publishedRemoteId) draftsByRemoteId.set(draft.publishedRemoteId, draft);
  }
  const followerSnapshots = snapshotsResult.rows.map(snapshotView);
  const breakoutSummary = detectBreakoutPosts({ posts: originalPosts, draftsByRemoteId, nowMs });

  return {
    accountId,
    originalsCount: breakoutSummary.originalsCount,
    medianImpressions: breakoutSummary.medianImpressions,
    breakouts: breakoutSummary.breakouts,
    followerSnapshots,
    followerDelta: computeFollowerDelta(followerSnapshots),
    batchReview: computeBatchReview({ posts: originalPosts, draftsByRemoteId }),
    tagSuggestions: collectTagSuggestions(drafts),
    ageGrowth: computeAgeGrowth({ observations: await readAgeObservations(accountId, originalPosts, nowMs), posts: originalPosts, nowMs }),
  };
}

export async function deleteDraft(id) {
  // PostgreSQL UUIDs are case-insensitive, including when open and delete use different casing.
  const key = id.toLowerCase();
  if (draftOpenLocks.has(key) || draftDeleteLocks.has(key)) {
    throw new ServerError('This X draft is already being opened or deleted', { status: 409 });
  }
  draftDeleteLocks.add(key);
  try {
    const result = await query('DELETE FROM x_drafts WHERE id=$1 RETURNING account_id', [id]);
    return result.rows[0]?.account_id ?? null;
  } finally {
    draftDeleteLocks.delete(key);
  }
}

export async function listPendingReviewActions({ limit = 50 } = {}) {
  const result = await query(
    `SELECT d.*, a.label AS account_label, a.username
     FROM x_drafts d JOIN x_accounts a ON a.id=d.account_id
     WHERE d.state='pending_review' ORDER BY d.created_at ASC LIMIT $1`,
    [limit],
  );
  return Promise.all(result.rows.map(async (row) => {
    const draft = await hydrateDraftRow(row);
    return { ...draft, kind: 'draft_post', payload: { body: row.body, attachments: draft.attachments } };
  }));
}

// An approval past MAX_DRAFT_AGE_MS can no longer open compose, so it may return to review; a fresh one stays locked.
export async function reviewDraft(id, state, reviewNote = '') {
  if (!DRAFT_STATES.has(state) || !['pending_review', 'approved', 'rejected'].includes(state)) throw new Error('Unsupported X draft review state');
  const expectedState = state === 'pending_review' ? 'draft' : 'pending_review';
  const result = await query(
    `UPDATE x_drafts SET state=$2,review_note=$3,approved_at=CASE WHEN $2='approved' THEN NOW() WHEN $2='pending_review' THEN NULL ELSE approved_at END,updated_at=NOW()
     WHERE id=$1 AND (state=$4 OR ($2='pending_review' AND state='approved' AND (approved_at IS NULL OR approved_at < NOW() - ($5 * interval '1 millisecond'))))
     RETURNING *`,
    [id, state, boundedText(reviewNote, 2_000), expectedState, MAX_DRAFT_AGE_MS],
  );
  return updatedDraftView(id, result.rows[0]);
}

async function openApprovedDraftUnlocked(id) {
  const result = await query(
    `SELECT d.*, a.label AS account_label, a.username, a.enabled
     FROM x_drafts d JOIN x_accounts a ON a.id=d.account_id WHERE d.id=$1`,
    [id],
  );
  const draft = result.rows[0];
  if (!draft) throw new ServerError('X draft not found', { status: 404 });
  if (draft.state !== 'approved') return null;
  if (!draft.approved_at || Date.now() - new Date(draft.approved_at).getTime() > MAX_DRAFT_AGE_MS) throw new ServerError('X draft approval is stale; review a fresh draft', { status: 409 });
  if (!draft.enabled) throw new ServerError('Selected X account is disabled', { status: 409 });
  const attachments = await hydrateDraftAttachments(draft.attachments);
  // X compose URLs accept only text; never inject local paths or URLs into the post body.
  const handoff = await openXHandoff({ kind: 'compose', value: draft.body });
  const resultPayload = {
    handoffOpened: true,
    url: handoff.url,
    ...(attachments.length ? { manualMediaAttachmentRequired: true, attachmentCount: attachments.length } : {}),
  };
  const updated = await query(
    `UPDATE x_drafts SET state='opened',result=$2,updated_at=NOW() WHERE id=$1 AND state='approved' RETURNING *`,
    [id, resultPayload],
  );
  const opened = updated.rows[0];
  return opened ? draftView({ ...opened, account_label: draft.account_label, username: draft.username }, attachments) : null;
}

export async function openApprovedDraft(id) {
  const key = id.toLowerCase();
  if (draftDeleteLocks.has(key)) throw new ServerError('This X draft is being deleted', { status: 409 });
  if (draftOpenLocks.has(key)) return draftOpenLocks.get(key);
  const run = openApprovedDraftUnlocked(id).finally(() => draftOpenLocks.delete(key));
  draftOpenLocks.set(key, run);
  return run;
}

