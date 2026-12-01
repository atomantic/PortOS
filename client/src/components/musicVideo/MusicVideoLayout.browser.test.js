// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import react from '../../../vite.react.js';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../test/browserFixture.js';
import { resolveTestChrome } from '../../../../scripts/lib/testChrome.js';

const chrome = resolveTestChrome();
const root = fileURLToPath(new URL('../../..', import.meta.url));
const route = '/music-video/example/publish';
const entry = '/music-video-focus-fixture.jsx';
const layout = 'src/components/musicVideo/MusicVideoLayout.jsx';

describe.skipIf(!chrome)('Music Video keyboard focus', () => {
  let fixture;
  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'music-video-focus', createServer, chromium,
      launchOptions: { executablePath: chrome },
      viteConfig: temp => ({
        configFile: false, root, cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: { entries: [layout], include: ['react', 'react-dom/client', 'react/jsx-runtime'] },
        plugins: [react(), {
          name: 'music-video-focus-fixture',
          resolveId: id => id === entry ? '\0' + entry : undefined,
          load(id) {
            if (id !== '\0' + entry) return;
            return `
              import React, { useState } from 'react';
              import { createRoot } from 'react-dom/client';
              import MusicVideoLayout, { MUSIC_VIDEO_PAGE_ID, MUSIC_VIDEO_SCROLL_ID } from '/${layout}';
              import { MUSIC_VIDEO_STAGES } from '/src/lib/musicVideoStages.js';
              import '/src/index.css';

              const stages = MUSIC_VIDEO_STAGES.map(stage => ({ ...stage, state: 'pending' }));
              const notes = Object.fromEntries(stages.map(({ id }) => [id, 'Example step note']));
              const h = React.createElement;
              function Fixture() {
                const [open, setOpen] = useState(true);
                return h('main', { className: 'h-dvh overflow-hidden' },
                  h('div', { id: MUSIC_VIDEO_PAGE_ID, className: 'flex h-full flex-col max-md:overflow-auto' },
                    h('h1', { className: 'h-28 shrink-0' }, 'Music Video'),
                    h('div', { id: MUSIC_VIDEO_SCROLL_ID, className: 'min-h-0 flex-1 p-4 max-md:flex-none md:overflow-auto md:p-6' },
                      open ? h(MusicVideoLayout, {
                        project: { name: 'Example project' }, stage: 'publish', onStageChange() {},
                        progress: { stages }, spend: { spentUsd: 0, capUsd: null, unpriced: 0 }, notes,
                      }, h('div', { className: 'h-[1100px]' }),
                        h('button', { type: 'button', className: 'block h-11' }, 'Previous control'),
                        h('button', { type: 'button', className: 'block h-11' }, 'Publish control'),
                        h('button', { type: 'button', className: 'block h-11', onClick: () => setOpen(false) }, 'Back to projects'))
                        : h('h2', null, 'Projects'))));
              }
              createRoot(document.getElementById('root')).render(h(Fixture));
            `;
          },
          configureServer(vite) {
            vite.middlewares.use(route, async (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(await vite.transformIndexHtml(route, `<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module" src="${entry}"></script>`));
            });
          },
        }],
        server: { host: '127.0.0.1', port: 0 },
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);
  afterAll(() => fixture?.close());

  it.each([900, 1200])('keeps every step reachable by Tab at 1440×%i', async height => {
    const page = await fixture.browser.newPage({ viewport: { width: 1440, height } });
    try {
      await page.goto(new URL(route, fixture.origin).href);
      const steps = page.getByRole('navigation', { name: 'Steps', exact: true });
      const toggle = steps.getByRole('button', { name: 'Hide steps' });
      await toggle.focus();
      const scroller = page.locator('#mv-scroll');
      const rail = steps.locator('..');
      const pageScrollTop = await scroller.evaluate(el => el.scrollTop);
      const buttons = steps.getByRole('button');
      expect(await buttons.count()).toBeGreaterThan(2);
      for (const button of (await buttons.all()).slice(1)) {
        await page.keyboard.press('Tab');
        const rect = await button.evaluate(el => {
          const { top, bottom } = el.getBoundingClientRect();
          const railRect = el.closest('nav').parentElement.getBoundingClientRect();
          return {
            focused: el === document.activeElement,
            outlineOffset: getComputedStyle(el).outlineOffset,
            top, bottom, railTop: railRect.top, railBottom: railRect.bottom,
          };
        });
        expect(rect.focused).toBe(true);
        expect(rect.outlineOffset).toBe('-2px');
        expect(rect.top).toBeGreaterThanOrEqual(Math.max(0, rect.railTop) - 1);
        expect(rect.bottom).toBeLessThanOrEqual(Math.min(height, rect.railBottom) + 1);
      }
      expect(await scroller.evaluate(el => el.scrollTop)).toBe(pageScrollTop);
      const geometry = await rail.evaluate(el => ({
        scrollTop: el.scrollTop, overflow: el.scrollHeight - el.clientHeight,
      }));
      if (height === 900) {
        expect(geometry.scrollTop).toBeGreaterThan(0);
        expect(geometry.overflow).toBeGreaterThan(0);
      } else {
        expect(geometry).toEqual({ scrollTop: 0, overflow: 0 });
      }
    } finally {
      await page.close();
    }
  }, 30000);

  it('keeps phone focus above the fixed stage bar and clears the inset on exit', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    try {
      await page.goto(new URL(route, fixture.origin).href);
      const scroller = page.locator('#mv-page');
      const bar = page.getByRole('navigation', { name: 'Steps', exact: true });
      const previous = page.getByRole('button', { name: 'Previous control' });
      const publish = page.getByRole('button', { name: 'Publish control' });
      await previous.focus();
      const barTop = (await bar.boundingBox()).y;
      await publish.evaluate((button, top) => {
        const scroller = button.closest('#mv-page');
        scroller.scrollTop += button.getBoundingClientRect().top - top;
      }, barTop + 1);
      const before = await publish.boundingBox();
      expect(before.y).toBeGreaterThanOrEqual(barTop);
      expect(before.y + before.height).toBeLessThanOrEqual(844);

      await page.keyboard.press('Tab');
      expect(await publish.evaluate(el => el === document.activeElement)).toBe(true);
      const focused = await publish.boundingBox();
      expect(focused.y).toBeGreaterThanOrEqual(0);
      expect(focused.y + focused.height).toBeLessThanOrEqual(barTop);
      expect(await scroller.evaluate(el => getComputedStyle(el).scrollPaddingBottom)).toBe('80px');

      await page.getByRole('button', { name: 'Back to projects' }).click();
      await page.getByRole('heading', { name: 'Projects' }).waitFor();
      expect(await scroller.evaluate(el => getComputedStyle(el).scrollPaddingBottom)).toBe('auto');
    } finally {
      await page.close();
    }
  }, 30000);
});
