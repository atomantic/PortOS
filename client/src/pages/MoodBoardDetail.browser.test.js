// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { createServer } from 'vite';
import react from '../../vite.react.js';
import { chromium } from 'playwright-core';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../test/browserFixture.js';
import { resolveTestChrome } from '../../../scripts/lib/testChrome.js';

vi.setConfig({ testTimeout: 30000 });
const chrome = resolveTestChrome();
const root = join(import.meta.dirname, '../..');
const image = { name: 'reference.png', mimeType: 'image/png', buffer: Buffer.from('isolated image fixture') };
const video = { name: 'motion.mp4', mimeType: 'video/mp4', buffer: Buffer.from('isolated video fixture') };
const savedImage = { filename: 'upload-image.png', path: '/data/images/upload-image.png', metadata: { prompt: 'Paper boat' } };
const savedVideo = { id: 'upload-video', filename: 'upload-video.mp4', thumbnail: 'upload-video.jpg', prompt: 'Clouds' };
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');

const toolButton = (page, name) => page.getByRole('navigation', { name: 'Board tools' }).getByRole('button', { name, exact: true });
// Tools switch from the tabs inside the phone sheet, and from the header beside the rail.
const switchTool = async (page, name) => {
  const tab = page.getByRole('tab', { name, exact: true });
  await (await tab.isVisible() ? tab : toolButton(page, name)).click();
};
const pinAction = async (page, pin, name) => {
  await page.getByRole('button', { name: new RegExp(`^Actions for ${pin}`) }).click();
  await page.getByRole('menuitem', { name }).click();
};

// Every request is contained by this fixture; no live API, catalog or provider.
async function openBoard(fixture, viewport, containerWidth, items = [], boardOverrides = {}) {
  const page = await fixture.browser.newPage({ viewport });
  page.setDefaultTimeout(10000);
  const boards = { a: { id: 'a', name: 'Example A', items: structuredClone(items), ...boardOverrides }, b: { id: 'b', name: 'Example B', items: [] } };
  const state = { calls: [], updates: [], failures: 0, hold: null, release: null, errors: [] };
  page.on('pageerror', error => state.errors.push(error.message));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== new URL(fixture.origin).origin) return route.abort();
    if (url.pathname.startsWith('/data/')) {
      // A pin with a size gets a picture of that shape, as the server reads it from the file.
      const sized = items.find(item => item.width && url.pathname.includes(item.id));
      return sized
        ? route.fulfill({ contentType: 'image/svg+xml', body: `<svg xmlns="http://www.w3.org/2000/svg" width="${sized.width}" height="${sized.height}"/>` })
        : route.fulfill({ contentType: 'image/png', body: pixel });
    }
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const path = url.pathname.slice(4);
    state.calls.push(path);
    if (path.endsWith('/upload')) {
      if (state.hold) await state.hold;
      return route.fulfill({ json: path === '/image-gen/upload' ? savedImage : savedVideo });
    }
    if (path === '/mood-boards/a/pinterest/import') {
      const { url } = route.request().postDataJSON();
      const item = { id: 'pinterest-pin', type: 'image', source: url, imageUrl: '/data/images/pinterest-pin.jpg' };
      boards.a.items.push(item);
      return route.fulfill({ json: { board: boards.a, added: 1, found: 1 } });
    }
    const itemMatch = path.match(/^\/mood-boards\/([ab])\/items\/([^/]+)$/);
    if (itemMatch && route.request().method() === 'PATCH') {
      const item = boards[itemMatch[1]].items.find(row => row.id === itemMatch[2]);
      const patch = route.request().postDataJSON();
      state.updates.push({ id: itemMatch[2], patch });
      Object.assign(item, patch);
      return route.fulfill({ json: item });
    }
    if (/^\/mood-boards\/[ab]\/analyze$/.test(path)) return route.fulfill({ json: null });
    if (/^\/mood-boards\/[ab]\/usages$/.test(path)) return route.fulfill({ json: { films: [], musicVideos: [], storyboards: [], codeAnimations: [] } });
    const match = path.match(/^\/mood-boards\/([ab])(?:\/(items))?$/);
    if (!match) { state.errors.push(`Unexpected API: ${path}`); return route.abort(); }
    const board = boards[match[1]];
    if (!match[2]) return route.fulfill({ json: board });
    const payload = route.request().postDataJSON();
    let item = board.items.find(row => row.mediaKey === payload.mediaKey);
    if (!item) { item = { ...payload, id: `pin-${board.items.length}` }; board.items.push(item); }
    if (state.failures-- > 0) return route.fulfill({ status: 503, json: { error: 'Synthetic lost pin response' } });
    return route.fulfill({ json: item });
  });
  await page.goto(`${fixture.origin}board-test`);
  if (containerWidth) await page.locator('main').evaluate((main, width) => { main.style.width = `${width}px`; }, containerWidth);
  await page.getByTitle('Rename board').waitFor();
  // A wide board with no pins opens Add by itself.
  if (items.length || viewport.width < 896 || containerWidth < 896) await toolButton(page, 'Add').click();
  await page.getByLabel('Upload', { exact: true }).waitFor();
  return { page, boards, state };
}

describe.skipIf(!chrome)('mood board in Chromium', () => {
  let fixture;
  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'mood-board-upload', createServer, chromium,
      launchOptions: { executablePath: chrome, args: ['--mute-audio'] },
      viteConfig: temp => ({
        configFile: false, root, cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: { entries: ['src/pages/MoodBoardDetail.jsx'], include: ['react', 'react-dom/client'] },
        plugins: [react(), {
          name: 'mood-board-upload-fixture', enforce: 'pre',
          resolveId(id, importer) {
            if (id === '/board-fixture.jsx') return '\0board-fixture.jsx';
            if (importer?.endsWith('/useMoodBoardStyleActions.js')) {
              if (id === '../../services/socket') return '\0board-socket';
              if (id.endsWith('/useVisionModelIds')) return '\0board-vision';
              if (id.endsWith('/useProviderModels')) return '\0board-providers';
              if (id.endsWith('/useImageRenderSettings')) return '\0board-render-settings';
              if (id.endsWith('/useSingleImageRender')) return '\0board-render';
            }
            if (importer?.endsWith('/MoodBoardAnalyzeSection.jsx') && id.endsWith('/ProviderModelSelector')) {
              return '\0board-empty';
            }
            if (importer?.endsWith('/useMoodBoardData.js') && id === '../../services/socket') return '\0board-socket';
            if (importer?.endsWith('/MoodBoardAddPanel.jsx') && /Gallery(Image|Video)Picker/.test(id)) return '\0board-empty';
            if (!importer?.endsWith('/MoodBoardDetail.jsx')) return;
            if (/MoodBoard(Generate|Collage)Panel|VideoFramePicker|MediaLightbox/.test(id)) return '\0board-empty';
            if (id.endsWith('/PromptFromMedia')) return '\0board-prompt';
          },
          load(id) {
            if (id === '\0board-vision') return 'export default () => ({ idsByProvider: {} });';
            if (id === '\0board-providers') return 'export default () => ({ providers: [], availableModels: [], loading: false });';
            if (id === '\0board-render-settings') return 'export default () => ({ imageCfg: {}, backends: [] });';
            if (id === '\0board-render') return 'export default () => ({ jobId: null });';
            if (id === '\0board-empty') return 'export default () => null;';
            if (id === '\0board-prompt') return 'export const PromptFromMediaModal = () => null;';
            if (id === '\0board-socket') return 'export default { on() {}, off() {} };';
            if (id !== '\0board-fixture.jsx') return;
            return `
              import React from 'react';
              import { createRoot } from 'react-dom/client';
              import { MemoryRouter, Routes, Route, Link } from '/src/lib/router/index.js';
              import MoodBoardDetail from '/src/pages/MoodBoardDetail.jsx';
              import { THEMES } from '/src/themes/portosThemes.js';
              import '/src/index.css';
              import '/src/styles/themes/glass.css';
              document.documentElement.dataset.portTheme = 'lumen-glass-day';
              document.documentElement.dataset.portThemeFamily = 'glass';
              for (const [name, value] of Object.entries({ ...THEMES['lumen-glass-day'].colors, ...THEMES['lumen-glass-day'].tokens })) {
                document.documentElement.style.setProperty(name, value);
              }
              const h = React.createElement;
              createRoot(document.getElementById('root')).render(
                h(MemoryRouter, { initialEntries: ['/mood-boards/a'] },
                  h('nav', null, h(Link, { to: '/mood-boards/a' }, 'Example A'), ' ', h(Link, { to: '/mood-boards/b' }, 'Example B')),
                  h('main', { className: 'p-4' }, h(Routes, null,
                    h(Route, { path: '/mood-boards/:id', element: h(MoodBoardDetail) }))))
              );`;
          },
          configureServer(vite) {
            vite.middlewares.use('/board-test', async (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(await vite.transformIndexHtml('/board-test', '<div id="root"></div><script type="module" src="/board-fixture.jsx"></script>'));
            });
          },
        }],
        server: { host: '127.0.0.1', port: 0 },
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);
  afterAll(() => fixture?.close());

  it('starts the board prompt collapsed and preserves edits across collapse and expand', async () => {
    const { page } = await openBoard(fixture, { width: 1440, height: 1000 }, 1400, [], { description: 'Original direction' });
    const summary = page.locator('summary').filter({ hasText: /^Board prompt(?:\s*Unsaved)?$/ });
    const unsaved = summary.getByText('Unsaved', { exact: true });
    const field = page.getByLabel('Board prompt', { exact: true });
    await expect.poll(() => field.isVisible()).toBe(false);
    expect(await unsaved.isVisible()).toBe(false);
    await summary.click();
    await field.fill('Unsaved direction');
    await summary.click();
    await expect.poll(() => field.isVisible()).toBe(false);
    await expect.poll(() => unsaved.isVisible()).toBe(true);
    await summary.focus();
    await page.keyboard.press('Enter');
    expect(await field.inputValue()).toBe('Unsaved direction');
    expect(await field.isVisible()).toBe(true);
    await page.close();
  });

  it('keeps the tool draft when dismissing the drawer and resizing to the rail', async () => {
    const { page, state } = await openBoard(fixture, { width: 390, height: 844 });
    try {
      const drawer = page.getByRole('dialog', { name: 'Board tools' });
      const opener = toolButton(page, 'Add');
      const draft = 'https://example.com/draft.png';
      await drawer.getByLabel('Image URL').fill(draft);
      const bounds = await drawer.boundingBox();
      expect(bounds.x).toBe(0);
      expect(bounds.width).toBe(390);
      expect(bounds.y + bounds.height).toBe(844);
      await page.keyboard.press('Escape');
      await drawer.waitFor({ state: 'hidden' });
      await expect.poll(() => opener.evaluate(element => document.activeElement === element)).toBe(true);

      await opener.click();
      expect(await drawer.getByLabel('Image URL').inputValue()).toBe(draft);
      await page.setViewportSize({ width: 1440, height: 900 });
      const rail = page.getByRole('complementary', { name: 'Board tools' });
      await rail.getByLabel('Image URL').waitFor();
      expect(await rail.getByLabel('Image URL').inputValue()).toBe(draft);
      expect(await drawer.count()).toBe(0);
      expect(state.errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('opens a pin prompt from its menu, saves on leaving, and prints no source or prompt on the wall', async () => {
    const items = [
      { id: 'analyzed', type: 'image', analysis: { prompt: 'Dreamy grain' }, source: 'https://example.com/reference?id=1' },
      { id: 'generated', type: 'image', prompt: 'Soft light', source: '/data/images/local.png' },
    ];
    const { page, boards, state } = await openBoard(fixture, { width: 390, height: 844 }, undefined, items);
    try {
      await page.getByRole('button', { name: 'Close board tools' }).click();
      const wall = await page.getByRole('region', { name: 'Mood board items' }).innerText();
      expect(wall).not.toMatch(/example\.com|local\.png|Dreamy|Soft/);
      await pinAction(page, 'image 1', 'Prompt text');
      const field = page.getByRole('textbox', { name: 'Analyzed prompt' });
      await field.fill('Dreamy fuzzy texture');
      await page.keyboard.press('Escape');
      await field.waitFor({ state: 'hidden' });
      expect(state.updates).toHaveLength(1);
      expect(state.updates[0].patch).not.toHaveProperty('source');
      await pinAction(page, 'image 1', 'Prompt text');
      expect(await field.inputValue()).toBe('Dreamy fuzzy texture');
      expect(boards.a.items[0].source).toBe(items[0].source);
      expect(state.errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('layers the board poster preview above analyzed tags and restores the board on close', async () => {
    const item = { id: 'analyzed-pin', type: 'image', imageUrl: '/data/images/pin.png', analysis: { prompt: 'Soft dreamlike scene' } };
    const waiting = { id: 'waiting-pin', type: 'image', imageUrl: '/data/images/other.png' };
    const { page, state } = await openBoard(fixture, { width: 1440, height: 900 }, undefined, [item, waiting], { posterImageRef: 'poster.png' });
    try {
      await toolButton(page, 'Style').click();
      await page.getByRole('button', { name: 'Preview board poster' }).click();
      const dialog = page.getByRole('dialog', { name: 'Board poster' });
      await dialog.waitFor();
      const badge = page.getByTestId('item-indicator-analyzed');
      expect(await badge.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)?.closest('[role="presentation"]')?.contains(document.querySelector('[role="dialog"]'));
      })).toBe(true);
      await dialog.getByRole('button', { name: 'Close', exact: true }).click();
      expect(await dialog.count()).toBe(0);
      expect(await badge.isVisible()).toBe(true);
      expect(state.errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('shows whole pictures in reading order, and asks before removal on the picture itself', async () => {
    const shapes = [[1600, 600], [500, 1500], [900, 900], [1600, 900], [600, 800], [1200, 800], [400, 1600]];
    const items = shapes.map(([width, height], index) => ({
      id: `pin-${index}`, type: 'image', imageUrl: `/data/images/pin-${index}.png`, width, height, caption: index === 1 ? 'Dreamy soft-focus scene. '.repeat(180) : null,
    }));
    for (const width of [1440, 390]) {
      const { page, state } = await openBoard(fixture, { width, height: 900 }, undefined, items);
      try {
        await page.getByRole('button', { name: 'Close board tools' }).click();
        await page.waitForFunction(() => [...document.querySelectorAll('[aria-label="Mood board items"] img')].some(img => img.naturalWidth > 1));
        const boxes = await page.getByRole('button', { name: /^Preview image/ }).evaluateAll(pins => pins.map(pin => {
          const { x, y, width, height } = pin.getBoundingClientRect();
          return { x, y, width, height };
        }));
        boxes.forEach((box, index) => {
          // A very tall picture keeps room beside it for the menu.
          expect(Math.abs(box.width / box.height - Math.max(0.4, shapes[index][0] / shapes[index][1]))).toBeLessThan(0.03);
          const before = boxes[index - 1];
          if (before) expect(box.y > before.y + 1 ? box.x <= before.x || box.y >= before.y + before.height : box.x > before.x).toBe(true);
        });

        const pin = page.getByRole('region', { name: 'Mood board items' }).getByRole('listitem').nth(1);
        await pinAction(page, 'image 2', 'Remove');
        const confirmation = page.getByRole('group', { name: 'Remove this mood board item?' });
        const bounds = await confirmation.boundingBox();
        const picture = await pin.boundingBox();
        expect(bounds.x).toBeGreaterThanOrEqual(picture.x);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(picture.x + picture.width + 1);
        for (const name of ['Remove', 'Cancel']) {
          expect(await confirmation.getByRole('button', { name, exact: true }).evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        }
        await confirmation.getByRole('button', { name: 'Cancel' }).click();
        await expect.poll(() => page.evaluate(() => document.activeElement.getAttribute('aria-label') || '')).toMatch(/^Actions for image 2/);
        expect(state.errors).toEqual([]);
      } finally { await page.close(); }
    }
  });

  it('fits a pin prompt as it wraps, changes, and rewraps at a narrower width', async () => {
    const initial = 'Silver lanterns illuminate a winding forest path beneath distant mountains. '.repeat(12).trim();
    const item = { id: 'prompt-pin', type: 'image', prompt: initial };
    const { page, boards, state } = await openBoard(fixture, { width: 1440, height: 900 }, undefined, [item]);
    try {
      await pinAction(page, 'image 1', 'Prompt text');
      const field = page.getByRole('textbox', { name: 'Item prompt' });
      const dimensions = () => field.evaluate(el => ({
        height: el.getBoundingClientRect().height,
        width: el.clientWidth,
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
        overflow: getComputedStyle(el).overflowY,
      }));
      await field.waitFor();
      const initialSize = await dimensions();
      expect(initialSize.scrollHeight).toBeLessThanOrEqual(initialSize.clientHeight + 1);
      expect(initialSize.overflow).toBe('hidden');

      await field.fill('Short');
      const shortSize = await dimensions();
      expect(shortSize.height).toBeLessThan(initialSize.height);
      await field.fill(initial);
      expect((await dimensions()).height).toBeGreaterThan(shortSize.height);

      await field.evaluate(el => { el.closest('[role="dialog"]').style.width = '180px'; });
      await vi.waitFor(async () => {
        const narrow = await dimensions();
        expect(narrow.width).toBeLessThan(initialSize.width);
        expect(narrow.height).toBeGreaterThan(initialSize.height);
        expect(narrow.scrollHeight).toBeLessThanOrEqual(narrow.clientHeight + 1);
      });
      await field.evaluate(el => { el.closest('[role="dialog"]').style.removeProperty('width'); });
      await vi.waitFor(async () => expect((await dimensions()).height).toBeLessThan(initialSize.height + 1));

      await page.evaluate(async () => {
        await Promise.all([document.fonts.load('12px Inter'), document.fonts.load('12px "IBM Plex Mono"')]);
        await document.fonts.ready;
        document.documentElement.style.setProperty('--port-font-ui', 'Inter, sans-serif');
      });
      await field.fill('illustration twilight vision in a vivid valley '.repeat(8));
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const proportional = await dimensions();
      await page.evaluate(() => document.documentElement.style.setProperty('--port-font-ui', '"IBM Plex Mono", monospace'));
      await vi.waitFor(async () => {
        const monospace = await dimensions();
        expect(monospace.width).toBe(proportional.width);
        expect(monospace.height).toBeGreaterThan(proportional.height);
        expect(monospace.scrollHeight).toBeLessThanOrEqual(monospace.clientHeight + 1);
      });
      // A font can finish loading after the theme was applied, without a DOM
      // or width change. Simulate that notification after changing its metrics.
      await field.evaluate(el => { el.style.fontFamily = 'Inter, sans-serif'; });
      await page.evaluate(() => document.fonts.dispatchEvent(new Event('loadingdone')));
      await vi.waitFor(async () => expect((await dimensions()).height).toBeLessThanOrEqual(proportional.height + 1));

      const edited = 'First line\nSecond line';
      await field.fill(edited);
      expect(state.updates).toEqual([]);
      await page.getByRole('button', { name: 'Done' }).click();
      await vi.waitFor(() => expect(state.updates).toEqual([{ id: item.id, patch: { prompt: edited } }]));
      expect(boards.a.items[0]).toEqual({ ...item, prompt: edited });
      expect(state.errors).toEqual([]);
    } finally { await page.close(); }
  });

  it.each([
    { width: 320, height: 740 },
    { width: 390, height: 844 },
    { width: 1440, height: 900, containerWidth: 640 },
    { width: 1440, height: 900 },
  ])('keeps import controls and labeled tool tabs usable at $width px', async ({ containerWidth, ...viewport }) => {
    const { page, boards, state } = await openBoard(fixture, viewport, containerWidth);
    try {
      const wide = viewport.width >= 896 && !containerWidth;
      await switchTool(page, 'Import');
      await page.getByLabel('Pin or board URL', { exact: true }).waitFor();
      const tabs = wide ? page.getByRole('navigation', { name: 'Board tools' }) : page.getByRole('tablist', { name: 'Board tool' });
      const tools = tabs.getByRole(wide ? 'button' : 'tab');
      expect(await tools.allTextContents()).toEqual(['Add', 'Import', 'Style', 'Generate', 'Collage']);
      const strip = await tabs.boundingBox();
      expect(strip.x).toBeGreaterThanOrEqual(0);
      expect(strip.x + strip.width).toBeLessThanOrEqual(viewport.width);
      for (const tool of await tools.all()) {
        await tool.scrollIntoViewIfNeeded();
        const geometry = await tool.evaluate(tab => {
          const box = tab.getBoundingClientRect();
          const icon = tab.querySelector('svg').getBoundingClientRect();
          const text = document.createRange();
          text.selectNodeContents(tab.querySelector('span') ?? tab);
          const label = text.getBoundingClientRect();
          return {
            left: box.left, right: box.right, width: box.width, height: box.height,
            contentOffset: Math.abs((box.left + box.right) / 2 - (icon.left + label.right) / 2),
            labelWidth: label.width, labelRight: label.right,
          };
        });
        expect(geometry.left).toBeGreaterThanOrEqual(strip.x - 1);
        expect(geometry.right).toBeLessThanOrEqual(strip.x + strip.width + 1);
        expect(geometry.labelWidth).toBeGreaterThan(1);
        expect(geometry.labelRight).toBeLessThanOrEqual(geometry.right);
        if (viewport.width < 640) {
          expect(geometry.height).toBeGreaterThanOrEqual(44);
          expect(geometry.width).toBeGreaterThanOrEqual(44);
          expect(geometry.contentOffset).toBeLessThan(1);
        }
      }
      for (const label of ['Pin or board URL', 'Post URL']) {
        const field = page.getByLabel(label, { exact: true });
        const bounds = await field.boundingBox();
        expect(bounds.x).toBeGreaterThanOrEqual(0);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width);
      }
      const pinUrl = 'https://www.pinterest.com/pin/9999999999999999999/';
      await page.getByLabel('Pin or board URL', { exact: true }).fill(pinUrl);
      await page.getByRole('button', { name: 'Import pins', exact: true }).click();
      await vi.waitFor(() => expect(boards.a.items).toHaveLength(1));
      expect(boards.a.items[0].source).toBe(pinUrl);
      const closeTools = page.getByRole('button', { name: 'Close board tools' });
      if (await closeTools.isVisible()) await closeTools.click();
      const preview = page.getByRole('button', { name: /^Preview image 1/ });
      await preview.waitFor();
      for (const constrained of [false, true]) {
        if (constrained) await preview.evaluate(button => {
          button.parentElement.style.width = '16px';
          button.parentElement.style.height = '16px';
        });
        const bounds = await preview.boundingBox();
        expect(bounds.width).toBeGreaterThanOrEqual(44);
        expect(bounds.height).toBeGreaterThanOrEqual(44);
      }
      expect(state.errors).toEqual([]);
    } finally { await page.close(); }
  });

  it.each([{ width: 390, height: 844 }, { width: 1440, height: 900 }])('imports a mixed batch, rejects repeated actions and retries assignment at $width px', async viewport => {
    const { page, boards, state } = await openBoard(fixture, viewport);
    try {
      state.failures = 1;
      state.hold = new Promise(resolve => { state.release = resolve; });
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser'),
        page.locator('label').filter({ hasText: /^\s*Upload\s*$/ }).click(),
      ]);
      await chooser.setFiles([image, video]);
      await page.getByRole('list', { name: 'Import queue' }).waitFor();
      await page.getByLabel('Upload', { exact: true }).dispatchEvent('change');
      expect(await page.getByLabel('Upload', { exact: true }).isDisabled()).toBe(true);
      expect(state.calls.filter(path => path.endsWith('/upload'))).toHaveLength(1);
      state.release();
      await page.getByRole('button', { name: 'Retry failed / cancelled' }).waitFor();
      await page.getByText('1 of 2 imported', { exact: true }).waitFor();
      expect(await page.getByRole('list', { name: 'Import queue' }).count()).toBe(0);
      await switchTool(page, 'Import');
      await switchTool(page, 'Add');
      await page.getByRole('button', { name: 'Retry failed / cancelled' }).evaluate(button => { button.click(); button.click(); });
      await page.getByText('2 of 2 imported', { exact: true }).waitFor();
      expect(state.calls.filter(path => path.endsWith('/upload'))).toHaveLength(2);
      expect(boards.a.items.map(item => item.mediaKey)).toEqual(['image:upload-image.png', 'video:upload-video.mp4']);
      expect(boards.a.items.map(item => item.prompt)).toEqual(['Paper boat', 'Clouds']);
      await expect.poll(() => page.locator('[aria-label="Mood board items"] li').count()).toBe(2);
      expect(await page.getByRole('region', { name: 'Imports needing attention' }).count()).toBe(0);
      expect(await page.getByRole('button', { name: 'Pick from gallery' }).isVisible()).toBe(true);
      const labelBox = await page.locator('label').filter({ hasText: /^\s*Upload\s*$/ }).boundingBox();
      expect(labelBox.x).toBeGreaterThanOrEqual(0);
      expect(labelBox.x + labelBox.width).toBeLessThanOrEqual(viewport.width);
      expect(state.errors).toEqual([]);
    } finally { state.release?.(); await page.close(); }
  });

  it('cancels remaining files and finishes an active upload on the original board after navigation', async () => {
    const { page, boards, state } = await openBoard(fixture, { width: 1100, height: 800 });
    try {
      state.hold = new Promise(resolve => { state.release = resolve; });
      await page.getByLabel('Upload', { exact: true }).setInputFiles([image, video]);
      await page.getByRole('button', { name: 'Cancel remaining' }).click();
      await page.getByRole('link', { name: 'Example B' }).click();
      await page.getByRole('heading', { name: 'Example B' }).waitFor();
      state.release();
      await vi.waitFor(() => expect(boards.a.items).toHaveLength(1));
      expect(state.calls.filter(path => path.endsWith('/upload'))).toEqual(['/image-gen/upload']);
      expect(boards.b.items).toEqual([]);
      expect(await page.getByRole('heading', { name: 'Example B' }).count()).toBe(1);
      expect(await page.getByRole('button', { name: /^Actions for/ }).count()).toBe(0);
      expect(await page.getByRole('list', { name: 'Import queue' }).count()).toBe(0);
      expect(state.errors).toEqual([]);
    } finally { state.release?.(); await page.close(); }
  });
});
