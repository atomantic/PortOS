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
  PATHS: { images: '/tmp/portos-mood-board-tests/images' },
}));
vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    PATHS: { ...original.PATHS, ...fileUtils.PATHS },
    ensureDir: (...args) => fileUtils.ensureDir(...args),
  };
});

const resolvePublicUrl = vi.hoisted(() => vi.fn());
vi.mock('../../lib/safeUrlFetch.js', async (importOriginal) => ({ ...(await importOriginal()), resolvePublicUrl }));

const downloadPinImage = vi.hoisted(() => vi.fn());
vi.mock('./pinterest.js', () => ({ downloadPinImage }));

const emitRecordUpdated = vi.hoisted(() => vi.fn());
vi.mock('../sharing/recordEvents.js', () => ({ emitRecordUpdated }));

import { importPrivatePinterestBoard } from './privatePinterest.js';

const BOARD_URL = 'https://www.pinterest.com/example-user/example-board/';
const firstPin = {
  source: 'https://www.pinterest.com/pin/9999999999999999999/',
  imageUrl: 'https://i.pinimg.com/736x/example/first.jpg',
  imageUrlOriginal: 'https://i.pinimg.com/originals/example/first.jpg',
  caption: 'Example pin one',
};
const secondPin = {
  source: 'https://www.pinterest.com/pin/9999999999999999998/',
  imageUrl: 'https://i.pinimg.com/736x/example/second.jpg',
  imageUrlOriginal: '',
  caption: 'Example pin two',
};

function mockReadableBoard(snapshot) {
  browser.getHealthStatus.mockResolvedValue({ connected: true });
  browser.navigateToUrlPinned.mockResolvedValue({ url: BOARD_URL, evalResult: snapshot });
}

beforeEach(() => {
  vi.clearAllMocks();
  store.getBoard.mockResolvedValue({ id: 'mb-example', items: [] });
  store.appendImportedItems.mockImplementation(async (_id, items) => ({
    board: { id: 'mb-example', items },
    added: items.length,
  }));
  downloadPinImage.mockResolvedValue('/data/images/pinterest-example.jpg');
});

describe('importPrivatePinterestBoard', () => {
  it('opens the resolved canonical board for a share link and imports its pins', async () => {
    resolvePublicUrl.mockResolvedValue(BOARD_URL + '?invite_code=example');
    mockReadableBoard({ boardTitle: 'Example Board', loginRequired: false, expectedCount: 1, pins: [firstPin] });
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
    expect(store.appendImportedItems).toHaveBeenCalledWith('mb-example', [{ imageUrl: '/data/images/pinterest-example.jpg', source: firstPin.source }]);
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
    expect(downloadPinImage).not.toHaveBeenCalled();
    expect(store.appendImportedItems).not.toHaveBeenCalled();
  });

  it('refuses a Pin page redirected to a different Pin before downloading', async () => {
    browser.getHealthStatus.mockResolvedValue({ connected: true });
    browser.navigateToUrlPinned.mockResolvedValue({ url: secondPin.source, evalResult: { expectedCount: 1, pins: [firstPin] } });
    await expect(importPrivatePinterestBoard('mb-example', { url: firstPin.source }))
      .rejects.toMatchObject({ code: 'PINTEREST_BOARD_REDIRECTED' });
    expect(downloadPinImage).not.toHaveBeenCalled();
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
    expect(downloadPinImage).not.toHaveBeenCalled();
    expect(store.appendImportedItems).not.toHaveBeenCalled();
  });

  it('reads the requested board through pinned CDP and appends re-hosted, source-deduped images', async () => {
    store.getBoard.mockResolvedValue({
      id: 'mb-example',
      items: [{ source: firstPin.source }],
    });
    mockReadableBoard({ boardTitle: 'Example Board', loginRequired: false, expectedCount: 2, pins: [firstPin, secondPin] });

    const result = await importPrivatePinterestBoard('mb-example', { url: BOARD_URL });

    expect(browser.navigateToUrlPinned).toHaveBeenCalledWith(BOARD_URL, expect.objectContaining({
      settleMs: expect.any(Number),
      evaluateTimeoutMs: 70000,
      evaluateExpression: expect.any(String),
      verifyRemoteIp: expect.any(Function),
    }));
    const verifyRemoteIp = browser.navigateToUrlPinned.mock.calls[0][1].verifyRemoteIp;
    expect(verifyRemoteIp('93.184.216.34')).toBe(true);
    expect(verifyRemoteIp('127.0.0.1')).toBe(false);
    expect(fileUtils.ensureDir).toHaveBeenCalledWith(fileUtils.PATHS.images);
    expect(downloadPinImage).toHaveBeenCalledTimes(1);
    expect(downloadPinImage).toHaveBeenCalledWith(expect.objectContaining({ ...secondPin, pinUrl: secondPin.source }));
    expect(store.appendImportedItems).toHaveBeenCalledWith('mb-example', [{
      imageUrl: '/data/images/pinterest-example.jpg',
      source: secondPin.source,
    }]);
    expect(result).toMatchObject({ added: 1, found: 2, skipped: 1 });
    expect(emitRecordUpdated).toHaveBeenCalledWith('moodBoard', 'mb-example');
  });

  it('reports the signed-in-browser login requirement without writing board items', async () => {
    mockReadableBoard({ boardTitle: '', loginRequired: true, expectedCount: null, pins: [] });

    await expect(importPrivatePinterestBoard('mb-example', { url: BOARD_URL }))
      .rejects.toMatchObject({ status: 401, code: 'PINTEREST_LOGIN_REQUIRED' });

    expect(downloadPinImage).not.toHaveBeenCalled();
    expect(store.appendImportedItems).not.toHaveBeenCalled();
  });

  it('fails closed when Pinterest reports more pins than the snapshot loaded', async () => {
    mockReadableBoard({ boardTitle: 'Example Board', loginRequired: false, expectedCount: 2, pins: [firstPin] });

    await expect(importPrivatePinterestBoard('mb-example', { url: BOARD_URL }))
      .rejects.toMatchObject({ status: 502, code: 'PINTEREST_BOARD_INCOMPLETE' });

    expect(downloadPinImage).not.toHaveBeenCalled();
    expect(store.appendImportedItems).not.toHaveBeenCalled();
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
    expect(downloadPinImage).toHaveBeenCalledWith(expect.objectContaining({
      source: firstPin.source, imageUrl: 'https://i.pinimg.com/1200x/example/own.jpg',
    }));
  });

  it('refuses a page whose only closeup image belongs to a related-pin card', async () => {
    const page = el('div', { 'data-test-id': 'closeup-container' }, [
      el('div', { 'data-test-id': 'masonry-container' }, [relatedCard()]),
    ]);

    await expect(importSinglePinFrom(page)).rejects.toMatchObject({ status: 502, code: 'PINTEREST_PIN_UNAVAILABLE' });
    expect(downloadPinImage).not.toHaveBeenCalled();
  });
});
