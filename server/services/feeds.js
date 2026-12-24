/**
 * RSS/Atom Feed Ingestion Service
 *
 * Manages feed subscriptions, fetches/parses RSS and Atom feeds,
 * and stores items for reading within the Brain knowledge system.
 *
 * Data stored in data/feeds.json:
 *   { feeds: [...], items: [...] }
 */

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { PATHS, createCachedStore } from '../lib/fileUtils.js';
import { fetchPublicText } from '../lib/safeUrlFetch.js';
import { decodeXmlEntities } from '../lib/xmlEntities.js';
import { readFeedDocument } from '../lib/feedDocument.js';
import { htmlToText } from '../lib/htmlToText.js';

const FEEDS_FILE = join(PATHS.data, 'feeds.json');
const MAX_ITEMS_PER_FEED = 100;
const FETCH_TIMEOUT_MS = 15000;

const DEFAULT_DATA = { feeds: [], items: [] };
const store = createCachedStore(FEEDS_FILE, DEFAULT_DATA, { context: 'feeds' });

// Compare items newest-first by pubDate (or fetchedAt fallback). Both writes
// and the legacy normalization pass use this so getItems can skip the sort.
const itemSortKey = (item) => Date.parse(item.pubDate) || Date.parse(item.fetchedAt) || 0;
const compareItemsNewestFirst = (a, b) => itemSortKey(b) - itemSortKey(a);

// Drop items with no link, a link already in `seen`, or a link repeated within
// the batch. Mutates `seen` so duplicates inside one payload collapse too.
const dedupeByLink = (items, seen = new Set()) =>
  items.filter(item => {
    if (!item.link || seen.has(item.link)) return false;
    seen.add(item.link);
    return true;
  });

// Sort runs on writes only; getItems trusts the invariant. Legacy unsorted
// state on disk gets normalized once on first read (see ensureItemsSorted).
let _itemsSorted = false;

const sortByKeyNewestFirst = (items) => {
  if (items.length <= 1) return items;
  const keyed = items.map(item => ({ item, key: itemSortKey(item) }));
  keyed.sort((a, b) => b.key - a.key);
  for (let i = 0; i < keyed.length; i++) items[i] = keyed[i].item;
  return items;
};

const sortItemsNewestFirst = (items) => {
  sortByKeyNewestFirst(items);
  _itemsSorted = true;
};

const isSortedNewestFirst = (items) => {
  for (let i = 1; i < items.length; i++) {
    if (compareItemsNewestFirst(items[i - 1], items[i]) > 0) return false;
  }
  return true;
};

async function ensureItemsSorted() {
  if (_itemsSorted) return;
  await store.mutate((data) => {
    if (!isSortedNewestFirst(data.items)) {
      sortItemsNewestFirst(data.items);
    } else {
      _itemsSorted = true;
    }
    return data;
  });
}

// ─── RSS/Atom Parser ────────────────────────────────────────────────────────

/**
 * Extract text content from an XML tag (first occurrence, handles CDATA).
 *
 * Index scanning rather than a regex: the old `\s*(?:CDATA)?([\s\S]*?)\s*</tag>`
 * pattern backtracked catastrophically when a fetched feed opened a tag and
 * never closed it (a 2 KB `<title>` plus spaces took 13 s), and feeds refresh
 * on a schedule from servers PortOS does not control.
 */
// ASCII-only fold keeps `lower` the same length as `xml`; a full toLowerCase()
// expands characters such as U+0130 and would skew the offsets below.
const asciiLower = (text) => text.replace(/[A-Z]+/g, (run) => run.toLowerCase());

const readTag = (xml, tag) => {
  const none = { content: '', cdata: false };
  const lower = asciiLower(xml);
  const open = `<${asciiLower(tag)}`;
  const close = `</${asciiLower(tag)}>`;
  for (let from = 0; ; ) {
    const start = lower.indexOf(open, from);
    if (start === -1) return none;
    const after = start + open.length;
    const boundary = xml[after];
    if (boundary !== undefined && boundary !== '>' && boundary !== '/' && !/\s/.test(boundary)) { from = after; continue; }
    const gt = xml.indexOf('>', after);
    if (gt === -1) return none;
    const end = lower.indexOf(close, gt + 1);
    if (end === -1) return none;
    let inner = xml.slice(gt + 1, end).trim();
    const cdata = inner.startsWith('<![CDATA[');
    if (cdata) inner = inner.slice('<![CDATA['.length);
    if (inner.endsWith(']]>')) inner = inner.slice(0, -']]>'.length);
    return { content: inner.trim(), cdata };
  }
};
const extractTag = (xml, tag) => readTag(xml, tag).content;

const HTML_ENTITIES = { nbsp: ' ' };
const extractText = (xml, tag) => decodeXmlEntities(extractTag(xml, tag), HTML_ENTITIES).trim();

/** A tag holding HTML (CDATA, or entity-escaped once for XML) as plain text. */
const extractHtmlText = (xml, tag) => {
  const { content, cdata } = readTag(xml, tag);
  return htmlToText(cdata ? content : decodeXmlEntities(content), { collapseSpaces: true });
};

export const __testing = { extractTag, sortItemsNewestFirst };

const attr = (attributes, name) => new RegExp(`(?:^|\\s)${name}\\s*=\\s*["']([^"']*)["']`, 'i').exec(attributes)?.[1] ?? '';

/**
 * Extract href from an Atom <link> tag, preferring rel="alternate" or no rel
 * whatever order the attributes come in.
 */
const extractAtomLink = (xml) => {
  const links = [...xml.matchAll(/<link\s([^>]*)>/gi)]
    .map(([, attributes]) => ({ rel: attr(attributes, 'rel').toLowerCase(), href: attr(attributes, 'href') }))
    .filter(link => link.href);
  const link = links.find(({ rel }) => rel === 'alternate') || links.find(({ rel }) => !rel) || links[0];
  return link ? decodeXmlEntities(link.href).trim() : '';
};

/** An RSS item's address: <link>, else a <guid> that is itself a URL. */
const extractRssLink = (block) => {
  const link = extractText(block, 'link');
  if (link) return link;
  const guid = extractText(block, 'guid');
  return /^https?:\/\//i.test(guid) ? guid : '';
};

/**
 * Parse RSS 2.0 feed XML into normalized items.
 */
const parseRSS = (xml, itemBlocks = xml.match(/<item\b[^>]*>[\s\S]*?<\/item>/gi) || [], includeIdentity = false) => {
  // Channel only supplies the title; RSS 1.0 (RDF) puts <item> siblings after
  // </channel>, so items are searched across the whole document.
  const channelMatch = xml.match(/<channel\b[^>]*>([\s\S]*?)<\/channel>/i);
  const feedTitle = extractText(channelMatch ? channelMatch[1] : '', 'title');

  const items = itemBlocks.map(block => ({
    title: extractText(block, 'title'),
    ...(includeIdentity ? { stableId: extractText(block, 'guid') } : {}),
    link: extractRssLink(block),
    description: extractHtmlText(block, 'description').slice(0, 500),
    pubDate: extractTag(block, 'pubDate'),
    author: extractText(block, 'author') || extractText(block, 'dc:creator')
  }));

  return { title: feedTitle, items };
};

/**
 * Parse Atom feed XML into normalized items.
 */
const parseAtom = (xml, entryBlocks = xml.match(/<entry(?:\s[^>]*)?>[\s\S]*?<\/entry>/gi) || [], includeIdentity = false) => {
  const feedTitle = extractText(xml, 'title');

  const items = entryBlocks.map(block => ({
    title: extractText(block, 'title'),
    ...(includeIdentity ? { stableId: extractText(block, 'id') } : {}),
    link: extractAtomLink(block),
    description: (extractHtmlText(block, 'summary') || extractHtmlText(block, 'content')).slice(0, 500),
    pubDate: extractTag(block, 'updated') || extractTag(block, 'published'),
    author: extractText(block, 'name')
  }));

  return { title: feedTitle, items };
};

/**
 * Auto-detect feed format and parse.
 */
export const parseFeed = (xml, { strict = false } = {}) => {
  if (strict) {
    const document = readFeedDocument(xml);
    if (!document) return { format: null, title: '', items: [] };
    const parse = document.format === 'atom' ? parseAtom : parseRSS;
    return { format: document.format, ...parse(xml, document.itemBlocks, true) };
  }
  if (/<feed[\s>]/i.test(xml)) return { format: 'atom', ...parseAtom(xml) };
  if (/<rss[\s>]/i.test(xml)) return { format: 'rss', ...parseRSS(xml) };
  if (/<rdf:RDF[\s>]/i.test(xml)) return { format: 'rdf', ...parseRSS(xml) };
  return { format: null, title: '', items: [] };
};

// ─── Feed Management ────────────────────────────────────────────────────────

export async function getFeedById(id) {
  return (await store.load()).feeds.find(feed => feed.id === id) ?? null;
}

export async function getFeeds() {
  const data = await store.load();
  // Pre-compute unread counts in one pass: O(I) instead of O(F×I)
  const unreadCounts = new Map();
  for (const item of data.items) {
    if (!item.read) unreadCounts.set(item.feedId, (unreadCounts.get(item.feedId) || 0) + 1);
  }
  return data.feeds.map(feed => ({
    ...feed,
    unreadCount: unreadCounts.get(feed.id) || 0
  }));
}

export async function addFeed(url) {
  // Fast pre-check for an obvious duplicate so we don't fetch the network for
  // a URL we're going to reject anyway. The authoritative re-check happens
  // inside the serialized mutate below.
  const existing = await store.load();
  if (existing.feeds.some(f => f.url === url)) {
    return { error: 'Feed URL already subscribed' };
  }

  // Fetch the feed to validate and get its title
  const xml = await fetchFeedXml(url);
  if (!xml) {
    return { error: 'Could not fetch feed — check the URL' };
  }

  const parsed = parseFeed(xml);
  if (!parsed.format) return { error: 'That URL is not an RSS or Atom feed' };
  const feed = {
    id: randomUUID(),
    url,
    title: parsed.title || new URL(url).hostname,
    addedAt: new Date().toISOString(),
    lastFetched: new Date().toISOString(),
    itemCount: parsed.items.length
  };

  // Add initial items
  const newItems = dedupeByLink(parsed.items).sort(compareItemsNewestFirst).slice(0, MAX_ITEMS_PER_FEED).map(item => ({
    id: randomUUID(),
    feedId: feed.id,
    title: item.title,
    link: item.link,
    description: item.description,
    pubDate: item.pubDate,
    author: item.author,
    read: false,
    fetchedAt: new Date().toISOString()
  }));

  let dup = false;
  await store.mutate((data) => {
    if (data.feeds.some(f => f.url === url)) { dup = true; return data; }
    data.feeds.push(feed);
    data.items.push(...newItems);
    sortItemsNewestFirst(data.items);
    return data;
  });
  if (dup) return { error: 'Feed URL already subscribed' };

  console.log(`📡 Feed added: ${feed.id} (${newItems.length} items)`);

  return { feed: { ...feed, unreadCount: newItems.length } };
}

export async function removeFeed(id) {
  let removedFeed = null;
  await store.mutate((data) => {
    const idx = data.feeds.findIndex(f => f.id === id);
    if (idx === -1) return data;
    removedFeed = data.feeds[idx];
    data.feeds.splice(idx, 1);
    data.items = data.items.filter(i => i.feedId !== id);
    return data;
  });

  if (!removedFeed) return { error: 'Feed not found' };
  console.log(`🗑️ Feed removed: ${removedFeed.id}`);
  return { removed: true };
}

export async function refreshFeed(id) {
  const snapshot = await store.load();
  const feedSnapshot = snapshot.feeds.find(f => f.id === id);
  if (!feedSnapshot) return { error: 'Feed not found', code: 'NOT_FOUND' };

  // Network fetch happens outside the write lock; the parsed result is applied
  // under mutate so a concurrent write can't clobber the merge
  // (mergeParsedFeedIntoBucket is the shared no-I/O merge — dedupe, trim, bump
  // lastFetched/itemCount/title).
  const xml = await fetchFeedXml(feedSnapshot.url);
  if (!xml) return { error: 'Could not fetch feed', code: 'FEED_FETCH_FAILED' };

  const parsed = parseFeed(xml);
  if (!parsed.format) return { error: 'Could not fetch feed', code: 'FEED_FETCH_FAILED' };

  let result = null;
  await store.mutate((data) => {
    const feed = data.feeds.find(f => f.id === id);
    if (!feed) return data; // removed between fetch and apply
    const bucket = [];
    for (const item of data.items) {
      if (item.feedId === id) bucket.push(item);
    }
    const { newCount, trimmed, retained, survivingNewItems } = mergeParsedFeedIntoBucket(feed, bucket, parsed);
    if (trimmed) {
      const mergedItems = [];
      for (const item of data.items) {
        if (item.feedId !== id || retained.has(item)) mergedItems.push(item);
      }
      for (const item of survivingNewItems) mergedItems.push(item);
      data.items = mergedItems;
      sortItemsNewestFirst(data.items);
    } else if (newCount > 0) {
      for (const item of survivingNewItems) data.items.push(item);
      sortItemsNewestFirst(data.items);
    } else if (!_itemsSorted) {
      sortItemsNewestFirst(data.items);
    }
    let unreadCount = 0;
    for (const item of bucket) {
      if (!item.read) unreadCount++;
    }
    result = { feed: { ...feed, unreadCount }, newCount };
    return data;
  });

  if (!result) return { error: 'Feed not found', code: 'NOT_FOUND' };
  console.log(`🔄 Feed refreshed: ${result.feed.id} (+${result.newCount} new)`);
  return result;
}

// Fetch and parse XML for a feed without touching the store (safe to run in parallel)
async function fetchAndParseFeed(feed) {
  const xml = await fetchFeedXml(feed.url);
  if (!xml) return { feed, parsed: null, error: 'Could not fetch feed' };
  const parsed = parseFeed(xml);
  if (!parsed.format) return { feed, parsed: null, error: 'Could not fetch feed' };
  return { feed, parsed, error: null };
}

// Merge a parsed feed result into its own item bucket (no I/O — safe to call serially).
// Mutates `bucket` and `feedRecord` in place and returns
// { newCount, trimmed, retained, survivingNewItems }.
function mergeParsedFeedIntoBucket(feedRecord, bucket, parsed) {
  const parsedByLink = new Map(dedupeByLink(parsed.items).map(item => [item.link, item]));
  const existingLinks = new Set();
  let oldestKept = Infinity;
  for (const item of bucket) {
    // Items stored before links and titles were decoded still hold entities;
    // matching on the decoded link repairs them instead of adding a second copy.
    const fresh = parsedByLink.get(item.link) ?? parsedByLink.get(decodeXmlEntities(item.link));
    if (fresh) Object.assign(item, { title: fresh.title, link: fresh.link, description: fresh.description });
    existingLinks.add(item.link);
    oldestKept = Math.min(oldestKept, itemSortKey(item));
  }
  // A full feed has already dropped everything older than its oldest item, so
  // those are not new posts. An undated item can't be placed and stays eligible.
  const atCap = existingLinks.size >= MAX_ITEMS_PER_FEED;
  const alreadyDropped = (item) => {
    if (!atCap) return false;
    const key = itemSortKey(item);
    return key !== 0 && key < oldestKept;
  };
  const fetchedAt = new Date().toISOString();
  const newItems = dedupeByLink(parsed.items, existingLinks)
    .filter(item => !alreadyDropped(item))
    .slice(0, MAX_ITEMS_PER_FEED)
    .map(item => ({
      id: randomUUID(),
      feedId: feedRecord.id,
      title: item.title,
      link: item.link,
      description: item.description,
      pubDate: item.pubDate,
      author: item.author,
      read: false,
      fetchedAt
    }));

  bucket.push(...newItems);

  // Trim to MAX_ITEMS_PER_FEED per feed (keep newest)
  let trimmed = false;
  let retained = null;
  let survivingNewItems = newItems;
  if (bucket.length > MAX_ITEMS_PER_FEED) {
    sortByKeyNewestFirst(bucket);
    bucket.length = MAX_ITEMS_PER_FEED;
    trimmed = true;
    retained = new Set(bucket);
    survivingNewItems = newItems.filter(item => retained.has(item));
  }

  feedRecord.lastFetched = new Date().toISOString();
  feedRecord.itemCount = bucket.length;
  if (parsed.title) feedRecord.title = parsed.title;

  return { newCount: newItems.length, trimmed, retained, survivingNewItems };
}

// refreshAllFeeds partitions data.items into per-feed buckets once and defers
// the global sort to a single end-of-batch pass so bulk refreshes stay O(I log I)
// instead of O(F * I).
export async function refreshAllFeeds() {
  const snapshot = await store.load();
  const feedList = [...snapshot.feeds];
  const CONCURRENCY = 5;
  let totalFailed = 0;

  // Fetch in parallel batches (no store I/O), collecting parsed results; the
  // merge into the store happens once under mutate so a concurrent write path
  // can't clobber the batch.
  const parsedResults = [];
  for (let i = 0; i < feedList.length; i += CONCURRENCY) {
    const batch = feedList.slice(i, i + CONCURRENCY);
    const fetched = await Promise.allSettled(batch.map(f => fetchAndParseFeed(f)));
    for (const r of fetched) {
      if (r.status === 'rejected') {
        totalFailed++;
        console.warn(`⚠️ feeds: fetch error: ${r.reason?.message || r.reason}`);
        continue;
      }
      const { feed, parsed, error } = r.value;
      if (error || !parsed) {
        totalFailed++;
        console.warn(`⚠️ feeds: refresh failed for ${feed.id}: ${error}`);
        continue;
      }
      parsedResults.push({ feed, parsed });
    }
  }

  let totalNew = 0;
  let feedCount = 0;
  await store.mutate((data) => {
    const feedById = new Map(data.feeds.map(f => [f.id, f]));
    const buckets = new Map();
    for (const item of data.items) {
      let bucket = buckets.get(item.feedId);
      if (!bucket) {
        bucket = [];
        buckets.set(item.feedId, bucket);
      }
      bucket.push(item);
    }

    const retainedByFeed = new Map();
    const addedItems = [];
    for (const { feed, parsed } of parsedResults) {
      const feedRecord = feedById.get(feed.id);
      if (!feedRecord) continue; // removed between fetch and apply
      let bucket = buckets.get(feed.id);
      if (!bucket) {
        bucket = [];
        buckets.set(feed.id, bucket);
      }
      const { newCount, trimmed, retained, survivingNewItems } = mergeParsedFeedIntoBucket(feedRecord, bucket, parsed);
      console.log(`🔄 Feed refreshed: ${feed.id} (+${newCount} new)`);
      totalNew += newCount;
      if (trimmed) retainedByFeed.set(feed.id, retained);
      for (const item of survivingNewItems) addedItems.push(item);
    }

    if (retainedByFeed.size > 0) {
      const mergedItems = [];
      for (const item of data.items) {
        const retained = retainedByFeed.get(item.feedId);
        if (!retained || retained.has(item)) mergedItems.push(item);
      }
      for (const item of addedItems) mergedItems.push(item);
      data.items = mergedItems;
      sortItemsNewestFirst(data.items);
    } else if (totalNew > 0) {
      for (const item of addedItems) data.items.push(item);
      sortItemsNewestFirst(data.items);
    }
    feedCount = data.feeds.length;
    return data;
  });

  console.log(`📡 All feeds refreshed: +${totalNew} new items, ${totalFailed} failures`);
  return { refreshed: feedCount, newItems: totalNew, failures: totalFailed };
}

export async function getItems({ feedId, unreadOnly, limit, offset = 0 } = {}) {
  await ensureItemsSorted();
  const data = await store.load();
  let items = data.items;

  if (feedId) items = items.filter(i => i.feedId === feedId);
  if (unreadOnly) items = items.filter(i => !i.read);

  if (limit != null) return items.slice(offset, offset + limit);
  return items.slice(offset);
}

export async function markItemRead(itemId) {
  let found = false;
  await store.mutate((data) => {
    const item = data.items.find(i => i.id === itemId);
    if (!item) return data;
    item.read = true;
    found = true;
    return data;
  });
  if (!found) return { error: 'Item not found' };
  return { updated: true };
}

export async function markAllRead(feedId) {
  let count = 0;
  await store.mutate((data) => {
    for (const item of data.items) {
      if (feedId && item.feedId !== feedId) continue;
      if (!item.read) {
        item.read = true;
        count++;
      }
    }
    return data;
  });
  console.log(`✅ Marked ${count} items as read${feedId ? ` for feed ${feedId}` : ''}`);
  return { marked: count };
}

export async function getFeedStats() {
  const data = await store.load();
  // Single-pass per-feed unread tally (O(I)) — mirrors getFeeds()'s approach so
  // the widget can surface top unread feed names without a second computation.
  const unreadCounts = new Map();
  for (const item of data.items) {
    if (!item.read) unreadCounts.set(item.feedId, (unreadCounts.get(item.feedId) || 0) + 1);
  }
  const topUnread = data.feeds
    .map(feed => ({ id: feed.id, title: feed.title, unread: unreadCounts.get(feed.id) || 0 }))
    .filter(f => f.unread > 0)
    .sort((a, b) => b.unread - a.unread)
    .slice(0, 5);
  return {
    totalFeeds: data.feeds.length,
    totalItems: data.items.length,
    unreadItems: data.items.filter(i => !i.read).length,
    topUnread
  };
}

// ─── Internal Helpers ───────────────────────────────────────────────────────

const FEED_HEADERS = {
  'User-Agent': 'PortOS Feed Reader/1.0',
  Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml',
};

// Fetch a feed's XML through the shared SSRF-guarded fetch. `blockPrivate: true`
// keeps feeds' historical block-all-private posture (an arbitrary user-added
// feed URL must not be aimable at the home network) while gaining the
// connect-time IP PIN that closes the DNS-rebinding TOCTOU (#2046): the
// hostname is resolved once and the transport connects to that vetted address,
// re-validated and re-pinned on every redirect hop. `throwOnUnsafe: false`
// preserves this module's contract of returning null on any failure (so addFeed
// surfaces the friendly "Could not fetch feed" message rather than a bubbled
// 400) for an unsafe/private host, network error, non-ok status, or blocked
// redirect.
async function fetchFeedXml(url) {
  return fetchPublicText(url, {
    timeoutMs: FETCH_TIMEOUT_MS,
    headers: FEED_HEADERS,
    blockPrivate: true,
    throwOnUnsafe: false,
  });
}
