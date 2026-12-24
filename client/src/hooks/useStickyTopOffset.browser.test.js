// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import react from '../../vite.react.js';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../test/browserFixture.js';
import { resolveTestChrome } from '../../../scripts/lib/testChrome.js';

const chrome = resolveTestChrome();
const root = fileURLToPath(new URL('../..', import.meta.url));
const route = '/test/sticky-scroll-padding';
const entry = '/sticky-scroll-padding-fixture.jsx';

describe.skipIf(!chrome)('owner-scoped sticky scroll-padding in nested/adjacent panes', () => {
  let fixture;

  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'sticky-scroll-padding',
      createServer,
      chromium,
      launchOptions: { executablePath: chrome },
      viteConfig: (temp) => ({
        configFile: false,
        root,
        cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: {
          entries: ['src/hooks/useStickyTopOffset.js'],
          include: ['react', 'react-dom/client', 'react/jsx-runtime'],
        },
        plugins: [
          react(),
          {
            name: 'sticky-scroll-padding-fixture',
            resolveId: (id) => (id === entry ? `\0${entry}` : undefined),
            load(id) {
              if (id !== `\0${entry}`) return;
              return `
                import React, { useState } from 'react';
                import { createRoot } from 'react-dom/client';
                import { useStickyTopOffset } from '/src/hooks/useStickyTopOffset.js';
                import '/src/index.css';

                const h = React.createElement;

                function PreviewBar({ onHide }) {
                  const stickyRef = useStickyTopOffset();
                  return h('div', {
                    ref: stickyRef,
                    'data-testid': 'preview-bar',
                    className: 'sticky top-0 z-10 bg-port-card border-b border-port-border p-2',
                    style: { height: '220px' },
                  },
                    h('div', { className: 'flex items-center justify-between text-xs' },
                      h('span', null, 'Sticky Film Look Preview'),
                      h('button', { type: 'button', 'data-testid': 'hide-preview', onClick: onHide }, 'Hide preview'),
                    ),
                  );
                }

                function SmallRegisteredBar() {
                  const stickyRef = useStickyTopOffset();
                  return h('div', {
                    ref: stickyRef,
                    'data-testid': 'small-bar',
                    className: 'sticky top-0 z-10 bg-port-card border-b border-port-border',
                    style: { height: '36px' },
                  }, 'Small bar');
                }

                function ResponsiveBar() {
                  const stickyRef = useStickyTopOffset();
                  return h('div', {
                    ref: stickyRef,
                    'data-testid': 'responsive-bar',
                    className: 'sticky top-0 lg:static z-10 bg-port-card border-b border-port-border',
                    style: { height: '56px' },
                  }, 'Responsive actions');
                }

                function App() {
                  const [showPreview, setShowPreview] = useState(true);
                  const mode = new URLSearchParams(location.search).get('mode') || 'docked';

                  if (mode === 'responsive') {
                    return h('div', {
                      'data-testid': 'responsive-owner',
                      className: 'h-dvh overflow-y-auto p-4',
                    },
                      h(ResponsiveBar),
                      h('div', { style: { height: '1400px' } }, 'Body'),
                    );
                  }

                  return h('div', {
                    'data-page-layout-body': '',
                    'data-testid': 'outer-page',
                    className: 'h-dvh overflow-y-auto p-4',
                  },
                    h('div', { className: 'grid grid-cols-2 gap-4' },
                      // Pane A: owns a tall sticky preview bar AND contains a nested scroller with no sticky bar.
                      h('section', {
                        'data-testid': 'pane-preview-owner',
                        className: 'h-[480px] overflow-auto rounded border border-port-border bg-port-bg',
                      },
                        showPreview ? h(PreviewBar, { onHide: () => setShowPreview(false) }) : null,
                        h('div', { className: 'space-y-3 p-3' },
                          h('div', {
                            'data-testid': 'nested-subpane',
                            className: 'h-32 overflow-y-auto rounded border border-port-border p-2',
                          }, h('div', { style: { height: '300px' } }, 'Nested scrollable subpane')),
                          ...Array.from({ length: 16 }, (_, i) =>
                            h('button', {
                              key: i,
                              type: 'button',
                              'data-testid': 'pane-a-btn-' + i,
                              className: 'block w-full rounded border border-port-border px-3 py-2 text-left text-xs',
                            }, 'Control ' + (i + 1)),
                          ),
                        ),
                      ),

                      // Pane B: adjacent sibling scroller with NO sticky bar.
                      h('section', {
                        'data-testid': 'pane-sibling-plain',
                        className: 'h-[480px] overflow-auto rounded border border-port-border bg-port-bg p-3',
                      }, h('div', { style: { height: '900px' } }, 'Plain sibling dock pane')),

                      // Pane C: adjacent sibling scroller with explicit local token offset.
                      h('section', {
                        'data-testid': 'pane-sibling-local-token',
                        className: 'h-[240px] overflow-auto [--port-sticky-top-offset:2.5rem] rounded border border-port-border bg-port-bg p-3',
                      }, h('div', { style: { height: '600px' } }, 'Sibling with local token')),

                      // Pane D: owner with explicit local token LARGER than its registered sticky bar.
                      h('section', {
                        'data-testid': 'pane-local-larger',
                        className: 'h-[240px] overflow-auto [--port-sticky-top-offset:7rem] rounded border border-port-border bg-port-bg',
                      },
                        h(SmallRegisteredBar),
                        h('div', { style: { height: '600px' } }, 'Local offset preserved'),
                      ),

                      // Pane E: owner with explicit inline scrollPaddingTop (mirroring DawTimeline).
                      h('section', {
                        'data-testid': 'pane-local-utility',
                        className: 'h-[240px] overflow-auto rounded border border-port-border bg-port-bg',
                        style: { scrollPaddingTop: '5rem' },
                      },
                        h(SmallRegisteredBar),
                        h('div', { style: { height: '600px' } }, 'scroll-pt utility preserved'),
                      ),
                    ),
                  );
                }

                createRoot(document.getElementById('root')).render(h(App));
              `;
            },
            configureServer(vite) {
              vite.middlewares.use(route, async (_req, res) => {
                res.setHeader('Content-Type', 'text/html');
                res.end(await vite.transformIndexHtml(
                  route,
                  `<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module" src="${entry}"></script>`,
                ));
              });
            },
          },
        ],
        server: { host: '127.0.0.1', port: 0 },
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);

  afterAll(() => fixture?.close());

  it('scopes preview bar clearance strictly to its owning pane and preserves sibling/local offsets', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.goto(new URL(route, fixture.origin).href);
      await page.getByTestId('preview-bar').waitFor();

      const offsets = await page.evaluate(() => {
        const read = (el) => getComputedStyle(el).scrollPaddingTop;
        return {
          html: read(document.documentElement),
          outerPage: read(document.querySelector('[data-testid="outer-page"]')),
          panePreviewOwner: read(document.querySelector('[data-testid="pane-preview-owner"]')),
          nestedSubpane: read(document.querySelector('[data-testid="nested-subpane"]')),
          paneSiblingPlain: read(document.querySelector('[data-testid="pane-sibling-plain"]')),
          paneSiblingLocalToken: read(document.querySelector('[data-testid="pane-sibling-local-token"]')),
          paneLocalLarger: read(document.querySelector('[data-testid="pane-local-larger"]')),
          paneLocalUtility: read(document.querySelector('[data-testid="pane-local-utility"]')),
        };
      });

      // Outer ancestors, nested subpane, and plain sibling must NOT receive the preview offset.
      expect(offsets.html).toBe('0px');
      expect(offsets.outerPage).toBe('0px');
      expect(offsets.nestedSubpane).toBe('0px');
      expect(offsets.paneSiblingPlain).toBe('0px');

      // Only the owning pane gets the preview bar's clearance (220px + 8px cushion = 228px).
      expect(parseFloat(offsets.panePreviewOwner)).toBeGreaterThanOrEqual(220);

      // Explicit local offsets on siblings and owners are preserved.
      expect(offsets.paneSiblingLocalToken).toBe('40px'); // 2.5rem
      expect(offsets.paneLocalLarger).toBe('112px'); // max(7rem=112px, 44px)
      expect(offsets.paneLocalUtility).toBe('80px'); // inline 5rem

      // Shift+Tab inside the preview-owning pane keeps focused controls below the sticky preview bar.
      await page.getByTestId('pane-a-btn-12').focus();
      await page.evaluate(() => {
        const pane = document.querySelector('[data-testid="pane-preview-owner"]');
        pane.scrollTop = pane.scrollHeight;
      });
      await page.getByTestId('pane-a-btn-15').focus();
      for (let i = 0; i < 12; i += 1) {
        await page.keyboard.press('Shift+Tab');
      }
      const geometry = await page.evaluate(() => {
        const bar = document.querySelector('[data-testid="preview-bar"]').getBoundingClientRect();
        const active = document.activeElement.getBoundingClientRect();
        return { barBottom: bar.bottom, activeTop: active.top, activeId: document.activeElement.dataset.testid };
      });
      expect(geometry.activeId).toBe('pane-a-btn-3');
      expect(geometry.activeTop).toBeGreaterThanOrEqual(geometry.barBottom - 1);

      // Unmounting the sticky preview bar resets the owning pane back to 0px.
      await page.getByTestId('hide-preview').click();
      await page.getByTestId('preview-bar').waitFor({ state: 'detached' });
      const afterHide = await page.evaluate(() => {
        const pane = document.querySelector('[data-testid="pane-preview-owner"]');
        return {
          scrollPaddingTop: getComputedStyle(pane).scrollPaddingTop,
          hasOwnerAttr: pane.hasAttribute('data-sticky-scroll-owner'),
        };
      });
      expect(afterHide.scrollPaddingTop).toBe('0px');
      expect(afterHide.hasOwnerAttr).toBe(false);
    } finally {
      await page.close();
    }
  });

  it('clears sticky offset automatically when a responsive lg:static bar becomes static', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 800, height: 720 } });
    try {
      await page.goto(new URL(`${route}?mode=responsive`, fixture.origin).href);
      await page.getByTestId('responsive-bar').waitFor();

      const narrowOffset = await page.evaluate(() =>
        getComputedStyle(document.querySelector('[data-testid="responsive-owner"]')).scrollPaddingTop,
      );
      expect(parseFloat(narrowOffset)).toBeGreaterThanOrEqual(56);

      await page.setViewportSize({ width: 1280, height: 720 });
      await page.waitForFunction(() =>
        getComputedStyle(document.querySelector('[data-testid="responsive-owner"]')).scrollPaddingTop === '0px',
      );
      const desktopOffset = await page.evaluate(() =>
        getComputedStyle(document.querySelector('[data-testid="responsive-owner"]')).scrollPaddingTop,
      );
      expect(desktopOffset).toBe('0px');
    } finally {
      await page.close();
    }
  });
});
