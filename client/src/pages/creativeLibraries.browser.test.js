// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { createServer } from 'vite';
import react from '../../vite.react.js';
import { chromium } from 'playwright-core';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../test/browserFixture.js';
import { resolveTestChrome } from '../../../scripts/lib/testChrome.js';

vi.setConfig({ testTimeout: 90000 });
const chrome = resolveTestChrome();
const root = join(import.meta.dirname, '../..');

// The phone top bar `Layout` puts above every page: two 6px paddings, a 44px control and its border.
const TOP_BAR = 57;
const PAGES = ['/mood-boards', '/storyboards', '/creative-director', '/film', '/music-video'];
const at = '2026-01-01T00:00:00.000Z';
const directorProject = (id, aspectRatio, jobId) => ({
  id, name: `Example ${aspectRatio}`, status: 'draft', aspectRatio, quality: 'standard', targetDurationSeconds: 30,
  createdAt: at, updatedAt: at, renderPreview: { kind: 'image', jobId, label: 'Scene 1' },
});
const RESPONSES = {
  '/providers': { providers: [] },
  '/mood-boards': [{ id: 'board', name: 'Example board', description: '', updatedAt: at, itemCounts: { total: 1 }, visualCount: 1,
    previewItems: [{ id: 'pin', type: 'image', imageUrl: '/data/images/tall.png' }] }],
  '/storyboards': [{ id: 'story', name: 'Example storyboard', updatedAt: at, beatCount: 1, panelCount: 1, runtimeSec: 4 }],
  '/creative-director': [directorProject('wide', '16:9', 'wide'), directorProject('tall', '9:16', 'tall')],
  '/writers-room/works': { total: 1, nextCursor: null, items: [{ id: 'film', title: 'Example film', kind: 'screenplay', status: 'draft', wordCount: 1, draftCount: 1, updatedAt: at }] },
  '/writers-room/works/film': { id: 'film', title: 'Example film', drafts: [], activeDraftBody: '' },
  '/brain/threads': { threads: [] },
  '/music-video': { total: 1, nextCursor: null, items: [{ id: 'video', name: 'Example video', status: 'ready', stage: 'board', updatedAt: at, createdAt: at,
    preview: { kind: 'image', src: '/data/images/tall.png', label: 'Frame' }, spend: { spentUsd: 0, capUsd: null }, sceneCount: 1, shotSummary: '1 scene' }] },
};

describe.skipIf(!chrome)('creative project libraries in Chromium', () => {
  let fixture;
  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'creative-libraries', createServer, chromium,
      launchOptions: { executablePath: chrome, args: ['--mute-audio'] },
      viteConfig: temp => ({
        configFile: false, root, cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: {
          entries: ['src/pages/{MoodBoards,Storyboards,CreativeDirector,MusicVideo}.jsx', 'src/components/film/shell/FilmLibraryPage.jsx'],
          include: ['react', 'react-dom/client'],
        },
        plugins: [react(), {
          name: 'creative-libraries-fixture', enforce: 'pre',
          resolveId(id) {
            if (id === '/libraries-fixture.jsx') return '\0libraries-fixture.jsx';
            if (/(^|\/)services\/socket(\.js)?$|^\.\/socket(\.js)?$/.test(id)) return '\0libraries-socket';
          },
          load(id) {
            if (id === '\0libraries-socket') {
              return 'export default { on() {}, off() {}, emit() {}, connected: true, io: { on() {}, off() {} } }; export const onSocketReconnect = () => () => {};';
            }
            if (id !== '\0libraries-fixture.jsx') return;
            return `
              import React from 'react';
              import { createRoot } from 'react-dom/client';
              import { MemoryRouter, Routes, Route } from '/src/lib/router/index.js';
              import MoodBoards from '/src/pages/MoodBoards.jsx';
              import Storyboards from '/src/pages/Storyboards.jsx';
              import CreativeDirector from '/src/pages/CreativeDirector.jsx';
              import FilmLibraryPage from '/src/components/film/shell/FilmLibraryPage.jsx';
              import MusicVideo from '/src/pages/MusicVideo.jsx';
              import '/src/components/film/film.css';
              import '/src/index.css';
              import CommissionConfigForm from '/src/components/creative-commission/CommissionConfigForm.jsx';
              import { patchFormState, toForm } from '/src/components/creative-commission/commissionForm.js';
              const h = React.createElement;
              function Commission() {
                const [form, setForm] = React.useState(() => toForm({ name: 'Example', targetAbility: 'video', generation: { videoMode: 'local' },
                  brief: { intent: 'Test scene', production: { openingFrame: true,
                    subjects: [{ type: 'character', source: 'new', count: 2, sheet: true, direction: 'Two pilots' }],
                    castSheets: { mode: 'local' }, references: { mode: 'local' } } } }));
                return h('div', { id: 'commission-panel', style: { width: 'min(100%, 340px)', padding: '12px' } },
                  h(CommissionConfigForm, { form, onSave() {}, patchForm(path,value) { setForm(prev => patchFormState(prev,path,value)); } }));
              }
              const pages = { '/commission': Commission, '/mood-boards': MoodBoards, '/storyboards': Storyboards, '/creative-director': CreativeDirector, '/film': FilmLibraryPage, '/music-video': MusicVideo };
              createRoot(document.getElementById('root')).render(
                h(MemoryRouter, { initialEntries: [new URLSearchParams(location.search).get('at')] },
                  h('div', { style: { display: 'flex', flexDirection: 'column', height: '100vh' } },
                    h('div', { style: { height: ${TOP_BAR}, flexShrink: 0 } }),
                    h('main', { style: { flex: 1, minHeight: 0 } }, h(Routes, null,
                      ...Object.entries(pages).map(([path, Page]) => h(Route, { key: path, path, element: h(Page) })),
                      h(Route, { path: '/creative-director/:id/overview', element: h('p', null, 'Opened project') }))))));`;
          },
          configureServer(vite) {
            vite.middlewares.use('/libraries-test', async (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(await vite.transformIndexHtml('/libraries-test', '<meta name="viewport" content="width=device-width"><div id="root"></div><script type="module" src="/libraries-fixture.jsx"></script>'));
            });
          },
        }],
        server: { host: '127.0.0.1', port: 0 },
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);
  afterAll(() => fixture?.close());

  // Every request is contained by this fixture; no live API, catalog or provider.
  // A phone gets a coarse pointer, so the 44px controls count against the budget.
  async function open(path, options) {
    const page = await fixture.browser.newPage(options);
    page.setDefaultTimeout(60000);
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== new URL(fixture.origin).origin) return route.abort();
      if (url.pathname.startsWith('/data/')) {
        const [width, height] = url.pathname.includes('tall') ? [900, 1600] : [1600, 900];
        return route.fulfill({ contentType: 'image/svg+xml', body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"/>` });
      }
      if (!url.pathname.startsWith('/api/')) return route.continue();
      return route.fulfill({ json: RESPONSES[url.pathname.slice(4)] ?? [] });
    });
    await page.goto(`${fixture.origin}libraries-test?at=${encodeURIComponent(path)}`);
    return page;
  }

  it.each([[390, 340], [1280, 340], [1280, 640]])('fits the commission editor at %ipx in a %ipx panel', async (width, panelWidth) => {
    const page = await open('/commission', { viewport: { width, height: 844 }, hasTouch: width < 500 });
    try {
      const panel = page.locator('#commission-panel');
      await panel.evaluate((el, w) => { el.style.width = `${w}px`; }, panelWidth);
      await page.getByLabel('Creative output').selectOption('film');
      await page.getByLabel('Video length').selectOption('8');
      const height = await panel.evaluate(el => el.scrollHeight);
      expect(height).toBeLessThanOrEqual(panelWidth === 640 ? 730 : 1040);
      await panel.evaluate(el => Object.assign(el.style, { height: '640px', overflowY: 'auto' }));
      const save = page.getByRole('button', { name: 'Save', exact: true });
      const panelBox = await panel.boundingBox();
      const saveBox = await save.boundingBox();
      expect(saveBox.y + saveBox.height).toBeLessThanOrEqual(panelBox.y + panelBox.height);
      expect(await page.getByLabel('Cast sheet model', { exact: true }).isVisible()).toBe(false);
      await page.getByRole('button', { name: /Two pilots/ }).click();
      expect(await page.locator('#commission-subject-0-direction').evaluate(el => document.activeElement === el)).toBe(true);
      expect(await page.locator('#commission-gen-targetDurationSeconds').inputValue()).toBe('8');
      const done = page.getByRole('button', { name: 'Done', exact: true });
      const doneBox = await done.boundingBox();
      expect(doneBox.y + doneBox.height).toBeLessThanOrEqual((await save.boundingBox()).y);
      await done.click();
      await page.getByRole('button', { name: /^Cast sheets / }).click();
      await page.getByLabel('Cast sheet model', { exact: true }).waitFor();
      await page.getByRole('button', { name: /^References / }).click();
      expect(await page.getByLabel('Cast sheet model', { exact: true }).isVisible()).toBe(false);
      expect(await page.getByLabel('Reference image model', { exact: true }).isVisible()).toBe(true);
      const overflow = await page.locator('#commission-panel').evaluate(panel => {
        const edge = panel.getBoundingClientRect().right;
        return [...panel.querySelectorAll('input, select, button, textarea')].filter(el => el.getBoundingClientRect().right > edge + 1)
          .map(el => el.id || el.getAttribute('aria-label') || el.textContent);
      });
      expect(overflow).toEqual([]);
      expect(await page.locator('#commission-panel').evaluate(panel => panel.scrollWidth - panel.clientWidth)).toBeLessThanOrEqual(1);
    } finally { await page.close(); }
  });

  it.each(PAGES)('%s shows its first picture within 300px on a phone, with search beside Sort', async (path) => {
    const page = await open(path, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    try {
      // Film leads with the featured film, its first project picture.
      const picture = page.locator('.film-feature, [data-project-picture]').first();
      await picture.waitFor();
      const search = await page.getByRole('searchbox').boundingBox();
      const sort = await page.getByRole('combobox', { name: 'Sort', exact: true }).boundingBox();
      expect(Math.abs((search.y + search.height / 2) - (sort.y + sort.height / 2))).toBeLessThan(2);
      expect((await picture.boundingBox()).y).toBeLessThanOrEqual(300);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    } finally { await page.close(); }
  });

  it('keeps 16:9 and 9:16 pictures one height, uncropped, and opens the project from the picture', async () => {
    const page = await open('/creative-director', { viewport: { width: 1280, height: 900 } });
    try {
      const pictures = page.locator('[data-project-picture]');
      await pictures.nth(1).locator('img').waitFor();
      const [wide, tall] = [await pictures.nth(0).boundingBox(), await pictures.nth(1).boundingBox()];
      expect(tall.y).toBe(wide.y);
      expect(tall.height).toBeCloseTo(wide.height, 0);
      expect(wide.width / wide.height).toBeCloseTo(1.6, 1);
      const art = pictures.nth(1).locator('img');
      expect(await art.evaluate(element => getComputedStyle(element).objectFit)).toBe('contain');
      expect((await art.boundingBox()).height).toBeCloseTo(tall.height, 0);
      await page.mouse.click(tall.x + tall.width / 2, tall.y + tall.height / 2);
      await page.getByText('Opened project').waitFor();
    } finally { await page.close(); }
  });
});
