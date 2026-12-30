/**
 * Pinterest importer orchestration tests. The network (safeUrlFetch), the board
 * store (db.js), disk (fs/promises + fileUtils), and the federation emit are
 * mocked; the real pure parser (pinterestFeed) runs so the feed→pin→item
 * pipeline is exercised end to end without a DB or network.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MAX_ITEMS_PER_BOARD } from '../../lib/moodBoardValidation.js';

const store = {
  getBoard: vi.fn(),
  setPinterestLink: vi.fn(),
  healPinterestFeed: vi.fn(),
  clearPinterestLink: vi.fn(),
  appendPinterestItems: vi.fn(),
};
vi.mock('./db.js', () => store);

const net = { fetchPublicText: vi.fn(), fetchPublicBinary: vi.fn(), resolvePublicUrl: vi.fn() };
vi.mock('../../lib/safeUrlFetch.js', () => net);

// The browser board read has its own tests (privatePinterest.test.js).
const readPinterestBoard = vi.fn();
vi.mock('./pinterestPage.js', () => ({ readPinterestBoard }));

const emitRecordUpdated = vi.fn();
vi.mock('../externalMediaCollection.js', () => ({ fileExternalMedia: vi.fn() }));
vi.mock('../sharing/recordEvents.js', () => ({ emitRecordUpdated: (...a) => emitRecordUpdated(...a) }));

const writeFile = vi.fn();
vi.mock('node:fs/promises', () => ({ writeFile: (...a) => writeFile(...a) }));
// Keep the real detectImageFormat (byte-sniffing) — only override PATHS/ensureDir.
vi.mock('../../lib/fileUtils.js', async (importOriginal) => ({
  ...(await importOriginal()),
  PATHS: { images: '/tmp/imgs' },
  ensureDir: vi.fn(),
}));

const { ServerError } = await import('../../lib/errorHandler.js');
const { linkPinterestBoard, unlinkPinterestBoard, syncPinterestBoard } = await import('./pinterest.js');

const browserError = () => new ServerError('Sign in to Pinterest in the PortOS browser, then try again', {
  status: 401, code: 'PINTEREST_LOGIN_REQUIRED',
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  // Most cases below exercise the public-feed fallback.
  readPinterestBoard.mockRejectedValue(browserError());
});

const feedXml = (...pins) => `<rss><channel>${pins.map((p) => `
  <item>
    <title>${p.title}</title>
    <link>${p.link}</link>
    <description><![CDATA[<img src="${p.img}">]]></description>
  </item>`).join('')}</channel></rss>`;

const PIN1 = { title: 'one', link: 'https://www.pinterest.com/pin/1/', img: 'https://i.pinimg.com/236x/a.jpg' };
const PIN2 = { title: 'two', link: 'https://www.pinterest.com/pin/2/', img: 'https://i.pinimg.com/236x/b.jpg' };

describe('linkPinterestBoard', () => {
  it('resolves a share link, stores the canonical feed and syncs its pins', async () => {
    net.resolvePublicUrl.mockResolvedValue('https://www.pinterest.com/example/board/?invite_code=example');
    store.setPinterestLink.mockImplementation(async (id, pinterest) => ({ id, items: [], pinterest }));
    const linked = await linkPinterestBoard('mb-1', { url: 'https://pin.it/example' });
    expect(linked.pinterest).toEqual({
      feedUrl: 'https://www.pinterest.com/example/board.rss',
      boardUrl: 'https://www.pinterest.com/example/board/',
    });
    const [, policy] = net.resolvePublicUrl.mock.calls[0];
    expect(policy).toMatchObject({ blockPrivate: true, timeoutMs: 8000, maxRedirects: 3 });
    expect(policy.allowUrl(new URL('https://api.pinterest.com/url_shortener/example/redirect/'))).toBe(true);
    expect(policy.allowUrl(new URL('https://pinterest.com.evil.com/example/board/'))).toBe(false);
    store.getBoard.mockResolvedValue(linked);
    net.fetchPublicText.mockResolvedValue(feedXml(PIN1));
    net.fetchPublicBinary.mockResolvedValue({ buffer: Buffer.from([0xff, 0xd8, 0xff, 0x00]) });
    store.appendPinterestItems.mockImplementation(async (_id, imported) => ({ board: linked, added: imported.length }));
    expect(await syncPinterestBoard('mb-1')).toMatchObject({ added: 1, found: 1 });
    expect(net.fetchPublicText).toHaveBeenCalledWith(linked.pinterest.feedUrl, expect.anything());
    expect(store.appendPinterestItems.mock.calls[0][1][0]).toMatchObject({ source: PIN1.link });
  });

  it.each([
    ['pin', 'https://www.pinterest.com/pin/123/'],
    ['unrelated host', 'https://example.com/example/board/'],
    ['unresolved share', null],
  ])('rejects a share link resolving to %s without storing a link', async (_label, destination) => {
    net.resolvePublicUrl.mockResolvedValue(destination);
    await expect(linkPinterestBoard('mb-1', { url: 'https://pin.it/example' }))
      .rejects.toMatchObject({ status: 400, code: 'INVALID_PINTEREST_URL' });
    expect(store.setPinterestLink).not.toHaveBeenCalled();
  });

  it('normalizes the URL and stores the link', async () => {
    store.setPinterestLink.mockResolvedValue({ id: 'mb-1', pinterest: { feedUrl: 'x' } });
    await linkPinterestBoard('mb-1', { url: 'https://www.pinterest.com/jane/board/' });
    expect(store.setPinterestLink).toHaveBeenCalledWith('mb-1', {
      feedUrl: 'https://www.pinterest.com/jane/board.rss',
      boardUrl: 'https://www.pinterest.com/jane/board/',
    });
    expect(emitRecordUpdated).toHaveBeenCalledWith('moodBoard', 'mb-1');
  });

  it('rejects a non-Pinterest URL before touching the store', async () => {
    await expect(linkPinterestBoard('mb-1', { url: 'https://example.com/x' })).rejects.toMatchObject({ status: 400 });
    expect(store.setPinterestLink).not.toHaveBeenCalled();
  });
});

describe('unlinkPinterestBoard', () => {
  it('clears the link and emits', async () => {
    store.clearPinterestLink.mockResolvedValue({ id: 'mb-1' });
    await unlinkPinterestBoard('mb-1');
    expect(store.clearPinterestLink).toHaveBeenCalledWith('mb-1');
    expect(emitRecordUpdated).toHaveBeenCalledWith('moodBoard', 'mb-1');
  });
});

describe('syncPinterestBoard', () => {
  it('404s when the board is missing', async () => {
    store.getBoard.mockResolvedValue(null);
    await expect(syncPinterestBoard('mb-x')).rejects.toMatchObject({ status: 404 });
  });

  it('400s when the board is not linked', async () => {
    store.getBoard.mockResolvedValue({ id: 'mb-1', items: [] });
    await expect(syncPinterestBoard('mb-1')).rejects.toMatchObject({ status: 400, code: 'NOT_LINKED' });
  });

  // A private board has no feed: Pinterest answers nothing, or an HTML page.
  it.each([null, '<!doctype html><html></html>'])('reports the browser problem when the feed is not readable either: %s', async (feed) => {
    store.getBoard.mockResolvedValue({ id: 'mb-1', items: [], pinterest: { feedUrl: 'https://www.pinterest.com/j/b.rss' } });
    net.fetchPublicText.mockResolvedValue(feed);
    await expect(syncPinterestBoard('mb-1')).rejects.toMatchObject({ status: 401, code: 'PINTEREST_LOGIN_REQUIRED' });
    expect(store.appendPinterestItems).not.toHaveBeenCalled();
  });

  describe('through the PortOS browser', () => {
    const pin = (n) => ({ pinUrl: `https://www.pinterest.com/pin/${n}/`, imageUrl: `https://i.pinimg.com/736x/${n}.jpg`, imageUrlOriginal: '' });
    const pins = (count, from = 1) => Array.from({ length: count }, (_, i) => pin(from + i));
    const linked = (items = []) => ({
      id: 'mb-1', items, pinterest: { feedUrl: 'https://www.pinterest.com/j/b.rss', boardUrl: 'https://www.pinterest.com/j/b/' },
    });
    beforeEach(() => {
      net.fetchPublicBinary.mockResolvedValue({ buffer: Buffer.from([0xff, 0xd8, 0xff, 0x00]) });
      const saved = [];
      store.appendPinterestItems.mockImplementation(async (_id, imported) => {
        saved.push(...imported);
        return { board: { ...linked(), items: [...saved] }, added: imported.length };
      });
    });

    it('adds every new pin of a board far larger than the feed, saving as it goes', async () => {
      store.getBoard.mockResolvedValue(linked([{ source: pin(1).pinUrl }]));
      readPinterestBoard.mockResolvedValue({ pins: pins(130), pinCount: 131, complete: true });

      const result = await syncPinterestBoard('mb-1');

      expect(readPinterestBoard).toHaveBeenCalledWith('https://www.pinterest.com/j/b/');
      expect(net.fetchPublicText).not.toHaveBeenCalled();
      expect(result).toMatchObject({ added: 129, found: 131, notice: null, limited: false });
      expect(result.board.items.map((item) => item.source)).toEqual(pins(129, 2).map((p) => p.pinUrl));
      expect(store.appendPinterestItems.mock.calls.length).toBeGreaterThan(1);
    });

    it('says why only the newest pins were checked when it falls back to the feed', async () => {
      store.getBoard.mockResolvedValue(linked());
      net.fetchPublicText.mockResolvedValue(feedXml(PIN1));
      readPinterestBoard.mockRejectedValue(browserError());
      expect(await syncPinterestBoard('mb-1')).toMatchObject({
        added: 1, limited: true, notice: expect.stringContaining('Sign in to Pinterest'),
      });
    });

    it('keeps the pins it read, and says so, when Pinterest stops partway', async () => {
      store.getBoard.mockResolvedValue(linked());
      readPinterestBoard.mockResolvedValue({ pins: pins(2), pinCount: 9, complete: false });
      expect(await syncPinterestBoard('mb-1')).toMatchObject({ added: 2, found: 9, notice: expect.stringContaining('partway') });
    });

    it('fills a nearly full board and reports the pins left out', async () => {
      store.getBoard.mockResolvedValue(linked(Array.from({ length: MAX_ITEMS_PER_BOARD - 1 }, (_, i) => ({ id: `n${i}` }))));
      readPinterestBoard.mockResolvedValue({ pins: pins(3), pinCount: 3, complete: true });
      expect(await syncPinterestBoard('mb-1')).toMatchObject({ added: 1, notice: expect.stringContaining('full') });
      expect(net.fetchPublicBinary).toHaveBeenCalledTimes(1);
    });

    it('stops downloading once the board is unlinked mid-sync', async () => {
      store.getBoard.mockResolvedValue(linked());
      readPinterestBoard.mockResolvedValue({ pins: pins(130), pinCount: 130, complete: true });
      store.appendPinterestItems.mockResolvedValue({ board: { id: 'mb-1' }, added: 0, aborted: true });
      expect(await syncPinterestBoard('mb-1')).toMatchObject({ added: 0, aborted: true });
      expect(net.fetchPublicBinary).toHaveBeenCalledTimes(60);
    });

    it('joins a sync that is already running', async () => {
      store.getBoard.mockResolvedValue(linked());
      readPinterestBoard.mockResolvedValue({ pins: pins(1), pinCount: 1, complete: true });
      await Promise.all([syncPinterestBoard('mb-1'), syncPinterestBoard('mb-1')]);
      expect(readPinterestBoard).toHaveBeenCalledTimes(1);
    });
  });

  it('downloads only NEW pins, persists images, and appends them', async () => {
    store.getBoard.mockResolvedValue({
      id: 'mb-1',
      // pin 1 already on the board → should be deduped out
      items: [{ id: 'mbi-old', type: 'image', source: 'https://www.pinterest.com/pin/1/' }],
      pinterest: { feedUrl: 'https://www.pinterest.com/j/b.rss' },
    });
    net.fetchPublicText.mockResolvedValue(feedXml(PIN1, PIN2));
    // Valid JPEG magic bytes — downloadPinImage sniffs the format from the bytes.
    net.fetchPublicBinary.mockResolvedValue({ buffer: Buffer.from([0xff, 0xd8, 0xff, 0x00]), contentType: 'image/jpeg' });
    store.appendPinterestItems.mockImplementation(async (_id, imported) => ({ board: { id: 'mb-1' }, added: imported.length }));

    const result = await syncPinterestBoard('mb-1');

    // only pin 2 was downloaded (pin 1 deduped before fetching)
    expect(net.fetchPublicBinary).toHaveBeenCalledTimes(1);
    expect(net.fetchPublicBinary.mock.calls[0][0]).toBe('https://i.pinimg.com/736x/b.jpg');
    expect(writeFile).toHaveBeenCalledTimes(1);

    const [, imported] = store.appendPinterestItems.mock.calls[0];
    expect(imported).toHaveLength(1);
    expect(imported[0]).toMatchObject({ source: 'https://www.pinterest.com/pin/2/' });
    // The pin's title is someone else's text, so the import keeps none.
    expect(imported[0]).not.toHaveProperty('caption');
    expect(imported[0].imageUrl).toMatch(/^\/data\/images\/pinterest-[0-9a-f]{16}\.jpg$/);
    expect(result).toMatchObject({ added: 1, found: 2 });
    expect(emitRecordUpdated).toHaveBeenCalledWith('moodBoard', 'mb-1');
  });

  it('reports aborted (and does not emit) when the link changed mid-sync', async () => {
    store.getBoard.mockResolvedValue({ id: 'mb-1', items: [], pinterest: { feedUrl: 'https://www.pinterest.com/j/b.rss' } });
    net.fetchPublicText.mockResolvedValue(feedXml(PIN1));
    net.fetchPublicBinary.mockResolvedValue({ buffer: Buffer.from([0xff, 0xd8, 0xff, 0x00]), contentType: 'image/jpeg' });
    // store reports the locked append aborted (board was unlinked/repointed)
    store.appendPinterestItems.mockResolvedValue({ board: { id: 'mb-1' }, added: 0, aborted: true });

    const result = await syncPinterestBoard('mb-1');
    expect(result).toMatchObject({ added: 0, aborted: true });
    expect(emitRecordUpdated).not.toHaveBeenCalled();
  });

  it('forwards the fetched feed as expectedFeedUrl to the locked append', async () => {
    store.getBoard.mockResolvedValue({ id: 'mb-1', items: [], pinterest: { feedUrl: 'https://www.pinterest.com/j/b.rss' } });
    net.fetchPublicText.mockResolvedValue(feedXml(PIN1));
    net.fetchPublicBinary.mockResolvedValue({ buffer: Buffer.from([0xff, 0xd8, 0xff, 0x00]), contentType: 'image/jpeg' });
    store.appendPinterestItems.mockImplementation(async (_id, imported) => ({ board: { id: 'mb-1' }, added: imported.length }));

    await syncPinterestBoard('mb-1');
    expect(store.appendPinterestItems.mock.calls[0][2]).toMatchObject({ expectedFeedUrl: 'https://www.pinterest.com/j/b.rss' });
  });

  it('self-heals a stored section feed and syncs only that section', async () => {
    // A section link saved before section detection: feed points at the section
    // .rss (HTML, 0 pins); boardUrl retains the section path.
    store.getBoard.mockResolvedValue({
      id: 'mb-1',
      items: [],
      pinterest: { feedUrl: 'https://www.pinterest.com/j/b/sec.rss', boardUrl: 'https://www.pinterest.com/j/b/sec/' },
    });
    // The guarded heal returns the corrected, board-level feed.
    store.healPinterestFeed.mockResolvedValue({
      board: { id: 'mb-1', items: [], pinterest: { feedUrl: 'https://www.pinterest.com/j/b.rss', boardUrl: 'https://www.pinterest.com/j/b/sec/' } },
      changed: true,
    });
    readPinterestBoard.mockResolvedValue({ pins: [{ pinUrl: PIN1.link, imageUrl: PIN1.img }], pinCount: 1, complete: true });
    net.fetchPublicBinary.mockResolvedValue({ buffer: Buffer.from([0xff, 0xd8, 0xff, 0x00]), contentType: 'image/jpeg' });
    store.appendPinterestItems.mockImplementation(async (_id, imported) => ({ board: { id: 'mb-1' }, added: imported.length }));

    await syncPinterestBoard('mb-1');
    expect(store.healPinterestFeed).toHaveBeenCalledWith('mb-1', {
      fromFeedUrl: 'https://www.pinterest.com/j/b/sec.rss',
      feedUrl: 'https://www.pinterest.com/j/b.rss',
      boardUrl: 'https://www.pinterest.com/j/b/sec/',
    });
    expect(readPinterestBoard).toHaveBeenCalledWith('https://www.pinterest.com/j/b/sec/');
    // The append guard uses the healed feed and the section, whose siblings share that feed.
    expect(store.appendPinterestItems.mock.calls[0][2]).toMatchObject({
      expectedFeedUrl: 'https://www.pinterest.com/j/b.rss', expectedBoardUrl: 'https://www.pinterest.com/j/b/sec/',
    });
  });

  it('never falls back to the whole board feed for a linked section', async () => {
    store.getBoard.mockResolvedValue({
      id: 'mb-1', items: [], pinterest: { feedUrl: 'https://www.pinterest.com/j/b.rss', boardUrl: 'https://www.pinterest.com/j/b/sec/' },
    });
    net.fetchPublicText.mockResolvedValue(feedXml(PIN1));
    await expect(syncPinterestBoard('mb-1')).rejects.toMatchObject({ code: 'PINTEREST_LOGIN_REQUIRED' });
    expect(store.appendPinterestItems).not.toHaveBeenCalled();
  });

  it('aborts (no fetch) when a concurrent unlink wins the heal race', async () => {
    store.getBoard.mockResolvedValue({
      id: 'mb-1',
      items: [],
      pinterest: { feedUrl: 'https://www.pinterest.com/j/b/sec.rss', boardUrl: 'https://www.pinterest.com/j/b/sec/' },
    });
    // User unlinked concurrently: the guarded heal didn't write and the board is now unlinked.
    store.healPinterestFeed.mockResolvedValue({ board: { id: 'mb-1', items: [] }, changed: false });

    const result = await syncPinterestBoard('mb-1');
    expect(result).toMatchObject({ aborted: true, added: 0 });
    expect(net.fetchPublicText).not.toHaveBeenCalled();
    expect(store.appendPinterestItems).not.toHaveBeenCalled();
  });

  it('aborts (no fetch) when a concurrent repoint wins the heal race', async () => {
    store.getBoard.mockResolvedValue({
      id: 'mb-1',
      items: [],
      pinterest: { feedUrl: 'https://www.pinterest.com/j/b/sec.rss', boardUrl: 'https://www.pinterest.com/j/b/sec/' },
    });
    // User repointed to a DIFFERENT board mid-heal: guard didn't write; the
    // persisted feed is neither the section nor the healed board feed.
    store.healPinterestFeed.mockResolvedValue({
      board: { id: 'mb-1', items: [], pinterest: { feedUrl: 'https://www.pinterest.com/other/board.rss', boardUrl: 'https://www.pinterest.com/other/board/' } },
      changed: false,
    });

    const result = await syncPinterestBoard('mb-1');
    expect(result).toMatchObject({ aborted: true, added: 0 });
    // Must NOT silently sync the user's newly-repointed feed.
    expect(net.fetchPublicText).not.toHaveBeenCalled();
    expect(store.appendPinterestItems).not.toHaveBeenCalled();
  });

  it('skips a pin whose download returns a non-image body', async () => {
    store.getBoard.mockResolvedValue({ id: 'mb-1', items: [], pinterest: { feedUrl: 'https://www.pinterest.com/j/b.rss' } });
    net.fetchPublicText.mockResolvedValue(feedXml(PIN1));
    net.fetchPublicBinary.mockResolvedValue({ buffer: Buffer.from('<html>'), contentType: 'text/html' });
    store.appendPinterestItems.mockImplementation(async (_id, imported) => ({ board: { id: 'mb-1' }, added: imported.length }));

    const result = await syncPinterestBoard('mb-1');
    expect(writeFile).not.toHaveBeenCalled();
    expect(store.appendPinterestItems.mock.calls[0][1]).toEqual([]); // nothing imported
    expect(result.added).toBe(0);
  });
});
