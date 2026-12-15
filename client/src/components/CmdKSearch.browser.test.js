// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '../../vite.react.js';
import { chromium } from 'playwright-core';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../test/browserFixture.js';
import { resolveTestChrome } from '../../../scripts/lib/testChrome.js';

const chrome = resolveTestChrome();

describe.skipIf(!chrome)('command palette viewport and keyboard layout', () => {
  let browser;
  let fixture;
  let origin;
  beforeAll(async () => {
    // Each startup phase is bounded and cleaned up inside the hook (#10543).
    fixture = await startBrowserFixture({ name: 'palette-chrome', createServer, chromium,
      launchOptions: { executablePath: chrome, args: ['--mute-audio'] }, viteConfig: temp => ({
      configFile: false,
      // Concurrent fixtures and linked worktrees must not replace each other's
      // optimized dependencies in the shared node_modules/.vite cache.
      cacheDir: join(temp, 'vite-cache'),
      // Pre-bundle only what this fixture renders, not the whole app's graph.
      optimizeDeps: { entries: ['src/components/CmdKSearch.jsx'], include: ['react', 'react-dom/client'] },
      root: fileURLToPath(new URL('../..', import.meta.url)),
      plugins: [react(), {
        name: 'palette-browser-fixture',
        resolveId(id) { if (id === '/palette-fixture.jsx') return '\0palette-fixture.jsx'; },
        load(id) {
          if (id !== '\0palette-fixture.jsx') return;
          return `
            import React from 'react';
            import { createRoot } from 'react-dom/client';
            import { MemoryRouter, useLocation } from '/src/lib/router/index.js';
            import CmdKSearch from '/src/components/CmdKSearch.jsx';
            import Modal from '/src/components/ui/Modal.jsx';
            import '/src/index.css';
            function Probe() { return React.createElement('output', null, useLocation().pathname); }
            const showModal = new URLSearchParams(location.search).has('modal');
            createRoot(document.getElementById('root')).render(
              React.createElement(MemoryRouter, null,
                React.createElement('button', { id: 'opener' }, 'Open'),
                showModal && React.createElement(Modal, { open: true, highPriority: true, ariaLabel: 'Confirmation' },
                  React.createElement('button', null, 'Confirm action')),
                React.createElement(CmdKSearch), React.createElement(Probe))
            );
          `;
        },
        configureServer(vite) {
          vite.middlewares.use('/palette-test', async (_req, res) => {
            res.setHeader('Content-Type', 'text/html');
            res.end(await vite.transformIndexHtml('/palette-test',
              '<div id="root"></div><script type="module" src="/palette-fixture.jsx"></script>'));
          });
        },
      }],
      server: { host: '127.0.0.1', port: 0 },
    }) });
    ({ browser, origin } = fixture);
  }, BROWSER_FIXTURE_STARTUP_MS);
  afterAll(() => fixture?.close());

  it('puts the open palette above a high-priority modal for pointer and keyboard input', async () => {
    const page = await browser.newPage();
    try {
      await page.route('**/api/**', route => route.fulfill({ json: { nav: [], actions: [], features: [] } }));
      await page.goto(`${origin}palette-test?modal`);
      const confirm = page.getByRole('button', { name: 'Confirm action' });
      await confirm.focus();
      await page.keyboard.press('ControlOrMeta+k');
      const input = page.getByRole('combobox', { name: 'Command palette' });
      // Trial click waits for the input to receive pointer events through the stacked backdrops.
      await input.click({ trial: true });
      await page.keyboard.press('Tab');
      expect(await page.getByRole('button', { name: 'Close command palette' }).evaluate(el => el === document.activeElement)).toBe(true);
      await page.keyboard.press('Escape');
      await input.waitFor({ state: 'detached' });
      expect(await confirm.evaluate(el => el === document.activeElement)).toBe(true);
    } finally {
      await page.close();
    }
  });

  it('dismisses the palette with a 44px touch target at 375px', async () => {
    const page = await browser.newPage({ viewport: { width: 375, height: 667 }, hasTouch: true });
    try {
      await page.route('**/api/**', route => route.fulfill({ json: { nav: [], actions: [], features: [] } }));
      await page.goto(`${origin}palette-test`);
      await page.locator('#opener').focus();
      await page.keyboard.press('ControlOrMeta+k');
      const close = page.getByRole('button', { name: 'Close command palette' });
      await close.waitFor();
      expect(await close.boundingBox()).toMatchObject({ width: 44, height: 44 });
      await close.tap();
      await page.getByRole('dialog', { name: 'Command palette' }).waitFor({ state: 'detached' });
    } finally {
      await page.close();
    }
  });

  it.each([{ width: 756, height: 412 }, { width: 667, height: 320 }, { width: 1440, height: 1000 }])(
    'keeps active results visible at $width x $height and preserves dispatch and capture',
    async (viewport) => {
      const page = await browser.newPage({ viewport });
      try {
        await page.route('**/api/**', route => {
          const path = new URL(route.request().url()).pathname;
          const body = path === '/api/palette/manifest'
            ? { nav: Array.from({ length: 40 }, (_, i) => ({
              id: `nav.example.${i}`, path: `/example/${i}`, label: `Example ${String(i).padStart(2, '0')}`,
              section: 'Example', aliases: [], keywords: [],
            })), actions: [{
              id: 'brain_capture',
              label: 'Capture to Brain',
              section: 'Brain',
              parameters: {
                type: 'object',
                required: ['text'],
                properties: { text: { type: 'string', description: 'The content to capture, phrased naturally.' } },
              },
            }] }
            : { features: [], layouts: [], sources: [], items: [] };
          return route.fulfill({ json: body });
        });
        await page.goto(`${origin}palette-test`);
        await page.locator('#opener').focus();
        await page.keyboard.press('ControlOrMeta+k');
        const input = page.getByRole('combobox');
        const searchResponse = page.waitForResponse(response => response.url().includes('/api/search'));
        const catalogResponse = page.waitForResponse(response => response.url().includes('/api/catalog/ingredients'));
        await input.fill('Example');
        await Promise.all([searchResponse, catalogResponse]);
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await page.getByRole('option').first().waitFor();
        const count = await page.getByRole('option').count();
        expect(count).toBeGreaterThan(6);
        const activeOutline = async () => page.evaluate(() => {
          const input = document.querySelector('[role="combobox"]');
          const active = document.getElementById(input.getAttribute('aria-activedescendant'));
          return {
            activeId: active.id,
            activeOutline: getComputedStyle(active).outlineStyle,
            activeWidth: getComputedStyle(active).outlineWidth,
            activeColor: getComputedStyle(active).outlineColor,
            inactiveOutline: getComputedStyle(document.querySelector(`[role="option"]:not(#${CSS.escape(active.id)})`)).outlineStyle,
          };
        });
        await page.emulateMedia({ forcedColors: 'active' });
        const forcedIndicator = await activeOutline();
        expect(forcedIndicator.activeOutline).toBe('solid');
        expect(forcedIndicator.activeWidth).toBe('2px');
        expect(forcedIndicator.activeColor).not.toBe('rgba(0, 0, 0, 0)');
        await page.emulateMedia({ forcedColors: 'none' });
        for (let i = 0; i < count; i += 1) {
          if (i) {
            const previous = await input.getAttribute('aria-activedescendant');
            await page.keyboard.press('ArrowDown');
            await page.waitForFunction(id => document.querySelector('[role="combobox"]').getAttribute('aria-activedescendant') !== id, previous);
          }
          await page.waitForFunction(() => {
            const input = document.querySelector('[role="combobox"]');
            const active = document.getElementById(input.getAttribute('aria-activedescendant')).getBoundingClientRect();
            const list = document.querySelector('[role="listbox"]').parentElement.getBoundingClientRect();
            return active.top >= list.top - 1 && active.bottom <= list.bottom + 1;
          });
          const indicator = await activeOutline();
          expect(indicator.activeOutline).toBe('solid');
          expect(indicator.activeWidth).toBe('2px');
          expect(indicator.inactiveOutline).toBe('none');
          const geometry = await page.getByRole('dialog').evaluate(dialog => {
            const rect = el => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, height: r.height }; };
            const list = dialog.querySelector('[role="listbox"]').parentElement;
            const active = document.getElementById(dialog.querySelector('[role="combobox"]').getAttribute('aria-activedescendant'));
            return { panel: rect(dialog), header: rect(dialog.firstElementChild), footer: rect(dialog.lastElementChild),
              list: rect(list), active: rect(active), overflow: list.scrollHeight > list.clientHeight };
          });
          for (const rect of [geometry.panel, geometry.header, geometry.footer, geometry.list]) {
            expect(rect.top).toBeGreaterThanOrEqual(0);
            expect(rect.bottom).toBeLessThanOrEqual(viewport.height);
          }
          expect(geometry.active.top).toBeGreaterThanOrEqual(geometry.list.top - 1);
          expect(geometry.active.bottom).toBeLessThanOrEqual(geometry.list.bottom + 1);
          expect(geometry.overflow).toBe(true);
          if (viewport.height === 1000) expect(geometry.list.height).toBe(384);
        }
        const selected = await input.getAttribute('aria-activedescendant');
        const destination = await page.locator('[role="option"]').evaluateAll((options, id) =>
          options.find(option => option.id === id).textContent.match(/\/example\/\d+/)[0], selected);
        await page.keyboard.press('Enter');
        await page.waitForFunction(path => document.querySelector('output').textContent === path, destination);
        await page.locator('#opener').focus();
        await page.keyboard.press('ControlOrMeta+k');
        await input.fill('Capture to Brain');
        await page.getByRole('option').first().click();
        const captureInput = page.getByRole('textbox', { name: 'Capture to Brain', exact: true });
        await captureInput.fill('Synthetic thought');
        const capture = await page.getByRole('dialog').boundingBox();
        expect(capture.y + capture.height).toBeLessThanOrEqual(viewport.height);
        const back = page.getByRole('button', { name: 'Back (Esc)' });
        const captureButton = page.getByRole('button', { name: 'Capture thought' });
        const focused = control => control.evaluate(el => el === document.activeElement);
        expect(await focused(captureInput)).toBe(true);
        await page.keyboard.press('Shift+Tab');
        expect(await focused(back)).toBe(true);
        await page.keyboard.press('Shift+Tab');
        expect(await focused(captureButton)).toBe(true);
        await page.keyboard.press('Tab');
        expect(await focused(back)).toBe(true);
        await page.keyboard.press('Tab');
        expect(await focused(captureInput)).toBe(true);
        await page.keyboard.press('Escape');
        await input.waitFor();
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => document.activeElement.id === 'opener');
      } finally {
        await page.close();
      }
    }, 60000,
  );
});
