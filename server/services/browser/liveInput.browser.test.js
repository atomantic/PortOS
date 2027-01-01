/**
 * Real-Chrome proof of controlling a tab: the real page of the viewer, the real service and a sign-in page in another
 * tab of the same Chrome. Only the Socket.IO transport and the host-control check are stand-ins. Each click goes to
 * where the picture shows a field, found by its color, so a wrong mapping of points misses it.
 */
import { EventEmitter, once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { browserSuiteCanRun, resolveClientBundler, resolveTestChrome } from '../../lib/browserSuiteGate.js';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../../scripts/lib/browserFixture.js';
import { listCdpPages } from './cdpClient.js';
import { registerBrowserLiveHandlers } from './liveView.js';
import { navigateOpenTabPinned } from './pinnedNavigation.js';

vi.mock('../authGate.js', () => ({ socketHasCurrentHostControl: async () => true }));

const root = resolve(import.meta.dirname, '../../..');
const client = join(root, 'client');
const chrome = resolveTestChrome();
const canRun = browserSuiteCanRun('Live browser input', { Chrome: chrome, 'client workspace dependencies': resolveClientBundler(root) });

const RED = [255, 0, 0];
const GREEN = [0, 255, 0];
const BLUE = [0, 0, 255];
// The form starts below the fold, so the tab has to be scrolled to reach it.
const SIGN_IN = `<!doctype html><title>Sign in</title><body style="margin:0;height:2600px;background:#fff">
<form style="position:absolute;top:1100px;left:420px">
<input id="name" autocomplete="off" style="display:block;width:300px;height:44px;border:0;background:#f00;color:#f00">
<input id="password" type="password" style="display:block;width:300px;height:44px;border:0;margin:60px 0;background:#0f0;color:#0f0">
<button style="display:block;width:160px;height:44px;border:0;background:#00f;color:#00f">Sign in</button></form>
<script>
window.seen = [];
for (const type of ['mousedown', 'mouseup', 'keydown', 'keyup']) addEventListener(type, (event) => seen.push(type + ':' + (event.key ?? event.target.id ?? '')), true);
document.forms[0].onsubmit = (event) => {
  event.preventDefault();
  window.signedIn = [document.getElementById('name').value, document.getElementById('password').value];
  document.title = 'Signed in';
};
</script>`;

const listen = async (handler) => {
  const server = createHttpServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
};
const closeServer = (server) => new Promise((done) => { server.close(done); server.closeAllConnections(); });

describe.skipIf(!canRun)('controlling a tab in real Chrome', () => {
  let fixture;
  let site;
  let siteUrl;
  let contexts = [];
  let tab;

  beforeAll(async () => {
    const probe = await listen(() => {});
    const { port } = probe.address();
    await closeServer(probe);
    vi.stubEnv('PORTOS_SHARED_SIDECARS', '0');
    vi.stubEnv('CDP_HOST', '127.0.0.1');
    vi.stubEnv('CDP_PORT', String(port));
    site = await listen((req, res) => {
      if (req.url === '/file') res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename=a.bin' }).end('x');
      else if (req.url === '/next') res.writeHead(200, { 'content-type': 'text/html' }).end('<title>Next</title>');
      else res.writeHead(200, { 'content-type': 'text/html' }).end(SIGN_IN);
    });
    siteUrl = `http://127.0.0.1:${site.address().port}`;
    const { createServer, react, tailwind } = await import('../../../client/src/test/clientBundler.js');
    fixture = await startBrowserFixture({
      name: 'browser-live-input', createServer, chromium,
      launchOptions: { executablePath: chrome, args: [`--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1'] },
      viteConfig: (temp) => ({
        configFile: false,
        cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: { entries: ['src/pages/BrowserLive.jsx'], include: ['react', 'react-dom/client'] },
        root: client,
        css: { postcss: { plugins: [tailwind({ base: client })] } },
        plugins: [react(), {
          name: 'browser-live-input-fixture', enforce: 'pre',
          resolveId(id) {
            if (id === '/browser-live-input.jsx') return '\0browser-live-input.jsx';
            if (/\/services\/socket(?:\.js)?$/.test(id)) return '\0browser-live-input-socket';
          },
          load(id) {
            if (id === '\0browser-live-input-socket') return `
              const handlers = new Map();
              const socket = {
                connected: true,
                on(event, fn) { handlers.set(event, [...(handlers.get(event) ?? []), fn]); },
                off(event, fn) { handlers.set(event, (handlers.get(event) ?? []).filter((one) => one !== fn)); },
                emit(event, payload) { window.toServer(event, payload); },
              };
              window.fromServer = (event, payload) => { for (const fn of handlers.get(event) ?? []) fn(payload); };
              export default socket;
            `;
            if (id === '\0browser-live-input.jsx') return `
              import React from 'react';
              import { createRoot } from 'react-dom/client';
              import { MemoryRouter, Route, Routes } from '/src/lib/router/index.js';
              import BrowserLive from '/src/pages/BrowserLive.jsx';
              import '/src/index.css';
              const h = React.createElement;
              window.shortcuts = [];
              window.addEventListener('keydown', (event) => window.shortcuts.push(event.key));
              createRoot(document.getElementById('root')).render(
                h(MemoryRouter, { initialEntries: ['/browser/live/' + location.hash.slice(1)] },
                  h('div', { style: { height: '100vh' } }, h(Routes, null, h(Route, { path: '/browser/live/:targetId', element: h(BrowserLive) })))));
            `;
          },
          configureServer(vite) {
            vite.middlewares.use('/live-input-page', async (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(await vite.transformIndexHtml('/live-input-page',
                '<meta name="viewport" content="width=device-width, initial-scale=1.0"><div id="root"></div><script type="module" src="/browser-live-input.jsx"></script>'));
            });
          },
        }],
        server: { host: '127.0.0.1', port: 0 },
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);
  afterAll(async () => {
    await fixture?.close();
    if (site) await closeServer(site);
    vi.unstubAllEnvs();
  });

  const newPage = async (options) => {
    const context = await fixture.browser.newContext(options);
    contexts.push(context);
    return context.newPage();
  };
  beforeEach(async () => {
    tab = await newPage({ viewport: { width: 1280, height: 800 } });
    await tab.goto(siteUrl);
  });
  afterEach(async () => {
    await Promise.all(contexts.map((context) => context.close()));
    contexts = [];
  });

  const targetOf = async (title) => (await listCdpPages({ strict: true })).find((page) => page.title === title).id;

  /** Opens the live view of the sign-in tab in a viewer with these browser options, and takes control. */
  async function control(options) {
    const page = await newPage(options);
    const inbound = new EventEmitter();
    const socket = {
      id: `viewer-${contexts.length}`,
      on: (event, fn) => inbound.on(event, fn),
      emit: (event, payload) => { page.evaluate(([name, data]) => window.fromServer(name, data), [event, payload]).catch(() => {}); },
      disconnect: () => inbound.emit('disconnect'),
    };
    registerBrowserLiveHandlers(socket);
    await page.exposeFunction('toServer', (event, payload) => { inbound.emit(event, payload); });
    await page.goto(`${fixture.origin}live-input-page#${await targetOf('Sign in')}`);
    page.on('close', socket.disconnect);

    /** Where the picture shows this color, in the viewer's window. Null while it does not. */
    const find = (color) => page.evaluate(async ([red, green, blue]) => {
      const image = document.querySelector('img');
      if (!image?.complete || !image.naturalWidth) return null;
      const canvas = Object.assign(document.createElement('canvas'), { width: image.naturalWidth, height: image.naturalHeight });
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      const { data, width } = context.getImageData(0, 0, canvas.width, canvas.height);
      let count = 0, sumX = 0, sumY = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (Math.abs(data[i] - red) + Math.abs(data[i + 1] - green) + Math.abs(data[i + 2] - blue) > 90) continue;
        count += 1;
        sumX += (i / 4) % width;
        sumY += Math.floor(i / 4 / width);
      }
      if (count < 50) return null;
      const box = image.getBoundingClientRect();
      return { x: box.left + (sumX / count) * (box.width / width), y: box.top + (sumY / count) * (box.height / canvas.height) };
    }, color);
    // Twice in the same place: the picture follows a scroll that is still under way.
    const spot = async (color) => {
      let found = null;
      await vi.waitFor(async () => {
        const last = found;
        found = await find(color);
        expect(found).not.toBeNull();
        expect(found).toEqual(last);
      }, { timeout: 8000, interval: 200 });
      return found;
    };
    await page.getByRole('button', { name: 'Control this tab' }).click();
    await page.getByRole('button', { name: 'Stop controlling' }).waitFor();
    return { page, socket, spot, picture: () => page.getByRole('img', { name: /^Live picture/ }).boundingBox() };
  }
  const signedIn = () => tab.waitForFunction(() => window.signedIn, null, { timeout: 8000 }).then((value) => value.jsonValue());
  const focused = (id) => tab.waitForFunction((wanted) => document.activeElement.id === wanted, id, { timeout: 5000 });
  const center = ({ x, y, width, height }) => [x + width / 2, y + height / 2];

  it('signs in with a mouse and a keyboard, keeps shortcuts quiet and gives Escape to the page', async () => {
    const { page, spot, picture, socket } = await control({ viewport: { width: 1440, height: 900 } });
    await page.mouse.move(...center(await picture()));
    await page.mouse.wheel(0, 700);
    await tab.waitForFunction(() => window.scrollY > 600);
    await page.evaluate(() => { window.shortcuts.length = 0; });

    const name = await spot(RED);
    await page.mouse.click(name.x, name.y);
    await focused('name');
    await page.keyboard.type('Ada K');
    // An input method: unfinished text stays here, and the finished word goes out once.
    const ime = await page.context().newCDPSession(page);
    await ime.send('Input.imeSetComposition', { text: 'に', selectionStart: 1, selectionEnd: 1 });
    await ime.send('Input.imeSetComposition', { text: '日本', selectionStart: 2, selectionEnd: 2 });
    await ime.send('Input.insertText', { text: '日本' });
    await page.keyboard.press('Escape');
    await page.keyboard.press('ControlOrMeta+k');
    await page.keyboard.press('Tab');
    await focused('password');
    await page.keyboard.type('p@ss W0rd?');
    await page.keyboard.press('Enter');
    expect(await signedIn()).toEqual(['Ada K日本', 'p@ss W0rd?']);
    expect(await page.evaluate(() => window.shortcuts)).toEqual([]);
    expect(await tab.evaluate(() => window.seen)).toEqual(expect.arrayContaining(['keydown:Escape', 'keyup:Escape', 'keydown:k']));

    // A lost connection lets go of the button and the key, and does not press what was under the pointer.
    await tab.evaluate(() => { window.signedIn = undefined; window.seen.length = 0; });
    const submit = await spot(BLUE);
    await page.mouse.move(submit.x, submit.y);
    await page.mouse.down();
    await page.keyboard.down('Shift');
    await tab.waitForFunction(() => window.seen.includes('keydown:Shift'));
    socket.disconnect();
    await tab.waitForFunction(() => window.seen.includes('keyup:Shift'));
    expect(await tab.evaluate(() => window.seen.filter((line) => line.startsWith('mouseup')).length)).toBe(1);
    expect(await tab.evaluate(() => window.signedIn)).toBeUndefined();
  }, 60_000);

  it('signs in with touch and a phone keyboard, also in a tab that is zoomed in', async () => {
    const { page, spot, picture } = await control({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
    const phone = await page.context().newCDPSession(page);
    const touch = (type, points) => phone.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y]) => ({ x, y })) });
    const [x, y] = center(await picture());
    const swipeUp = async () => {
      await touch('touchStart', [[x, y + 90]]);
      for (let step = 1; step <= 10; step += 1) await touch('touchMove', [[x, y + 90 - step * 20]]);
      await touch('touchEnd', []);
    };
    await swipeUp();
    await tab.waitForFunction(() => window.scrollY > 400);
    expect(await tab.evaluate(() => window.seen)).toEqual([]);

    const tap = async (color) => { const point = await spot(color); await page.touchscreen.tap(point.x, point.y); };
    await tap(RED);
    await focused('name');
    await page.getByRole('button', { name: 'Keyboard' }).tap();
    expect(await page.evaluate(() => document.activeElement.inputMode)).toBe('text');
    // A phone keyboard commits text without key events, and keeps the last word open until the next tap.
    await phone.send('Input.insertText', { text: 'Zoë' });
    await phone.send('Input.imeSetComposition', { text: ' Nuñez', selectionStart: 6, selectionEnd: 6 });
    await tap(GREEN);
    await focused('password');
    await phone.send('Input.insertText', { text: 'pä' });
    await phone.send('Input.insertText', { text: 'ß!' });

    const zoom = await tab.context().newCDPSession(tab);
    await zoom.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1.4 });
    await tab.waitForFunction(() => window.visualViewport.scale > 1.3);
    await swipeUp();
    await tap(BLUE);
    expect(await signedIn()).toEqual(['Zoë Nuñez', 'päß!']);
  }, 60_000);

  it('opens an address in the same tab, and blanks the tab when the connection is refused', async () => {
    const id = await targetOf('Sign in');
    const open = (url, allowed = true) => navigateOpenTabPinned(id, url, { verifyRemoteIp: (ip) => allowed && ip === '127.0.0.1', settleMs: 50 });
    await open(`${siteUrl}/#part`);
    await vi.waitFor(() => expect(tab.url()).toBe(`${siteUrl}/#part`));
    await open(`${siteUrl}/next`);
    await vi.waitFor(async () => expect(await tab.title()).toBe('Next'));
    await open(`${siteUrl}/file`);
    expect(tab.url()).toBe(`${siteUrl}/next`);
    await expect(open('http://127.0.0.1:1/')).rejects.toThrow('did not answer');
    await open(`${siteUrl}/next`);
    await expect(open(siteUrl, false)).rejects.toThrow('refusing');
    await vi.waitFor(() => expect(tab.url()).toBe('about:blank'));
    await tab.goBack();
    expect(tab.isClosed()).toBe(false);
  }, 30_000);
});
