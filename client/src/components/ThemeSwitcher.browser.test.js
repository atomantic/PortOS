// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '../../vite.react.js';
import { chromium } from 'playwright-core';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../test/browserFixture.js';
import { DEFAULT_THEME_ID, THEME_IDS, THEMES } from '../themes/portosThemes.js';
import { resolveTestChrome } from '../../../scripts/lib/testChrome.js';

const chrome = resolveTestChrome();

describe.skipIf(!chrome)('theme chooser', () => {
  let browser;
  let fixture;
  let origin;

  beforeAll(async () => {
    // Each startup phase is bounded and cleaned up inside the hook (#10543).
    fixture = await startBrowserFixture({ name: 'theme-switcher-chrome', createServer, chromium,
      launchOptions: { executablePath: chrome, args: ['--mute-audio'] }, viteConfig: temp => ({
      configFile: false,
      cacheDir: join(temp, 'vite-cache'),
      // Pre-bundle only what this fixture renders, not the whole app's graph.
      optimizeDeps: { entries: ['src/components/ThemeContext.jsx', 'src/components/ThemeSwitcher.jsx'], include: ['react', 'react-dom/client'] },
      root: fileURLToPath(new URL('../..', import.meta.url)),
      plugins: [react(), {
        name: 'theme-switcher-browser-fixture',
        resolveId(id) { if (id === '/theme-switcher-fixture.jsx') return '\0theme-switcher-fixture.jsx'; },
        load(id) {
          if (id !== '\0theme-switcher-fixture.jsx') return;
          return `
            import React from 'react';
            import { createRoot } from 'react-dom/client';
            import { ThemeProvider } from '/src/components/ThemeContext.jsx';
            import ThemeSwitcher from '/src/components/ThemeSwitcher.jsx';
            import '/src/index.css';
            createRoot(document.getElementById('root')).render(
              React.createElement(ThemeProvider, null,
                React.createElement(React.Fragment, null,
                  React.createElement('button', { id: 'before', className: 'bg-gray-800/50' }, 'Before'),
                  React.createElement('div', { id: 'trigger-row' }, React.createElement(ThemeSwitcher)),
                  React.createElement('button', { id: 'after' }, 'After')))
            );
          `;
        },
        configureServer(vite) {
          vite.middlewares.use('/theme-switcher-test', async (_req, res) => {
            res.setHeader('Content-Type', 'text/html');
            res.end(await vite.transformIndexHtml('/theme-switcher-test',
              '<div id="root"></div><script type="module" src="/theme-switcher-fixture.jsx"></script>'));
          });
        },
      }],
      server: { host: '127.0.0.1', port: 0 },
    }) });
    ({ browser, origin } = fixture);
  }, BROWSER_FIXTURE_STARTUP_MS);

  afterAll(() => fixture?.close());

  // Cold navigation also compiles the fixture and CSS before the interception can run.
  it.each(['cold boot', 'live switch'])('waits for the selected theme stylesheet on %s', async mode => {
    const page = await browser.newPage();
    const theme = THEMES['lumen-glass-day'];
    const root = page.locator('html');
    const marker = page.getByRole('button', { name: 'Before' });
    const daySheet = '**/src/styles/themes/day.css*';
    const hold = Promise.withResolvers();
    try {
      await page.route('**/api/**', route => route.fulfill({ json: {} }));
      await page.route(daySheet, async route => {
        await hold.promise;
        await route.continue();
      });

      if (mode === 'cold boot') {
        await page.addInitScript(themeId => localStorage.setItem('portos-theme', themeId), theme.id);
      }
      const requested = page.waitForRequest(request => new URL(request.url()).pathname.endsWith('/themes/day.css'));
      await page.goto(`${origin}theme-switcher-test`, { waitUntil: 'domcontentloaded' });

      if (mode === 'live switch') {
        const trigger = page.getByRole('button', { name: /Switch theme/ });
        await trigger.click();
        await page.getByRole('menuitemradio', { name: theme.label }).click();
      }
      await requested;

      if (mode === 'cold boot') {
        expect(await marker.count()).toBe(0);
        expect(await root.getAttribute('data-port-theme')).toBeNull();
      } else {
        expect(await marker.isVisible()).toBe(true);
        expect(await root.getAttribute('data-port-theme')).toBe(DEFAULT_THEME_ID);
      }

      hold.resolve();
      await marker.waitFor();
      await page.waitForFunction(id => document.documentElement.dataset.portTheme === id, theme.id);
      await expect.poll(() => marker.evaluate(node => getComputedStyle(node).backgroundColor), { timeout: 5000 })
        .toBe(`rgba(${theme.colors['--port-card'].split(' ').join(', ')}, 0.55)`);
      expect(await page.locator('body').evaluate(node => getComputedStyle(node, '::after').animationName))
        .toBe('portos-glass-drift-b');
    } finally {
      hold.resolve();
      await page.close();
    }
  }, 45000);

  it.each(THEME_IDS)('applies legacy text variants only in their active state on %s', async themeId => {
    const page = await browser.newPage();
    try {
      await page.addInitScript(id => localStorage.setItem('portos-theme', id), themeId);
      await page.route('**/api/**', route => route.fulfill({ json: {} }));
      await page.goto(`${origin}theme-switcher-test`);
      await page.waitForFunction(id => document.documentElement.dataset.portTheme === id, themeId);
      await page.evaluate(() => {
        const fixture = document.createElement('div');
        fixture.innerHTML = `
          <button id="remove" class="text-gray-500 hover:text-red-400">Remove</button>
          <button id="close" class="text-gray-400 hover:text-white">Close</button>
          <input id="field" class="text-white placeholder:text-gray-600" placeholder="Enter value">
          <a href="#field" id="skip" class="focus:bg-port-accent focus:text-port-on-accent">Skip</a>
        `;
        document.body.append(fixture);
      });
      const remove = page.locator('#remove');
      const close = page.locator('#close');
      const field = page.locator('#field');
      const skip = page.locator('#skip');
      const color = (locator, pseudo = null) => locator.evaluate((element, pseudo) =>
        getComputedStyle(element, pseudo).color, pseudo);
      const ink = name => `rgb(${THEMES[themeId].colors[name].split(' ').join(', ')})`;

      expect(await color(remove)).toBe(ink('--port-text-muted'));
      expect(await color(close)).toBe(ink('--port-text-muted'));
      expect(await color(field, '::placeholder')).toBe(ink('--port-text-muted'));
      await field.fill('Typed text');
      expect(await color(field)).toBe(ink('--port-text'));

      await remove.hover();
      await expect.poll(() => color(remove)).toBe(ink('--port-error-text'));
      await close.hover();
      await expect.poll(() => color(remove)).toBe(ink('--port-text-muted'));
      await expect.poll(() => color(close)).toBe(ink('--port-text'));

      await skip.focus();
      await expect.poll(() => color(skip)).toBe(ink('--port-on-accent'));
      await expect.poll(() => skip.evaluate(element => getComputedStyle(element).backgroundColor))
        .toBe(ink('--port-accent'));
    } finally {
      await page.close();
    }
  }, 15000);

  it.each([{ width: 640, height: 400 }, { width: 360, height: 400 }, { width: 1280, height: 800 }])(
    'keeps selected and keyboard-focused themes visible at $width×$height', async ({ width, height }) => {
      const page = await browser.newPage({ viewport: { width, height } });
      try {
        await page.addInitScript(themeId => localStorage.setItem('portos-theme', themeId), THEME_IDS.at(-1));
        await page.route('**/api/**', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
        await page.goto(`${origin}theme-switcher-test`);
        await page.addStyleTag({ content: '#trigger-row{position:absolute;top:340px;left:16px}' });
        const trigger = page.getByRole('button', { name: /Switch theme/ });
        const menu = page.getByRole('menu', { name: 'Interface theme' });
        await trigger.focus();
        await page.keyboard.press('Enter');
        await menu.waitFor();
        const items = page.getByRole('menuitemradio');
        expect(await items.count()).toBe(THEME_IDS.length);
        expect(await items.last().getAttribute('aria-checked')).toBe('true');

        const expectFocusVisible = async () => {
          const bounds = await page.evaluate(() => {
            const menuElement = document.querySelector('[role="menu"]');
            const item = document.activeElement;
            const menuRect = menuElement.getBoundingClientRect();
            const itemRect = item.getBoundingClientRect();
            return {
              left: menuRect.left, top: menuRect.top, right: menuRect.right, bottom: menuRect.bottom,
              clientTop: menuElement.clientTop, clientHeight: menuElement.clientHeight,
              scrollHeight: menuElement.scrollHeight,
              itemTop: itemRect.top, itemBottom: itemRect.bottom,
              viewportWidth: innerWidth, viewportHeight: innerHeight,
            };
          });
          expect(bounds.left).toBeGreaterThanOrEqual(8);
          expect(bounds.right).toBeLessThanOrEqual(bounds.viewportWidth - 8);
          expect(bounds.top).toBeGreaterThanOrEqual(8);
          expect(bounds.bottom).toBeLessThanOrEqual(bounds.viewportHeight - 8);
          expect(bounds.scrollHeight).toBeGreaterThan(bounds.clientHeight);
          expect(bounds.itemTop).toBeGreaterThanOrEqual(bounds.top + bounds.clientTop);
          expect(bounds.itemBottom).toBeLessThanOrEqual(bounds.top + bounds.clientTop + bounds.clientHeight);
        };

        await expectFocusVisible();
        await page.keyboard.press('ArrowUp');
        await expectFocusVisible();
        await page.keyboard.press('Home');
        await expectFocusVisible();
        await page.keyboard.press('End');
        await expectFocusVisible();
        await page.keyboard.press('Escape');
        expect(await menu.count()).toBe(0);
        expect(await trigger.evaluate(element => element === document.activeElement)).toBe(true);

        await page.keyboard.press('Enter');
        await page.getByRole('menu').waitFor();
        await page.keyboard.press('Tab');
        expect(await page.getByRole('menu').count()).toBe(0);
        expect(await page.locator('#after').evaluate(element => element === document.activeElement)).toBe(true);
      } finally {
        await page.close();
      }
    },
  );
});
