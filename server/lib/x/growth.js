/** Pure growth feedback-loop helpers for X: draft-to-post matching, breakout detection, follower deltas, and 30-post batch reviews. */

export const BREAKOUT_MULTIPLIER = 5;
export const BREAKOUT_WINDOW_MS = 48 * 60 * 60 * 1000;
export const BREAKOUT_MIN_ORIGINALS = 3;
export const OUTLIER_MULTIPLIER = 2;
export const BATCH_REVIEW_SIZE = 30;
const CLOCK_SKEW_GRACE_MS = 5 * 60 * 1000;

export function computeMedian(values) {
  const nums = values.filter((value) => Number.isFinite(value) && value >= 0).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

const normalizeWhitespace = (text) => String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
const stripUrls = (text) => normalizeWhitespace(String(text || '').replace(/https?:\/\/\S+/gi, ' '));
const tokenize = (text) => stripUrls(text).split(/[^a-z0-9_]+/i).filter(Boolean);

function scoreDraftPostMatch(draftBody, postBody) {
  const rawDraft = normalizeWhitespace(draftBody);
  const rawPost = normalizeWhitespace(postBody);
  if (!rawDraft || !rawPost) return 0;
  if (rawDraft === rawPost && rawDraft.length >= 8) return 1;

  const cleanDraft = stripUrls(draftBody);
  const cleanPost = stripUrls(postBody);
  if (!cleanDraft || !cleanPost) return 0;
  if (cleanDraft === cleanPost && cleanDraft.length >= 8) return 0.98;

  if (cleanDraft.length >= 24 && cleanPost.length >= 24) {
    const prefixLen = Math.min(40, cleanDraft.length, cleanPost.length);
    if (cleanDraft.slice(0, prefixLen) === cleanPost.slice(0, prefixLen)) return 0.9;
  }

  const draftTokens = tokenize(draftBody);
  const postTokens = tokenize(postBody);
  if (draftTokens.length >= 5 && postTokens.length >= 5) {
    const draftSet = new Set(draftTokens);
    const postSet = new Set(postTokens);
    let intersection = 0;
    for (const token of draftSet) {
      if (postSet.has(token)) intersection += 1;
    }
    const union = draftSet.size + postSet.size - intersection;
    const jaccard = union > 0 ? intersection / union : 0;
    if (jaccard >= 0.75) return jaccard;
  }

  return 0;
}

const parseTimestamp = (value) => {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

// Matches unlinked opened drafts to newly synced original posts, one-to-one.
export function matchDraftsToPosts({ drafts = [], posts = [], alreadyLinkedRemoteIds = new Set() }) {
  const linked = new Set(alreadyLinkedRemoteIds);
  const candidates = posts.filter((post) => post && post.kind !== 'reply' && post.remoteId && !linked.has(post.remoteId));
  if (!drafts.length || !candidates.length) return [];

  const scored = [];
  for (const draft of drafts) {
    const draftCreatedMs = parseTimestamp(draft.createdAt);
    const draftRefMs = parseTimestamp(draft.updatedAt) ?? draftCreatedMs;
    for (const post of candidates) {
      const postMs = parseTimestamp(post.remoteCreatedAt);
      if (postMs !== null && draftCreatedMs !== null && postMs < draftCreatedMs - CLOCK_SKEW_GRACE_MS) {
        continue;
      }
      const score = scoreDraftPostMatch(draft.body, post.body);
      if (score <= 0) continue;
      const timeGap = postMs !== null && draftRefMs !== null ? Math.abs(postMs - draftRefMs) : Number.MAX_SAFE_INTEGER;
      scored.push({ draftId: draft.id, remoteId: post.remoteId, score, timeGap });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.timeGap - b.timeGap);
  const matchedDrafts = new Set();
  const matches = [];
  for (const item of scored) {
    if (matchedDrafts.has(item.draftId) || linked.has(item.remoteId)) continue;
    matchedDrafts.add(item.draftId);
    linked.add(item.remoteId);
    matches.push({ draftId: item.draftId, remoteId: item.remoteId });
  }
  return matches;
}

const draftMeta = (draft) => (draft ? {
  id: draft.id,
  pillar: draft.pillar ?? null,
  format: draft.format ?? null,
  hookType: draft.hookType ?? null,
} : null);

const roundTenths = (value) => Math.round(value * 10) / 10;

export function detectBreakoutPosts({ posts = [], draftsByRemoteId = new Map(), nowMs = Date.now() }) {
  const originals = posts.filter((post) => post && post.kind !== 'reply');
  const impressionsList = originals
    .map((post) => post.impressions)
    .filter((value) => Number.isInteger(value) && value >= 0);
  const medianImpressions = computeMedian(impressionsList);

  if (impressionsList.length < BREAKOUT_MIN_ORIGINALS || medianImpressions === null || medianImpressions <= 0) {
    return { originalsCount: originals.length, medianImpressions, breakouts: [] };
  }

  const threshold = medianImpressions * BREAKOUT_MULTIPLIER;
  const breakouts = [];
  for (const post of originals) {
    if (!Number.isInteger(post.impressions) || post.impressions < threshold) continue;
    const createdMs = parseTimestamp(post.remoteCreatedAt);
    if (createdMs === null) continue;
    const ageMs = nowMs - createdMs;
    if (ageMs < -CLOCK_SKEW_GRACE_MS || ageMs > BREAKOUT_WINDOW_MS) continue;
    breakouts.push({
      postId: post.id,
      remoteId: post.remoteId,
      body: post.body,
      sourceUrl: post.sourceUrl,
      remoteCreatedAt: post.remoteCreatedAt,
      impressions: post.impressions,
      engagements: post.engagements,
      likes: post.likes,
      reposts: post.reposts,
      replies: post.replies,
      bookmarks: post.bookmarks,
      multiplier: roundTenths(post.impressions / medianImpressions),
      ageHours: Math.max(0, roundTenths(ageMs / 3_600_000)),
      draft: draftMeta(draftsByRemoteId.get(post.remoteId)),
    });
  }

  breakouts.sort((a, b) => b.impressions - a.impressions);
  return { originalsCount: originals.length, medianImpressions, breakouts };
}

function summarizeByTag(batchPosts, draftsByRemoteId, field) {
  const buckets = new Map();
  for (const post of batchPosts) {
    const draft = draftsByRemoteId.get(post.remoteId);
    const tag = draft?.[field];
    if (!tag) continue;
    let bucket = buckets.get(tag);
    if (!bucket) {
      bucket = { tag, count: 0, impressions: [] };
      buckets.set(tag, bucket);
    }
    bucket.count += 1;
    if (Number.isInteger(post.impressions) && post.impressions >= 0) {
      bucket.impressions.push(post.impressions);
    }
  }

  return [...buckets.values()]
    .map((bucket) => {
      const median = computeMedian(bucket.impressions);
      const sum = bucket.impressions.reduce((acc, value) => acc + value, 0);
      const avg = bucket.impressions.length > 0 ? Math.round(sum / bucket.impressions.length) : null;
      const max = bucket.impressions.length > 0 ? Math.max(...bucket.impressions) : null;
      return {
        tag: bucket.tag,
        count: bucket.count,
        medianImpressions: median,
        avgImpressions: avg,
        maxImpressions: max,
      };
    })
    .sort((a, b) => (b.medianImpressions ?? -1) - (a.medianImpressions ?? -1) || b.count - a.count || a.tag.localeCompare(b.tag));
}

export function computeBatchReview({ posts = [], draftsByRemoteId = new Map(), batchSize = BATCH_REVIEW_SIZE }) {
  const originals = posts
    .filter((post) => post && post.kind !== 'reply')
    .sort((a, b) => {
      const aTime = parseTimestamp(a.remoteCreatedAt) ?? parseTimestamp(a.createdAt) ?? 0;
      const bTime = parseTimestamp(b.remoteCreatedAt) ?? parseTimestamp(b.createdAt) ?? 0;
      return aTime - bTime || String(a.remoteId || '').localeCompare(String(b.remoteId || ''));
    });

  const totalOriginals = originals.length;
  const completedBatches = Math.floor(totalOriginals / batchSize);
  const batches = [];

  for (let index = 0; index < completedBatches; index += 1) {
    const slice = originals.slice(index * batchSize, (index + 1) * batchSize);
    const impressionsList = slice
      .map((post) => post.impressions)
      .filter((value) => Number.isInteger(value) && value >= 0);
    const medianImpressions = computeMedian(impressionsList);

    const outliers = medianImpressions !== null && medianImpressions > 0
      ? slice
        .filter((post) => Number.isInteger(post.impressions) && post.impressions >= medianImpressions * OUTLIER_MULTIPLIER)
        .sort((a, b) => b.impressions - a.impressions)
        .slice(0, 5)
        .map((post) => ({
          postId: post.id,
          remoteId: post.remoteId,
          body: post.body,
          sourceUrl: post.sourceUrl,
          remoteCreatedAt: post.remoteCreatedAt,
          impressions: post.impressions,
          multiplier: roundTenths(post.impressions / medianImpressions),
          isBreakout: post.impressions >= medianImpressions * BREAKOUT_MULTIPLIER,
          draft: draftMeta(draftsByRemoteId.get(post.remoteId)),
        }))
      : [];

    let taggedCount = 0;
    for (const post of slice) {
      const draft = draftsByRemoteId.get(post.remoteId);
      if (draft && (draft.pillar || draft.format || draft.hookType)) taggedCount += 1;
    }

    batches.push({
      batchNumber: index + 1,
      postCount: slice.length,
      impressionsCount: impressionsList.length,
      from: slice[0]?.remoteCreatedAt ?? slice[0]?.createdAt ?? null,
      to: slice[slice.length - 1]?.remoteCreatedAt ?? slice[slice.length - 1]?.createdAt ?? null,
      medianImpressions,
      outliers,
      taggedCount,
      byPillar: summarizeByTag(slice, draftsByRemoteId, 'pillar'),
      byFormat: summarizeByTag(slice, draftsByRemoteId, 'format'),
      byHookType: summarizeByTag(slice, draftsByRemoteId, 'hookType'),
    });
  }

  batches.reverse();
  return {
    batchSize,
    totalOriginals,
    completedBatches,
    nextBatchProgress: { count: totalOriginals % batchSize, target: batchSize },
    batches,
  };
}

const intDelta = (latest, baseline) => (Number.isInteger(latest) && Number.isInteger(baseline) ? latest - baseline : null);

export function computeFollowerDelta(snapshots = []) {
  if (snapshots.length < 2) return null;
  const latest = snapshots[0];
  const oldest = snapshots[snapshots.length - 1];
  const previous = snapshots[1];
  return {
    followers: intDelta(latest.followers, oldest.followers),
    following: intDelta(latest.following, oldest.following),
    postCount: intDelta(latest.postCount, oldest.postCount),
    sinceDate: oldest.date,
    previousFollowersDelta: intDelta(latest.followers, previous.followers),
  };
}

export function collectTagSuggestions(drafts = []) {
  const pillars = new Set();
  const formats = new Set();
  const hookTypes = new Set();
  for (const draft of drafts) {
    if (draft?.pillar) pillars.add(draft.pillar);
    if (draft?.format) formats.add(draft.format);
    if (draft?.hookType) hookTypes.add(draft.hookType);
  }
  return {
    pillars: [...pillars].sort((a, b) => a.localeCompare(b)),
    formats: [...formats].sort((a, b) => a.localeCompare(b)),
    hookTypes: [...hookTypes].sort((a, b) => a.localeCompare(b)),
  };
}
