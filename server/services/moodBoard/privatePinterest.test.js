import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';

const store = vi.hoisted(() => ({
  getBoard: vi.fn(),
  appendImportedItems: vi.fn(),
}));
vi.mock('./db.js', () => store);

const browser = vi.hoisted(() => ({
  getHealthStatus: vi.fn(),
  navigateToUrlPinned: vi.fn(),
}));
vi.mock('../browserService.js', () => browser);

const fileUtils = vi.hoisted(() => ({
  ensureDir: vi.fn(),
  writeFileGuarded: vi.fn(),
  PATHS: { images: '/tmp/portos-mood-board-tests/images' },
}));
vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    PATHS: { ...original.PATHS, ...fileUtils.PATHS },
    ensureDir: (...args) => fileUtils.ensureDir(...args),
    writeFileGuarded: (...args) => fileUtils.writeFileGuarded(...args),
  };
});

const { resolvePublicUrl, fetchPublicBinary } = vi.hoisted(() => ({ resolvePublicUrl: vi.fn(), fetchPublicBinary: vi.fn() }));
vi.mock('../../lib/safeUrlFetch.js', async (importOriginal) => ({ ...(await importOriginal()), resolvePublicUrl, fetchPublicBinary }));
vi.mock('../externalMediaCollection.js', () => ({ fileExternalMedia: vi.fn() }));

const emitRecordUpdated = vi.hoisted(() => vi.fn());
vi.mock('../sharing/recordEvents.js', () => ({ emitRecordUpdated }));

vi.mock('../browser/signInTab.js', () => ({ signInTabPath: async () => '/browser/live/TAB1' }));

import { MAX_ITEMS_PER_BOARD } from '../../lib/moodBoardValidation.js';
import { importPrivatePinterestBoard } from './privatePinterest.js';

const BOARD_URL = 'https://www.pinterest.com/example-user/example-board/';
const firstPin = {
  source: 'https://www.pinterest.com/pin/9999999999999999999/',
  imageUrl: 'https://i.pinimg.com/736x/example/first.jpg',
};
const secondPin = {
  source: 'https://www.pinterest.com/pin/9999999999999999998/',
  imageUrl: 'https://i.pinimg.com/736x/example/second.jpg',
};

const LOCAL_IMAGE = /^\/data\/images\/pinterest-[0-9a-f]{16}\.jpg$/;

// What Pinterest's own page API answers for one pin.
const apiPin = ({ source, imageUrl }, fields = {}) => ({
  type: 'pin', id: source.match(/\d+/)[0], seo_url: new URL(source).pathname,
  images: { '736x': { url: imageUrl }, orig: { url: imageUrl.replace('/736x/', '/originals/') } }, ...fields,
});

/**
 * Run the shipped page script against a stand-in for Pinterest's page API.
 * `resources` maps a resource name to `(options) => ({ status, data, bookmark })`.
 */
function mockPinterest(resources, { signedIn = true, landedUrl } = {}) {
  const requests = [];
  const fetch = async (path, { headers }) => {
    const url = new URL(path);
    const resource = url.pathname.match(/^\/resource\/(\w+)Resource\/get\/$/)[1];
    const { options } = JSON.parse(url.searchParams.get('data'));
    requests.push({ resource, options });
    const { status = 200, data, bookmark } = headers['X-Pinterest-PWS-Handler'] ? resources[resource](options) : { status: 403 };
    return {
      ok: status < 400,
      json: async () => ({ client_context: { is_authenticated: signedIn }, resource_response: { data, bookmark } }),
    };
  };
  browser.getHealthStatus.mockResolvedValue({ connected: true });
  browser.navigateToUrlPinned.mockImplementation(async (url, { evaluateExpression }) => ({
    url: landedUrl ?? url,
    evalResult: structuredClone(await runInNewContext(evaluateExpression, { fetch, URLSearchParams, setTimeout: (done) => done(), location: new URL(landedUrl ?? url) })),
  }));
  return requests;
}

const boardOf = (pins, pinCount = pins.length) => ({
  Board: () => ({ data: { id: '42', pin_count: pinCount } }),
  BoardFeed: () => ({ data: pins.map((pin) => apiPin(pin)) }),
});

beforeEach(() => {
  vi.clearAllMocks();
  store.getBoard.mockResolvedValue({ id: 'mb-example', items: [] });
  store.appendImportedItems.mockImplementation(async (_id, items) => ({
    board: { id: 'mb-example', items },
    added: items.length,
  }));
  fetchPublicBinary.mockResolvedValue({ buffer: Buffer.from([0xff, 0xd8, 0xff, 0x00]) });
});

describe('importPrivatePinterestBoard', () => {
  it('opens the resolved canonical board for a share link and imports its pins', async () => {
    resolvePublicUrl.mockResolvedValue(BOARD_URL + '?invite_code=example');
    mockPinterest(boardOf([firstPin]));
    expect(await importPrivatePinterestBoard('mb-example', { url: 'https://pin.it/example' }))
      .toMatchObject({ added: 1, found: 1 });
    expect(browser.navigateToUrlPinned).toHaveBeenCalledWith(BOARD_URL, expect.anything());
    expect(store.appendImportedItems.mock.calls[0][1][0]).toMatchObject({ source: firstPin.source });
  });

  it.each(['https://www.pinterest.com/example-user/', 'https://example.com/example/board/', 'https://www.pinterest.com/pin/invalid/'])
    ('rejects an unsupported share destination before opening the browser: %s', async (destination) => {
      resolvePublicUrl.mockResolvedValue(destination);
      await expect(importPrivatePinterestBoard('mb-example', { url: 'https://pin.it/example' }))
        .rejects.toMatchObject({ status: 400, code: 'INVALID_PINTEREST_URL' });
      expect(browser.navigateToUrlPinned).not.toHaveBeenCalled();
      expect(store.appendImportedItems).not.toHaveBeenCalled();
    });

  it.each([
    'https://www.pinterest.com/pin/9999999999999999999/?tracking=example',
    'https://pin.it/example-pin',
    'http://pinterest.co.uk/pin/9999999999999999999/',
  ])('imports only the requested single Pin without changing the linked board: %s', async (url) => {
    resolvePublicUrl.mockResolvedValue(firstPin.source);
    store.getBoard.mockResolvedValue({ id: 'mb-example', items: [], pinterest: { boardUrl: BOARD_URL } });
    browser.getHealthStatus.mockResolvedValue({ connected: true });
    browser.navigateToUrlPinned.mockResolvedValue({ url: firstPin.source, evalResult: { expectedCount: 1, pins: [firstPin] } });

    expect(await importPrivatePinterestBoard('mb-example', { url })).toMatchObject({ added: 1, found: 1, skipped: 0 });
    expect(browser.navigateToUrlPinned).toHaveBeenCalledWith(firstPin.source, expect.objectContaining({ evaluateExpression: expect.any(String) }));
    expect(store.appendImportedItems).toHaveBeenCalledWith('mb-example', [{ imageUrl: expect.stringMatching(LOCAL_IMAGE), source: firstPin.source }]);
  });

  it('imports the Pin a share link lands on (/pin/<id>/sent/?invite_code=…)', async () => {
    resolvePublicUrl.mockResolvedValue(`${firstPin.source}sent/?invite_code=example&sender=example&sfo=1`);
    browser.getHealthStatus.mockResolvedValue({ connected: true });
    browser.navigateToUrlPinned.mockResolvedValue({ url: firstPin.source, evalResult: { expectedCount: 1, pins: [firstPin] } });

    expect(await importPrivatePinterestBoard('mb-example', { url: 'https://pin.it/example-pin' }))
      .toMatchObject({ added: 1, found: 1 });
    expect(browser.navigateToUrlPinned).toHaveBeenCalledWith(firstPin.source, expect.anything());
  });

  it('deduplicates a single Pin before downloading its image', async () => {
    store.getBoard.mockResolvedValue({ id: 'mb-example', items: [{ source: firstPin.source }] });
    browser.getHealthStatus.mockResolvedValue({ connected: true });
    browser.navigateToUrlPinned.mockResolvedValue({ url: firstPin.source, evalResult: { expectedCount: 1, pins: [firstPin] } });

    expect(await importPrivatePinterestBoard('mb-example', { url: firstPin.source })).toMatchObject({ added: 0, found: 1, skipped: 1 });
    expect(fetchPublicBinary).not.toHaveBeenCalled();
    expect(store.appendImportedItems).not.toHaveBeenCalled();
  });

  it('refuses a Pin page redirected to a different Pin before downloading', async () => {
    browser.getHealthStatus.mockResolvedValue({ connected: true });
    browser.navigateToUrlPinned.mockResolvedValue({ url: secondPin.source, evalResult: { expectedCount: 1, pins: [firstPin] } });
    await expect(importPrivatePinterestBoard('mb-example', { url: firstPin.source }))
      .rejects.toMatchObject({ code: 'PINTEREST_BOARD_REDIRECTED' });
    expect(fetchPublicBinary).not.toHaveBeenCalled();
  });

  it.each([
    [],
    [secondPin],
    [{ ...firstPin, imageUrl: 'https://example.com/unrelated.jpg' }],
  ])('refuses missing or unrelated single-Pin media: %j', async (pins) => {
    browser.getHealthStatus.mockResolvedValue({ connected: true });
    browser.navigateToUrlPinned.mockResolvedValue({ url: firstPin.source, evalResult: { expectedCount: 1, pins } });
    await expect(importPrivatePinterestBoard('mb-example', { url: firstPin.source }))
      .rejects.toMatchObject({ code: 'PINTEREST_PIN_UNAVAILABLE' });
    expect(fetchPublicBinary).not.toHaveBeenCalled();
    expect(store.appendImportedItems).not.toHaveBeenCalled();
  });

  it('reads the requested board through pinned CDP and appends re-hosted, source-deduped images', async () => {
    store.getBoard.mockResolvedValue({
      id: 'mb-example',
      items: [{ source: firstPin.source }],
    });
    mockPinterest(boardOf([firstPin, secondPin]));

    const result = await importPrivatePinterestBoard('mb-example', { url: BOARD_URL });

    expect(browser.navigateToUrlPinned).toHaveBeenCalledWith(BOARD_URL, expect.objectContaining({
      settleMs: expect.any(Number),
      evaluateTimeoutMs: expect.any(Number),
      evaluateExpression: expect.any(String),
      verifyRemoteIp: expect.any(Function),
    }));
    const verifyRemoteIp = browser.navigateToUrlPinned.mock.calls[0][1].verifyRemoteIp;
    expect(verifyRemoteIp('93.184.216.34')).toBe(true);
    expect(verifyRemoteIp('127.0.0.1')).toBe(false);
    expect(fileUtils.ensureDir).toHaveBeenCalledWith(fileUtils.PATHS.images);
    expect(fetchPublicBinary).toHaveBeenCalledTimes(1);
    expect(fetchPublicBinary).toHaveBeenCalledWith(secondPin.imageUrl, expect.anything());
    expect(store.appendImportedItems).toHaveBeenCalledWith('mb-example', [{
      imageUrl: expect.stringMatching(LOCAL_IMAGE),
      source: secondPin.source,
    }]);
    expect(result).toMatchObject({ added: 1, found: 2, skipped: 1, notice: null });
    expect(emitRecordUpdated).toHaveBeenCalledWith('moodBoard', 'mb-example');
  });

  it('reads every page of a board, section pins included, and skips entries that are not pins', async () => {
    const requests = mockPinterest({
      Board: () => ({ data: { id: '42', pin_count: 2 } }),
      BoardFeed: ({ bookmarks }) => (bookmarks
        // An opaque id: the page link still holds the pin number.
        ? { data: [apiPin(secondPin, { id: 'opaque-example' })], bookmark: '-end-' }
        : { data: [{ type: 'story', id: '7' }, apiPin(firstPin)], bookmark: 'next' }),
    });

    expect(await importPrivatePinterestBoard('mb-example', { url: BOARD_URL })).toMatchObject({ added: 2, found: 2 });
    expect(store.appendImportedItems.mock.calls[0][1].map((item) => item.source)).toEqual([firstPin.source, secondPin.source]);
    expect(requests[0]).toMatchObject({ resource: 'Board', options: { username: 'example-user', slug: 'example-board' } });
    expect(requests[1].options).toMatchObject({ board_id: '42', filter_section_pins: false });
    expect(requests[2].options.bookmarks).toEqual(['next']);
  });

  it('imports only the section a section URL names', async () => {
    const requests = mockPinterest({
      BoardSection: () => ({ data: { id: '77', pin_count: 1 } }),
      BoardSectionPins: () => ({ data: [apiPin(firstPin)] }),
    });
    expect(await importPrivatePinterestBoard('mb-example', { url: `${BOARD_URL}example-section/` })).toMatchObject({ added: 1 });
    expect(requests.map(({ options }) => options)).toMatchObject([
      { board_slug: 'example-board', section_slug: 'example-section' }, { section_id: '77' },
    ]);
  });

  it.each([
    [false, { status: 401, code: 'PINTEREST_LOGIN_REQUIRED', context: { livePath: '/browser/live/TAB1' } }],
    [true, { status: 403, code: 'PINTEREST_BOARD_UNAVAILABLE' }],
  ])('reports a board the browser cannot open without writing items (signed in: %s)', async (signedIn, error) => {
    mockPinterest({ Board: () => ({ status: 404 }) }, { signedIn });

    await expect(importPrivatePinterestBoard('mb-example', { url: BOARD_URL })).rejects.toMatchObject(error);

    expect(fetchPublicBinary).not.toHaveBeenCalled();
    expect(store.appendImportedItems).not.toHaveBeenCalled();
  });

  it('imports the pins it can read when Pinterest counts more than it lists', async () => {
    mockPinterest(boardOf([firstPin], 2));
    expect(await importPrivatePinterestBoard('mb-example', { url: BOARD_URL })).toMatchObject({ added: 1, found: 2, notice: null });
  });

  it('keeps the pins read before Pinterest stops answering and says the import is partial', async () => {
    mockPinterest({
      ...boardOf([], 2),
      BoardFeed: ({ bookmarks }) => (bookmarks ? { status: 429 } : { data: [apiPin(firstPin)], bookmark: 'next' }),
    });
    expect(await importPrivatePinterestBoard('mb-example', { url: BOARD_URL }))
      .toMatchObject({ added: 1, found: 2, notice: expect.stringContaining('partway') });
  });

  it('retries a page that fails once', async () => {
    let failures = 1;
    mockPinterest({
      ...boardOf([], 2),
      BoardFeed: ({ bookmarks }) => {
        if (!bookmarks) return { data: [apiPin(firstPin)], bookmark: 'next' };
        return failures-- > 0 ? { status: 500 } : { data: [apiPin(secondPin)] };
      },
    });
    expect(await importPrivatePinterestBoard('mb-example', { url: BOARD_URL })).toMatchObject({ added: 2, notice: null });
  });

  it.each([
    ['no pins', boardOf([], 2), 'PINTEREST_NO_PINS_READ'],
    ['only images from another host', boardOf([{ ...firstPin, imageUrl: 'https://example.com/736x/a.jpg' }]), 'PINTEREST_NO_PINS_READ'],
  ])('refuses a board that lists %s', async (_label, resources, code) => {
    mockPinterest(resources);
    await expect(importPrivatePinterestBoard('mb-example', { url: BOARD_URL })).rejects.toMatchObject({ status: 502, code });
    expect(fetchPublicBinary).not.toHaveBeenCalled();
  });

  it('sends nothing from a page that was redirected off Pinterest', async () => {
    const requests = mockPinterest(boardOf([firstPin]), { landedUrl: 'https://example.com/example-user/example-board/' });
    await expect(importPrivatePinterestBoard('mb-example', { url: BOARD_URL }))
      .rejects.toMatchObject({ code: 'PINTEREST_BOARD_REDIRECTED' });
    expect(requests).toEqual([]);
  });

  it('says pins were left out when the board lists more than a mood board holds', async () => {
    const page = (from) => Array.from({ length: 250 }, (_, i) => apiPin({ ...firstPin, source: `https://www.pinterest.com/pin/${from + i}/` }));
    const listed = Array.from({ length: MAX_ITEMS_PER_BOARD }, (_, i) => ({ source: `https://www.pinterest.com/pin/${1000 + i}/` }));
    store.getBoard.mockResolvedValue({ id: 'mb-example', items: listed });
    const requests = mockPinterest({
      ...boardOf([], 9000),
      BoardFeed: ({ bookmarks: [bookmark] = ['1000'] }) => ({ data: page(Number(bookmark)), bookmark: String(Number(bookmark) + 250) }),
    });
    expect(await importPrivatePinterestBoard('mb-example', { url: BOARD_URL }))
      .toMatchObject({ added: 0, notice: expect.stringContaining('full') });
    expect(requests).toHaveLength(1 + MAX_ITEMS_PER_BOARD / 250);
  });

  it('refuses a board page redirected to a different board', async () => {
    mockPinterest(boardOf([firstPin]), { landedUrl: 'https://www.pinterest.com/example-user/other-board/' });
    await expect(importPrivatePinterestBoard('mb-example', { url: BOARD_URL }))
      .rejects.toMatchObject({ code: 'PINTEREST_BOARD_REDIRECTED' });
    expect(fetchPublicBinary).not.toHaveBeenCalled();
  });

  it('reports when no pin image could be downloaded', async () => {
    mockPinterest(boardOf([firstPin]));
    fetchPublicBinary.mockResolvedValue(null);
    await expect(importPrivatePinterestBoard('mb-example', { url: BOARD_URL }))
      .rejects.toMatchObject({ code: 'PINTEREST_IMAGE_DOWNLOAD_FAILED' });
  });

  it('does not navigate when the PortOS browser is unavailable', async () => {
    browser.getHealthStatus.mockResolvedValue({ connected: false });

    await expect(importPrivatePinterestBoard('mb-example', { url: BOARD_URL }))
      .rejects.toMatchObject({ status: 503, code: 'BROWSER_UNAVAILABLE' });

    expect(browser.navigateToUrlPinned).not.toHaveBeenCalled();
  });
});

// A minimal DOM covering only the selector shapes the Pin snapshot uses
// (`tag`, `[attr="value"]`, `tag[attr="value"]` and comma lists), so the
// shipped expression runs against Pinterest-shaped markup instead of a mock.
function el(tag, attrs = {}, children = []) {
  const node = { tag, attrs, children, parent: null, ...(tag === 'img' && { src: attrs.src, currentSrc: attrs.src }) };
  for (const child of children) child.parent = node;
  const simpleMatch = (part) => {
    const [, name, attr, value] = part.trim().match(/^([a-z]*)(?:\[([\w-]+)="([^"]*)"\])?$/);
    return (!name || name === tag) && (!attr || attrs[attr] === value);
  };
  const descendants = () => node.children.flatMap(child => [child, ...child.descendants()]);
  return Object.assign(node, {
    descendants,
    getAttribute: name => attrs[name] ?? null,
    matches: sel => sel.split(',').some(simpleMatch),
    closest: sel => { for (let n = node; n; n = n.parent) if (n.matches(sel)) return n; return null; },
    contains: other => { for (let n = other; n; n = n.parent) if (n === node) return true; return false; },
    querySelectorAll: sel => descendants().filter(n => n.matches(sel)),
    querySelector: sel => descendants().find(n => n.matches(sel)) ?? null,
  });
}

const pinImage = (name) => el('img', { src: `https://i.pinimg.com/1200x/example/${name}.jpg` });
const relatedCard = () => el('div', { 'data-test-id': 'pin' }, [
  el('div', { 'data-test-id': 'closeup-image' }, [pinImage('related')]),
]);

async function importSinglePinFrom(body) {
  const root = el('html', {}, [body]);
  resolvePublicUrl.mockResolvedValue(firstPin.source);
  browser.getHealthStatus.mockResolvedValue({ connected: true });
  browser.navigateToUrlPinned.mockImplementation(async (url, { evaluateExpression }) => ({
    url,
    evalResult: await runInNewContext(evaluateExpression, {
      document: root, location: new URL(url), URL, setTimeout: done => done(),
    }),
  }));
  return importPrivatePinterestBoard('mb-example', { url: firstPin.source });
}

describe('single Pin closeup snapshot', () => {
  it('imports the closeup Pinterest renders inside the related-pin grid, not an earlier related card', async () => {
    const page = el('div', { 'data-test-id': 'closeup-container' }, [
      el('div', { 'data-test-id': 'relatedPins' }, [
        el('div', { 'data-test-id': 'masonry-container' }, [
          relatedCard(),
          el('div', { 'data-test-id': 'closeup-body' }, [
            el('div', { 'data-test-id': 'closeup-image-main' }, [pinImage('own')]),
          ]),
        ]),
      ]),
    ]);

    expect(await importSinglePinFrom(page)).toMatchObject({ added: 1, found: 1 });
    expect(fetchPublicBinary).toHaveBeenCalledWith('https://i.pinimg.com/1200x/example/own.jpg', expect.anything());
  });

  it('refuses a page whose only closeup image belongs to a related-pin card', async () => {
    const page = el('div', { 'data-test-id': 'closeup-container' }, [
      el('div', { 'data-test-id': 'masonry-container' }, [relatedCard()]),
    ]);

    await expect(importSinglePinFrom(page)).rejects.toMatchObject({ status: 502, code: 'PINTEREST_PIN_UNAVAILABLE' });
    expect(fetchPublicBinary).not.toHaveBeenCalled();
  });
});
