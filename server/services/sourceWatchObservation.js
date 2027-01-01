/** Convert a public page or feed into deterministic watch entries and evaluate keyword rules. */

import { sha256Text } from '../lib/fileCore.js';
import { fetchPageText, renderPageText } from '../lib/fetchPageText.js';
import { parseFeed } from './feeds.js';

const MAX_ENTRIES = 2000;
const MAX_BYTES = 512 * 1024;
const TIMEOUT_MS = 10_000;
const normalize = (text) => text.replace(/\s+/gu, ' ').trim();

export function sourceHttpUrl(raw, base) {
  if (!raw || !URL.canParse(raw, base)) return null;
  const url = new URL(raw, base);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
  // A saved page fragment cannot affect the fetched representation, but a
  // feed entry may use a fragment to point to a distinct item on a shared page.
  if (!base) url.hash = '';
  return url.href;
}

function feedEntries(text, url) {
  const parsed = parseFeed(text, { strict: true });
  if (!parsed.format) throw new Error('The response is not a complete RSS, RDF or Atom feed.');
  return parsed.items.map(item => {
    const link = sourceHttpUrl(item.link, url);
    const id = normalize(item.stableId);
    if (!id && !link) throw new Error('A feed item has no stable ID or HTTP link.');
    return {
      key: sha256Text(id ? `id:${id}` : `url:${link}`),
      text: normalize([item.title, item.description].filter(Boolean).join(' — ')),
      url: link ?? url,
    };
  });
}

function pageEntries(text, type, url) {
  if (text.includes('\0')) throw new Error('The response contains binary data.');
  return renderPageText(text, type).split(/\r\n?|\n/u).map(normalize).filter(Boolean).map(block => ({
    key: sha256Text(block),
    text: block,
    url,
  }));
}

const isFeedType = (type) => !type || type.startsWith('text/') || /(?:\/|\+)xml$/.test(type);
const FETCH_ERRORS = {
  unsafe: 'The source must resolve to a public HTTP or HTTPS address.',
  type: 'The source returned an unsupported content type.',
  size: 'The response exceeded 512 KiB.',
  timeout: 'The source request timed out.',
  failed: 'The request failed, timed out, or was refused by the public URL guard.',
  unreadable: 'The response could not be read.',
};

export async function observeSource(url, mode) {
  const page = await fetchPageText(url, {
    maxBytes: MAX_BYTES,
    timeoutMs: TIMEOUT_MS,
    accepts: mode === 'feed_items' ? isFeedType : undefined,
  });
  if (page.failure) return { error: page.failure === 'status' ? `The source returned HTTP ${page.status}.` : FETCH_ERRORS[page.failure] };
  return normalizeObservation(page.text, page.contentType, page.url, mode);
}

function normalizeObservation(text, contentType, url, mode) {
  try {
    if (!text.trim()) return { error: 'The source returned an empty response.' };
    const entries = mode === 'feed_items' ? feedEntries(text, url) : pageEntries(text, contentType, url);
    const byKey = new Map(entries.map(entry => [entry.key, entry]));
    if (byKey.size > MAX_ENTRIES) return { error: `The source exceeds ${MAX_ENTRIES} distinct entries.` };
    return { entries: [...byKey.values()] };
  } catch (error) {
    return { error: error.message };
  }
}

export function findWatchMatches(entries, settings, seen = new Set()) {
  const include = settings.includeKeywords.map(word => [word, word.toLowerCase()]);
  const exclude = settings.excludeKeywords.map(word => word.toLowerCase());
  const matches = [];
  for (const entry of entries) {
    if (!entry.text || seen.has(entry.key)) continue;
    const folded = entry.text.toLowerCase();
    if (exclude.some(word => folded.includes(word))) continue;
    const rule = include.find(([, word]) => folded.includes(word))?.[0];
    if (include.length && !rule) continue;
    matches.push({ key: entry.key, text: entry.text.slice(0, 240), url: entry.url, rule: rule ?? null });
  }
  return matches;
}
