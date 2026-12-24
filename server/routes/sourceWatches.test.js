import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

let root;
let rootIndex = 0;
vi.mock('../lib/paths.js', async importOriginal =>
  makePathsProxy(await importOriginal(), { dataRoot: () => root }));
vi.mock('../lib/fileUtils.js', async importOriginal =>
  makePathsProxy(await importOriginal(), { dataRoot: () => root }));

const { lookup, fetch, getLink } = vi.hoisted(() => ({ lookup: vi.fn(), fetch: vi.fn(), getLink: vi.fn() }));
vi.mock('node:dns/promises', () => ({ default: { lookup } }));
vi.mock('../lib/pinnedHttpRequest.js', () => ({ pinnedHttpRequest: fetch }));
vi.mock('../services/brain/brainStorage.js', () => ({ getLinkById: getLink }));

let service;
let subscribe;
let api;
const source = { id: 'saved-source', url: 'https://example.com/source' };
const json = (text, type = 'text/html') => new Response(text, { headers: { 'content-type': type } });
const rss = (...items) => `<?xml version="1.0"?><rss version="2.0"><channel><title>Releases</title>${items.join('')}</channel></rss>`;
const release = (id, title, link = `https://example.com/releases/${id}`) =>
  `<item><guid isPermaLink="false">${id}</guid><title>${title}</title><link>${link}</link></item>`;
const atom = (...items) => `<feed xmlns="http://www.w3.org/2005/Atom">${items.map(({ id, title }) =>
  `<entry><id>${id}</id><title>${title}</title></entry>`).join('')}</feed>`;
const config = (mode = 'page_text', extra) => ({ mode, intervalMinutes: 15, includeKeywords: ['V2.'], excludeKeywords: ['draft'], ...extra });

async function loadApi() {
  vi.resetModules();
  service = await import('../services/sourceWatches.js');
  subscribe = (await import('../services/feeds.js')).addFeed;
  const { default: routes } = await import('./sourceWatches.js');
  const app = express();
  app.use(express.json());
  app.use('/api/brain/watches', routes);
  app.use(errorMiddleware);
  api = (method, path, body) => request(app)[method](`/api/brain/watches${path}`).send(body);
}
const link = `/link/${source.id}`;
const currentWatch = async kind => (await api('get', `?sourceType=${kind}`)).body[0];
const alerts = () => service.listSourceWatchAlerts(100);

beforeEach(async () => {
  vi.useRealTimers();
  root = lazyTempDataRoot(`portos-source-watch-${rootIndex++}-`);
  lookup.mockReset().mockResolvedValue({ address: '93.184.216.34', family: 4 });
  fetch.mockReset();
  getLink.mockReset().mockResolvedValue(source);
  await loadApi();
});

afterAll(() => {
  vi.useRealTimers();
  cleanupTempDataRoots();
});

async function tick(response, advanceMinutes = 0) {
  vi.setSystemTime(Date.now() + advanceMinutes * 60_000);
  if (response) fetch.mockResolvedValueOnce(response);
  await service.checkDueSourceWatches();
  fetch.mockReset();
}

it('seeds a public page, ignores whitespace and scripts, and persists each matching change and its dismissal across restart', async () => {
  const settings = config();
  expect((await api('put', link, settings)).status).toBe(200);
  const baseline = '<script>v2.99</script><p>Release v2.0</p><p>More information</p>';
  await tick(json(baseline));
  expect(await currentWatch('link')).toMatchObject({ lastStatus: 'ok', baselineSeededAt: expect.any(String) });
  expect(await alerts()).toEqual([]);

  await tick(json('<p>More   information</p><p>Release \nv2.0</p><nav>v2.90</nav><script>v2.90</script><p>v2.1 draft</p>'), 15);
  expect(await alerts()).toEqual([]);

  const updated = '<p>Release v2.2</p><p>More information</p>';
  fetch.mockResolvedValueOnce(json(updated));
  const preview = await api('post', `${link}/preview`, settings);
  expect(preview.body).toMatchObject({ matchCount: 1, matches: [{ text: 'Release v2.2' }] });
  expect(await alerts()).toEqual([]);

  await tick(json(updated), 15);
  const [alert] = await alerts();
  expect(alert).toMatchObject({ text: 'Release v2.2', url: source.url, rule: 'V2.', before: null });
  await loadApi();
  await tick(json(updated), 15);
  expect(await alerts()).toEqual([alert]);
  expect(await service.dismissSourceWatchAlert(alert.id)).toEqual({ dismissed: true });

  await loadApi();
  await tick(json(baseline), 15);
  await tick(json(updated), 15);
  expect(await alerts()).toEqual([]);
});

it('watches the subscribed feed by GUID across reordering, stale responses and pause/resume', async () => {
  const a = release('one', 'Release v2.1');
  const b = release('two', 'Release v1.0');
  const c = release('three', 'Release v2.2');
  const d = release('four', 'Release v2.3 draft');
  fetch.mockResolvedValueOnce(json(rss(a, b), 'application/rss+xml'));
  const { feed } = await subscribe('https://example.com/feed.xml');
  const endpoint = `/feed/${feed.id}`;
  const settings = config('feed_items');
  expect((await api('put', endpoint, settings)).status).toBe(200);
  await tick(json(rss(a, b), 'application/rss+xml'));
  const first = await currentWatch('feed');

  await tick(json('<rss><channel><item><title>Truncated</title></channel></rss>', 'application/rss+xml'), 15);
  expect(await currentWatch('feed')).toMatchObject({ baselineSeededAt: first.baselineSeededAt, lastStatus: 'stale', lastError: expect.stringMatching(/complete RSS/) });
  await tick(new Response('', { status: 503 }), 15);
  expect(await currentWatch('feed')).toMatchObject({ baselineSeededAt: first.baselineSeededAt, lastStatus: 'stale', lastError: expect.stringContaining('503') });
  await tick(json(rss(c, b, release('one', 'Release   v2.1', 'https://example.com/renamed'), d), 'application/rss+xml'), 15);
  expect(await alerts()).toEqual([expect.objectContaining({ text: 'Release v2.2' })]);

  expect((await api('put', endpoint, { ...settings, paused: true })).status).toBe(200);
  await tick(null, 15);
  expect(await currentWatch('feed')).toMatchObject({ settings: { paused: true } });
  expect(await alerts()).toHaveLength(1);
  expect((await api('put', endpoint, settings)).status).toBe(200);
  await tick(json(rss(c, b, a, release('five', 'Release v2.4')), 'application/rss+xml'));
  expect(await alerts()).toHaveLength(2);

  expect((await api('delete', endpoint)).status).toBe(200);
  expect((await api('get', '?sourceType=feed')).body).toEqual([]);
  expect(await alerts()).toEqual([]);
});

it('honors baseline opt-in and deduplicates Atom entries with stable IDs and no link', async () => {
  const item = { id: 'urn:example:1', title: 'Release v2.1' };
  const settings = config('feed_items', { notifyOnBaseline: true });
  await api('put', link, settings);
  await tick(json(atom(item), 'application/atom+xml'));
  expect(await alerts()).toEqual([expect.objectContaining({ title: 'Source baseline match', url: source.url })]);
  await tick(json(atom({ ...item, title: 'Release v2.1 with additional notes' }), 'application/atom+xml'), 15);
  expect(await alerts()).toHaveLength(1);
});

it('refuses unsupported destinations before connecting and validates settings', async () => {
  const settings = config();
  expect((await api('put', link, { ...settings, intervalMinutes: 1 })).status).toBe(400);
  getLink.mockResolvedValue({ ...source, url: 'file:///example.txt' });
  expect((await api('post', `${link}/preview`, settings)).status).toBe(400);

  for (const url of ['http://127.0.0.1/source', 'http://192.168.1.1/source']) {
    getLink.mockResolvedValue({ ...source, url });
    expect((await api('post', `${link}/preview`, settings)).body.error).toMatch(/public HTTP/);
  }
  expect(fetch).not.toHaveBeenCalled();

  getLink.mockResolvedValue(source);
  fetch.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/' } }));
  expect((await api('post', `${link}/preview`, settings)).body.error).toMatch(/refused/);
  expect(fetch).toHaveBeenCalledTimes(1);
});


it('times out while resolving the source and preserves the last successful baseline', async () => {
  const settings = config();
  await api('put', link, settings);
  await tick(json('<p>Release v2.1</p>'));
  const first = await currentWatch('link');
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
  lookup.mockImplementationOnce(async () => {
    deadline.abort();
    return { address: '93.184.216.34', family: 4 };
  });
  try {
    await tick(null, 15);
    expect(await currentWatch('link')).toMatchObject({
      baselineSeededAt: first.baselineSeededAt,
      lastStatus: 'stale',
      lastError: 'The source request timed out.',
    });
    expect(await alerts()).toEqual([]);
  } finally {
    timeout.mockRestore();
  }
  await tick(json('<p>Release v2.1</p><p>Release v2.2</p>'), 15);
  expect(await alerts()).toEqual([expect.objectContaining({ text: 'Release v2.2' })]);
});


it('accepts a feed declaration without fetching it and resolves item links against the final URL', async () => {
  const settings = config('feed_items', { notifyOnBaseline: true });
  await api('put', link, settings);
  const content = rss(release('one', 'Release v2.1', 'item#details')).replace('<rss', `<!DOCTYPE rss SYSTEM "https://example.com/external.dtd" [
    <!ENTITY unused "do not expand me">
  ]><rss`);
  fetch.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: '/releases/feed.xml' } }));
  fetch.mockResolvedValueOnce(json(content, 'application/rss+xml'));
  await service.checkDueSourceWatches();
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([source.url, 'https://example.com/releases/feed.xml']);
  expect(await alerts()).toEqual([expect.objectContaining({ url: 'https://example.com/releases/item#details' })]);
});

it('includes a previous excerpt for an unambiguous single-block page change', async () => {
  await api('put', link, config());
  await tick(json('<p>Release v2.1</p>'));
  await tick(json('<p>Release v2.2</p>'), 15);
  expect(await alerts()).toEqual([expect.objectContaining({ before: 'Release v2.1', text: 'Release v2.2' })]);
});


it('recognizes prefixed Atom elements by their namespace', async () => {
  await api('put', link, config('feed_items', { notifyOnBaseline: true }));
  await tick(json(`<a:feed xmlns:a="http://www.w3.org/2005/Atom">
    <a:entry xmlns:other="http://www.w3.org/2005/Atom">
      <other:id>urn:example:release</other:id>
      <other:title>Release v2.1</other:title>
      <a:link href="https://example.com/release" />
    </a:entry>
  </a:feed>`, 'application/atom+xml'));
  expect(await alerts()).toEqual([expect.objectContaining({ url: 'https://example.com/release', text: 'Release v2.1' })]);
});

it('retires a paused watch and its alerts when the saved source is deleted', async () => {
  const settings = config('page_text', { notifyOnBaseline: true });
  await api('put', link, settings);
  await tick(json('<p>Release v2.1</p>'));
  expect(await alerts()).toHaveLength(1);
  await api('put', link, { ...settings, paused: true });
  getLink.mockResolvedValue(null);
  await service.checkDueSourceWatches();
  expect((await api('get', '?sourceType=link')).body).toEqual([]);
  expect(await alerts()).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});


it('keeps distinct feed item anchors when a feed supplies links without stable IDs', async () => {
  await api('put', link, config('feed_items'));
  const first = '<item><title>Release v2.1</title><link>https://example.com/releases#one</link></item>';
  const next = '<item><title>Release v2.2</title><link>https://example.com/releases#two</link></item>';
  await tick(json(rss(first), 'application/rss+xml'));
  await tick(json(rss(first, next), 'application/rss+xml'), 15);
  expect(await alerts()).toEqual([expect.objectContaining({ url: 'https://example.com/releases#two' })]);
});
