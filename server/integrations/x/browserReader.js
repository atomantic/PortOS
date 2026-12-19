// Read-only X transport over the managed browser. The browser expression is a
// closed DOM projection: it does not accept selectors, scripts, or URLs from a
// caller, and its result is normalized again before it reaches the database.
import { isPrivateAddress } from '../../lib/safeUrlFetch.js';
import { navigateToUrlPinned } from '../../services/browserService.js';
import { fixedXUrl, verifyFinalXPath } from '../../services/xBrowser.js';

const SETTLE_MS = 1_500;
const MAX_POSTS = 100;
const MAX_SAVED_POSTS = 40;
export const X_SAVED_FRONTIER_SIZE = 3;
const SAVED_VIEWPORT_LIMIT = 6;
const SAVED_READ_TIMEOUT_MS = 30_000;
const MAX_BODY_LENGTH = 40_000;
const MAX_BIO_LENGTH = 2_000;
const MAX_INTEGER = 2_147_483_647;
const X_STATUS_URL = /^https:\/\/x\.com\/(?:(?:[A-Za-z0-9_]{1,15}|i)\/)?status\/\d+$/;

const POST_HELPERS = String.raw`
  const parseCount = (value) => {
    const match = String(value || '').replace(/,/g, '').match(/(\d+(?:\.\d+)?)(?:\s*([KMB]))?/i);
    if (!match) return null;
    const multiplier = { K: 1_000, M: 1_000_000, B: 1_000_000_000 }[String(match[2] || '').toUpperCase()] || 1;
    return Math.round(Number(match[1]) * multiplier);
  };
  const labelledCount = (article, pattern) => {
    const node = [...article.querySelectorAll('button, a')].find((candidate) => pattern.test(candidate.getAttribute('aria-label') || ''));
    return parseCount(node?.getAttribute('aria-label') || '0') || 0;
  };
  const parseViewsLabel = (label) => {
    const match = String(label || '').match(/(\d[\d,.]*(?:\s*[KMB])?)\s+views?\b/i);
    return match ? parseCount(match[1]) : null;
  };
  const readImpressions = (article) => {
    const analyticsLink = [...article.querySelectorAll('a[href]')].find((node) => /\/analytics(?:[?#]|$)/.test(node.getAttribute('href') || ''));
    if (analyticsLink) {
      const label = analyticsLink.getAttribute('aria-label') || '';
      const fromLabel = parseViewsLabel(label) ?? parseCount(label);
      if (fromLabel !== null) return fromLabel;
      const fromText = parseCount(analyticsLink.textContent);
      if (fromText !== null) return fromText;
    }
    for (const node of article.querySelectorAll('button, a')) {
      const label = node.getAttribute('aria-label') || '';
      if (!/\bviews?\b/i.test(label)) continue;
      const count = parseViewsLabel(label) ?? parseCount(node.textContent);
      if (count !== null) return count;
    }
    for (const group of article.querySelectorAll('[role="group"][aria-label]')) {
      const count = parseViewsLabel(group.getAttribute('aria-label'));
      if (count !== null) return count;
    }
    return null;
  };
  const postRows = () => [...document.querySelectorAll('article')].map((article) => {
    const statusLink = [...article.querySelectorAll('a[href]')].find((node) => /\/status\/\d+/.test(node.getAttribute('href') || ''));
    const handleLink = [...article.querySelectorAll('a[href]')].find((node) => /^@[A-Za-z0-9_]{1,15}$/.test((node.textContent || '').trim()));
    const time = article.querySelector('time');
    const textNodes = [...article.querySelectorAll('[data-testid="tweetText"]')].map((node) => node.innerText || '').filter(Boolean);
    const body = (textNodes.length ? textNodes.join('\n') : article.innerText || '').slice(0, ${MAX_BODY_LENGTH});
    return {
      remoteId: statusLink?.getAttribute('href')?.match(/\/status\/(\d+)/)?.[1] || '',
      sourceUrl: statusLink ? new URL(statusLink.getAttribute('href'), location.origin).href : '',
      authorHandle: (handleLink?.textContent || '').trim().replace(/^@/, ''),
      body,
      kind: /Replying to/i.test(article.innerText || '') ? 'reply' : 'post',
      remoteCreatedAt: time?.getAttribute('datetime') || null,
      impressions: readImpressions(article),
      replies: labelledCount(article, /Replies?\. Reply/i),
      reposts: labelledCount(article, /reposts?\. Repost/i),
      likes: labelledCount(article, /Likes?\. Like/i),
      bookmarks: labelledCount(article, /Bookmarks?\. Bookmark/i),
    };
  }).filter((post) => post.remoteId);
`;

export const PROFILE_EXPRESSION = `(() => {
  ${POST_HELPERS}
  const handlePattern = /^@([A-Za-z0-9_]{1,15})$/;
  const pageText = document.body.innerText || '';
  // Scope profile header reads to the primary column so the signed-in account
  // in the left navigation or suggestions in the right sidebar cannot shadow it.
  const profileScope = document.querySelector('[data-testid="primaryColumn"]') || document.querySelector('main') || document;
  const headerLinks = [...profileScope.querySelectorAll('a[href]')].filter((node) => !node.closest?.('article, header, nav, aside, [data-testid="sidebarColumn"]'));
  const followerLink = headerLinks.find((node) => /\\/(?:followers|verified_followers)(?:[?#]|$)/.test(node.getAttribute('href') || ''));
  const followingLink = headerLinks.find((node) => /\\/following(?:[?#]|$)/.test(node.getAttribute('href') || ''));
  const readHeaderHandle = () => {
    const userName = profileScope.querySelector('[data-testid="UserName"]');
    if (userName) {
      const candidates = [...(userName.querySelectorAll?.('span, a') || [])]
        .map((node) => (node.textContent || '').trim().match(handlePattern)?.[1] || '')
        .filter(Boolean);
      if (candidates.length) return candidates[candidates.length - 1];
      const tokenMatches = String(userName.innerText || userName.textContent || '').trim().split(/\\s+/)
        .map((token) => token.match(handlePattern)?.[1] || '')
        .filter(Boolean);
      if (tokenMatches.length) return tokenMatches[tokenMatches.length - 1];
    }
    for (const link of [followerLink, followingLink]) {
      const href = link?.getAttribute('href') || '';
      if (!href) continue;
      try {
        const match = new URL(href, location.origin).pathname.match(/^\\/([A-Za-z0-9_]{1,15})\\/(?:followers|verified_followers|following)\\/?$/i);
        if (match) return match[1];
      } catch {}
    }
    const scopedHandle = headerLinks.find((node) => handlePattern.test((node.textContent || '').trim()));
    return (scopedHandle?.textContent || '').trim().replace(/^@/, '');
  };
  const heading = [...document.querySelectorAll('main h2')].map((node) => (node.innerText || '').trim()).find((value) => value && !/posts?$/i.test(value));
  return {
    profile: {
      displayName: (heading || '').replace(/\\s+Verified account$/i, '').trim(),
      username: readHeaderHandle(),
      bio: (profileScope.querySelector('[data-testid="UserDescription"]')?.innerText || '').slice(0, ${MAX_BIO_LENGTH}),
      followers: parseCount(followerLink?.textContent),
      following: parseCount(followingLink?.textContent),
      postCount: parseCount(pageText.match(/([\\d,.]+)\\s+posts?/i)?.[1]),
      url: location.href,
    },
    posts: postRows(),
  };
})()`;

export const SEARCH_EXPRESSION = `(() => {
  ${POST_HELPERS}
  return { posts: postRows(), url: location.href };
})()`;

// The owner's likes or bookmarks timeline, newest first. A short bounded scroll
// collects more than the first screen; a login wall reports itself instead of
// returning an empty list that would read as "nothing saved".
export const normalizeXSavedFrontier = (ids) => [...new Set(
  (Array.isArray(ids) ? ids.slice(0, X_SAVED_FRONTIER_SIZE) : [])
    .filter((id) => typeof id === 'string' && /^\d{1,80}$/.test(id)),
)];

export const savedExpression = (frontier) => `(() => new Promise(async (resolve) => {
  ${POST_HELPERS}
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
  const loginRequired = () => /^\\/(?:i\\/flow\\/login|login)(?:\\/|$)/i.test(location.pathname)
    || Boolean(document.querySelector('input[autocomplete="current-password"], [data-testid="loginButton"]'));
  for (let i = 0; i < 24 && !document.querySelector('article') && !loginRequired(); i++) await sleep(250);
  if (loginRequired()) { resolve({ loginRequired: true, posts: [], url: location.href }); return; }
  // The signed-in account, from X's own navigation: bookmarks live at one URL
  // for every account, so the caller must match this to the requested handle.
  const activeHandle = () => {
    const profile = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]')?.getAttribute('href') || '';
    const fromProfile = profile.match(/^\\/([A-Za-z0-9_]{1,15})$/)?.[1];
    if (fromProfile) return fromProfile;
    const switcher = document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]')?.innerText || '';
    return switcher.match(/@([A-Za-z0-9_]{1,15})/)?.[1] || '';
  };
  // Only validated numeric post IDs enter the fixed expression; no caller text or selectors.
  const frontier = ${JSON.stringify(normalizeXSavedFrontier(frontier))};
  const seen = new Map();
  let matchedFrontier = false;
  for (let i = 0; i < ${SAVED_VIEWPORT_LIMIT}; i++) {
    for (const post of postRows()) if (!seen.has(post.remoteId)) seen.set(post.remoteId, post);
    const ids = [...seen.keys()];
    matchedFrontier = frontier.length === ${X_SAVED_FRONTIER_SIZE}
      && ids.some((id, offset) => id === frontier[0] && frontier.every((anchor, index) => ids[offset + index] === anchor));
    if (matchedFrontier || seen.size >= ${MAX_SAVED_POSTS} || i + 1 === ${SAVED_VIEWPORT_LIMIT}) break;
    window.scrollBy(0, Math.max(600, Math.round(window.innerHeight * 0.9)));
    await sleep(600);
  }
  window.scrollTo(0, 0);
  resolve({ loginRequired: false, activeHandle: activeHandle(), matchedFrontier, posts: [...seen.values()], url: location.href });
}))()`;

export const PEOPLE_EXPRESSION = `(() => ({
  handles: [...document.querySelectorAll('a[href]')]
    .map((node) => (node.textContent || '').trim().match(/^@([A-Za-z0-9_]{1,15})$/i)?.[1] || '')
    .filter(Boolean)
    .slice(0, 200),
  url: location.href,
}))()`;

const boundedString = (value, max) => typeof value === 'string' ? value.replace(/\0/g, '').slice(0, max) : '';
const nullableCount = (value) => Number.isInteger(value) && value >= 0 && value <= MAX_INTEGER ? value : null;
const normalizedHandle = (value) => boundedString(value, 15).replace(/^@/, '').toLowerCase();

const normalizePost = (post) => {
  const remoteId = boundedString(post?.remoteId, 80);
  if (!remoteId || !/^\d+$/.test(remoteId)) return null;
  const sourceUrl = boundedString(post?.sourceUrl, 2_000);
  const safeUrl = X_STATUS_URL.test(sourceUrl) ? sourceUrl : '';
  const replies = nullableCount(post?.replies) ?? 0;
  const reposts = nullableCount(post?.reposts) ?? 0;
  const likes = nullableCount(post?.likes) ?? 0;
  const bookmarks = nullableCount(post?.bookmarks) ?? 0;
  return {
    remoteId,
    kind: post?.kind === 'reply' ? 'reply' : 'post',
    body: boundedString(post?.body, MAX_BODY_LENGTH),
    sourceUrl: safeUrl,
    authorHandle: normalizedHandle(post?.authorHandle),
    remoteCreatedAt: typeof post?.remoteCreatedAt === 'string' ? post.remoteCreatedAt.slice(0, 64) : null,
    impressions: nullableCount(post?.impressions),
    engagements: nullableCount(replies + reposts + likes + bookmarks),
    replies,
    reposts,
    likes,
    bookmarks,
  };
};

const normalizePosts = (posts) => [...new Map((Array.isArray(posts) ? posts : [])
  .map(normalizePost)
  .filter(Boolean)
  .map((post) => [post.remoteId, post])).values()].slice(0, MAX_POSTS);

async function readPage(url, expression, expectedPath, { evaluateTimeoutMs } = {}) {
  const page = await navigateToUrlPinned(url, {
    verifyRemoteIp: (ip) => !isPrivateAddress(ip),
    settleMs: SETTLE_MS,
    evaluateExpression: expression,
    ...(evaluateTimeoutMs ? { evaluateTimeoutMs } : {}),
  });
  if (page.evalResult?.loginRequired === true) throw Object.assign(new Error('Sign in to X in the PortOS browser'), { code: 'X_LOGIN_REQUIRED' });
  verifyFinalXPath(url, page.url);
  if (!page.evalResult || typeof page.evalResult !== 'object') throw new Error('Could not read X data from the managed browser');
  const landedPath = new URL(page.url).pathname.replace(/\/+$/, '').toLowerCase();
  if (expectedPath && landedPath !== expectedPath.replace(/\/+$/, '').toLowerCase()) throw new Error('X returned an unexpected page');
  return page.evalResult;
}

export async function readProfile(username) {
  const requested = username.trim();
  const result = await readPage(fixedXUrl('profile', requested), PROFILE_EXPRESSION, `/${requested}`);
  const profile = result.profile || {};
  const posts = normalizePosts(result.posts);
  return {
    profile: {
      displayName: boundedString(profile.displayName, 200),
      username: normalizedHandle(profile.username),
      bio: boundedString(profile.bio, MAX_BIO_LENGTH),
      followers: nullableCount(profile.followers),
      following: nullableCount(profile.following),
      postCount: nullableCount(profile.postCount),
      url: fixedXUrl('profile', requested),
    },
    posts,
  };
}

export async function readLatest(username) {
  const result = await readPage(fixedXUrl('latest', username), SEARCH_EXPRESSION, '/search');
  return { posts: normalizePosts(result.posts) };
}

export async function readPeople(username) {
  const result = await readPage(fixedXUrl('people', username), PEOPLE_EXPRESSION, '/search');
  const handles = [...new Set((Array.isArray(result.handles) ? result.handles : []).map(normalizedHandle).filter(Boolean))];
  return { handles, exactMatch: handles.includes(username.trim().toLowerCase()) };
}

/**
 * The owner's likes (`kind: 'like'`) or bookmarks (`kind: 'bookmark'`), newest
 * first. X shows likes only to their owner, so the managed browser must be
 * signed in as `username`; bookmarks always belong to the signed-in account.
 */
export async function readSaved({ kind, username, frontier }) {
  const target = kind === 'bookmark' ? fixedXUrl('bookmarks') : fixedXUrl('likes', username);
  const result = await readPage(target, savedExpression(frontier), new URL(target).pathname, { evaluateTimeoutMs: SAVED_READ_TIMEOUT_MS })
    .catch((error) => {
      // X redirects a signed-out browser to its login flow, which fails the
      // landed-path check; name the fix instead of the redirect.
      if (/different page|unexpected page/i.test(error?.message || '')) {
        throw Object.assign(new Error('Sign in to X in the PortOS browser'), { code: 'X_LOGIN_REQUIRED' });
      }
      throw error;
    });
  // Fail closed unless the browser is provably signed in as this account:
  // another account's private saves must never land under this one.
  const active = normalizedHandle(result.activeHandle);
  if (!active || active !== username.trim().toLowerCase()) {
    throw Object.assign(new Error(active
      ? `The PortOS browser is signed in to X as a different account. Switch it to @${username.trim()} and check again`
      : `Could not confirm the PortOS browser is signed in to X as @${username.trim()}`), { code: 'X_ACCOUNT_MISMATCH' });
  }
  return { posts: normalizePosts(result.posts).slice(0, MAX_SAVED_POSTS), matchedFrontier: result.matchedFrontier === true };
}

const BROWSER_READS = Object.freeze({
  saved: (input) => readSaved(input),
  profile: ({ username }) => readProfile(username),
  latest: ({ username }) => readLatest(username),
  people: ({ username }) => readPeople(username),
});

export async function executeXBrowserRead(name, input = {}) {
  const read = BROWSER_READS[name];
  if (!read) throw new Error(`Unsupported X browser read: ${name}`);
  return read(input);
}

export const xBrowserReads = Object.freeze(Object.keys(BROWSER_READS));
