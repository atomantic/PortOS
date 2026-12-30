/**
 * Pinterest importer orchestration tests. The browser board read, the network
 * (safeUrlFetch), the board store (db.js), disk (fs/promises + fileUtils), and
 * the federation emit are mocked, so no DB, browser or network is needed.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MAX_ITEMS_PER_BOARD } from '../../lib/moodBoardValidation.js';

const store = {
  getBoard: vi.fn(),
  setPinterestLink: vi.fn(),
  clearPinterestLink: vi.fn(),
  appendPinterestItems: vi.fn(),
};
vi.mock('./db.js', () => store);

const net = { fetchPublicBinary: vi.fn(), resolvePublicUrl: vi.fn() };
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

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  net.fetchPublicBinary.mockResolvedValue({ buffer: JPEG_BYTES, contentType: 'image/jpeg' });
  store.appendPinterestItems.mockImplementation(async (_id, imported) => ({ board: { id: 'mb-1' }, added: imported.length }));
});

const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0x00]);
const pin = (n) => ({
  pinUrl: `https://www.pinterest.com/pin/${n}/`, imageUrl: `https://i.pinimg.com/736x/${n}.jpg`, imageUrlOriginal: '',
});
const pins = (count, from = 1) => Array.from({ length: count }, (_, i) => pin(from + i));
const LINK = { feedUrl: 'https://www.pinterest.com/j/b.rss', boardUrl: 'https://www.pinterest.com/j/b/' };
const linked = (items = [], pinterest = LINK) => ({ id: 'mb-1', items, pinterest });
const mockListed = (listed, fields) => readPinterestBoard.mockResolvedValue({
  pins: listed, pinCount: listed.length, complete: true, capped: false, ...fields,
});

describe('linkPinterestBoard', () => {
  it('resolves a share link, stores the canonical link and syncs its pins', async () => {
    net.resolvePublicUrl.mockResolvedValue('https://www.pinterest.com/example/board/?invite_code=example');
    store.setPinterestLink.mockImplementation(async (id, pinterest) => ({ id, items: [], pinterest }));
    const board = await linkPinterestBoard('mb-1', { url: 'https://pin.it/example' });
    expect(board.pinterest).toEqual({
      feedUrl: 'https://www.pinterest.com/example/board.rss',
      boardUrl: 'https://www.pinterest.com/example/board/',
    });
    const [, policy] = net.resolvePublicUrl.mock.calls[0];
    expect(policy).toMatchObject({ blockPrivate: true, timeoutMs: 8000, maxRedirects: 3 });
    expect(policy.allowUrl(new URL('https://api.pinterest.com/url_shortener/example/redirect/'))).toBe(true);
    expect(policy.allowUrl(new URL('https://pinterest.com.evil.com/example/board/'))).toBe(false);
    store.getBoard.mockResolvedValue(board);
    mockListed(pins(1));
    expect(await syncPinterestBoard('mb-1')).toMatchObject({ added: 1, found: 1 });
    expect(readPinterestBoard).toHaveBeenCalledWith(board.pinterest.boardUrl);
    expect(store.appendPinterestItems.mock.calls[0][1][0]).toMatchObject({ source: pin(1).pinUrl });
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

  it('reports why the browser could not read the board, and saves nothing', async () => {
    store.getBoard.mockResolvedValue(linked());
    readPinterestBoard.mockRejectedValue(new ServerError('Sign in to Pinterest', { status: 401, code: 'PINTEREST_LOGIN_REQUIRED' }));
    await expect(syncPinterestBoard('mb-1')).rejects.toMatchObject({ status: 401, code: 'PINTEREST_LOGIN_REQUIRED' });
    expect(store.appendPinterestItems).not.toHaveBeenCalled();
  });

  it('downloads only NEW pins, persists images, and appends them', async () => {
    // pin 1 already on the board → should be deduped out
    store.getBoard.mockResolvedValue(linked([{ id: 'mbi-old', type: 'image', source: pin(1).pinUrl }]));
    mockListed([{ ...pin(1), title: 'one' }, { ...pin(2), title: 'two' }]);

    const result = await syncPinterestBoard('mb-1');

    // only pin 2 was downloaded (pin 1 deduped before fetching)
    expect(net.fetchPublicBinary).toHaveBeenCalledTimes(1);
    expect(net.fetchPublicBinary.mock.calls[0][0]).toBe(pin(2).imageUrl);
    expect(writeFile).toHaveBeenCalledTimes(1);

    const [, imported] = store.appendPinterestItems.mock.calls[0];
    // A pin's title is someone else's text, so the import keeps none.
    expect(imported).toEqual([{ source: pin(2).pinUrl, imageUrl: expect.stringMatching(/^\/data\/images\/pinterest-[0-9a-f]{16}\.jpg$/) }]);
    expect(result).toMatchObject({ added: 1, found: 2, notice: null });
    expect(emitRecordUpdated).toHaveBeenCalledWith('moodBoard', 'mb-1');
  });

  it('adds every pin of a large board in order, saving as it goes', async () => {
    store.getBoard.mockResolvedValue(linked());
    mockListed(pins(130), { pinCount: 131 });
    const saved = [];
    store.appendPinterestItems.mockImplementation(async (_id, imported) => {
      saved.push(...imported);
      return { board: linked([...saved]), added: imported.length };
    });

    const result = await syncPinterestBoard('mb-1');

    expect(result).toMatchObject({ added: 130, found: 131, notice: null });
    expect(result.board.items.map((item) => item.source)).toEqual(pins(130).map((p) => p.pinUrl));
    expect(store.appendPinterestItems.mock.calls.length).toBeGreaterThan(1);
  });

  it('records the check when nothing is new', async () => {
    store.getBoard.mockResolvedValue(linked([{ source: pin(1).pinUrl }]));
    mockListed(pins(1));
    expect(await syncPinterestBoard('mb-1')).toMatchObject({ added: 0, notice: null });
    expect(store.appendPinterestItems).toHaveBeenCalledExactlyOnceWith('mb-1', [], expect.objectContaining({ syncedAt: expect.any(String) }));
  });

  it.each([
    ['Pinterest stops partway', { complete: false }, 'partway'],
    ['the board lists more than a mood board holds', { capped: true }, 'full'],
  ])('keeps the pins it read, and says so, when %s', async (_label, fields, notice) => {
    store.getBoard.mockResolvedValue(linked());
    mockListed(pins(2), fields);
    expect(await syncPinterestBoard('mb-1')).toMatchObject({ added: 2, notice: expect.stringContaining(notice) });
  });

  it('fills a nearly full board and reports the pins left out', async () => {
    store.getBoard.mockResolvedValue(linked(Array.from({ length: MAX_ITEMS_PER_BOARD - 1 }, (_, i) => ({ id: `n${i}` }))));
    mockListed(pins(3));
    expect(await syncPinterestBoard('mb-1')).toMatchObject({ added: 1, notice: expect.stringContaining('full') });
    expect(net.fetchPublicBinary).toHaveBeenCalledTimes(1);
  });

  it('skips a pin whose download returns a non-image body and reports it', async () => {
    store.getBoard.mockResolvedValue(linked());
    mockListed(pins(1));
    net.fetchPublicBinary.mockResolvedValue({ buffer: Buffer.from('<html>'), contentType: 'text/html' });

    const result = await syncPinterestBoard('mb-1');
    expect(writeFile).not.toHaveBeenCalled();
    expect(store.appendPinterestItems.mock.calls[0][1]).toEqual([]); // nothing imported
    expect(result).toMatchObject({ added: 0, notice: expect.stringContaining('1 pin image') });
  });

  it('stops, and does not emit, when the link changed mid-sync', async () => {
    store.getBoard.mockResolvedValue(linked());
    mockListed(pins(130));
    // store reports the locked append aborted (board was unlinked/repointed)
    store.appendPinterestItems.mockResolvedValue({ board: { id: 'mb-1' }, added: 0, aborted: true });
    expect(await syncPinterestBoard('mb-1')).toMatchObject({ added: 0, aborted: true });
    expect(store.appendPinterestItems).toHaveBeenCalledTimes(1);
    expect(emitRecordUpdated).not.toHaveBeenCalled();
  });

  it.each([
    ['a board', LINK, LINK.boardUrl],
    ['a section, which shares its board feed', { ...LINK, boardUrl: `${LINK.boardUrl}sec/` }, `${LINK.boardUrl}sec/`],
    ['a link that holds only a feed URL', { feedUrl: LINK.feedUrl }, LINK.boardUrl],
  ])('reads %s and guards the append with its stored link', async (_label, link, readUrl) => {
    store.getBoard.mockResolvedValue(linked([], link));
    mockListed(pins(1));
    await syncPinterestBoard('mb-1');
    expect(readPinterestBoard).toHaveBeenCalledWith(readUrl);
    expect(store.appendPinterestItems.mock.calls[0][2]).toMatchObject({
      expectedFeedUrl: link.feedUrl, expectedBoardUrl: link.boardUrl ?? null,
    });
  });

  it('joins a sync that is already running', async () => {
    store.getBoard.mockResolvedValue(linked());
    mockListed(pins(1));
    await Promise.all([syncPinterestBoard('mb-1'), syncPinterestBoard('mb-1')]);
    expect(readPinterestBoard).toHaveBeenCalledTimes(1);
  });
});
