/**
 * Pure triage signals and the suggested checklist for the owner's saved X posts (likes and bookmarks).
 *
 * The signals come from X's public syndication JSON for one post (the same
 * payload the mood-board importer reads, or a FxTwitter/VxTwitter fallback
 * mapped into its fields by `xSavedPostFromFallback`) and are deterministic: whether the
 * post carries a video or photos, which outbound links it has, and which code
 * repositories those links name. The checklist is only a suggestion. The
 * triage agent, the Persistent Mind or the owner picks the actions, because a
 * post with a video can still be something the owner liked for its own sake.
 *
 * Post text is someone else's words: it feeds the keyword heuristic here and
 * is shown to the owner, but no field derived from it carries instructions.
 */

// Bump when the signal derivation changes, so checks can refresh stored previews.
export const X_SAVED_SIGNALS_VERSION = 1;

export const X_SAVED_SOURCES = Object.freeze(['like', 'bookmark']);
export const X_SAVED_STATES = Object.freeze(['baseline', 'new', 'triaging', 'done']);
export const X_SAVED_TRIAGE_MODES = Object.freeze(['agent', 'mind', 'manual']);
export const X_SAVED_REPLY_LIKE_MODES = Object.freeze(['source', 'skip-own', 'all']);
export const X_SAVED_ACTIONS = Object.freeze([
  'download-video',
  'study-video-style',
  'add-to-mood-board',
  'research-software',
  'just-liked',
]);
export const X_SAVED_INTERVALS = Object.freeze([15, 30, 60, 180, 720, 1440]);

// Operator-entered example observations, not live counters or a creator quality score.
export const X_REFERENCE_RELEVANCE = Object.freeze(['unassessed', 'relevant', 'adjacent', 'not-relevant']);
export const X_REFERENCE_AGE = Object.freeze(['under-24h', '24-72h', '3-7d', '7d-plus', 'unknown']);

export function creatorReferenceMetrics({ views, followers, publishedAt, observedAt }) {
  const ratio = Number.isSafeInteger(views) && views >= 0 && Number.isSafeInteger(followers) && followers > 0
    ? views / followers : null;
  const elapsed = publishedAt && observedAt ? Date.parse(observedAt) - Date.parse(publishedAt) : NaN;
  const ageHours = Number.isFinite(elapsed) && elapsed >= 0 ? elapsed / 3_600_000 : null;
  const ageBand = ageHours === null ? 'unknown' : ageHours < 24 ? 'under-24h' : ageHours < 72 ? '24-72h' : ageHours < 168 ? '3-7d' : '7d-plus';
  return { ratio, ageHours, ageBand };
}

export const X_SAVED_ACTION_LABELS = Object.freeze({
  'download-video': 'Download the video',
  'study-video-style': 'Study the style and test an original video',
  'add-to-mood-board': 'Add to a mood board',
  'research-software': 'Research the software for PortOS',
  'just-liked': 'Just liked, no action',
  'propose-image': 'Proposed image',
  'propose-video': 'Proposed video',
});

export const DEFAULT_X_SAVED_WATCH = Object.freeze({
  enabled: false,
  sources: ['like', 'bookmark'],
  intervalMinutes: 30,
  triage: 'mind',
  allowMindRenders: false,
  allowMindHostedRenders: false,
  ignoreReplyLikes: true,
  ignoreOwnReplyLikes: true,
});

const MAX_LINKS = 10;
const MAX_REPOS = 5;
const MAX_CONTEXT_EXCERPT = 400;
const YOUTUBE_NON_VIDEO_PLAYERS = new Set(['videoseries', 'live_stream']);
const YOUTUBE_PLAYER_URL = /^https:\/\/(?:www\.)?youtube(?:-nocookie)?\.com\/embed\/([A-Za-z0-9_-]{11})(?:[?#][^\s]*)?$/;
const STATUS_ID = /^\d{1,25}$/;
const HANDLE = /^[A-Za-z0-9_]{1,15}$/;
const REPO_HOSTS = Object.freeze({ 'github.com': 'github', 'gitlab.com': 'gitlab' });
// Hosts whose links almost always point at software, models or packages.
const SOFTWARE_HOSTS = Object.freeze([
  'github.com', 'gitlab.com', 'huggingface.co', 'npmjs.com', 'pypi.org', 'crates.io',
  'arxiv.org', 'replicate.com', 'ollama.com', 'civitai.com',
]);
const SOFTWARE_TEXT = /\b(open[- ]source|repo(?:sitory)?|github|npm i(?:nstall)?|pip install|brew install|cli\b|sdk\b|api\b|mcp\b|plugin|library|framework|released?|launch(?:ed|ing)?|model weights|comfyui|workflow)\b/i;
// A progressive release verb ("we're releasing", "is rolling out") followed, within
// one sentence, by a kind of model ("new video model", "image generation model").
// Requiring the model kind keeps "introducing my role model" or a fashion model
// out; every gap is bounded so prose is never scanned unboundedly.
const MODEL_KIND = String.raw`(?:ai|image|video|audio|speech|voice|music|language|vision|multimodal|diffusion|foundation|reasoning|coding|embedding|world|3d|open[- ]weights?|text-to-(?:image|video|speech|audio)|image-to-video)`;
const MODEL_RELEASE_TEXT = new RegExp(String.raw`\b(?:releasing|rolling out|introducing|shipping|open[- ]sourcing)\b[^.!?\n]{0,60}?\b${MODEL_KIND}(?:[- ](?:generation|editing))?\s+models?\b`, 'i');
const NOT_REPO_OWNERS = new Set(['features', 'topics', 'orgs', 'marketplace', 'sponsors', 'about', 'pricing', 'login', 'settings', 'explore', 'trending', 'collections', 'search']);
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;

const safeHttpsUrl = (raw) => {
  if (typeof raw !== 'string' || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  return url;
};

const bareHost = (url) => url.hostname.toLowerCase().replace(/^www\./, '');
const isSoftwareHost = (host) => SOFTWARE_HOSTS.some((candidate) => host === candidate || host.endsWith(`.${candidate}`));

/** `owner/name` for a github.com or gitlab.com repository link, else null. */
export function repoFromUrl(raw) {
  const url = safeHttpsUrl(raw);
  if (!url) return null;
  const forge = REPO_HOSTS[bareHost(url)];
  if (!forge) return null;
  const [owner, name] = url.pathname.split('/').filter(Boolean);
  if (!owner || !name || NOT_REPO_OWNERS.has(owner.toLowerCase())) return null;
  const repo = name.replace(/\.git$/i, '');
  if (!SEGMENT.test(owner) || !SEGMENT.test(repo)) return null;
  return { forge, slug: `${owner}/${repo}` };
}

const postLinks = (json) => {
  const urls = [
    ...(Array.isArray(json?.entities?.urls) ? json.entities.urls.map((entry) => entry?.expanded_url) : []),
    json?.card?.url,
    json?.card?.binding_values?.card_url?.string_value,
  ];
  const seen = new Set();
  const links = [];
  for (const raw of urls) {
    const url = safeHttpsUrl(raw);
    if (!url) continue;
    const host = bareHost(url);
    // A link back to X itself is a quote or a thread, not an outbound resource.
    if (host === 'x.com' || host === 'twitter.com' || host === 't.co') continue;
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    links.push({ url: url.href.slice(0, 500), host });
    if (links.length >= MAX_LINKS) break;
  }
  return links;
};

const numericStatusId = (raw) => (typeof raw === 'string' && STATUS_ID.test(raw) ? raw : null);
const validHandle = (raw) => (typeof raw === 'string' && HANDLE.test(raw) ? raw.toLowerCase() : null);

const cleanExcerpt = (raw) => {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/\0/g, '').trim();
  if (!cleaned) return '';
  return cleaned.length > MAX_CONTEXT_EXCERPT ? `${cleaned.slice(0, MAX_CONTEXT_EXCERPT - 1).trimEnd()}…` : cleaned;
};

const postRepos = (links) => [...new Map(links.map((link) => repoFromUrl(link.url)).filter(Boolean)
  .map((repo) => [`${repo.forge}:${repo.slug.toLowerCase()}`, repo])).values()].slice(0, MAX_REPOS);

const isSoftwarePost = (text, links, repos) => repos.length > 0
  || links.some((link) => isSoftwareHost(link.host))
  || SOFTWARE_TEXT.test(text)
  || MODEL_RELEASE_TEXT.test(text);

const mediaSignals = (post) => {
  const photos = Array.isArray(post?.photos) ? post.photos.length : 0;
  const mediaDetails = Array.isArray(post?.mediaDetails) ? post.mediaDetails : [];
  const hasVideo = Boolean(post?.video) || mediaDetails.some((media) => media?.type === 'video' || media?.type === 'animated_gif');
  const imageCount = photos || mediaDetails.filter((media) => media?.type === 'photo').length;
  return { hasVideo, imageCount };
};

const externalVideoFromCard = (post) => {
  const playerUrl = post?.card?.binding_values?.player_url?.string_value;
  if (typeof playerUrl !== 'string') return null;
  const videoId = YOUTUBE_PLAYER_URL.exec(playerUrl)?.[1];
  if (!videoId || YOUTUBE_NON_VIDEO_PLAYERS.has(videoId)) return null;
  // The downloader gets only the validated ID on a fixed watch URL. Player options never leave the card.
  return { provider: 'youtube', url: `https://www.youtube.com/watch?v=${videoId}` };
};

const deriveReplyParent = (json) => {
  const hasReplyField = json.in_reply_to_status_id_str !== undefined && json.in_reply_to_status_id_str !== null;
  const replyToId = numericStatusId(json.in_reply_to_status_id_str);
  const embedded = json.parent && typeof json.parent === 'object' ? json.parent : null;
  const embeddedId = numericStatusId(embedded?.id_str);
  // Require a valid numeric parent status id; when in_reply_to_status_id_str is
  // present but invalid, do not fall back to an unverified embedded object.
  const statusId = hasReplyField ? replyToId : embeddedId;
  if (!statusId || statusId === numericStatusId(json.id_str)) return null;

  const url = `https://x.com/i/status/${statusId}`;
  const embeddedMatches = Boolean(embedded && embeddedId === statusId);
  const authorHandle = (embeddedMatches ? validHandle(embedded.user?.screen_name) : null)
    || validHandle(json.in_reply_to_screen_name);

  if (!embeddedMatches) {
    return {
      statusId,
      url,
      ...(authorHandle ? { authorHandle } : {}),
    };
  }

  const { hasVideo, imageCount } = mediaSignals(embedded);
  const text = cleanExcerpt(embedded.text);
  return {
    statusId,
    url,
    ...(authorHandle ? { authorHandle } : {}),
    ...(text ? { text } : {}),
    hasVideo,
    imageCount,
  };
};

const deriveQuotedPost = (json) => {
  const embedded = json.quoted_tweet && typeof json.quoted_tweet === 'object' ? json.quoted_tweet : null;
  if (!embedded) return null;
  const statusId = numericStatusId(embedded.id_str);
  if (!statusId || statusId === numericStatusId(json.id_str)) return null;

  const url = `https://x.com/i/status/${statusId}`;
  const authorHandle = validHandle(embedded.user?.screen_name);
  const { hasVideo, imageCount } = mediaSignals(embedded);
  const rawText = typeof embedded.text === 'string' ? embedded.text : '';
  const text = cleanExcerpt(rawText);
  const externalVideo = externalVideoFromCard(embedded);
  const links = postLinks(embedded);
  const repos = postRepos(links);
  const software = isSoftwarePost(rawText, links, repos);

  return {
    statusId,
    url,
    ...(authorHandle ? { authorHandle } : {}),
    ...(text ? { text } : {}),
    hasVideo,
    imageCount,
    ...(externalVideo ? { externalVideo } : {}),
    links,
    repos,
    software,
  };
};

/**
 * Read one post's syndication JSON into bounded signals. A missing or
 * unreadable payload returns `readable: false` so the caller can show that
 * the post could not be inspected rather than treating it as text-only.
 */
export function deriveXSavedSignals(json) {
  if (!json || typeof json !== 'object') return { v: X_SAVED_SIGNALS_VERSION, readable: false };
  const { hasVideo, imageCount } = mediaSignals(json);
  const externalVideo = externalVideoFromCard(json);
  const links = postLinks(json);
  const repos = postRepos(links);
  const text = typeof json.text === 'string' ? json.text : '';
  const software = isSoftwarePost(text, links, repos);
  const replyParent = deriveReplyParent(json);
  const quotedPost = deriveQuotedPost(json);
  return {
    v: X_SAVED_SIGNALS_VERSION,
    readable: true,
    // The syndication text is only an excerpt when X identifies a long-form note.
    partialText: typeof json.note_tweet?.id === 'string' && Boolean(json.note_tweet.id.trim()),
    hasVideo,
    imageCount,
    ...(externalVideo ? { externalVideo } : {}),
    links,
    repos,
    software,
    quotesPost: Boolean(json.quoted_tweet),
    ...(replyParent ? { replyParent } : {}),
    ...(quotedPost ? { quotedPost } : {}),
  };
}

const softwareSuggestionReason = (signals) => {
  const ownRepos = Array.isArray(signals.repos) ? signals.repos : [];
  const quoted = signals.quotedPost && typeof signals.quotedPost === 'object' ? signals.quotedPost : null;
  const quotedRepos = Array.isArray(quoted?.repos) ? quoted.repos : [];
  const ownSoftware = Boolean(signals.software);
  const quotedSoftware = Boolean(quoted?.software);

  if (ownSoftware && quotedSoftware) {
    if (ownRepos.length && quotedRepos.length) {
      const ownSlugs = new Set(ownRepos.map((repo) => repo.slug.toLowerCase()));
      const extraQuoted = quotedRepos.filter((repo) => !ownSlugs.has(repo.slug.toLowerCase()));
      if (extraQuoted.length) {
        return `The post links ${ownRepos.map((repo) => repo.slug).join(', ')}; the quoted post links ${extraQuoted.map((repo) => repo.slug).join(', ')}.`;
      }
      return `The post links ${ownRepos.map((repo) => repo.slug).join(', ')}.`;
    }
    if (ownRepos.length) return `The post links ${ownRepos.map((repo) => repo.slug).join(', ')}.`;
    if (quotedRepos.length) {
      return `The post looks like it is about software or models; the quoted post links ${quotedRepos.map((repo) => repo.slug).join(', ')}.`;
    }
    return 'The post looks like it is about software or models.';
  }
  if (ownSoftware) {
    return ownRepos.length
      ? `The post links ${ownRepos.map((repo) => repo.slug).join(', ')}.`
      : 'The post looks like it is about software or models.';
  }
  return quotedRepos.length
    ? `The quoted post links ${quotedRepos.map((repo) => repo.slug).join(', ')}.`
    : 'The quoted post looks like it is about software or models.';
};

const MEDIA_TYPES = Object.freeze({ photo: 'photo', image: 'photo', video: 'video', gif: 'animated_gif' });
const MAX_FALLBACK_MEDIA = 20;
// VxTwitter carries no link entities, so its outbound links are read from the text. Trailing
// sentence punctuation is not part of the URL.
const TEXT_URL = /https?:\/\/[^\s<>"']+/g;
const textUrls = (text) => (typeof text === 'string' ? text.match(TEXT_URL) || [] : [])
  .slice(0, MAX_LINKS * 2).map((url) => ({ expanded_url: url.replace(/[.,;:!?)\]]+$/, '') }));

const mediaDetailsOf = (entries) => (Array.isArray(entries) ? entries : [])
  .map((entry) => MEDIA_TYPES[entry?.type]).filter(Boolean).slice(0, MAX_FALLBACK_MEDIA)
  .map((type) => ({ type }));

// The syndication-shaped fields `deriveXSavedSignals` and the preview columns read. Fields the
// fallback API cannot supply stay absent, never guessed.
const fallbackPost = ({ id, text, handle, createdAt, media, links, playerUrl, replyToId, replyToHandle, quote }) => ({
  id_str: id,
  ...(typeof text === 'string' ? { text } : {}),
  ...(typeof handle === 'string' ? { user: { screen_name: handle } } : {}),
  ...(typeof createdAt === 'string' ? { created_at: createdAt } : {}),
  mediaDetails: media,
  entities: { urls: links },
  ...(typeof playerUrl === 'string' ? { card: { binding_values: { player_url: { string_value: playerUrl } } } } : {}),
  ...(replyToId !== undefined && replyToId !== null ? { in_reply_to_status_id_str: replyToId } : {}),
  ...(typeof replyToHandle === 'string' ? { in_reply_to_screen_name: replyToHandle } : {}),
  ...(quote ? { quoted_tweet: quote } : {}),
});

const fromFxTwitter = (tweet, nested = false) => {
  if (!tweet || typeof tweet !== 'object' || Array.isArray(tweet)) return null;
  const id = numericStatusId(tweet.id);
  if (!id) return null;
  const media = tweet.media && typeof tweet.media === 'object' ? tweet.media : {};
  const entries = Array.isArray(media.all) ? media.all
    : [...(Array.isArray(media.photos) ? media.photos : []), ...(Array.isArray(media.videos) ? media.videos : [])];
  const facets = Array.isArray(tweet.raw_text?.facets) ? tweet.raw_text.facets : [];
  return fallbackPost({
    id,
    text: tweet.text,
    handle: tweet.author?.screen_name,
    createdAt: tweet.created_at,
    media: mediaDetailsOf(entries),
    links: facets.filter((facet) => facet?.type === 'url').slice(0, MAX_LINKS * 2)
      .map((facet) => ({ expanded_url: facet.replacement })),
    playerUrl: media.external?.url,
    replyToId: tweet.replying_to_status,
    replyToHandle: tweet.replying_to,
    quote: nested ? null : fromFxTwitter(tweet.quote, true),
  });
};

const fromVxTwitter = (post, nested = false) => {
  if (!post || typeof post !== 'object' || Array.isArray(post)) return null;
  const id = numericStatusId(post.tweetID);
  if (!id) return null;
  return fallbackPost({
    id,
    text: post.text,
    handle: post.user_screen_name,
    createdAt: post.date,
    media: mediaDetailsOf(post.media_extended),
    links: textUrls(post.text),
    replyToId: post.replyingToID,
    replyToHandle: post.replyingTo,
    quote: nested ? null : fromVxTwitter(post.qrt, true),
  });
};

/**
 * Map a validated FxTwitter (`{ tweet }`) or VxTwitter payload into the syndication fields
 * `deriveXSavedSignals` reads, or null when it names no valid post. Every field is still
 * validated downstream (handles, status ids, link schemes), so this only renames.
 */
export function xSavedPostFromFallback(json, source) {
  if (source === 'fxtwitter') return fromFxTwitter(json?.tweet);
  if (source === 'vxtwitter') return fromVxTwitter(json);
  return null;
}

/**
 * Where a saved post's video can be fetched from: the post itself (`post`), its
 * YouTube card (`external`), the post it replies to (`parent`), or null when none
 * is reachable. An unreadable preview proves nothing, so the post itself is tried.
 * A quoted post's video is context only.
 */
export function xSavedVideoSource(signals) {
  if (!signals?.readable || signals.hasVideo) return 'post';
  if (signals.externalVideo?.provider === 'youtube') return 'external';
  return signals.replyParent?.hasVideo === true && numericStatusId(signals.replyParent.statusId) ? 'parent' : null;
}

/** Whether a style study has something to work from: a reachable video, or a download already recorded on the post. */
export const canStudyXSavedVideo = (signals, actions) => Boolean(xSavedVideoSource(signals))
  || (actions || []).some((entry) => entry?.action === 'download-video' && ['pending', 'done'].includes(entry.status));

/** The ordered checklist a reviewer starts from, each with the observed reason. */
export function suggestXSavedActions(signals) {
  if (!signals?.readable) return [];
  const suggestions = [];
  if (signals.hasVideo) {
    suggestions.push({ action: 'download-video', reason: 'The post has a video.' });
    suggestions.push({ action: 'study-video-style', reason: 'A video can be studied for its look and music.' });
  } else if (signals.externalVideo?.provider === 'youtube') {
    suggestions.push({ action: 'download-video', reason: 'The post has a YouTube video card.' });
    suggestions.push({ action: 'study-video-style', reason: 'The YouTube video can be studied for its look and music.' });
  }
  if (signals.imageCount > 0) {
    suggestions.push({ action: 'add-to-mood-board', reason: `The post has ${signals.imageCount} image${signals.imageCount === 1 ? '' : 's'}.` });
  }
  if (signals.software || signals.quotedPost?.software) {
    suggestions.push({
      action: 'research-software',
      reason: softwareSuggestionReason(signals),
    });
  }
  if (!suggestions.length && !signals.partialText) {
    const reason = signals.quotedPost?.externalVideo?.provider === 'youtube'
      ? 'The YouTube video card belongs to the quoted post.'
      : 'No media or software link was found.';
    suggestions.push({ action: 'just-liked', reason });
  }
  return suggestions;
}

/** Decode the reply-like filter booleans into `'source' | 'skip-own' | 'all'`. */
export function replyLikesMode(watch) {
  const value = watch && typeof watch === 'object' ? watch : {};
  const ignoreOwn = value.ignoreOwnReplyLikes !== false;
  const ignoreAny = typeof value.ignoreReplyLikes === 'boolean' ? value.ignoreReplyLikes : ignoreOwn;
  if (ignoreAny) return 'source';
  return ignoreOwn ? 'skip-own' : 'all';
}

/** Merge a stored watch configuration over the defaults, dropping invalid fields. */
export function normalizeXSavedWatch(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  const sources = Array.isArray(value.sources)
    ? X_SAVED_SOURCES.filter((source) => value.sources.includes(source))
    : DEFAULT_X_SAVED_WATCH.sources;
  const hasReplyMode = X_SAVED_REPLY_LIKE_MODES.includes(value.replyLikes);
  const ignoreReplyLikes = hasReplyMode
    ? value.replyLikes === 'source'
    : typeof value.ignoreReplyLikes === 'boolean' ? value.ignoreReplyLikes : value.ignoreOwnReplyLikes !== false;
  const ignoreOwnReplyLikes = hasReplyMode
    ? value.replyLikes !== 'all'
    : value.ignoreOwnReplyLikes !== false;
  return {
    enabled: value.enabled === true,
    sources: sources.length ? sources : DEFAULT_X_SAVED_WATCH.sources,
    intervalMinutes: X_SAVED_INTERVALS.includes(value.intervalMinutes) ? value.intervalMinutes : DEFAULT_X_SAVED_WATCH.intervalMinutes,
    triage: X_SAVED_TRIAGE_MODES.includes(value.triage) ? value.triage : DEFAULT_X_SAVED_WATCH.triage,
    allowMindRenders: value.allowMindRenders === true,
    allowMindHostedRenders: value.allowMindHostedRenders === true,
    ignoreReplyLikes,
    ignoreOwnReplyLikes,
  };
}

/** Whether an enabled watch is due, given the last successful or failed check. */
export function isXSavedWatchDue(watch, checkedAt, now = Date.now()) {
  if (!watch.enabled) return false;
  const last = checkedAt ? new Date(checkedAt).getTime() : NaN;
  return !Number.isFinite(last) || now - last >= watch.intervalMinutes * 60_000;
}

// A style study is queued as `pending` and settles from its CoS task; `blocked`
// can still recover when the task is retried. `done` and `failed` are final, so
// replaying a settled task's change never rewrites an earlier attempt.
const X_SAVED_OPEN_STUDY_STATUSES = Object.freeze(['pending', 'blocked']);
export const isOpenXSavedStudy = (entry) => entry?.action === 'study-video-style' && X_SAVED_OPEN_STUDY_STATUSES.includes(entry.status);

export const isOpenXSavedTaskAction = (entry) => isOpenXSavedStudy(entry)
  || (entry?.action === 'research-software' && entry.status === 'pending');

const MAX_TASK_ERROR = 300;
const investigationTaskReason = (task, fallback) => {
  const reason = [task.metadata?.blockedReason, task.metadata?.blocker, task.metadata?.failureReason, task.error]
    .find((value) => typeof value === 'string' && value.trim());
  return reason ? reason.trim().slice(0, MAX_TASK_ERROR) : fallback;
};

/**
 * Settle an investigation from its CoS task record, or null if the task vanished.
 * A completed style study also needs its reported prompt and an existing render.
 * Return the same entry for final entries, unknown statuses and unchanged outcomes.
 */
export function settleXSavedTaskEntry(entry, task, { renderExists = false, now = new Date().toISOString() } = {}) {
  if (!isOpenXSavedTaskAction(entry)) return entry;
  const study = entry.action === 'study-video-style';
  const name = study ? 'study' : 'research';
  const retry = study ? 'Run the style study again to retry.' : 'Run Research software again to retry.';
  let next;
  if (!task) next = { status: 'failed', error: `The ${name} task no longer exists.` };
  else if (task.status === 'pending' || task.status === 'in_progress') next = { status: 'pending' };
  else if (task.status === 'canceled' || (task.status === 'blocked' && task.metadata?.blockedCategory === 'user-terminated')) {
    next = { status: 'failed', error: `The ${name} task was canceled. ${retry}` };
  } else if (task.status === 'blocked') {
    // A blocked style study can still finish by resuming its existing task.
    next = { status: study ? 'blocked' : 'failed', error: investigationTaskReason(task, `The ${name} task is blocked.`) };
  } else if (task.status === 'failed') {
    next = { status: 'failed', error: investigationTaskReason(task, `The ${name} task failed.`) };
  } else if (task.status === 'completed') {
    if (!study || (entry.study && renderExists)) next = { status: 'done' };
    else next = { status: 'failed', error: entry.study ? 'The reported render is no longer in Video Gen history.' : 'The study finished without reporting its reusable prompt and render.' };
  } else return entry;
  if (next.status === entry.status && (next.error || '') === (entry.error || '')) return entry;
  const { error: _previousError, ...rest } = entry;
  return { ...rest, ...next, ...(X_SAVED_OPEN_STUDY_STATUSES.includes(next.status) ? {} : { settledAt: now }) };
}
