/**
 * Pure triage signals and the suggested checklist for the owner's saved X posts (likes and bookmarks).
 *
 * The signals come from X's public syndication JSON for one post (the same
 * payload the mood-board importer reads) and are deterministic: whether the
 * post carries a video or photos, which outbound links it has, and which code
 * repositories those links name. The checklist is only a suggestion. The
 * triage agent, the Persistent Mind or the owner picks the actions, because a
 * post with a video can still be something the owner liked for its own sake.
 *
 * Post text is someone else's words: it feeds the keyword heuristic here and
 * is shown to the owner, but no field derived from it carries instructions.
 */

export const X_SAVED_SOURCES = Object.freeze(['like', 'bookmark']);
export const X_SAVED_STATES = Object.freeze(['baseline', 'new', 'triaging', 'done']);
export const X_SAVED_TRIAGE_MODES = Object.freeze(['agent', 'mind', 'manual']);
export const X_SAVED_ACTIONS = Object.freeze([
  'download-video',
  'study-video-style',
  'add-to-mood-board',
  'research-software',
  'just-liked',
]);
export const X_SAVED_INTERVALS = Object.freeze([15, 30, 60, 180, 720, 1440]);

export const X_SAVED_ACTION_LABELS = Object.freeze({
  'download-video': 'Download the video',
  'study-video-style': 'Study the style and test an original video',
  'add-to-mood-board': 'Add to a mood board',
  'research-software': 'Research the software for PortOS',
  'just-liked': 'Just liked, no action',
});

export const DEFAULT_X_SAVED_WATCH = Object.freeze({
  enabled: false,
  sources: ['like', 'bookmark'],
  intervalMinutes: 30,
  triage: 'agent',
});

const MAX_LINKS = 10;
const MAX_REPOS = 5;
const REPO_HOSTS = Object.freeze({ 'github.com': 'github', 'gitlab.com': 'gitlab' });
// Hosts whose links almost always point at software, models or packages.
const SOFTWARE_HOSTS = Object.freeze([
  'github.com', 'gitlab.com', 'huggingface.co', 'npmjs.com', 'pypi.org', 'crates.io',
  'arxiv.org', 'replicate.com', 'ollama.com', 'civitai.com',
]);
const SOFTWARE_TEXT = /\b(open[- ]source|repo(?:sitory)?|github|npm i(?:nstall)?|pip install|brew install|cli\b|sdk\b|api\b|mcp\b|plugin|library|framework|released?|launch(?:ed|ing)?|model weights|comfyui|workflow)\b/i;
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

/**
 * Read one post's syndication JSON into bounded signals. A missing or
 * unreadable payload returns `{ readable: false }` so the caller can show that
 * the post could not be inspected rather than treating it as text-only.
 */
export function deriveXSavedSignals(json) {
  if (!json || typeof json !== 'object') return { readable: false };
  const photos = Array.isArray(json.photos) ? json.photos.length : 0;
  const mediaDetails = Array.isArray(json.mediaDetails) ? json.mediaDetails : [];
  const hasVideo = Boolean(json.video) || mediaDetails.some((media) => media?.type === 'video' || media?.type === 'animated_gif');
  const imageCount = photos || mediaDetails.filter((media) => media?.type === 'photo').length;
  const links = postLinks(json);
  const repos = [...new Map(links.map((link) => repoFromUrl(link.url)).filter(Boolean)
    .map((repo) => [`${repo.forge}:${repo.slug.toLowerCase()}`, repo])).values()].slice(0, MAX_REPOS);
  const text = typeof json.text === 'string' ? json.text : '';
  const software = repos.length > 0 || links.some((link) => isSoftwareHost(link.host)) || SOFTWARE_TEXT.test(text);
  return {
    readable: true,
    hasVideo,
    imageCount,
    links,
    repos,
    software,
    quotesPost: Boolean(json.quoted_tweet),
  };
}

/** The ordered checklist a reviewer starts from, each with the observed reason. */
export function suggestXSavedActions(signals) {
  if (!signals?.readable) return [];
  const suggestions = [];
  if (signals.hasVideo) {
    suggestions.push({ action: 'download-video', reason: 'The post has a video.' });
    suggestions.push({ action: 'study-video-style', reason: 'A video can be studied for its look and music.' });
  }
  if (signals.imageCount > 0) {
    suggestions.push({ action: 'add-to-mood-board', reason: `The post has ${signals.imageCount} image${signals.imageCount === 1 ? '' : 's'}.` });
  }
  if (signals.software) {
    suggestions.push({
      action: 'research-software',
      reason: signals.repos.length
        ? `The post links ${signals.repos.map((repo) => repo.slug).join(', ')}.`
        : 'The post looks like it is about software or models.',
    });
  }
  if (!suggestions.length) suggestions.push({ action: 'just-liked', reason: 'No media or software link was found.' });
  return suggestions;
}

/** Merge a stored watch configuration over the defaults, dropping invalid fields. */
export function normalizeXSavedWatch(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  const sources = Array.isArray(value.sources)
    ? X_SAVED_SOURCES.filter((source) => value.sources.includes(source))
    : DEFAULT_X_SAVED_WATCH.sources;
  return {
    enabled: value.enabled === true,
    sources: sources.length ? sources : DEFAULT_X_SAVED_WATCH.sources,
    intervalMinutes: X_SAVED_INTERVALS.includes(value.intervalMinutes) ? value.intervalMinutes : DEFAULT_X_SAVED_WATCH.intervalMinutes,
    triage: X_SAVED_TRIAGE_MODES.includes(value.triage) ? value.triage : DEFAULT_X_SAVED_WATCH.triage,
  };
}

/** Whether an enabled watch is due, given the last successful or failed check. */
export function isXSavedWatchDue(watch, checkedAt, now = Date.now()) {
  if (!watch.enabled) return false;
  const last = checkedAt ? new Date(checkedAt).getTime() : NaN;
  return !Number.isFinite(last) || now - last >= watch.intervalMinutes * 60_000;
}
