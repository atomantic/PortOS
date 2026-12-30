// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { createServer } from 'vite';
import react from '../../vite.react.js';
import { chromium } from 'playwright-core';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../test/browserFixture.js';
import { resolveTestChrome } from '../../../scripts/lib/testChrome.js';

const chrome = resolveTestChrome();
const PADDING = 8;
const GAP = 8;

describe.skipIf(!chrome)('notifications panel height in Chromium', () => {
  let browser;
  let fixture;
  let origin;

  beforeAll(async () => {
    fixture = await startBrowserFixture({ name: 'notification-dropdown-chrome', createServer, chromium,
      launchOptions: { executablePath: chrome, args: ['--mute-audio'] }, viteConfig: temp => ({
        configFile: false,
        cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: { entries: ['src/components/NotificationDropdown.jsx'], include: ['react', 'react-dom/client'] },
        root: join(import.meta.dirname, '../..'),
        plugins: [react(), {
          name: 'notification-dropdown-browser-fixture',
          enforce: 'pre',
          resolveId(id) {
            if (id === '/notification-dropdown-fixture.jsx') return '\0notification-dropdown-fixture.jsx';
            if (/\/services\/socket(?:\.js)?$/.test(id)) return '\0notification-dropdown-socket';
          },
          load(id) {
            if (id === '\0notification-dropdown-socket') {
              return 'export default { connected: false, on() {}, off() {}, emit() {} }; export const onSocketReconnect = () => () => {};';
            }
            if (id !== '\0notification-dropdown-fixture.jsx') return;
            return `
              import React from 'react';
              import { createRoot } from 'react-dom/client';
              import { MemoryRouter } from '/src/lib/router/index.js';
              import NotificationDropdown from '/src/components/NotificationDropdown.jsx';
              import '/src/index.css';
              const params = new URLSearchParams(location.search);
              const position = params.get('position');
              const make = (i) => ({
                id: 'n' + i, type: 'agent_warning', title: 'Notification ' + i, description: 'Description ' + i,
                priority: 'high', read: false, timestamp: '2026-01-01T00:00:00.000Z',
              });
              const notifications = Array.from({ length: Number(params.get('count')) }, (_, i) => make(i));
              const edge = position === 'above' ? { bottom: 8 } : { top: 8 };
              createRoot(document.getElementById('root')).render(
                React.createElement(MemoryRouter, null,
                  React.createElement('div', { style: { position: 'fixed', left: 200, ...edge } },
                    React.createElement(NotificationDropdown, { notifications, position,
                      onMarkAsRead() {}, onMarkAllAsRead() {}, onRemove() {} }))));
            `;
          },
          configureServer(vite) {
            vite.middlewares.use('/notification-dropdown-test', async (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(await vite.transformIndexHtml('/notification-dropdown-test',
                '<div id="root"></div><script type="module" src="/notification-dropdown-fixture.jsx"></script>'));
            });
          },
        }],
        server: { host: '127.0.0.1', port: 0 },
      }) });
    ({ browser, origin } = fixture);
  }, BROWSER_FIXTURE_STARTUP_MS);

  afterAll(() => fixture?.close());

  const openPanel = async (page, { position, count }) => {
    await page.route('**/api/**', route => route.fulfill({ json: { items: [], partial: false } }));
    await page.goto(`${origin}notification-dropdown-test?position=${position}&count=${count}`);
    await page.getByRole('button', { name: /^Notifications/ }).click();
    await page.getByText('No action items').waitFor();
  };

  const measure = page => page.evaluate(() => {
    const panel = document.querySelector('[role="dialog"]');
    const list = panel.querySelector('.overflow-y-auto');
    const { top, bottom } = panel.getBoundingClientRect();
    const bell = document.querySelector('[aria-haspopup="dialog"]').getBoundingClientRect();
    return {
      top, bottom, bellTop: bell.top, bellBottom: bell.bottom, viewportHeight: innerHeight,
      hidden: list.scrollHeight - list.clientHeight,
    };
  });

  it.each([
    { position: 'above', width: 1280, height: 900 },
    { position: 'below', width: 390, height: 844 },
  ])('fills the page $position the bell at $width×$height when the list is long', async ({ position, width, height }) => {
    const page = await browser.newPage({ viewport: { width, height } });
    try {
      await openPanel(page, { position, count: 10 });
      const box = await measure(page);
      expect(box.hidden).toBeGreaterThan(0);
      if (position === 'above') {
        expect(box.top).toBeCloseTo(PADDING, 0);
        expect(box.bottom).toBeCloseTo(box.bellTop - GAP, 0);
      } else {
        expect(box.top).toBeCloseTo(box.bellBottom + GAP, 0);
        expect(box.bottom).toBeCloseTo(box.viewportHeight - PADDING, 0);
      }
    } finally {
      await page.close();
    }
  }, 45000);

  it('stays as short as its content and beside the bell when the list is short', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    try {
      await openPanel(page, { position: 'above', count: 2 });
      const box = await measure(page);
      expect(box.hidden).toBe(0);
      expect(box.top).toBeGreaterThan(300);
      expect(box.bottom).toBeCloseTo(box.bellTop - GAP, 0);
    } finally {
      await page.close();
    }
  }, 45000);
});
