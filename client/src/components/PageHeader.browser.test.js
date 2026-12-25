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
const fixturePath = 'page-header-geometry-test';

describe.skipIf(!chrome)('PageHeader responsive geometry in Chromium', () => {
  let fixture;

  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'page-header-geometry',
      createServer,
      chromium,
      launchOptions: { executablePath: chrome, args: ['--mute-audio'] },
      warmup: async (page, origin) => {
        await page.goto(`${origin}${fixturePath}`, { waitUntil: 'domcontentloaded' });
        await page.getByRole('heading', { level: 1, name: 'AI Providers' }).waitFor();
      },
      viteConfig: (temp) => ({
        configFile: false,
        root,
        cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: { entries: ['src/components/PageHeader.jsx'], include: ['react', 'react-dom/client'] },
        plugins: [react(), {
          name: 'page-header-geometry-fixture',
          enforce: 'pre',
          resolveId(id) {
            if (id === '/page-header-fixture.jsx') return '\0page-header-fixture.jsx';
          },
          load(id) {
            if (id !== '\0page-header-fixture.jsx') return;
            return `
              import React, { useState } from 'react';
              import { createRoot } from 'react-dom/client';
              import PageHeader from '/src/components/PageHeader.jsx';
              import { Brain } from '/src/components/icons/index.js';
              import '/src/index.css';

              function Fixture() {
                const [clicked, setClicked] = useState([]);
                const record = (name) => () => setClicked((prev) => [...prev, name]);
                const mode = new URLSearchParams(location.search).get('mode') || 'multi';
                return React.createElement('div', { className: 'min-h-screen bg-port-bg text-port-text' },
                  mode === 'single'
                    ? React.createElement(PageHeader, {
                        icon: Brain,
                        title: 'FableLoom',
                        subtitle: 'Branching narratives readers play through as a graph of scenes.',
                        actions: React.createElement('button', {
                          type: 'button',
                          className: 'port-btn port-btn-primary',
                          onClick: record('New loom'),
                        }, 'New loom'),
                      })
                    : React.createElement(PageHeader, {
                        icon: Brain,
                        title: 'AI Providers',
                        subtitle: 'Configure model providers and API keys.',
                        actions: React.createElement(React.Fragment, null,
                          React.createElement('button', {
                            type: 'button',
                            className: 'port-btn port-btn-secondary',
                            onClick: record('Refresh'),
                          }, 'Refresh'),
                          React.createElement('button', {
                            type: 'button',
                            className: 'port-btn port-btn-secondary',
                            onClick: record('Export'),
                          }, 'Export'),
                          React.createElement('button', {
                            type: 'button',
                            className: 'port-btn port-btn-primary',
                            onClick: record('Add Provider'),
                          }, 'Add Provider'),
                        ),
                      }),
                  React.createElement('output', { 'data-testid': 'clicked' }, JSON.stringify(clicked)),
                );
              }

              createRoot(document.getElementById('root')).render(React.createElement(Fixture));
            `;
          },
          configureServer(vite) {
            vite.middlewares.use(`/${fixturePath}`, async (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(await vite.transformIndexHtml(
                `/${fixturePath}`,
                '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/page-header-fixture.jsx"></script></body></html>',
              ));
            });
          },
        }],
        server: { host: '127.0.0.1', port: 0 },
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);

  afterAll(() => fixture?.close());

  it.each([320, 390])('wraps multi-button actions below the title at %i px without squeezing the heading or clipping controls', async (width) => {
    const page = await fixture.browser.newPage({ viewport: { width, height: 800 } });
    page.setDefaultTimeout(5000);
    try {
      await page.goto(`${fixture.origin}${fixturePath}?mode=multi`, { waitUntil: 'domcontentloaded' });
      const heading = page.getByRole('heading', { level: 1, name: 'AI Providers' });
      await heading.waitFor();

      const metrics = await page.evaluate(() => {
        const h1 = document.querySelector('h1');
        const icon = document.querySelector('svg');
        const buttons = [...document.querySelectorAll('button')];
        const header = h1.closest('.border-b');
        const rect = (el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
        };
        return {
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          header: rect(header),
          icon: rect(icon),
          h1: rect(h1),
          h1ScrollWidth: h1.scrollWidth,
          buttons: buttons.map((btn) => {
            const r = rect(btn);
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return {
              label: btn.textContent.trim(),
              rect: r,
              reachable: hit?.closest('button') === btn,
            };
          }),
        };
      });

      expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.innerWidth);
      // Heading keeps its intrinsic single-line width and never gets squeezed beside the actions.
      expect(metrics.h1.width).toBeGreaterThanOrEqual(90);
      expect(metrics.h1.height).toBeLessThanOrEqual(32);
      expect(metrics.h1ScrollWidth).toBeLessThanOrEqual(Math.ceil(metrics.h1.width) + 1);
      expect(metrics.h1.left).toBeGreaterThanOrEqual(metrics.icon.right - 1);
      expect(metrics.h1.right).toBeLessThanOrEqual(metrics.header.right);

      // Multi-button actions wrap cleanly below the heading and remain reachable inside the viewport.
      expect(metrics.buttons).toHaveLength(3);
      for (const btn of metrics.buttons) {
        expect(btn.rect.top).toBeGreaterThanOrEqual(metrics.h1.bottom - 1);
        expect(btn.rect.left).toBeGreaterThanOrEqual(0);
        expect(btn.rect.right).toBeLessThanOrEqual(width);
        expect(btn.reachable).toBe(true);
      }
      // Sibling action buttons on the same row do not overlap horizontally.
      for (let i = 0; i < metrics.buttons.length - 1; i++) {
        const a = metrics.buttons[i].rect;
        const b = metrics.buttons[i + 1].rect;
        const sameRow = Math.abs(a.top - b.top) < 4;
        if (sameRow) expect(a.right).toBeLessThanOrEqual(b.left + 1);
      }

      await page.getByRole('button', { name: 'Refresh' }).click();
      await page.getByRole('button', { name: 'Export' }).click();
      await page.getByRole('button', { name: 'Add Provider' }).click();
      expect(await page.getByTestId('clicked').textContent()).toBe('["Refresh","Export","Add Provider"]');
    } finally {
      await page.close();
    }
  });

  it('keeps title and action on one row with right-aligned action at 1280px desktop', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(5000);
    try {
      await page.goto(`${fixture.origin}${fixturePath}?mode=single`, { waitUntil: 'domcontentloaded' });
      const heading = page.getByRole('heading', { level: 1, name: 'FableLoom' });
      await heading.waitFor();

      const metrics = await page.evaluate(() => {
        const h1 = document.querySelector('h1');
        const btn = document.querySelector('button');
        const header = h1.closest('.border-b');
        const rect = (el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
        };
        return {
          header: rect(header),
          h1: rect(h1),
          btn: rect(btn),
        };
      });

      // Heading and action share the same horizontal band.
      expect(metrics.btn.top).toBeLessThan(metrics.h1.bottom);
      expect(metrics.btn.bottom).toBeGreaterThan(metrics.h1.top);
      // Action is right-aligned near the right padding of the header (sm:px-4 = 16px).
      expect(metrics.header.right - metrics.btn.right).toBeLessThanOrEqual(20);
    } finally {
      await page.close();
    }
  });
});
