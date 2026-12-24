import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePathsProxy } from '../lib/mockPathsDataRoot.js';

let tmpRoot;

vi.mock('../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../lib/fileUtils.js');
  return makePathsProxy(actual, { dataRoot: () => tmpRoot });
});

// feeds.js fetches through the shared SSRF-guarded helper (server/lib/safeUrlFetch.js),
// which is exercised for real here — we only mock its two boundaries: the DNS
// resolve (dns.lookup) and the timed fetch. safeUrlFetch resolves a hostname
// once via dns.lookup and PINS the connection to that vetted address, so these
// tests drive the same rebinding-pin path production uses.
const fetchMock = vi.fn();
vi.mock('../lib/pinnedHttpRequest.js', () => ({
  pinnedHttpRequest: (...args) => fetchMock(...args),
}));

const lookupMock = vi.fn();
vi.mock('node:dns/promises', () => ({
  default: { lookup: (...args) => lookupMock(...args) },
  lookup: (...args) => lookupMock(...args),
}));

let feeds;

beforeAll(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterAll(() => {
  vi.restoreAllMocks();
});

beforeEach(async () => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'portos-feeds-test-'));
  vi.resetModules();
  fetchMock.mockReset();
  lookupMock.mockReset().mockResolvedValue({ address: '93.184.216.34', family: 4 });
  feeds = await import('./feeds.js');
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(tmpRoot, { recursive: true, force: true });
});

const makeResponse = ({ status = 200, body = '', headers = {} } = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (k) => headers[k.toLowerCase()] || null },
  text: async () => body,
});

const RSS_FIXTURE = `<?xml version="1.0"?>
<rss version="2.0"><channel>
<title>Example Feed</title>
<item>
  <title>First Post</title>
  <link>https://example.com/posts/1</link>
  <description><![CDATA[<p>Hello <b>world</b></p>]]></description>
  <pubDate>Mon, 18 May 2026 10:00:00 GMT</pubDate>
  <author>Alice</author>
</item>
<item>
  <title>Second Post</title>
  <link>https://example.com/posts/2</link>
  <description>Plain &amp; simple</description>
  <pubDate>Tue, 19 May 2026 10:00:00 GMT</pubDate>
  <dc:creator>Bob</dc:creator>
</item>
</channel></rss>`;

const ATOM_FIXTURE = `<?xml version="1.0"?>
<feed xmlns="http://www.w3.org/2005/Atom">
<title>Atom Source</title>
<entry>
  <title>Entry One</title>
  <link rel="self" href="https://example.com/atom/1.self"/>
  <link rel="alternate" href="https://example.com/atom/1"/>
  <summary>summary one</summary>
  <updated>2026-05-18T12:00:00Z</updated>
  <author><name>Carol</name></author>
</entry>
<entry>
  <title>Entry Two</title>
  <link href="https://example.com/atom/2"/>
  <content>content two</content>
  <published>2026-05-19T12:00:00Z</published>
</entry>
</feed>`;

const FETCH_ERROR = 'Could not fetch feed — check the URL';

describe('getFeeds / getFeedStats — empty state', () => {
  it('returns empty arrays before any subscriptions', async () => {
    expect(await feeds.getFeeds()).toEqual([]);
    expect(await feeds.getFeedStats()).toEqual({ totalFeeds: 0, totalItems: 0, unreadItems: 0, topUnread: [] });
  });
});

describe('addFeed', () => {
  it('subscribes to a valid RSS feed and seeds initial items', async () => {
    fetchMock.mockResolvedValue(makeResponse({ body: RSS_FIXTURE }));
    const result = await feeds.addFeed('https://example.com/rss');
    expect(result.error).toBeUndefined();
    expect(result.feed).toMatchObject({
      url: 'https://example.com/rss',
      title: 'Example Feed',
      itemCount: 2,
      unreadCount: 2,
    });

    const items = await feeds.getItems({});
    expect(items).toHaveLength(2);
    expect(items[0].title).toBe('Second Post');
    expect(items[0].author).toBe('Bob');
    expect(items[1].description).toBe('Hello world');
  });

  it('parses Atom feeds and prefers rel="alternate" link', async () => {
    fetchMock.mockResolvedValue(makeResponse({ body: ATOM_FIXTURE }));
    const result = await feeds.addFeed('https://example.com/atom');
    expect(result.feed.title).toBe('Atom Source');
    const items = await feeds.getItems({});
    expect(items.map(i => i.link).sort()).toEqual([
      'https://example.com/atom/1',
      'https://example.com/atom/2',
    ]);
  });

  it('decodes entities in titles, links and escaped HTML descriptions', async () => {
    fetchMock.mockResolvedValueOnce(makeResponse({ body: `<rss version="2.0"><channel>
<title>Bits &amp; Bobs</title>
<item>
  <title>It&#8217;s here &amp; now</title>
  <link>https://example.com/read?a=1&amp;b=2</link>
  <description>&lt;p&gt;Fish &amp;amp; chips&lt;/p&gt;</description>
</item>
<item>
  <title><![CDATA[Ampersands &amp; CDATA]]></title>
  <guid>https://example.com/guid-only</guid>
  <description><![CDATA[<p>1 &lt; 2</p>]]></description>
</item>
</channel></rss>` }));
    const { feed } = await feeds.addFeed('https://example.com/rss');
    expect(feed.title).toBe('Bits & Bobs');
    const items = await feeds.getItems({ feedId: feed.id });
    // Undated items sort by fetch time, which may differ within the batch.
    expect(items.toSorted((a, b) => a.link.localeCompare(b.link))).toMatchObject([
      { title: 'Ampersands & CDATA', link: 'https://example.com/guid-only', description: '1 < 2' },
      { title: 'It’s here & now', link: 'https://example.com/read?a=1&b=2', description: 'Fish & chips' },
    ]);
  });

  it('reads Atom entries with attributes and links in any attribute order', async () => {
    fetchMock.mockResolvedValueOnce(makeResponse({ body: `<feed xmlns="http://www.w3.org/2005/Atom">
<title>Atom Source</title>
<entry xml:lang="en">
  <title type="html">Entry &amp; One</title>
  <link href="https://example.com/edit/1" rel="edit"/>
  <link href="https://example.com/atom/1?x=1&amp;y=2" rel="alternate"/>
  <content type="html">&lt;b&gt;Bold&lt;/b&gt; move</content>
  <updated>2026-05-18T12:00:00Z</updated>
</entry>
</feed>` }));
    const { feed } = await feeds.addFeed('https://example.com/atom');
    expect(await feeds.getItems({ feedId: feed.id })).toMatchObject([
      { title: 'Entry & One', link: 'https://example.com/atom/1?x=1&y=2', description: 'Bold move' },
    ]);
  });

  it('rejects a non-feed HTML page without storing a subscription', async () => {
    fetchMock.mockResolvedValue(makeResponse({ body: '<!doctype html><html><body>Hi</body></html>' }));
    const result = await feeds.addFeed('https://example.com/');
    expect(result).toEqual({ error: 'That URL is not an RSS or Atom feed' });
    expect(await feeds.getFeeds()).toEqual([]);
  });

  it('parses RSS 1.0 (RDF) feeds whose items are siblings of the channel', async () => {
    const rdf = `<?xml version="1.0"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/">
  <channel rdf:about="https://example.com/"><title>RDF Feed</title><items><rdf:Seq><rdf:li rdf:resource="https://example.com/1"/></rdf:Seq></items></channel>
  <item rdf:about="https://example.com/1"><title>One</title><link>https://example.com/1</link></item>
  <item rdf:about="https://example.com/2"><title>Two</title><link>https://example.com/2</link></item>
</rdf:RDF>`;
    fetchMock.mockResolvedValue(makeResponse({ body: rdf }));
    const result = await feeds.addFeed('https://example.com/rdf');
    expect(result.feed).toMatchObject({ title: 'RDF Feed', itemCount: 2 });
    const items = await feeds.getItems({});
    expect(items.map(i => i.title).sort()).toEqual(['One', 'Two']);
  });

  it('still subscribes to an RSS 2.0 feed with an empty channel', async () => {
    fetchMock.mockResolvedValue(makeResponse({ body: '<rss version="2.0"><channel><title>Quiet</title></channel></rss>' }));
    const result = await feeds.addFeed('https://example.com/quiet');
    expect(result.feed).toMatchObject({ title: 'Quiet', itemCount: 0 });
  });

  it('rejects duplicate URLs', async () => {
    fetchMock.mockResolvedValue(makeResponse({ body: RSS_FIXTURE }));
    await feeds.addFeed('https://example.com/rss');
    const dup = await feeds.addFeed('https://example.com/rss');
    expect(dup).toEqual({ error: 'Feed URL already subscribed' });
  });

  it('returns an error when the fetch returns nothing fetchable', async () => {
    fetchMock.mockResolvedValue(null);
    const result = await feeds.addFeed('https://example.com/dead');
    expect(result).toEqual({ error: FETCH_ERROR });
  });

  it.each([
    ['file://', 'file:///etc/passwd'],
    ['data://', 'data:text/xml,<rss/>'],
  ])('rejects non-http(s) protocol %s (SSRF guard)', async (_label, url) => {
    const result = await feeds.addFeed(url);
    expect(result).toEqual({ error: FETCH_ERROR });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    '127.0.0.1',
    '10.0.0.1',
    '192.168.1.1',
    '172.16.5.5',
    '169.254.169.254',
    '0.0.0.0',
  ])('rejects literal private IPv4 %s without DNS lookup', async (host) => {
    const result = await feeds.addFeed(`http://${host}/feed`);
    expect(result).toEqual({ error: FETCH_ERROR });
    expect(lookupMock).not.toHaveBeenCalled(); // literal is classified without resolving
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['IPv6 loopback', '[::1]'],
    ['IPv6 unspecified', '[::]'],
    ['IPv6 ULA fc00::/7 (fc..)', '[fc00::1]'],
    ['IPv6 ULA fc00::/7 (fd..)', '[fd12:3456:789a::1]'],
    ['IPv6 link-local fe80::/10', '[fe80::1]'],
    ['IPv4-mapped loopback', '[::ffff:127.0.0.1]'],
    ['IPv4-mapped RFC1918', '[::ffff:192.168.1.1]'],
  ])('rejects literal private IPv6 %s without DNS lookup', async (_label, host) => {
    const result = await feeds.addFeed(`http://${host}/feed`);
    expect(result).toEqual({ error: FETCH_ERROR });
    expect(lookupMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts a public IPv6 literal (covers stripped-brackets path)', async () => {
    fetchMock.mockResolvedValue(makeResponse({ body: RSS_FIXTURE }));
    const result = await feeds.addFeed('http://[2606:4700:4700::1111]/rss');
    expect(result.error).toBeUndefined();
    expect(lookupMock).not.toHaveBeenCalled(); // literal needs no resolve/pin
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Bracketed form must survive into the outbound fetch URL — bracket-stripping
    // happens only inside the private-literal classifier.
    expect(fetchMock.mock.calls[0][0]).toContain('[2606:4700:4700::1111]');
  });

  it('rejects hostnames that resolve to a private IP (DNS rebinding guard)', async () => {
    lookupMock.mockResolvedValue({ address: '10.0.0.42', family: 4 });
    const result = await feeds.addFeed('https://evil.example.com/rss');
    expect(result).toEqual({ error: FETCH_ERROR });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects hostnames that resolve to a link-local / metadata IP', async () => {
    lookupMock.mockResolvedValue({ address: '169.254.169.254', family: 4 });
    const result = await feeds.addFeed('https://metadata.example.com/rss');
    expect(result).toEqual({ error: FETCH_ERROR });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails closed when the hostname cannot be resolved (no unpinned fetch)', async () => {
    // A hostname we can't vet must never fall through to an unpinned connect —
    // that connect would re-resolve at TCP time, exactly the rebinding window.
    lookupMock.mockRejectedValue(Object.assign(new Error('not found'), { code: 'ENOTFOUND' }));
    const result = await feeds.addFeed('https://no-records.example.com/rss');
    expect(result).toEqual({ error: FETCH_ERROR });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts a hostname that resolves to a public IPv6 address', async () => {
    fetchMock.mockResolvedValue(makeResponse({ body: RSS_FIXTURE }));
    lookupMock.mockResolvedValue({ address: '2606:4700:4700::1111', family: 6 });
    const result = await feeds.addFeed('https://v6only.example.com/rss');
    expect(result.error).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const callback = vi.fn();
    fetchMock.mock.calls[0][1].lookup('v6only.example.com', { all: true }, callback);
    expect(callback).toHaveBeenCalledWith(null, [{ address: '2606:4700:4700::1111', family: 6 }], 6);
  });

  it('pins the connection to the vetted address (rebinding TOCTOU closed)', async () => {
    fetchMock.mockResolvedValue(makeResponse({ body: RSS_FIXTURE }));
    lookupMock.mockResolvedValue({ address: '93.184.216.34', family: 4 });
    await feeds.addFeed('https://rebind.example.com/rss');
    const callback = vi.fn();
    fetchMock.mock.calls[0][1].lookup('rebind.example.com', {}, callback);
    expect(callback).toHaveBeenCalledWith(null, '93.184.216.34', 4);
  });

  it('follows a single safe redirect to the new URL', async () => {
    fetchMock
      .mockResolvedValueOnce(makeResponse({ status: 302, headers: { location: 'https://example.com/final.xml' } }))
      .mockResolvedValueOnce(makeResponse({ body: RSS_FIXTURE }));
    const result = await feeds.addFeed('https://example.com/redirect');
    expect(result.error).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe('https://example.com/final.xml');
    expect(fetchMock.mock.calls[1][1].lookup).toBeTypeOf('function');
  });

  it('rejects redirects to private IPs without making the second fetch', async () => {
    lookupMock.mockImplementation(async (host) =>
      host === 'evil.example.com' ? { address: '10.0.0.1', family: 4 } : { address: '93.184.216.34', family: 4 });
    fetchMock.mockResolvedValueOnce(makeResponse({ status: 302, headers: { location: 'https://evil.example.com/x' } }));
    const result = await feeds.addFeed('https://example.com/redirect');
    expect(result).toEqual({ error: FETCH_ERROR });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(lookupMock).toHaveBeenCalledWith('evil.example.com');
  });

  it('falls back to the URL hostname when the feed has no <title>', async () => {
    fetchMock.mockResolvedValue(makeResponse({ body: '<rss><channel></channel></rss>' }));
    const result = await feeds.addFeed('https://blog.example.com/rss');
    expect(result.feed.title).toBe('blog.example.com');
  });
});

describe('removeFeed', () => {
  it('removes the feed and all its items', async () => {
    fetchMock.mockResolvedValue(makeResponse({ body: RSS_FIXTURE }));
    const { feed } = await feeds.addFeed('https://example.com/rss');
    const result = await feeds.removeFeed(feed.id);
    expect(result).toEqual({ removed: true });
    expect(await feeds.getFeeds()).toHaveLength(0);
    expect(await feeds.getItems({})).toHaveLength(0);
  });

  it('returns an error for an unknown id', async () => {
    expect(await feeds.removeFeed('not-real')).toEqual({ error: 'Feed not found' });
  });
});

describe('refreshFeed', () => {
  it('adds only new items (dedupe by link) and bumps lastFetched', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-19T10:00:00Z'));
    fetchMock.mockResolvedValueOnce(makeResponse({ body: RSS_FIXTURE }));
    const { feed } = await feeds.addFeed('https://example.com/rss');
    const before = feed.lastFetched;

    vi.setSystemTime(new Date('2026-05-19T10:01:00Z'));
    const NEXT = RSS_FIXTURE.replace(
      '</channel></rss>',
      `<item><title>Third</title><link>https://example.com/posts/3</link><pubDate>Wed, 20 May 2026 10:00:00 GMT</pubDate></item></channel></rss>`,
    );
    fetchMock.mockResolvedValueOnce(makeResponse({ body: NEXT }));

    const result = await feeds.refreshFeed(feed.id);
    expect(result.newCount).toBe(1);
    expect(result.feed.itemCount).toBe(3);
    expect(result.feed.lastFetched).not.toBe(before);
    expect((await feeds.getItems({ feedId: feed.id })).map(i => i.title)).toContain('Third');
  });

  it('collapses duplicate links inside one payload on add and refresh', async () => {
    const dupItem = (n) => `<item><title>T${n}</title><link>https://example.com/dup/${n}</link></item>`;
    const rss = (...ns) => `<rss version="2.0"><channel><title>D</title>${ns.map(dupItem).join('')}</channel></rss>`;
    fetchMock.mockResolvedValueOnce(makeResponse({ body: rss(1, 1, 2) }));
    const { feed } = await feeds.addFeed('https://example.com/dup');
    expect(await feeds.getItems({ feedId: feed.id })).toHaveLength(2);

    fetchMock.mockResolvedValueOnce(makeResponse({ body: rss(2, 3, 3) }));
    const result = await feeds.refreshFeed(feed.id);
    expect(result.newCount).toBe(1);
    expect(await feeds.getItems({ feedId: feed.id })).toHaveLength(3);
  });

  it('trims by pubDate, not fetchedAt, so a newer-published item is never evicted for an older one', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-19T10:00:00Z'));
    const item = (n, day) => `<item><title>T${n}</title><link>https://example.com/p/${n}</link><pubDate>${new Date(Date.UTC(2026, 0, day)).toUTCString()}</pubDate></item>`;
    const rss = (...items) => `<rss version="2.0"><channel><title>P</title>${items.join('')}</channel></rss>`;
    const initial = Array.from({ length: 100 }, (_, i) => item(i, 100 - i + 10));
    fetchMock.mockResolvedValueOnce(makeResponse({ body: rss(...initial) }));
    const { feed } = await feeds.addFeed('https://example.com/p');

    vi.setSystemTime(new Date('2026-05-19T10:01:00Z'));
    fetchMock.mockResolvedValueOnce(makeResponse({ body: rss(...initial, item(999, 1)) }));
    await feeds.refreshFeed(feed.id);

    const links = (await feeds.getItems({ feedId: feed.id, limit: 200 })).map(i => i.link);
    expect(links).toHaveLength(100);
    expect(links).not.toContain('https://example.com/p/999');
  });

  it('keeps new posts when every stored pubDate is unparseable by Date.parse', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-19T10:00:00Z'));
    const item = (n) => `<item><title>T${n}</title><link>https://example.com/u/${n}</link><pubDate>Tue, 10 Jun 2003 04:00:00 CEST</pubDate></item>`;
    const rss = (ns) => `<rss version="2.0"><channel><title>U</title>${ns.map(item).join('')}</channel></rss>`;
    const initial = Array.from({ length: 100 }, (_, i) => i);
    fetchMock.mockResolvedValueOnce(makeResponse({ body: rss(initial) }));
    const { feed } = await feeds.addFeed('https://example.com/u');

    vi.setSystemTime(new Date('2026-05-19T10:01:00Z'));
    fetchMock.mockResolvedValueOnce(makeResponse({ body: rss([...initial, 100, 101, 102]) }));
    const result = await feeds.refreshFeed(feed.id);
    expect(result.newCount).toBe(3);

    const links = (await feeds.getItems({ feedId: feed.id, limit: 200 })).map(i => i.link);
    expect(links).toHaveLength(100);
    for (const n of [100, 101, 102]) expect(links).toContain(`https://example.com/u/${n}`);
  });

  it('does not offer back items the per-feed cap already dropped', async () => {
    const item = (n) => `<item><title>Post ${n}</title><link>https://example.com/${n}</link><pubDate>${new Date(Date.UTC(2026, 0, 1 + n)).toUTCString()}</pubDate></item>`;
    const body = `<rss><channel><title>Archive</title>${Array.from({ length: 130 }, (_, n) => item(n)).join('')}</channel></rss>`;
    fetchMock.mockResolvedValue(makeResponse({ body }));
    const { feed } = await feeds.addFeed('https://example.com/archive');
    const stored = await feeds.getItems({ feedId: feed.id });
    expect(stored).toHaveLength(100);
    expect(stored[0].title).toBe('Post 129');
    await feeds.markAllRead(feed.id);

    const result = await feeds.refreshFeed(feed.id);
    expect(result).toMatchObject({ newCount: 0, feed: { unreadCount: 0 } });
  });

  it('repairs an item stored with an encoded link instead of adding a second copy', async () => {
    const body = (link) => `<rss><channel><title>T</title><item><title>A &amp; B</title><link>${link}</link></item></channel></rss>`;
    fetchMock.mockResolvedValueOnce(makeResponse({ body: body('https://example.com/?a=1&amp;amp;b=2') }));
    const { feed } = await feeds.addFeed('https://example.com/rss');
    fetchMock.mockResolvedValueOnce(makeResponse({ body: body('https://example.com/?a=1&amp;b=2') }));
    const result = await feeds.refreshFeed(feed.id);
    expect(result.newCount).toBe(0);
    expect((await feeds.getItems({ feedId: feed.id })).map(i => i.link)).toEqual(['https://example.com/?a=1&b=2']);
  });

  it('returns an error when the feed id is unknown', async () => {
    expect(await feeds.refreshFeed('missing')).toEqual({ error: 'Feed not found', code: 'NOT_FOUND' });
  });

  it('returns an error when the fetch fails', async () => {
    fetchMock.mockResolvedValueOnce(makeResponse({ body: RSS_FIXTURE }));
    const { feed } = await feeds.addFeed('https://example.com/rss');
    fetchMock.mockResolvedValueOnce(null);
    expect(await feeds.refreshFeed(feed.id)).toEqual({ error: 'Could not fetch feed', code: 'FEED_FETCH_FAILED' });
  });

  it('preserves global order of equal-timestamp items across feeds during single-feed refresh', async () => {
    const T = 'Mon, 18 May 2026 12:00:00 GMT';
    const nowIso = '2026-05-18T12:00:00.000Z';
    const makeRss = (title, items) =>
      `<rss version="2.0"><channel><title>${title}</title>${items.map(i => `<item><title>${i.title}</title><link>${i.link}</link><pubDate>${i.pubDate}</pubDate></item>`).join('')}</channel></rss>`;

    // Existing global order A1, B1, A2 all at timestamp T
    writeFileSync(join(tmpRoot, 'feeds.json'), JSON.stringify({
      feeds: [
        { id: 'feed-a', url: 'https://example.com/a', title: 'Feed A', addedAt: nowIso, lastFetched: nowIso, itemCount: 2 },
        { id: 'feed-b', url: 'https://example.com/b', title: 'Feed B', addedAt: nowIso, lastFetched: nowIso, itemCount: 1 },
      ],
      items: [
        { id: 'a1', feedId: 'feed-a', title: 'A1', link: 'https://example.com/a/1', description: '', pubDate: T, author: '', read: false, fetchedAt: nowIso },
        { id: 'b1', feedId: 'feed-b', title: 'B1', link: 'https://example.com/b/1', description: '', pubDate: T, author: '', read: false, fetchedAt: nowIso },
        { id: 'a2', feedId: 'feed-a', title: 'A2', link: 'https://example.com/a/2', description: '', pubDate: T, author: '', read: false, fetchedAt: nowIso },
      ],
    }));

    fetchMock.mockResolvedValueOnce(makeResponse({
      body: makeRss('Feed A', [
        { title: 'A1', link: 'https://example.com/a/1', pubDate: T },
        { title: 'A2', link: 'https://example.com/a/2', pubDate: T },
        { title: 'A3', link: 'https://example.com/a/3', pubDate: T },
      ]),
    }));

    const res = await feeds.refreshFeed('feed-a');
    expect(res.newCount).toBe(1);
    expect((await feeds.getItems({})).map(i => i.title)).toEqual(['A1', 'B1', 'A2', 'A3']);
  });

  it('preserves global order of equal-timestamp items across feeds during single-feed refresh with trimming', async () => {
    const T = 'Mon, 18 May 2026 12:00:00 GMT';
    const T_OLD = 'Sun, 17 May 2026 12:00:00 GMT';
    const nowIso = '2026-05-18T12:00:00.000Z';
    const makeRss = (title, items) =>
      `<rss version="2.0"><channel><title>${title}</title>${items.map(i => `<item><title>${i.title}</title><link>${i.link}</link><pubDate>${i.pubDate}</pubDate></item>`).join('')}</channel></rss>`;

    // Feed A at cap (98 items at T + 2 older items at T_OLD) interleaved with Feed B at T.
    // Adding 3 equal-date items (A_new_1, A_new_2, A_new_3) trims both older items and A_new_3.
    const seededItems = [];
    for (let i = 0; i < 3; i++) {
      seededItems.push(
        { id: `a-${i}`, feedId: 'feed-a', title: `A${i}`, link: `https://example.com/a/${i}`, description: '', pubDate: T, author: '', read: false, fetchedAt: nowIso },
        { id: `b-${i}`, feedId: 'feed-b', title: `B${i}`, link: `https://example.com/b/${i}`, description: '', pubDate: T, author: '', read: false, fetchedAt: nowIso },
      );
    }
    for (let i = 3; i < 98; i++) {
      seededItems.push(
        { id: `a-${i}`, feedId: 'feed-a', title: `A${i}`, link: `https://example.com/a/${i}`, description: '', pubDate: T, author: '', read: false, fetchedAt: nowIso },
      );
    }
    seededItems.push(
      { id: 'a-old-1', feedId: 'feed-a', title: 'A_old_1', link: 'https://example.com/a/old-1', description: '', pubDate: T_OLD, author: '', read: false, fetchedAt: nowIso },
      { id: 'a-old-2', feedId: 'feed-a', title: 'A_old_2', link: 'https://example.com/a/old-2', description: '', pubDate: T_OLD, author: '', read: false, fetchedAt: nowIso },
    );

    writeFileSync(join(tmpRoot, 'feeds.json'), JSON.stringify({
      feeds: [
        { id: 'feed-a', url: 'https://example.com/a', title: 'Feed A', addedAt: nowIso, lastFetched: nowIso, itemCount: 100 },
        { id: 'feed-b', url: 'https://example.com/b', title: 'Feed B', addedAt: nowIso, lastFetched: nowIso, itemCount: 3 },
      ],
      items: seededItems,
    }));

    const existingFeedAItems = seededItems.filter(i => i.feedId === 'feed-a');
    fetchMock.mockResolvedValueOnce(makeResponse({
      body: makeRss('Feed A', [
        ...existingFeedAItems,
        { title: 'A_new_1', link: 'https://example.com/a/new-1', pubDate: T },
        { title: 'A_new_2', link: 'https://example.com/a/new-2', pubDate: T },
        { title: 'A_new_3', link: 'https://example.com/a/new-3', pubDate: T },
      ]),
    }));

    const res = await feeds.refreshFeed('feed-a');
    expect(res.feed.itemCount).toBe(100);
    const titles = (await feeds.getItems({})).map(i => i.title);
    expect(titles).toHaveLength(103);
    expect(titles.slice(0, 6)).toEqual(['A0', 'B0', 'A1', 'B1', 'A2', 'B2']);
    expect(titles.slice(-2)).toEqual(['A_new_1', 'A_new_2']);
    expect(titles).not.toContain('A_old_1');
    expect(titles).not.toContain('A_old_2');
    expect(titles).not.toContain('A_new_3');
  });
});

describe('refreshAllFeeds', () => {
  it('refreshes every subscribed feed in parallel and counts new items', async () => {
    fetchMock.mockResolvedValueOnce(makeResponse({ body: RSS_FIXTURE }));
    const a = (await feeds.addFeed('https://example.com/rss')).feed;
    fetchMock.mockResolvedValueOnce(makeResponse({ body: ATOM_FIXTURE }));
    const b = (await feeds.addFeed('https://example.com/atom')).feed;

    const A_NEXT = RSS_FIXTURE.replace(
      '</channel></rss>',
      `<item><title>RSS New</title><link>https://example.com/posts/N</link></item></channel></rss>`,
    );
    const B_NEXT = ATOM_FIXTURE.replace(
      '</feed>',
      `<entry><title>Atom New</title><link href="https://example.com/atom/N"/><updated>2026-05-20T12:00:00Z</updated></entry></feed>`,
    );

    // Deferred-promise pattern: each fetch parks until externally resolved.
    // If refreshAllFeeds were serial, fetch B wouldn't start before A resolved,
    // so resolving A first and asserting B is in-flight pins true parallelism.
    let resolveA;
    let resolveB;
    const aFetch = new Promise(r => { resolveA = r; });
    const bFetch = new Promise(r => { resolveB = r; });
    fetchMock.mockImplementation((url) =>
      url.includes('/atom') ? bFetch : aFetch,
    );

    fetchMock.mockClear();
    const refreshPromise = feeds.refreshAllFeeds();
    await new Promise(r => setImmediate(r));
    expect(fetchMock).toHaveBeenCalledTimes(2);

    resolveA(makeResponse({ body: A_NEXT }));
    resolveB(makeResponse({ body: B_NEXT }));
    const result = await refreshPromise;
    expect(result).toMatchObject({ refreshed: 2, newItems: 2, failures: 0 });
    expect((await feeds.getItems({ feedId: a.id })).map(i => i.title)).toContain('RSS New');
    expect((await feeds.getItems({ feedId: b.id })).map(i => i.title)).toContain('Atom New');
  });

  it('counts failures separately when a feed cannot be fetched', async () => {
    fetchMock.mockResolvedValueOnce(makeResponse({ body: RSS_FIXTURE }));
    await feeds.addFeed('https://example.com/rss');
    fetchMock.mockResolvedValue(null);
    const result = await feeds.refreshAllFeeds();
    expect(result.failures).toBe(1);
    expect(result.newItems).toBe(0);
  });

  it('leaves failed feeds and their items untouched while merging succeeded feeds newest-first', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-19T10:00:00Z'));
    fetchMock.mockResolvedValueOnce(makeResponse({ body: RSS_FIXTURE }));
    const okFeed = (await feeds.addFeed('https://example.com/ok')).feed;
    fetchMock.mockResolvedValueOnce(makeResponse({ body: ATOM_FIXTURE }));
    const failFeed = (await feeds.addFeed('https://example.com/fail')).feed;

    const failBefore = (await feeds.getFeeds()).find(f => f.id === failFeed.id);
    const failItemsBefore = await feeds.getItems({ feedId: failFeed.id });

    vi.setSystemTime(new Date('2026-05-20T15:00:00Z'));
    const OK_NEXT = RSS_FIXTURE
      .replace('<title>Example Feed</title>', '<title>Example Feed Updated</title>')
      .replace(
        '</channel></rss>',
        `<item><title>Brand New</title><link>https://example.com/posts/3</link><pubDate>Wed, 20 May 2026 14:00:00 GMT</pubDate></item></channel></rss>`,
      );
    fetchMock.mockImplementation((url) =>
      Promise.resolve(url.includes('/ok') ? makeResponse({ body: OK_NEXT }) : null),
    );

    const result = await feeds.refreshAllFeeds();
    expect(result).toEqual({ refreshed: 2, newItems: 1, failures: 1 });

    const allFeeds = await feeds.getFeeds();
    const okAfter = allFeeds.find(f => f.id === okFeed.id);
    const failAfter = allFeeds.find(f => f.id === failFeed.id);
    expect(okAfter).toMatchObject({ title: 'Example Feed Updated', itemCount: 3, unreadCount: 3 });
    expect(okAfter.lastFetched).not.toBe(okFeed.lastFetched);
    expect(failAfter).toEqual(failBefore);
    expect(await feeds.getItems({ feedId: failFeed.id })).toEqual(failItemsBefore);

    const allItems = await feeds.getItems({});
    expect(allItems).toHaveLength(5);
    expect(allItems[0].title).toBe('Brand New');
    const keys = allItems.map(i => Date.parse(i.pubDate) || Date.parse(i.fetchedAt) || 0);
    for (let i = 1; i < keys.length; i++) {
      expect(keys[i - 1]).toBeGreaterThanOrEqual(keys[i]);
    }
  });

  it('skips a feed removed concurrently during fetch without re-inserting orphan items', async () => {
    fetchMock.mockResolvedValueOnce(makeResponse({ body: RSS_FIXTURE }));
    const keepFeed = (await feeds.addFeed('https://example.com/keep')).feed;
    fetchMock.mockResolvedValueOnce(makeResponse({ body: ATOM_FIXTURE }));
    const dropFeed = (await feeds.addFeed('https://example.com/drop')).feed;

    const KEEP_NEXT = RSS_FIXTURE.replace(
      '</channel></rss>',
      `<item><title>Keep New</title><link>https://example.com/posts/new</link><pubDate>Wed, 20 May 2026 10:00:00 GMT</pubDate></item></channel></rss>`,
    );
    const DROP_NEXT = ATOM_FIXTURE.replace(
      '</feed>',
      `<entry><title>Orphan</title><link href="https://example.com/atom/orphan"/><updated>2026-05-20T12:00:00Z</updated></entry></feed>`,
    );

    fetchMock.mockImplementation(async (url) => {
      if (url.includes('/drop')) {
        await feeds.removeFeed(dropFeed.id);
        return makeResponse({ body: DROP_NEXT });
      }
      return makeResponse({ body: KEEP_NEXT });
    });

    const result = await feeds.refreshAllFeeds();
    expect(result).toEqual({ refreshed: 1, newItems: 1, failures: 0 });
    expect(await feeds.getFeeds()).toHaveLength(1);
    expect(await feeds.getItems({ feedId: dropFeed.id })).toEqual([]);
    const allItems = await feeds.getItems({});
    expect(allItems).toHaveLength(3);
    expect(allItems.every(i => i.feedId === keepFeed.id)).toBe(true);
  });

  it('repairs entity-encoded links in place during bulk refresh while preserving cross-feed sort order', async () => {
    const rssWithLink = (title, link, pubDate) =>
      `<rss version="2.0"><channel><title>${title}</title><item><title>Item ${title}</title><link>${link}</link><pubDate>${pubDate}</pubDate></item></channel></rss>`;

    fetchMock.mockResolvedValueOnce(makeResponse({
      body: rssWithLink('Feed A', 'https://example.com/a?x=1&amp;amp;y=2', 'Mon, 18 May 2026 10:00:00 GMT'),
    }));
    const feedA = (await feeds.addFeed('https://example.com/a')).feed;

    fetchMock.mockResolvedValueOnce(makeResponse({
      body: rssWithLink('Feed B', 'https://example.com/b?x=1&amp;y=2', 'Tue, 19 May 2026 10:00:00 GMT'),
    }));
    await feeds.addFeed('https://example.com/b');

    fetchMock.mockImplementation(async (url) => {
      if (url.includes('/a')) {
        return makeResponse({ body: rssWithLink('Feed A', 'https://example.com/a?x=1&amp;y=2', 'Mon, 18 May 2026 10:00:00 GMT') });
      }
      return makeResponse({ body: rssWithLink('Feed B', 'https://example.com/b?x=1&amp;y=2', 'Tue, 19 May 2026 10:00:00 GMT') });
    });

    const result = await feeds.refreshAllFeeds();
    expect(result).toEqual({ refreshed: 2, newItems: 0, failures: 0 });
    expect((await feeds.getItems({ feedId: feedA.id })).map(i => i.link)).toEqual(['https://example.com/a?x=1&y=2']);
    // Cross-feed newest-first order must remain intact even when totalNew === 0
    const allItems = await feeds.getItems({});
    expect(allItems.map(i => i.title)).toEqual(['Item Feed B', 'Item Feed A']);
  });

  it('enforces MAX_ITEMS_PER_FEED trimming and alreadyDropped across multiple feeds during bulk refresh', async () => {
    const makeRss = (feedIdx, indices) => {
      const items = indices.map((n) =>
        `<item><title>F${feedIdx} P${n}</title><link>https://example.com/f${feedIdx}/${n}</link><pubDate>${new Date(Date.UTC(2026, 0, 1 + n, feedIdx)).toUTCString()}</pubDate></item>`,
      );
      return `<rss version="2.0"><channel><title>Feed ${feedIdx}</title>${items.join('')}</channel></rss>`;
    };

    const initialIndices = Array.from({ length: 100 }, (_, i) => i + 10); // 10..109
    const subscribed = [];
    for (let f = 0; f < 3; f++) {
      fetchMock.mockResolvedValueOnce(makeResponse({ body: makeRss(f, initialIndices) }));
      subscribed.push((await feeds.addFeed(`https://example.com/feed-${f}`)).feed);
    }

    // Feed 0 gets 5 newer items (110..114) and 2 older already-dropped items (1..2).
    // Feed 1 gets only older already-dropped items (1..3) -> 0 new.
    // Feed 2 gets 3 newer items (110..112).
    fetchMock.mockImplementation(async (url) => {
      if (url.endsWith('/feed-0')) return makeResponse({ body: makeRss(0, [1, 2, ...initialIndices, 110, 111, 112, 113, 114]) });
      if (url.endsWith('/feed-1')) return makeResponse({ body: makeRss(1, [1, 2, 3, ...initialIndices]) });
      return makeResponse({ body: makeRss(2, [...initialIndices, 110, 111, 112]) });
    });

    const result = await feeds.refreshAllFeeds();
    expect(result).toEqual({ refreshed: 3, newItems: 8, failures: 0 });

    const allFeeds = await feeds.getFeeds();
    for (const f of allFeeds) {
      expect(f.itemCount).toBe(100);
    }

    const f0Links = (await feeds.getItems({ feedId: subscribed[0].id })).map(i => i.link);
    expect(f0Links).toHaveLength(100);
    expect(f0Links[0]).toBe('https://example.com/f0/114');
    expect(f0Links).not.toContain('https://example.com/f0/1');
    expect(f0Links).not.toContain('https://example.com/f0/10');

    const f1Links = (await feeds.getItems({ feedId: subscribed[1].id })).map(i => i.link);
    expect(f1Links).toHaveLength(100);
    expect(f1Links).not.toContain('https://example.com/f1/1');

    const allItems = await feeds.getItems({});
    expect(allItems).toHaveLength(300);
    const keys = allItems.map(i => Date.parse(i.pubDate));
    for (let i = 1; i < keys.length; i++) {
      expect(keys[i - 1]).toBeGreaterThanOrEqual(keys[i]);
    }
  });

  it('merges and sorts a 50-feed bulk refresh without quadratic slowdown', async () => {
    const FEED_COUNT = 50;
    const EXISTING_PER_FEED = 100;
    const NEW_PER_FEED = 5;
    const baseMs = Date.UTC(2026, 0, 1);
    const makeXml = (f, count, startIdx) => {
      const items = [];
      for (let i = 0; i < count; i++) {
        const idx = startIdx + i;
        const pub = new Date(baseMs + (idx * FEED_COUNT + f) * 60_000).toUTCString();
        items.push(`<item><title>F${f}-${idx}</title><link>https://example.com/b/${f}/${idx}</link><pubDate>${pub}</pubDate></item>`);
      }
      return `<rss version="2.0"><channel><title>Bulk ${f}</title>${items.join('')}</channel></rss>`;
    };

    const { writeFileSync } = await import('node:fs');
    const seededFeeds = [];
    const seededItems = [];
    const nowIso = new Date().toISOString();
    for (let f = 0; f < FEED_COUNT; f++) {
      const feedId = `bulk-feed-${f}`;
      seededFeeds.push({
        id: feedId,
        url: `https://example.com/bulk/${f}`,
        title: `Bulk ${f}`,
        addedAt: nowIso,
        lastFetched: nowIso,
        itemCount: EXISTING_PER_FEED,
      });
      for (let i = 0; i < EXISTING_PER_FEED; i++) {
        seededItems.push({
          id: `item-${f}-${i}`,
          feedId,
          title: `F${f}-${i}`,
          link: `https://example.com/b/${f}/${i}`,
          description: '',
          pubDate: new Date(baseMs + (i * FEED_COUNT + f) * 60_000).toUTCString(),
          author: '',
          read: false,
          fetchedAt: nowIso,
        });
      }
    }
    writeFileSync(join(tmpRoot, 'feeds.json'), JSON.stringify({ feeds: seededFeeds, items: seededItems }));

    const payloads = new Map();
    for (let f = 0; f < FEED_COUNT; f++) {
      payloads.set(`https://example.com/bulk/${f}`, makeXml(f, EXISTING_PER_FEED + NEW_PER_FEED, 0));
    }
    fetchMock.mockImplementation(async (url) => makeResponse({ body: payloads.get(url) }));

    const started = performance.now();
    const result = await feeds.refreshAllFeeds();
    const elapsedMs = performance.now() - started;

    expect(result).toEqual({
      refreshed: FEED_COUNT,
      newItems: FEED_COUNT * NEW_PER_FEED,
      failures: 0,
    });
    expect(elapsedMs).toBeLessThan(2000);
    const allItems = await feeds.getItems({});
    expect(allItems).toHaveLength(FEED_COUNT * EXISTING_PER_FEED);
    const keys = allItems.map(i => Date.parse(i.pubDate));
    for (let i = 1; i < keys.length; i++) {
      expect(keys[i - 1]).toBeGreaterThanOrEqual(keys[i]);
    }
  });

  it('preserves global order of equal-timestamp items across feeds during bulk refresh', async () => {
    const T = 'Mon, 18 May 2026 12:00:00 GMT';
    const nowIso = '2026-05-18T12:00:00.000Z';
    const makeRss = (title, items) =>
      `<rss version="2.0"><channel><title>${title}</title>${items.map(i => `<item><title>${i.title}</title><link>${i.link}</link><pubDate>${i.pubDate}</pubDate></item>`).join('')}</channel></rss>`;

    // Existing global order A1, B1, A2 all sharing the same timestamp T
    writeFileSync(join(tmpRoot, 'feeds.json'), JSON.stringify({
      feeds: [
        { id: 'feed-a', url: 'https://example.com/a', title: 'Feed A', addedAt: nowIso, lastFetched: nowIso, itemCount: 2 },
        { id: 'feed-b', url: 'https://example.com/b', title: 'Feed B', addedAt: nowIso, lastFetched: nowIso, itemCount: 1 },
      ],
      items: [
        { id: 'a1', feedId: 'feed-a', title: 'A1', link: 'https://example.com/a/1', description: '', pubDate: T, author: '', read: false, fetchedAt: nowIso },
        { id: 'b1', feedId: 'feed-b', title: 'B1', link: 'https://example.com/b/1', description: '', pubDate: T, author: '', read: false, fetchedAt: nowIso },
        { id: 'a2', feedId: 'feed-a', title: 'A2', link: 'https://example.com/a/2', description: '', pubDate: T, author: '', read: false, fetchedAt: nowIso },
      ],
    }));

    fetchMock.mockImplementation(async (url) => {
      if (url.endsWith('/a')) {
        return makeResponse({
          body: makeRss('Feed A', [
            { title: 'A1', link: 'https://example.com/a/1', pubDate: T },
            { title: 'A2', link: 'https://example.com/a/2', pubDate: T },
            { title: 'A3', link: 'https://example.com/a/3', pubDate: T },
            { title: 'A4', link: 'https://example.com/a/4', pubDate: T },
          ]),
        });
      }
      return makeResponse({
        body: makeRss('Feed B', [
          { title: 'B1', link: 'https://example.com/b/1', pubDate: T },
          { title: 'B2', link: 'https://example.com/b/2', pubDate: T },
        ]),
      });
    });

    const res = await feeds.refreshAllFeeds();
    expect(res).toEqual({ refreshed: 2, newItems: 3, failures: 0 });
    expect((await feeds.getItems({})).map(i => i.title)).toEqual(['A1', 'B1', 'A2', 'A3', 'A4', 'B2']);
  });

  it('preserves global order of equal-timestamp items across feeds during bulk refresh with trimming', async () => {
    const T = 'Mon, 18 May 2026 12:00:00 GMT';
    const T_OLD = 'Sun, 17 May 2026 12:00:00 GMT';
    const nowIso = '2026-05-18T12:00:00.000Z';
    const makeRss = (title, items) =>
      `<rss version="2.0"><channel><title>${title}</title>${items.map(i => `<item><title>${i.title}</title><link>${i.link}</link><pubDate>${i.pubDate}</pubDate></item>`).join('')}</channel></rss>`;

    // Feed A at cap (98 items at T + 2 older items at T_OLD) interleaved with Feed B at T.
    // Feed A adds 3 equal-date items (trims both older items and A_new_3); Feed B adds B_new_1 at T.
    const seededItems = [];
    for (let i = 0; i < 3; i++) {
      seededItems.push(
        { id: `a-${i}`, feedId: 'feed-a', title: `A${i}`, link: `https://example.com/a/${i}`, description: '', pubDate: T, author: '', read: false, fetchedAt: nowIso },
        { id: `b-${i}`, feedId: 'feed-b', title: `B${i}`, link: `https://example.com/b/${i}`, description: '', pubDate: T, author: '', read: false, fetchedAt: nowIso },
      );
    }
    for (let i = 3; i < 98; i++) {
      seededItems.push(
        { id: `a-${i}`, feedId: 'feed-a', title: `A${i}`, link: `https://example.com/a/${i}`, description: '', pubDate: T, author: '', read: false, fetchedAt: nowIso },
      );
    }
    seededItems.push(
      { id: 'a-old-1', feedId: 'feed-a', title: 'A_old_1', link: 'https://example.com/a/old-1', description: '', pubDate: T_OLD, author: '', read: false, fetchedAt: nowIso },
      { id: 'a-old-2', feedId: 'feed-a', title: 'A_old_2', link: 'https://example.com/a/old-2', description: '', pubDate: T_OLD, author: '', read: false, fetchedAt: nowIso },
    );

    writeFileSync(join(tmpRoot, 'feeds.json'), JSON.stringify({
      feeds: [
        { id: 'feed-a', url: 'https://example.com/a', title: 'Feed A', addedAt: nowIso, lastFetched: nowIso, itemCount: 100 },
        { id: 'feed-b', url: 'https://example.com/b', title: 'Feed B', addedAt: nowIso, lastFetched: nowIso, itemCount: 3 },
      ],
      items: seededItems,
    }));

    const existingFeedAItems = seededItems.filter(i => i.feedId === 'feed-a');
    const existingFeedBItems = seededItems.filter(i => i.feedId === 'feed-b');
    fetchMock.mockImplementation(async (url) => {
      if (url.endsWith('/a')) {
        return makeResponse({
          body: makeRss('Feed A', [
            ...existingFeedAItems,
            { title: 'A_new_1', link: 'https://example.com/a/new-1', pubDate: T },
            { title: 'A_new_2', link: 'https://example.com/a/new-2', pubDate: T },
            { title: 'A_new_3', link: 'https://example.com/a/new-3', pubDate: T },
          ]),
        });
      }
      return makeResponse({
        body: makeRss('Feed B', [
          ...existingFeedBItems,
          { title: 'B_new_1', link: 'https://example.com/b/new-1', pubDate: T },
        ]),
      });
    });

    const res = await feeds.refreshAllFeeds();
    expect(res).toEqual({ refreshed: 2, newItems: 4, failures: 0 });
    const titles = (await feeds.getItems({})).map(i => i.title);
    expect(titles).toHaveLength(104);
    expect(titles.slice(0, 6)).toEqual(['A0', 'B0', 'A1', 'B1', 'A2', 'B2']);
    expect(titles.slice(-3)).toEqual(['A_new_1', 'A_new_2', 'B_new_1']);
    expect(titles).not.toContain('A_old_1');
    expect(titles).not.toContain('A_old_2');
    expect(titles).not.toContain('A_new_3');
  });
});

const seedTwoFeeds = async () => {
  fetchMock.mockResolvedValueOnce(makeResponse({ body: RSS_FIXTURE }));
  const a = (await feeds.addFeed('https://example.com/rss')).feed;
  fetchMock.mockResolvedValueOnce(makeResponse({ body: ATOM_FIXTURE }));
  const b = (await feeds.addFeed('https://example.com/atom')).feed;
  return { feedA: a, feedB: b };
};

describe('getItems', () => {
  let feedA;

  beforeEach(async () => {
    ({ feedA } = await seedTwoFeeds());
  });

  it('filters by feedId', async () => {
    const aItems = await feeds.getItems({ feedId: feedA.id });
    expect(aItems).toHaveLength(2);
    expect(aItems.every(i => i.feedId === feedA.id)).toBe(true);
  });

  it('filters unread-only', async () => {
    const items = await feeds.getItems({});
    await feeds.markItemRead(items[0].id);
    const unread = await feeds.getItems({ unreadOnly: true });
    expect(unread).toHaveLength(3);
    expect(unread.every(i => !i.read)).toBe(true);
  });

  it('paginates via limit + offset', async () => {
    expect(await feeds.getItems({ limit: 2 })).toHaveLength(2);
    expect(await feeds.getItems({ limit: 2, offset: 2 })).toHaveLength(2);
    expect(await feeds.getItems({ limit: 10, offset: 4 })).toHaveLength(0);
  });

  it('returns items newest-first across feeds', async () => {
    const items = await feeds.getItems({});
    const dates = items.map(i => Date.parse(i.pubDate || i.fetchedAt));
    for (let i = 1; i < dates.length; i++) {
      expect(dates[i - 1]).toBeGreaterThanOrEqual(dates[i]);
    }
  });
});

describe('markItemRead / markAllRead', () => {
  it('marks a single item read', async () => {
    fetchMock.mockResolvedValueOnce(makeResponse({ body: RSS_FIXTURE }));
    await feeds.addFeed('https://example.com/rss');
    const [item] = await feeds.getItems({});
    expect(await feeds.markItemRead(item.id)).toEqual({ updated: true });
    expect((await feeds.getItems({ unreadOnly: true })).find(i => i.id === item.id)).toBeUndefined();
  });

  it('returns an error for an unknown item id', async () => {
    expect(await feeds.markItemRead('missing')).toEqual({ error: 'Item not found' });
  });

  it('marks every item read with no scope', async () => {
    await seedTwoFeeds();
    const result = await feeds.markAllRead();
    expect(result.marked).toBe(4);
    expect(await feeds.getItems({ unreadOnly: true })).toHaveLength(0);
  });

  it('marks only the scoped feed when feedId is provided', async () => {
    const { feedA } = await seedTwoFeeds();
    const result = await feeds.markAllRead(feedA.id);
    expect(result.marked).toBe(2);
    expect(await feeds.getItems({ unreadOnly: true })).toHaveLength(2);
  });
});

describe('getFeeds — unread counts', () => {
  it('reports per-feed unread counts in O(items)', async () => {
    fetchMock.mockResolvedValueOnce(makeResponse({ body: RSS_FIXTURE }));
    const { feed } = await feeds.addFeed('https://example.com/rss');
    const items = await feeds.getItems({ feedId: feed.id });
    await feeds.markItemRead(items[0].id);
    const [info] = await feeds.getFeeds();
    expect(info.unreadCount).toBe(1);
  });
});

describe('getFeedStats', () => {
  it('aggregates totals across feeds', async () => {
    const { feedA, feedB } = await seedTwoFeeds();
    const stats = await feeds.getFeedStats();
    expect(stats.totalFeeds).toBe(2);
    expect(stats.totalItems).toBe(4);
    expect(stats.unreadItems).toBe(4);
    // Every feed with unread items is surfaced, sorted by unread count desc.
    expect(stats.topUnread).toHaveLength(2);
    expect(stats.topUnread.map(f => f.id).sort()).toEqual([feedA.id, feedB.id].sort());
    expect(stats.topUnread.every(f => f.unread === 2)).toBe(true);
  });

  it('excludes fully-read feeds and ranks by unread count', async () => {
    const { feedA } = await seedTwoFeeds();
    // Mark every item in feedA read so it drops out of topUnread entirely.
    for (const item of await feeds.getItems({ feedId: feedA.id })) {
      await feeds.markItemRead(item.id);
    }
    const stats = await feeds.getFeedStats();
    expect(stats.unreadItems).toBe(2);
    expect(stats.topUnread).toHaveLength(1);
    expect(stats.topUnread[0].id).not.toBe(feedA.id);
    expect(stats.topUnread[0].unread).toBe(2);
  });
});

describe('extractTag', () => {
  it('reads attributed, CDATA-wrapped and case-folded tags like the regex did', () => {
    const { extractTag } = feeds.__testing;
    expect(extractTag('<title type="html">  Hello  </title>', 'title')).toBe('Hello');
    expect(extractTag('<title>\n<![CDATA[ A & B ]]>\n</TITLE>', 'title')).toBe('A & B');
    expect(extractTag('<titles>no</titles><title>yes</title>', 'title')).toBe('yes');
    expect(extractTag('<dc:creator>Ann</dc:creator>', 'dc:creator')).toBe('Ann');
    expect(extractTag('<title>never closed', 'title')).toBe('');
    expect(extractTag('<title>\u0130</title>', 'title')).toBe('\u0130');
  });

  it('does not backtrack on an unclosed tag padded with whitespace', () => {
    const { extractTag } = feeds.__testing;
    const started = performance.now();
    expect(extractTag('<title>' + ' '.repeat(200_000), 'title')).toBe('');
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('sortItemsNewestFirst', () => {
  it('computes Date.parse once per dated item via Schwartzian transform and preserves ties/undated order', () => {
    const { sortItemsNewestFirst } = feeds.__testing;
    const items = Array.from({ length: 200 }, (_, i) => ({
      id: `i-${i}`,
      pubDate: new Date(Date.UTC(2026, 0, 1 + (i % 50))).toUTCString(),
      fetchedAt: '2026-01-01T00:00:00Z',
    }));
    items.push(
      { id: 'undated-1', pubDate: '', fetchedAt: '' },
      { id: 'undated-2', pubDate: 'invalid', fetchedAt: '' },
    );

    const parseSpy = vi.spyOn(Date, 'parse');
    sortItemsNewestFirst(items);
    // 200 dated items call Date.parse once; 2 undated items fall back to fetchedAt (2 calls each) = 204 total,
    // far below the O(N log N) comparator calls (~2,500+).
    expect(parseSpy.mock.calls.length).toBe(204);
    parseSpy.mockRestore();

    // Verify newest-first order and undated items at the end preserving relative order
    expect(items.slice(-2).map(i => i.id)).toEqual(['undated-1', 'undated-2']);
    for (let i = 1; i < items.length - 2; i++) {
      expect(Date.parse(items[i - 1].pubDate)).toBeGreaterThanOrEqual(Date.parse(items[i].pubDate));
    }
  });
});
