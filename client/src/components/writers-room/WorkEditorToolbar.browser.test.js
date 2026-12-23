// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '../../../vite.react.js';
import { chromium } from 'playwright-core';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../test/browserFixture.js';
import { resolveTestChrome } from '../../../../scripts/lib/testChrome.js';

const chrome = resolveTestChrome();

// Mounts the toolbar alone with fake props, so the Work menu's real layout is
// measured in a browser at the phone and desktop sizes named in #25982.
describe.skipIf(!chrome)('Writers Room work menu layout', () => {
  let browser;
  let fixture;
  let origin;

  beforeAll(async () => {
    fixture = await startBrowserFixture({ name: 'work-menu-chrome', createServer, chromium,
      launchOptions: { executablePath: chrome, args: ['--mute-audio'] }, viteConfig: temp => ({
      configFile: false,
      cacheDir: join(temp, 'vite-cache'),
      optimizeDeps: { entries: ['src/components/writers-room/WorkEditorToolbar.jsx'], include: ['react', 'react-dom/client'] },
      root: fileURLToPath(new URL('../../..', import.meta.url)),
      plugins: [react(), {
        name: 'work-menu-browser-fixture',
        resolveId(id) { if (id === '/work-menu-fixture.jsx') return '\0work-menu-fixture.jsx'; },
        load(id) {
          if (id !== '\0work-menu-fixture.jsx') return;
          return `
            import React from 'react';
            import { createRoot } from 'react-dom/client';
            import { createMemoryRouter, RouterProvider } from '/src/lib/router/index.js';
            import WorkEditorToolbar from '/src/components/writers-room/WorkEditorToolbar.jsx';
            import '/src/index.css';
            const noop = () => {};
            const props = {
              work: { id: 'w1', title: 'Example Work', status: 'drafting', kind: 'novel', drafts: [] },
              ownerKeyRef: { current: null }, publishMetadata: null, headerCollapsed: false,
              title: 'Example Work', setTitle: noop, commitTitle: noop, status: 'drafting', commitStatus: noop,
              viewMode: 'edit', setViewMode: noop, dirty: false, saving: false, switchingDraft: false,
              polishBusy: false, exercisePending: false, handleSave: noop, handleSnapshot: noop,
              runningKind: null, runAnalysis: noop, setDrawer: noop, liveEnabled: false, toggleLiveMode: noop,
              readingTheme: 'dark', toggleReadingTheme: () => { window.__toggled = (window.__toggled || 0) + 1; },
            };
            const router = createMemoryRouter([{ path: '/', element: React.createElement('div', { style: { display: 'flex', justifyContent: 'flex-end', padding: '12px', marginTop: (Number(new URLSearchParams(location.search).get('top')) || 0) + 'px' } }, React.createElement(WorkEditorToolbar, props)) }], { initialEntries: ['/'] });
            createRoot(document.getElementById('root')).render(React.createElement(RouterProvider, { router }));
          `;
        },
        configureServer(vite) {
          vite.middlewares.use('/work-menu-test', async (_req, res) => {
            res.setHeader('Content-Type', 'text/html');
            res.end(await vite.transformIndexHtml('/work-menu-test',
              '<div id="root"></div><script type="module" src="/work-menu-fixture.jsx"></script>'));
          });
        },
      }],
      server: { host: '127.0.0.1', port: 0 },
    }) });
    ({ browser, origin } = fixture);
  }, BROWSER_FIXTURE_STARTUP_MS);

  afterAll(() => fixture?.close());

  // `top` pushes the toolbar down the phone page, the way the real header sits below app chrome.
  async function openMenu(width, height, top = 0) {
    const page = await browser.newPage();
    await page.setViewportSize({ width, height });
    await page.goto(`${origin}work-menu-test?top=${top}`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Work menu' }).click();
    await page.getByRole('button', { name: 'Versions' }).waitFor();
    return page;
  }

  // Rect of the menu, measured from its own "Versions" entry's scroll container.
  const menuRect = page => page.evaluate(() => {
    const menu = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Versions').closest('.overflow-y-auto');
    const r = menu.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, bottom: r.bottom, height: r.height,
      scrollHeight: menu.scrollHeight, clientHeight: menu.clientHeight, viewportHeight: window.innerHeight };
  });

  it('fits a menu opened near the top of a 390x664 phone window', async () => {
    const page = await openMenu(390, 664, 0);
    try {
      const rect = await menuRect(page);
      console.log(`390x664 top=0 menu ${JSON.stringify(rect)}`);
      expect(rect.top).toBeGreaterThanOrEqual(0);
      expect(rect.bottom).toBeLessThanOrEqual(rect.viewportHeight);
    } finally {
      await page.close();
    }
  });

  it('scrolls a menu opened mid-screen on a 390x664 phone window, and presses the last entry', async () => {
    const page = await openMenu(390, 664, 280);
    try {
      const rect = await menuRect(page);
      console.log(`390x664 top=280 menu ${JSON.stringify(rect)}`);
      expect(rect.top).toBeGreaterThanOrEqual(0);
      expect(rect.bottom).toBeLessThanOrEqual(rect.viewportHeight);
      expect(rect.scrollHeight).toBeGreaterThan(rect.clientHeight);

      const last = page.getByRole('button', { name: /reading theme/i });
      await last.scrollIntoViewIfNeeded();
      await last.click();
      expect(await page.evaluate(() => window.__toggled)).toBe(1);
      expect(await page.getByRole('button', { name: 'Versions' }).count()).toBe(0);
    } finally {
      await page.close();
    }
  });

  it('keeps the 1440x900 menu on the old right-0 top-full mt-1 w-60 placement', async () => {
    const page = await openMenu(1440, 900);
    try {
      const rect = await menuRect(page);
      const expected = await page.evaluate(() => {
        const trigger = document.querySelector('button[aria-label="Work menu"]');
        const wrapper = trigger.parentElement.getBoundingClientRect();
        return { left: wrapper.right - 240, top: wrapper.bottom + 4, width: 240 };
      });
      console.log(`1440x900 menu ${JSON.stringify(rect)} expected ${JSON.stringify(expected)}`);
      expect(rect.left).toBeCloseTo(expected.left, 0);
      expect(rect.top).toBeCloseTo(expected.top, 0);
      expect(rect.width).toBe(expected.width);
    } finally {
      await page.close();
    }
  });
});
