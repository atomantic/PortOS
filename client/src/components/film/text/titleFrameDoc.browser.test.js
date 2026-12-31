// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium } from 'playwright-core';
import { resolveTestChrome } from '../../../../../scripts/lib/testChrome.js';
import { canaryServer } from '../../../../../scripts/lib/testCanaryServer.js';
import { escapingTitleCode } from '../../../../../server/lib/film/title/titleWorker.browser.test.fixture.js';
import { titleCodeProblem } from '../../../../../server/lib/film/title/titleDesign.js';
import { TITLE_FRAME_SOURCE, titleFrameDoc } from './titleFrameDoc.js';

const chrome = resolveTestChrome();
const SIZE = { width: 1920, height: 1080 };

describe.skipIf(!chrome)('the editor frame of a designed title in a real browser', () => {
  let browser;
  let canary;
  beforeAll(async () => {
    canary = await canaryServer('<!doctype html><body style="margin:0;background:#000"></body>');
    browser = await chromium.launch({ executablePath: chrome });
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    await canary?.close();
  });

  /** Opens the frame as the editor does, draws one frame, and resolves to the page and the frame's messages. */
  async function open(code, placement) {
    const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
    await page.goto(canary.origin);
    await page.evaluate(({ doc, source, size, placement }) => {
      globalThis.messages = [];
      const frame = document.createElement('iframe');
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.style.cssText = 'border:0;width:640px;height:360px;color-scheme:light';
      frame.srcdoc = doc;
      addEventListener('message', ({ data }) => {
        globalThis.messages.push(data);
        if (data.type !== 'ready') return;
        frame.contentWindow.postMessage({ source, type: 'fonts', faces: [] }, '*');
        frame.contentWindow.postMessage({ source, type: 'draw', frame: { title: 'Private words', subtitle: '', t: 1, durationSec: 3, placement, ...size } }, '*');
      });
      document.body.append(frame);
    }, { doc: titleFrameDoc(code), source: TITLE_FRAME_SOURCE, size: SIZE, placement });
    return page;
  }
  const messages = (page) => page.evaluate(() => globalThis.messages);

  it('draws the title and reports the code\'s own errors', async () => {
    const page = await open('function render(ctx, env) { ctx.fillStyle = \'#fff\'; ctx.fillRect(0, 0, env.title.length * 100, env.height); }');
    // The bar ends at 13 of 19.2 parts of the width: the left patch turns white, the right one keeps the page's black.
    const patch = (x) => page.screenshot({ clip: { x, y: 100, width: 100, height: 100 } });
    const black = await patch(500);
    await expect.poll(async () => (await patch(100)).equals(black)).toBe(false);
    expect((await patch(500)).equals(black)).toBe(true);
    expect(await messages(page)).toMatchObject([{ type: 'ready' }]);
    await page.close();
    for (const code of ['function render(ctx, env) { env.title.missing.part; }', 'function render(ctx, env) { env.title; } }']) {
      const broken = await open(code);
      await expect.poll(() => messages(broken)).toMatchObject([{ type: 'ready' }, { type: 'error' }]);
      await broken.close();
    }
  }, 60_000);

  it('moves and scales the final pixels even if the design resets its transform', async () => {
    const page = await open('function render(ctx, env) { ctx.resetTransform(); ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, env.width / 2, env.height / 2); }',
      { x: 25, y: 0, scale: 50 });
    // At half size and shifted right, the white patch covers x=320..480 and y=90..180.
    const patch = (x, y) => page.screenshot({ clip: { x, y, width: 30, height: 30 } });
    const black = await patch(560, 250);
    await expect.poll(async () => (await patch(360, 110)).equals(black)).toBe(false);
    expect((await patch(100, 110)).equals(black)).toBe(true);
    expect((await patch(360, 200)).equals(black)).toBe(true);
    await page.close();
  }, 60_000);

  it('gives the code no way to navigate or send the words anywhere, whatever size it waits for', async () => {
    const code = escapingTitleCode(canary.origin, { height: SIZE.height, then: 'throw new Error(\'tried everything, document \' + typeof document);' });
    // The source check cannot see it: only the runtime stops it.
    expect(titleCodeProblem(code)).toBeNull();
    const page = await open(code);
    await expect.poll(() => messages(page)).toMatchObject([{ type: 'ready' }, { type: 'error', message: expect.stringContaining('tried everything, document undefined') }]);
    // biome-ignore lint/plugin/lint-no-playwright-discouraged-waits: Security-negative observation window to drain real network, WebSocket, worker, beacon, and navigation attempts to canaryServer; page.clock only fakes JS timers.
    await page.waitForTimeout(500);
    expect(canary.hits).toEqual([]);
    expect(page.frames().map((frame) => frame.url())).toEqual([`${canary.origin}/`, 'about:srcdoc']);
    await page.close();
  }, 60_000);
});
