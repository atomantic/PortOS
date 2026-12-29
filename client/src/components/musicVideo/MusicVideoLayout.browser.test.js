// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import react from '../../../vite.react.js';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../test/browserFixture.js';
import { resolveTestChrome } from '../../../../scripts/lib/testChrome.js';

const chrome = resolveTestChrome();
const root = join(import.meta.dirname, '../../..');
const route = '/music-video/example/publish';
const entry = '/music-video-focus-fixture.jsx';
const layout = 'src/components/musicVideo/MusicVideoLayout.jsx';
const editor = 'src/components/musicVideo/stages/EditorStage.jsx';
const preview = 'src/components/musicVideo/PreviewDock.jsx';
const platformsPanel = 'src/components/musicVideo/publish/PublishPlatformsPanel.jsx';

describe.skipIf(!chrome)('Music Video layout', () => {
  let fixture;
  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'music-video-focus', createServer, chromium,
      launchOptions: { executablePath: chrome },
      viteConfig: temp => ({
        configFile: false, root, cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: { entries: [layout, editor, preview, platformsPanel], include: ['react', 'react-dom/client', 'react/jsx-runtime'] },
        plugins: [react(), {
          name: 'music-video-focus-fixture',
          resolveId: id => id === entry ? '\0' + entry : undefined,
          load(id) {
            if (id !== '\0' + entry) return;
            return `
              import React, { useState } from 'react';
              import { createRoot } from 'react-dom/client';
              import MusicVideoLayout, { MUSIC_VIDEO_PAGE_ID, MUSIC_VIDEO_SCROLL_ID } from '/${layout}';
              import { MUSIC_VIDEO_STAGES, stageChecklist } from '/src/lib/musicVideoStages.js';
              import StageChecklist from '/src/components/ui/StageChecklist.jsx';
              import PublishPlatformsPanel from '/${platformsPanel}';
              import { PUBLISH_TARGETS } from '/src/components/musicVideo/publish/PublishPostingPanel.jsx';
              import { THEMES } from '/src/themes/portosThemes.js';
              import EditorStage from '/${editor}';
              import PreviewDock from '/${preview}';
              import { MemoryRouter } from '/src/lib/router/index.js';
              import '/src/index.css';
              import '/src/styles/themes/glass.css';

              const stages = MUSIC_VIDEO_STAGES.map(stage => ({ ...stage, state: 'pending' }));
              const notes = Object.fromEntries(stages.map(({ id }) => [id, 'Example step note']));
              const h = React.createElement;
              function Editor() {
                const project = { id: 'p', trackId: 't', name: 'Example film', audioAnalysis: { durationSec: 10 },
                  audioLayers: Array.from({ length: 32 }, (_, i) => ({
                    id: 'line-' + i, label: 'Line ' + (i + 1), startSec: 1, durationSec: 2, volume: 1,
                  })),
                  scenes: [{ sceneId: 's', startSec: 0, endSec: 10, order: 0, prompt: 'Opening' }] };
                const previewDock = h(PreviewDock, {
                  project, compact: true, controlsBeside: true, onEditShot() {},
                  sources: [{ id: 'animatic', kind: 'animatic', label: 'Storyboard animatic' }, { id: 'other', kind: 'composite', label: 'Composite' }],
                });
                const [editorMenuEl, editorMenuRef] = useState(null);
                const board = { project, previewDock, editorMenuEl, songClock: () => null, seekInSong() {}, replaceProject() {}, setEditorRange() {} };
                const layoutEl = h(MusicVideoLayout, {
                      project, stage: 'editor', progress: { stages }, spend: {}, notes, editorMenuRef,
                      headerControls: h('select', { className: 'w-56 h-8 min-w-0' }, h('option', null, project.name)),
                      nextAction: { label: 'Build the publishing kit', kind: 'run' }, trackLabel: '—',
                      onStageChange() {}, onOpenSettings() {}, onRename() {}, autopilot: { label: 'Autopilot' },
                    }, h(EditorStage, { board }));
                // \`?editor=page\` nests it the way the page does; bare \`?editor\` scrolls in \`main\`.
                return h(MemoryRouter, null, location.search === '?editor=page'
                  ? h('main', { className: 'h-dvh overflow-hidden' },
                    h('div', { id: MUSIC_VIDEO_PAGE_ID, className: 'flex h-full flex-col max-md:overflow-auto' },
                      h('div', { id: MUSIC_VIDEO_SCROLL_ID, className: 'min-h-0 flex-1 p-4 max-md:flex-none md:overflow-auto md:p-6' }, layoutEl)))
                  : h('main', { className: 'h-dvh overflow-auto p-6' }, layoutEl));
              }
              function Publish() {
                const [platforms, setPlatforms] = useState({ youtube: { enabled: true }, x: { enabled: true } });
                const [skipped, setSkipped] = useState([]);
                const targets = PUBLISH_TARGETS.filter(({ target }) => platforms[target]?.enabled && !skipped.includes(target));
                const project = { id: 'example', name: 'Example film', renderHistoryId: 'render', publishKit: {
                  builtAt: '2026-01-01', copyDraftedAt: '2026-01-01', posts: { youtube: {} },
                } };
                const publishing = { platforms, targets, enabledTargets: targets.map(row => row.target),
                  setPlatform: (key, patch) => setPlatforms(prev => ({ ...prev, [key]: { ...prev[key], ...patch } })),
                  setTargetSkipped: (key, skip) => setSkipped(prev => skip ? [...prev, key] : prev.filter(item => item !== key)),
                };
                return h('main', { className: 'h-dvh overflow-auto p-6' }, h(MusicVideoLayout, {
                  project, stage: 'publish', onStageChange() {}, progress: { stages }, notes, spend: {},
                  lead: h(StageChecklist, { items: stageChecklist('publish', project, undefined, publishing), onAction() {} }),
                  dock: h('div', { className: 'bg-port-card rounded-lg border border-port-border p-3' }, 'Preview'),
                }, h(PublishPlatformsPanel, { projectId: project.id, project, publishing })));
              }
              function Fixture() {
                const [open, setOpen] = useState(true);
                return h('main', { className: 'h-dvh overflow-hidden' },
                  h('div', { id: MUSIC_VIDEO_PAGE_ID, className: 'flex h-full flex-col max-md:overflow-auto' },
                    h('h1', { className: 'h-28 shrink-0' }, 'Music Video'),
                    h('div', { id: MUSIC_VIDEO_SCROLL_ID, className: 'min-h-0 flex-1 p-4 max-md:flex-none md:overflow-auto md:p-6' },
                      open ? h(MusicVideoLayout, {
                        project: { name: 'Example project' }, stage: 'publish', onStageChange() {},
                        progress: { stages }, spend: { spentUsd: 0, capUsd: null, unpriced: 0 }, notes,
                      }, h('div', { style: { height: 1100 } }),
                        h('button', { type: 'button', className: 'block h-11' }, 'Previous control'),
                        h('button', { type: 'button', className: 'block h-11' }, 'Publish control'),
                        h('button', { type: 'button', className: 'block h-11', onClick: () => setOpen(false) }, 'Back to projects'))
                        : h('h2', null, 'Projects'))));
              }
              if (location.search === '?publish') {
                document.documentElement.dataset.portTheme = 'lumen-glass-day';
                document.documentElement.dataset.portThemeFamily = 'glass';
                const theme = THEMES['lumen-glass-day'];
                for (const [name, value] of Object.entries({ ...theme.colors, ...theme.tokens })) {
                  document.documentElement.style.setProperty(name, value);
                }
              }
              createRoot(document.getElementById('root')).render(h(location.search === '?publish' ? Publish : location.search.startsWith('?editor') ? Editor : Fixture));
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

  it('keeps the glass-theme publish checklist out of the backdrop blur layer as destinations change', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1200, height: 900 } });
    try {
      await page.route('**/api/**', route => route.fulfill({ json: [] }));
      await page.goto(new URL(route + '?publish', fixture.origin).href);
      const checklist = page.getByRole('region', { name: 'What this step needs' });
      const destinations = page.getByRole('region', { name: 'Release destinations' });
      const youtubeCard = destinations.getByRole('listitem').filter({
        has: page.getByRole('checkbox', { name: 'Include YouTube', exact: true }),
      });
      const assertChecklist = async (count) => {
        await expect.poll(() => checklist.getByText('Posted to every enabled platform (1 of ' + count + ')').isVisible()).toBe(true);
        expect(await checklist.evaluate(node => getComputedStyle(node).backdropFilter)).toBe('none');
        // The destination card still uses the glass theme's usual blur.
        expect(await youtubeCard.evaluate(node => getComputedStyle(node).backdropFilter)).toMatch(/blur\(/);
      };
      await assertChecklist(2);
      await destinations.getByText(/More platforms/).click();
      await destinations.getByRole('button', { name: 'Turn on LinkedIn' }).click();
      await assertChecklist(3);
      await destinations.getByRole('checkbox', { name: 'Include LinkedIn' }).uncheck();
      await assertChecklist(2);
      await destinations.getByRole('checkbox', { name: 'Include LinkedIn' }).check();
      await assertChecklist(3);
      expect(await checklist.getByText('LinkedIn: not started').isVisible()).toBe(true);
    } finally {
      await page.close();
    }
  });

  it('scrolls track names and clips together below the transport and range controls', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1200, height: 760 } });
    try {
      await page.route('**/api/**', route => route.fulfill({ json: [] }));
      await page.goto(new URL(route + '?editor', fixture.origin).href);
      const timeline = page.getByRole('region', { name: 'Timeline', exact: true });
      const last = timeline.getByRole('group', { name: 'Audio layer: Line 32' });
      await last.waitFor();
      const controls = ['Play', 'Record', 'Set In', 'Set Out'].map(name => timeline.getByRole('button', { name, exact: true }));
      const positions = () => Promise.all(controls.map(async button => (await button.boundingBox()).y));
      const before = await positions();
      await last.scrollIntoViewIfNeeded();
      expect(await positions()).toEqual(before);
      const tracks = timeline.getByRole('group', { name: 'Timeline tracks' });
      expect(await tracks.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
      const viewport = await tracks.boundingBox();
      const range = await timeline.getByRole('group', { name: 'In/out range' }).boundingBox();
      expect(viewport.y).toBeGreaterThanOrEqual(range.y + range.height);
      const label = timeline.getByRole('button', { name: 'Solo Line 32' });
      const row = await last.boundingBox();
      const button = await label.boundingBox();
      expect(row.y).toBeGreaterThanOrEqual(viewport.y);
      expect(row.y + row.height).toBeLessThanOrEqual(viewport.y + viewport.height + 1);
      expect(button.y).toBeGreaterThanOrEqual(row.y);
      expect(button.y + button.height).toBeLessThanOrEqual(row.y + row.height);
      await timeline.getByRole('button', { name: 'Zoom in' }).click();
      const scroller = timeline.getByTestId('shot-timeline-scroller');
      expect(await scroller.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
      expect(await tracks.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    } finally {
      await page.close();
    }
  });

  it('keeps the preview and play bar stable when Audio editing or a drag shortens the pane', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1300, height: 750 } });
    try {
      await page.route('**/api/**', route => route.fulfill({ json: [] }));
      await page.goto(new URL(route + '?editor', fixture.origin).href);
      const picture = page.locator('[data-preview-picture]');
      await picture.waitFor();
      const checkPreview = async () => {
        const frames = await picture.evaluate(async image => {
          const scrub = image.parentElement.querySelector('[data-preview-scrub]');
          const pane = image.closest('.mv-editor-preview');
          const sizes = [];
          for (let i = 0; i < 18; i++) {
            await new Promise(requestAnimationFrame);
            if (i >= 6) {
              const bottom = Math.max(image.getBoundingClientRect().bottom, scrub.getBoundingClientRect().bottom);
              sizes.push([image.clientWidth, image.clientHeight, scrub.clientWidth, bottom <= pane.getBoundingClientRect().bottom]);
            }
          }
          return sizes;
        });
        expect(frames).toEqual(frames.map(() => frames[0]));
        expect(frames[0][0]).toBeGreaterThan(200);
        expect(frames[0][2]).toBeGreaterThan(200);
        expect(frames[0][3]).toBe(true);
      };
      const header = page.locator('header').first();
      await header.getByRole('button', { name: 'Editor layout' }).click();
      expect((await header.boundingBox()).height).toBeLessThan(56);
      await page.getByText('Audio editing', { exact: true }).click();
      await checkPreview();
      const bar = page.getByRole('separator').and(page.locator('[aria-orientation="horizontal"]'));
      const { x, y, width } = await bar.boundingBox();
      await page.mouse.move(x + width / 2, y + 2);
      await page.mouse.down();
      await page.mouse.move(x + width / 2, y - 45, { steps: 5 });
      await page.mouse.up();
      expect((await bar.boundingBox()).y).toBeLessThan(y - 30);
      await checkPreview();
      await page.setViewportSize({ width: 390, height: 844 });
      // Film Look belongs to both layouts. Wait for the wide-only tab to leave on reflow.
      await page.getByRole('tab', { name: 'Effects' }).waitFor({ state: 'detached' });
      await page.getByRole('tab', { name: 'Film Look' }).waitFor();
      const tracks = page.getByRole('group', { name: 'Timeline tracks' });
      expect(await tracks.evaluate(el => el.clientHeight)).toBeGreaterThanOrEqual(44);
      expect(await tracks.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
      expect(await picture.evaluate(el => el.getBoundingClientRect().right <= window.innerWidth)).toBe(true);
      expect(await header.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    } finally {
      await page.close();
    }
  });

  it('holds the Editor to the screen on a phone, through a rotation and back', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 390, height: 844 } });
    try {
      await page.route('**/api/**', route => route.fulfill({ json: [] }));
      await page.goto(new URL(route + '?editor=page', fixture.origin).href);
      const picture = page.locator('[data-preview-picture]');
      const play = page.getByRole('button', { name: 'Play', exact: true }).last();
      await picture.waitFor();
      const workspace = page.getByRole('button', { name: 'Zoom in' });
      await workspace.waitFor();
      const editorHeight = () => page.locator('.mv-editor-preview').evaluate(async el => {
        // Let observers and their correction frame run, then read twice apart.
        const root = el.closest('[class*="min-h-[32rem]"]');
        const read = () => Math.round(root.getBoundingClientRect().height);
        const wait = () => new Promise(resolve => setTimeout(resolve, 400));
        await wait();
        const first = read();
        await wait();
        return [first, read()];
      });
      const phone = await editorHeight();
      expect(phone[1]).toBe(phone[0]);
      expect(phone[0]).toBeLessThanOrEqual(844);
      const apart = (await play.boundingBox()).y - (await picture.boundingBox()).y;
      expect(Math.abs(apart)).toBeLessThanOrEqual(844);

      await page.setViewportSize({ width: 844, height: 844 });
      const wide = await editorHeight();
      expect(wide[1]).toBe(wide[0]);
      expect(wide[0]).toBeLessThanOrEqual(844);
      await page.setViewportSize({ width: 390, height: 844 });
      expect(await editorHeight()).toEqual(phone);
    } finally {
      await page.close();
    }
  }, 30000);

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
