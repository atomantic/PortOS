// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { createServer } from 'vite';
import react from '../../vite.react.js';
import { chromium } from 'playwright-core';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../test/browserFixture.js';
import { resolveTestChrome } from '../../../scripts/lib/testChrome.js';

const chrome = resolveTestChrome();
const root = join(import.meta.dirname, '../..');
const fixturePath = 'global-advisory-bar-touch-test';

const INCOMPLETE_SETUP = {
  setup: { total: 2, ready: 0, remaining: 2, complete: false },
  network: { setup: { nextStep: { id: 'install', title: 'Install Tailscale' } } },
  capabilities: [
    { id: 'network', setupRequired: true, setupComplete: false },
    { id: 'providers', setupRequired: true, setupComplete: false },
  ],
};

async function loadAdvisoryBar(page, origin) {
  await page.route('**/api/**', (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname.endsWith('/capabilities')) return route.fulfill({ json: INCOMPLETE_SETUP });
    if (pathname.endsWith('/system/health/details')) return route.fulfill({ json: { database: { connected: false } } });
    return route.fulfill({ json: {} });
  });
  await page.goto(`${origin}${fixturePath}`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /\+1 more/ }).waitFor({ state: 'visible' });
}

describe.skipIf(!chrome)('GlobalAdvisoryBar mobile touch target geometry in Chromium', () => {
  let fixture;

  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'global-advisory-bar-touch',
      createServer,
      chromium,
      launchOptions: { executablePath: chrome, args: ['--mute-audio'] },
      warmup: loadAdvisoryBar,
      viteConfig: (temp) => ({
        configFile: false,
        root,
        cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: {
          entries: ['src/components/GlobalAdvisoryBar.jsx', 'src/components/DatabaseStatusBanner.jsx', 'src/components/SetupBanner.jsx'],
          include: ['react', 'react-dom/client'],
        },
        plugins: [react(), {
          name: 'global-advisory-bar-touch-fixture',
          enforce: 'pre',
          resolveId(id) {
            if (id === '/advisory-fixture.jsx') return '\0advisory-fixture.jsx';
            if (/\/services\/socket(?:\.js)?$/.test(id)) return '\0advisory-socket';
          },
          load(id) {
            if (id === '\0advisory-socket') return 'export default { connected: false, on() {}, off() {}, emit() {} };';
            if (id !== '\0advisory-fixture.jsx') return;
            return `
              import React from 'react';
              import { createRoot } from 'react-dom/client';
              import { MemoryRouter } from '/src/lib/router/index.js';
              import GlobalAdvisoryBar, { GlobalAdvisoryProvider } from '/src/components/GlobalAdvisoryBar.jsx';
              import DatabaseStatusBanner from '/src/components/DatabaseStatusBanner.jsx';
              import SetupBanner from '/src/components/SetupBanner.jsx';
              import { reportDatabaseUnavailable } from '/src/services/databaseStatus.js';
              import '/src/index.css';

              reportDatabaseUnavailable('PostgreSQL is not reachable');

              createRoot(document.getElementById('root')).render(
                React.createElement(MemoryRouter, { initialEntries: ['/cos/dashboard'] },
                  React.createElement(GlobalAdvisoryProvider, null,
                    React.createElement('div', { className: 'min-h-screen bg-port-bg text-port-text' },
                      React.createElement(SetupBanner),
                      React.createElement(DatabaseStatusBanner),
                      React.createElement(GlobalAdvisoryBar),
                    ),
                  ),
                ),
              );
            `;
          },
          configureServer(vite) {
            vite.middlewares.use(`/${fixturePath}`, async (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(await vite.transformIndexHtml(
                `/${fixturePath}`,
                '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/advisory-fixture.jsx"></script></body></html>',
              ));
            });
          },
        }],
        server: { host: '127.0.0.1', port: 0 },
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);

  afterAll(() => fixture?.close());

  it.each([320, 390])('gives the +1 more toggle and sibling controls 44px non-overlapping touch targets at %i px on coarse pointers', async (width) => {
    const context = await fixture.browser.newContext({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    try {
      const session = await context.newCDPSession(page);
      await session.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'hover', value: 'none' }, { name: 'pointer', value: 'coarse' }],
      });
      await loadAdvisoryBar(page, fixture.origin);

      const toggle = page.getByRole('button', { name: /\+1 more/ });
      const dismiss = page.getByRole('button', { name: 'Dismiss database status banner' });

      const metrics = await page.evaluate(() => {
        const banner = document.querySelector('[data-testid="database-status-banner"]');
        const toggleEl = [...banner.querySelectorAll('button')].find((b) => b.textContent.includes('+1 more'));
        const dismissEl = banner.querySelector('button[aria-label="Dismiss database status banner"]');
        const retryEl = [...banner.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Retry');
        const settingsEl = banner.querySelector('a[href="/settings/database"]');
        const measure = (el) => {
          const r = el.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return {
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
            width: r.width,
            height: r.height,
            centerHitsSelf: hit?.closest('a, button') === el,
          };
        };
        return {
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          banner: banner.getBoundingClientRect().toJSON(),
          toggle: measure(toggleEl),
          dismiss: measure(dismissEl),
          retry: measure(retryEl),
          settings: measure(settingsEl),
        };
      });

      expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.innerWidth);
      expect(metrics.toggle.width).toBeGreaterThanOrEqual(44);
      expect(metrics.toggle.height).toBeGreaterThanOrEqual(44);
      expect(metrics.dismiss.width).toBeGreaterThanOrEqual(44);
      expect(metrics.dismiss.height).toBeGreaterThanOrEqual(44);
      expect(metrics.retry.height).toBeGreaterThanOrEqual(44);
      expect(metrics.settings.height).toBeGreaterThanOrEqual(44);

      // Controls stay inside the banner and do not overlap each other.
      expect(metrics.toggle.right).toBeLessThanOrEqual(metrics.dismiss.left - 4);
      expect(metrics.toggle.left).toBeGreaterThanOrEqual(metrics.banner.left);
      expect(metrics.dismiss.right).toBeLessThanOrEqual(metrics.banner.right);
      expect(metrics.toggle.centerHitsSelf).toBe(true);
      expect(metrics.dismiss.centerHitsSelf).toBe(true);
      expect(metrics.retry.centerHitsSelf).toBe(true);
      expect(metrics.settings.centerHitsSelf).toBe(true);

      // Tapping +1 more expands the queued SetupBanner; tapping dismiss promotes it.
      await toggle.click();
      expect(await toggle.getAttribute('aria-expanded')).toBe('true');
      await page.getByTestId('setup-banner').waitFor({ state: 'visible' });
      await dismiss.click();
      await page.getByTestId('database-status-banner').waitFor({ state: 'detached' });
      await page.getByTestId('setup-banner').waitFor({ state: 'visible' });
    } finally {
      await context.close();
    }
  });

  it('keeps the +1 more toggle compact with a >=24px hit area on fine pointers', async () => {
    const context = await fixture.browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    try {
      const session = await context.newCDPSession(page);
      await session.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'hover', value: 'hover' }, { name: 'pointer', value: 'fine' }],
      });
      await loadAdvisoryBar(page, fixture.origin);

      const metrics = await page.evaluate(() => {
        const banner = document.querySelector('[data-testid="database-status-banner"]');
        const toggleEl = [...banner.querySelectorAll('button')].find((b) => b.textContent.includes('+1 more'));
        const dismissEl = banner.querySelector('button[aria-label="Dismiss database status banner"]');
        const afterStyle = getComputedStyle(toggleEl, '::after');
        return {
          toggleRect: toggleEl.getBoundingClientRect().toJSON(),
          dismissRect: dismissEl.getBoundingClientRect().toJSON(),
          afterContent: afterStyle.content,
          afterMinWidth: parseFloat(afterStyle.minWidth),
          afterMinHeight: parseFloat(afterStyle.minHeight),
        };
      });

      expect(metrics.toggleRect.height).toBeLessThanOrEqual(28);
      expect(metrics.afterContent).not.toBe('none');
      expect(metrics.afterMinWidth).toBeGreaterThanOrEqual(24);
      expect(metrics.afterMinHeight).toBeGreaterThanOrEqual(24);
      expect(metrics.toggleRect.right).toBeLessThanOrEqual(metrics.dismissRect.left - 4);
    } finally {
      await context.close();
    }
  });
});
