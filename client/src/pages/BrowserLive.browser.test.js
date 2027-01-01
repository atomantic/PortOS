// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import react from '../../vite.react.js';
import { resolveTestChrome } from '../../../scripts/lib/testChrome.js';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../test/browserFixture.js';

const chrome = resolveTestChrome();

describe.skipIf(!chrome)('Live tab page on a phone', () => {
  let fixture;

  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'browser-live', createServer, chromium, launchOptions: { executablePath: chrome },
      viteConfig: temp => ({
        configFile: false,
        cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: { entries: ['src/pages/BrowserLive.jsx'], include: ['react', 'react-dom/client'] },
        root: join(import.meta.dirname, '../..'),
        plugins: [react(), {
          name: 'browser-live-fixture', enforce: 'pre',
          resolveId(id) {
            if (id === '/browser-live.jsx') return '\0browser-live.jsx';
            if (/\/services\/socket(?:\.js)?$/.test(id)) return '\0browser-live-socket';
          },
          load(id) {
            if (id === '\0browser-live-socket') return `
              const handlers = new Map();
              let viewId;
              window.receive = (event, payload) => handlers.get('browser-live:' + event)({ viewId, ...payload });
              export default {
                connected: true, off() {}, on(event, fn) { handlers.set(event, fn); },
                emit(event, payload) { if (event === 'browser-live:open') viewId = payload.viewId; },
              };
            `;
            if (id !== '\0browser-live.jsx') return;
            return `
              import React from 'react';
              import { createRoot } from 'react-dom/client';
              import { MemoryRouter, Route, Routes } from '/src/lib/router/index.js';
              import { BrowserPagesSection } from '/src/components/browser/BrowserContentSections.jsx';
              import BrowserLive from '/src/pages/BrowserLive.jsx';
              import '/src/index.css';
              const h = React.createElement;
              const pages = [{ id: 'TAB1', type: 'page', title: 'Example'.repeat(40), url: 'https://example.com/' + 'path'.repeat(80) }];
              const list = h(BrowserPagesSection, { status: { pages }, isConnected: true, showPages: true, setShowPages() {} });
              createRoot(document.getElementById('root')).render(
                h(MemoryRouter, { initialEntries: [location.search === '?list' ? '/browser' : '/browser/live/TAB1'] },
                  h('div', { style: { height: '100vh' } }, h(Routes, null,
                    h(Route, { path: '/browser', element: list }),
                    h(Route, { path: '/browser/live/:targetId', element: h(BrowserLive) })))));
            `;
          },
          configureServer(vite) {
            vite.middlewares.use('/browser-live-test', async (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(await vite.transformIndexHtml('/browser-live-test',
                '<div id="root"></div><script type="module" src="/browser-live.jsx"></script>'));
            });
          },
        }],
        server: { host: '127.0.0.1', port: 0 },
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);

  afterAll(() => fixture?.close());

  // Every element, because a clipped ancestor hides overflow from the document's own width.
  const widest = (page) => page.evaluate(() => Math.max(
    document.documentElement.scrollWidth,
    ...[...document.querySelectorAll('#root *')].map((element) => Math.ceil(element.getBoundingClientRect().right)),
  ));

  it.each([320, 390])('fits %ipx while live, controlled, paused and closed', async (width) => {
    const page = await fixture.browser.newPage({ viewport: { width, height: 800 } });
    try {
      await page.goto(`${fixture.origin}browser-live-test?list`);
      const view = page.getByRole('link', { name: /^View/ });
      await view.waitFor();
      expect(await widest(page)).toBeLessThanOrEqual(width);
      expect((await view.boundingBox()).width).toBeGreaterThan(40);

      await page.goto(`${fixture.origin}browser-live-test`);
      await page.getByText('Connecting', { exact: true }).waitFor();
      await page.evaluate(() => {
        const canvas = Object.assign(document.createElement('canvas'), { width: 1280, height: 800 });
        const tab = { url: `https://example.com/${'path'.repeat(80)}`, title: 'Example'.repeat(40) };
        window.receive('state', { ...tab, visible: true });
        window.receive('frame', { seq: 1, mime: 'image/jpeg', data: canvas.toDataURL('image/jpeg').split(',')[1], page: { width: 1280, height: 800, top: 0 } });
        window.cover = () => window.receive('state', { ...tab, visible: false });
      });
      await page.waitForFunction(() => document.querySelector('img')?.naturalWidth === 1280);
      const picture = await page.getByRole('img', { name: /^Live picture/ }).boundingBox();
      expect(picture.width / picture.height).toBeCloseTo(1.6, 1);
      expect(await widest(page)).toBeLessThanOrEqual(width);

      await page.evaluate(() => window.receive('control', { holder: 'you', controlId: '00000000-0000-4000-8000-000000000001', ended: null }));
      await page.getByRole('button', { name: 'Paste text' }).click();
      await page.getByLabel('Text to send to the tab').waitFor();
      expect(await widest(page)).toBeLessThanOrEqual(width);
      expect((await page.getByRole('button', { name: 'Back' }).boundingBox()).width).toBeGreaterThanOrEqual(44);
      await page.getByRole('button', { name: 'Cancel' }).click();

      await page.evaluate(() => window.cover());
      await page.getByRole('button', { name: 'Show this tab' }).waitFor();
      expect(await widest(page)).toBeLessThanOrEqual(width);

      await page.evaluate(() => window.receive('closed', { reason: 'browser-closed' }));
      await page.getByRole('button', { name: 'Try again' }).waitFor();
      expect(await widest(page)).toBeLessThanOrEqual(width);
    } finally {
      await page.close();
    }
  }, 60_000);
});
