/**
 * Real-Chrome proof of the live tab view: a real CDP endpoint, a hidden tab,
 * and the real view service. Chrome decides when frames come, when a tab is
 * hidden and which change a slow viewer misses, so a stand-in cannot prove it.
 * Runs headless; set PORTOS_LIVE_VIEW_HEADED=1 to check a visible browser.
 */
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { chromium } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { browserSuiteCanRun, resolveTestChrome } from '../../lib/browserSuiteGate.js';
import { startOwnedBrowserFixture } from '../../test/browserFixture.js';
import { listCdpPages } from './cdpClient.js';
import { registerBrowserLiveHandlers } from './liveView.js';

vi.mock('../authGate.js', () => ({ socketHasCurrentHostControl: async () => true }));

const chrome = resolveTestChrome();
const canRun = browserSuiteCanRun('Live browser view', { Chrome: chrome });
const viewId = '00000000-0000-4000-8000-000000000001';

async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  return port;
}

describe.skipIf(!canRun)('live browser view in real Chrome', () => {
  let fixture;
  let tab;
  let socket;

  beforeAll(async () => {
    const port = await freePort();
    vi.stubEnv('PORTOS_SHARED_SIDECARS', '0');
    vi.stubEnv('CDP_HOST', '127.0.0.1');
    vi.stubEnv('CDP_PORT', String(port));
    fixture = await startOwnedBrowserFixture({
      chromium,
      launchOptions: {
        executablePath: chrome,
        headless: process.env.PORTOS_LIVE_VIEW_HEADED !== '1',
        args: [`--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1'],
      },
    });
  }, 30000);
  afterAll(async () => {
    await fixture?.close();
    vi.unstubAllEnvs();
  });
  afterEach(() => socket?.receive('disconnect'));

  /** A viewer that decodes each frame's dominant color and acknowledges it unless `holding`. */
  function makeViewer(decoder) {
    const inbound = new EventEmitter();
    const viewer = {
      id: 'viewer', out: [], colors: [], holding: false, unacknowledged: [],
      on: (event, fn) => inbound.on(event, fn),
      receive: (event, payload) => inbound.emit(event, payload),
      emit(event, payload) {
        viewer.out.push([event, event === 'browser-live:frame' ? { seq: payload.seq } : { ...payload }]);
        if (event !== 'browser-live:frame') return;
        if (!decoder.isClosed()) {
          void decoder.evaluate(async (data) => {
            const image = new Image();
            image.src = `data:image/jpeg;base64,${data}`;
            await image.decode();
            const canvas = document.createElement('canvas');
            const context = canvas.getContext('2d');
            context.drawImage(image, 0, 0);
            return [...context.getImageData(20, 20, 1, 1).data].slice(0, 3).map((value) => (value > 127 ? 1 : 0)).join('');
          }, payload.data)
            .then((color) => viewer.colors.push(color))
            .catch((err) => {
              // Frames arriving as fixture.close() tears down the browser abort the in-flight decode.
              if (!decoder.isClosed()) throw err;
            });
        }
        if (viewer.holding) viewer.unacknowledged.push(payload.seq);
        else viewer.receive('browser-live:ack', { viewId, seq: payload.seq });
      },
      last: (event) => viewer.out.filter(([name]) => name === event).at(-1)?.[1],
    };
    registerBrowserLiveHandlers(viewer);
    return viewer;
  }

  it('shows a tab that was hidden, follows changes, catches up a slow viewer and ends with the tab or the browser', async () => {
    const context = await fixture.browser.newContext();
    tab = await context.newPage();
    await tab.setContent('<title>Watched</title><body style="background:#f00">');
    const front = await context.newPage();
    await front.setContent('<title>Front</title>');
    await front.bringToFront();
    // Decoding runs in its own context, so it cannot cover the watched tab.
    const decoder = await (await fixture.browser.newContext()).newPage();
    const target = (await listCdpPages({ strict: true })).find(({ title }) => title === 'Watched');

    socket = makeViewer(decoder);
    socket.receive('browser-live:open', { viewId, targetId: target.id });
    await vi.waitFor(() => expect(socket.colors.at(-1)).toBe('100'), 10000);
    expect(socket.last('browser-live:state')).toMatchObject({ title: 'Watched' });

    const paint = (color) => tab.evaluate((value) => { document.body.style.background = value; }, color);
    await paint('#0f0');
    await vi.waitFor(() => expect(socket.colors.at(-1)).toBe('010'), 5000);
    await tab.evaluate(() => { document.title = 'Renamed'; });
    await vi.waitFor(() => expect(socket.last('browser-live:state')).toMatchObject({ title: 'Renamed' }), 5000);

    // A viewer that stops taking frames gets one, however much the tab changes.
    socket.holding = true;
    const before = socket.out.length;
    for (const color of ['#f00', '#0f0', '#f00', '#0f0', '#f00', '#00f']) {
      await paint(color);
      await new Promise((resolve) => { setTimeout(resolve, 80); });
    }
    expect(socket.out.slice(before).filter(([name]) => name === 'browser-live:frame')).toHaveLength(1);
    socket.holding = false;
    socket.receive('browser-live:ack', { viewId, seq: socket.unacknowledged[0] });
    await vi.waitFor(() => expect(socket.colors.at(-1)).toBe('001'), 5000);

    await tab.close();
    await vi.waitFor(() => expect(socket.last('browser-live:closed')).toEqual({ viewId, reason: 'tab-closed' }), 5000);

    const remaining = (await listCdpPages({ strict: true })).find(({ title }) => title === 'Front');
    socket.receive('browser-live:open', { viewId, targetId: remaining.id });
    await vi.waitFor(() => expect(socket.last('browser-live:state')).toMatchObject({ title: 'Front' }), 5000);
    socket.out.length = 0;
    await fixture.close();
    // A browser that exits in order closes its tabs first, so either reason is right.
    await vi.waitFor(() => expect(socket.last('browser-live:closed')?.reason).toMatch(/^(tab|browser)-closed$/), 5000);
  }, 30000);
});
