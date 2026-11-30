// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import { chromium } from 'playwright-core';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../test/browserFixture.js';
import { resolveTestChrome } from '../../../../scripts/lib/testChrome.js';

const chrome = resolveTestChrome();
const root = fileURLToPath(new URL('../../..', import.meta.url));

function isolateFixturePage(page, origin) {
  const fixtureOrigin = new URL(origin).origin;
  return page.route('**/*', route => {
    const url = new URL(route.request().url());
    return url.origin === fixtureOrigin && !/^\/(api|data|socket\.io)(\/|$)/.test(url.pathname)
      ? route.continue() : route.abort();
  });
}

describe.skipIf(!chrome)('shot editor render selector layout', () => {
  let fixture;

  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'shot-editor-render-selector', createServer, chromium,
      launchOptions: { executablePath: chrome, args: ['--mute-audio'] },
      // Compile the SceneCard module graph before the interaction deadlines start.
      warmup: async (page, origin) => {
        await isolateFixturePage(page, origin);
        await page.goto(`${origin}shot-editor-test?width=1100&drawer=1`, { waitUntil: 'domcontentloaded' });
        await page.getByRole('checkbox', { name: 'Done', exact: true }).waitFor();
      },
      viteConfig: temp => ({
        configFile: false, root, cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: { entries: ['src/components/musicVideo/SceneCard.jsx'], include: ['react', 'react-dom/client'] },
        plugins: [react(), {
          name: 'shot-editor-layout-fixture',
          resolveId(id) { if (id === '/shot-editor-fixture.jsx') return '\0shot-editor-fixture.jsx'; },
          load(id) {
            if (id !== '\0shot-editor-fixture.jsx') return;
            return `
              import React from 'react';
              import { createRoot } from 'react-dom/client';
              import SceneCard from '/src/components/musicVideo/SceneCard.jsx';
              import Drawer from '/src/components/Drawer.jsx';
              import '/src/index.css';
              const h = React.createElement;
              const params = new URLSearchParams(location.search);
              const width = Number(params.get('width'));
              const longPrompt = Array.from({ length: 26 }, (_, i) => 'Frame direction line ' + (i + 1)).join('\\n');
              const models = [{ id: 'synthetic-long-model', name: 'An exceptionally long local video rendering model name for layout validation',
                runtime: 'ltx25', supportedModes: ['image'] }];
              function Fixture() {
                const [scene, setScene] = React.useState({ sceneId: 'layout', order: 0, startSec: 0, endSec: 4, referenceImageId: 'synthetic.png',
                  visualIntent: 'Synthetic direction', framePrompt: longPrompt, endFramePrompt: longPrompt,
                  ...(params.has('refine') ? { videoHistoryId: 'picked', takes: [
                    { kind: 'video', assetId: 'picked', takeId: 'selected-take' },
                    { kind: 'video', assetId: 'alternate', takeId: 'alternate-take' },
                  ] } : { takes: [] }) });
                const card = h('main', { style: { width: width + 'px', maxWidth: '100%', padding: params.has('drawer') ? '0' : '8px', boxSizing: 'border-box' } },
                  h(SceneCard, { scene, project: params.has('refine') ? { id: 'test-project', scenes: [scene] } : undefined, index: 0, expanded: true, videoModels: models,
                    onGenerateFrame: (_scene, payload) => (window.frameRenderRequests ||= []).push(payload),
                    onGenerateEndFrame: params.has('frames') ? () => {} : undefined,
                    onSetDone: (_id, checked) => setScene(current => ({ ...current, shotSheet: { ...current.shotSheet, checked } })),
                    onEditLocal: (_id, patch) => setScene(current => ({ ...current, ...patch })), onSave: () => {} }));
                return params.has('drawer') ? h(Drawer, { open: true, showHeader: false, title: 'Shot editor', onClose: () => {} }, card) : card;
              }
              createRoot(document.getElementById('root')).render(
                h(Fixture));
            `;
          },
          configureServer(vite) {
            vite.middlewares.use('/shot-editor-test', async (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(await vite.transformIndexHtml('/shot-editor-test', '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/shot-editor-fixture.jsx"></script></body></html>'));
            });
          },
        }],
        server: { host: '127.0.0.1', port: 0 },
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);

  afterAll(() => fixture?.close());

  it('refines an alternate clip on a phone without changing the selected take', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 390, height: 740 } });
    try {
      await isolateFixturePage(page, fixture.origin);
      const requests = [];
      await page.route('**/api/music-video/test-project/scenes/layout/clips/*/refine', (route) => {
        const req = route.request();
        requests.push([req.method(), new URL(req.url()).pathname, req.postDataJSON()]);
        return route.fulfill({ json: req.method() === 'GET' ? {
          source: { id: 'alternate', filename: 'alternate.mp4' },
          models: [{ id: 'gemini', label: 'Gemini Omni', enabled: true, limit: 5 }],
          references: [{ id: 'bike.png', imageId: 'bike.png', label: 'Bike', role: 'prop' }],
        } : { job: { jobId: 'fake-job' } } });
      });
      await page.goto(`${fixture.origin}shot-editor-test?width=390&drawer=1&refine=1`);
      // Selectable alternate is second in the synthetic strip; do not click Use.
      await page.getByRole('button', { name: 'Refine clip', exact: true }).nth(1).click();
      const form = page.getByRole('dialog', { name: 'Refine clip', exact: true });
      await form.getByRole('button', { name: 'Add reference images' }).click();
      await page.getByRole('button', { name: 'Bike', exact: true }).click();
      const prompt = 'Change the paint. Keep the angle.';
      await form.getByRole('textbox', { name: 'Edit prompt' }).fill(prompt);
      await form.getByRole('button', { name: 'Queue refinement' }).click();
      await form.waitFor({ state: 'hidden' });
      expect(requests).toEqual([
        ['GET', '/api/music-video/test-project/scenes/layout/clips/alternate/refine', null],
        ['POST', '/api/music-video/test-project/scenes/layout/clips/alternate/refine', { backend: 'gemini', prompt, referenceImages: ['bike.png'] }],
      ]);
    } finally { await page.close(); }
  });

  it('keeps Done reachable and keyboard-operable on narrow and wide editors', async () => {
    const page = await fixture.browser.newPage();
    await isolateFixturePage(page, fixture.origin);
    try {
      for (const width of [360, 1100]) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(`${fixture.origin}shot-editor-test?width=${width}`);
        const done = page.getByRole('checkbox', { name: 'Done', exact: true });
        await done.waitFor({ state: 'visible' });
        await done.focus();
        await page.keyboard.press('Space');
        await page.waitForFunction(() => document.querySelector('input[id$="-done"]')?.checked);
        expect(await done.isChecked()).toBe(true);
        const bounds = await done.boundingBox();
        expect(bounds.x).toBeGreaterThanOrEqual(0);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
        await done.uncheck();
        expect(await done.isChecked()).toBe(false);
      }
    } finally { await page.close(); }
  });

  it('pins the shot header to the drawer top while scrolling', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1100, height: 700 } });
    try {
      await isolateFixturePage(page, fixture.origin);
      for (const width of [360, 1100]) {
      await page.setViewportSize({ width, height: 700 });
      await page.goto(`${fixture.origin}shot-editor-test?width=${width}&drawer=1`);
      const header = page.getByRole('dialog').locator('header');
      await header.waitFor();
      expect((await header.boundingBox()).y).toBeCloseTo(0, 0);
      const top = await header.evaluate(el => {
        const scroller = el.closest('[role="dialog"]').lastElementChild;
        scroller.scrollTop = 200;
        return scroller.getBoundingClientRect().top;
      });
      await page.waitForTimeout(100);
      expect((await header.boundingBox()).y).toBeCloseTo(top, 0);
      }
    } finally { await page.close(); }
  });

  // Catches measuring a hidden frame as zero, clipping long prompts, and stale heights after edits or wrapping changes.
  it('fits both frame prompts when opened, edited, and rewrapped', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1000, height: 900 } });
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.addInitScript(() => {
      window.frameLayoutErrors = [];
      window.addEventListener('error', event => window.frameLayoutErrors.push(event.message));
    });
    await isolateFixturePage(page, fixture.origin);
    try {
      await page.goto(`${fixture.origin}shot-editor-test?width=1000&frames=1`);
      await page.getByRole('group', { name: 'Show' }).getByRole('button', { name: 'Frames' }).click();
      const start = page.getByRole('textbox', { name: 'Start frame prompt' });
      const end = page.getByRole('textbox', { name: 'End frame prompt' });
      const fit = async (locator) => {
        await locator.waitFor({ state: 'visible' });
        await page.waitForFunction(el => el.clientHeight > 0 && el.scrollHeight <= el.clientHeight + 1, await locator.elementHandle(), { timeout: 5000 });
        return locator.evaluate(el => el.clientHeight);
      };
      const initialHeight = await fit(start);
      expect(initialHeight).toBeGreaterThan(320);
      const initialEndHeight = await fit(end);
      expect(initialEndHeight).toBeGreaterThan(320);
      await end.fill('Short end prompt');
      expect(await fit(end)).toBeLessThan(initialEndHeight);

      await start.fill('Short prompt');
      expect(await fit(start)).toBeLessThan(initialHeight);
      await start.fill(Array(35).fill('A longer frame direction').join('\n'));
      expect(await fit(start)).toBeGreaterThan(initialHeight);

      await start.fill('A wrapping frame direction '.repeat(100));
      await fit(start);
      const wideWidth = await start.evaluate(el => el.clientWidth);
      await page.setViewportSize({ width: 420, height: 900 });
      await page.waitForFunction(([el, oldWidth]) => el.clientWidth !== oldWidth,
        [await start.elementHandle(), wideWidth], { timeout: 5000 });
      const middleHeight = await fit(start);
      const middleWidth = await start.evaluate(el => el.clientWidth);
      await page.locator('main').evaluate(el => { el.style.width = '120px'; });
      await page.waitForFunction(([el, oldHeight]) => el.clientHeight > oldHeight && el.scrollHeight <= el.clientHeight + 1,
        [await start.elementHandle(), middleHeight], { timeout: 5000 });
      expect(await start.evaluate(el => el.clientWidth)).toBeLessThan(middleWidth);
      await page.getByRole('group', { name: 'Show' }).getByRole('button', { name: 'Clip' }).click();
      await page.getByRole('group', { name: 'Show' }).getByRole('button', { name: 'Frames' }).click();
      await fit(start);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      expect(await page.evaluate(() => window.frameLayoutErrors)).toEqual([]);

      await page.goto(`${fixture.origin}shot-editor-test?width=1000`);
      await page.getByRole('group', { name: 'Show' }).getByRole('button', { name: 'Still' }).click();
      expect(await fit(page.getByRole('textbox', { name: 'Frame prompt' }))).toBeGreaterThan(320);
      const still = page.getByRole('region', { name: 'Still' });
      const frameService = still.getByLabel('Render on');
      await frameService.selectOption('codex');
      const frameModel = still.getByRole('textbox', { name: 'Model', exact: true });
      await frameModel.fill('example-model');
      expect(await frameModel.inputValue()).toBe('example-model');
      await frameService.selectOption('grok');
      await frameModel.waitFor({ state: 'hidden' });
      await still.getByRole('button', { name: 'Image model for this frame take', exact: true }).click();
      const override = still.getByRole('group', { name: 'One-take image model' });
      await override.getByLabel('Render on', { exact: true }).selectOption('codex');
      await override.getByRole('textbox', { name: 'Model', exact: true }).fill('one-take-model');
      const newTake = still.getByRole('button', { name: 'New frame take', exact: true });
      await newTake.click();
      await override.waitFor({ state: 'hidden' });
      expect(await frameService.inputValue()).toBe('grok');
      await newTake.click();
      expect(await page.evaluate(() => window.frameRenderRequests)).toEqual([
        { referenceImageId: null, imageTarget: { mode: 'codex', cloudModel: 'one-take-model' } },
        { referenceImageId: null, imageTarget: { mode: 'grok' } },
      ]);
      await page.getByRole('group', { name: 'Show' }).getByRole('button', { name: 'Clip' }).click();
      expect(await page.getByRole('region', { name: 'Render' }).getByLabel('Render on').inputValue()).toBe('');
      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 30000);

  it.each([
    [320, 320], [390, 390], [768, 768], [820, 820], [900, 900], [1024, 1024], [1280, 1280], [1440, 1440],
    [1440, 240], [1440, 320], [1440, 480], [1440, 820],
  ])('keeps renderer controls inside the shot column at viewport %i and container %i', async (viewportWidth, containerWidth) => {
    const page = await fixture.browser.newPage({ viewport: { width: viewportWidth, height: 1000 } });
    await isolateFixturePage(page, fixture.origin);
    try {
      await page.goto(`${fixture.origin}shot-editor-test?width=${containerWidth}`);
      const renderer = page.getByRole('region', { name: 'Render' }).getByLabel('Render on');
      await page.locator('#mv-scene-layout-frame-render').waitFor({ state: 'hidden' });
      await renderer.waitFor();
      // The settings groups load as their own chunk beside the card.
      await page.locator('[data-testid="shot-group-direction"]').waitFor();
      for (const value of ['', 'grok', 'local']) {
        await renderer.selectOption(value);
        if (value === 'local') {
          const model = page.getByLabel('Model', { exact: true });
          await model.selectOption('synthetic-long-model');
          expect(await model.locator('option:checked').textContent()).toContain('exceptionally long');
          const decoder = page.getByLabel('Video decoder', { exact: true });
          expect(await decoder.inputValue()).toBe('conv');
          await decoder.selectOption('diffusion');
          expect(await decoder.inputValue()).toBe('diffusion');
        }
        const geometry = await renderer.evaluate(select => {
          const section = select.closest('section[aria-label="Render"]');
          const row = select.parentElement.parentElement;
          const direction = document.querySelector('[data-testid="shot-group-direction"]').getBoundingClientRect();
          const bounds = section.getBoundingClientRect();
          const controls = [...row.querySelectorAll('select')].map(control => {
            const rect = control.getBoundingClientRect();
            return { id: control.id, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width };
          });
          return { left: bounds.left, right: bounds.right, direction: { left: direction.left, right: direction.right, top: direction.top, bottom: direction.bottom }, controls };
        });
        for (const control of geometry.controls) {
          expect(control.left, control.id).toBeGreaterThanOrEqual(geometry.left - 1);
          expect(control.right, control.id).toBeLessThanOrEqual(geometry.right + 1);
          expect(control.width, control.id).toBeGreaterThan(20);
          const overlapsDirection = control.left < geometry.direction.right && control.right > geometry.direction.left
            && control.top < geometry.direction.bottom && control.bottom > geometry.direction.top;
          expect(overlapsDirection, control.id).toBe(false);
        }
      }
    } finally {
      await page.close();
    }
  }, 60000);
});
