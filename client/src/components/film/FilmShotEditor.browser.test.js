// @vitest-environment node
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveTestChrome } from '../../../../scripts/lib/testChrome.js';
import react from '../../../vite.react.js';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../test/browserFixture.js';

const chrome = resolveTestChrome();

async function openEditor(page, origin) {
  await page.goto(`${origin}shot-test`, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('clip-window-scrubber').waitFor();
}

describe.skipIf(!chrome)('Film shot editor layout', () => {
  let fixture;
  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'film-shot-layout', createServer, chromium, launchOptions: { executablePath: chrome, args: ['--mute-audio'] },
      warmup: openEditor,
      viteConfig: temp => ({
        configFile: false, root: join(import.meta.dirname, '../../..'), cacheDir: join(temp, 'vite'),
        optimizeDeps: { entries: ['src/components/film/FilmShotEditor.jsx'], include: ['react', 'react-dom/client'] },
        plugins: [react(), {
          name: 'film-shot-layout',
          resolveId(id) { if (id === '/film-layout.jsx') return '\0film-layout.jsx'; },
          load(id) {
            if (id !== '\0film-layout.jsx') return;
            return `
              import React from 'react';
              import { createRoot } from 'react-dom/client';
              import FilmShotEditor from '/src/components/film/FilmShotEditor.jsx';
              import FilmShotTextOverlay from '/src/components/film/stage/FilmShotTextOverlay.jsx';
              import { ShotRenderTools } from '/src/components/film/FilmShotPrompt.jsx';
              import src from '/src/test/fixtures/lightbox-controls.webm?url';
              import '/src/index.css';
              const noop = () => {};
              const clip = { video: true, filename: 'test.webm', name: 'Motion', src };
              const takes = [clip, { ...clip, filename: 'two.webm', name: 'Alternate motion', src: src + '#t=0.2' }];
              const shot = { sceneId: 'opening', startSec: 0, endSec: 1, takes,
                glitches: [{ atSec: 0, style: 'signal-tune', wholeShot: true }] };
              function TitlePreview() {
                const [active, select] = React.useState('2');
                const versions = ['1', '2'].map(id => ({ id, code: 'function render(ctx) { ctx.fillRect(0, 0, 100, ' + id + '); }' }));
                return React.createElement('div', { style: { position: 'relative', height: '480px' } },
                  versions.map(({ id }) => React.createElement('button', { key: id, onClick: () => select(id) }, 'Version ' + id)),
                  React.createElement(FilmShotTextOverlay, {
                    effect: { text: 'Credits', design: { active, versions } }, aspect: '4:3',
                    startSec: 0, endSec: 4, clock: { playing: false }, time: 2,
                  }));
              }
              function Editor() {
                const [still, setStill] = React.useState(null);
                const [dirty, setDirty] = React.useState(false);
                const choices = still ? [...takes, still] : takes;
                const docked = location.search === '?dock';
                const frameForm = location.search === '?frame';
                const render = docked || frameForm || location.search === '?render';
                const renderProps = render ? {
                  workId: 'example', dirty, onSave: () => setDirty(false),
                  inlineRender: { stable: true, blocked: dirty ? 'Save script' : null, revision: {
                    id: 'd1', contentHash: 'example', finishing: { frame: { aspect: '4:3', sourceAspect: '16:9' } },
                  }, ...(frameForm ? { entry: { prompt: 'A pier in heavy fog. '.repeat(12) }, onPatch: noop } : {}) },
                  onKeep: async item => {
                    setStill({ src: item.file, filename: 'captured.png', name: item.name });
                    setDirty(true);
                    return 'captured.png';
                  },
                } : {};
                if (docked) {
                  const frame = { filename: 'frame.png', name: 'Source frame',
                    src: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="64" height="36"/>' };
                  return React.createElement(ShotRenderTools, {
                    ...renderProps, docked, take: frame, shot: { ...shot, takes: [frame], action: 'Fog lifts.', dialogue: [], narration: [] },
                    promptContext: { title: 'Example', cast: { characters: [], places: [] }, onSaveMotion: noop },
                    onGenerate: noop,
                  });
                }
                return React.createElement(FilmShotEditor, {
                  ...renderProps, shot: { ...shot, takes: choices }, scenes: [shot], choices, frameAspect: '4:3', effectsOpen: !render,
                  shotLength: { scope: 'film', filmSec: 1, minSec: 0.1, maxSec: 5, onChange: noop },
                  onPatchFinishing: noop, onPreviewFinishing: noop, onTrimTake: noop,
                  onReview: noop, onRemove: noop, onDelete: noop, onRefine: noop,
                  continuity: { stable: true }, onClose: noop, lastEdit: { label: 'Reject take', undo: noop },
                });
              }
              createRoot(document.getElementById('root')).render(React.createElement(location.search === '?title' ? TitlePreview : Editor));
            `;
          },
          configureServer(server) {
            server.middlewares.use('/shot-test', (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end('<!doctype html><div id="root"></div><script type="module" src="/film-layout.jsx"></script>');
            });
          },
        }],
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);
  afterAll(async () => { await fixture?.close(); });

  it('fits the designed title after switching versions and resizing the preview', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 800, height: 600 } });
    try {
      await page.goto(`${fixture.origin}shot-test?title`);
      const frame = page.getByTitle('Designed title: Credits');
      const size = () => frame.evaluate(node => [node.clientWidth, node.clientHeight]);
      await expect.poll(size).toEqual([640, 480]);
      for (const version of ['1', '2']) {
        await page.getByRole('button', { name: 'Version ' + version }).click();
        await expect.poll(size).toEqual([640, 480]);
      }
      await page.setViewportSize({ width: 384, height: 600 });
      await expect.poll(size).toEqual([384, 288]);
    } finally {
      await page.close();
    }
  }, 30_000);

  it('keeps the provider, model, dimensions and submit action inside a narrow inspector', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 304, height: 650 }, hasTouch: true });
    try {
      await page.route('**/api/video-gen/model-context', route => route.fulfill({ json: {
        usableBackends: ['local'], models: [{ id: 'local-1', name: 'A local video model with a long display name', supportedModes: ['image'] }],
      } }));
      await page.route('**/film/clips/preview', route => route.fulfill({ json: {
        lane: 'local', estimateUsd: 0, shots: [{ clipSec: 2.0416667, width: 1920, height: 1080, prompt: 'Fog lifts.' }],
      } }));
      await page.goto(`${fixture.origin}shot-test?dock`, { waitUntil: 'domcontentloaded' });
      await page.getByText('Prepare a frame or clip').click();
      await page.getByLabel('Render on').selectOption('local');
      await page.getByLabel('Model').selectOption('local-1');
      await page.getByText('1920×1080').waitFor();
      expect(await page.getByText('4:3 · 1 s').isVisible()).toBe(true);
      expect(await page.getByText(/Queue 2.042 s clip/).isVisible()).toBe(true);
      expect(await page.getByText('Open Video Gen').isVisible()).toBe(false);
      const queue = page.getByRole('button', { name: 'Queue clip' });
      expect(await queue.isEnabled()).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(304);
    } finally {
      await page.close();
    }
  });

  it('grabs a clip frame for the chosen renderer and fits the quote on a phone', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1280, height: 840 } });
    try {
      await page.route('**/api/video-gen/model-context', route => route.fulfill({ json: { usableBackends: ['local', 'grok', 'gemini'], models: [] } }));
      await page.route('**/film/clips/preview', route => route.fulfill({ json: {
        lane: 'grok', estimateUsd: null, shots: [{ clipSec: 6, still: route.request().postDataJSON().startStill, prompt: 'Move slowly.' }],
      } }));
      await page.goto(`${fixture.origin}shot-test?render`, { waitUntil: 'domcontentloaded' });
      const panel = page.getByRole('region', { name: 'Render a take for this shot' });
      const renderer = panel.getByLabel('Render on');
      await renderer.selectOption('grok');
      await page.getByLabel('Motion', { exact: true }).evaluate(async video => {
        if (video.readyState < 2) await new Promise(resolve => video.addEventListener('loadeddata', resolve, { once: true }));
      });
      await panel.getByRole('button', { name: 'Use current frame' }).click();
      await panel.getByRole('button', { name: 'Save script to preview' }).click();
      await panel.getByText(/Queue 6 s clip/).waitFor();
      expect(await panel.getByLabel('Start frame').inputValue()).toBe('captured.png');
      await panel.locator('img').evaluate(img => img.decode());
      expect(await panel.locator('img').evaluate(img => img.naturalWidth)).toBe(await page.getByLabel('Motion', { exact: true }).evaluate(video => video.videoWidth));
      expect(await renderer.inputValue()).toBe('grok');
      await panel.getByRole('button', { name: 'Customize render prompt' }).click();
      await panel.getByLabel('Motion for this render only').fill('Turn slowly.');
      await panel.getByText(/Queueing accepts this render without a price estimate/).waitFor();
      await expect.poll(() => panel.getByRole('button', { name: 'Queue clip' }).isEnabled(), { timeout: 5000 }).toBe(true);
      expect(await panel.getByRole('checkbox', { name: /without a price estimate/ }).count()).toBe(0);
      await page.setViewportSize({ width: 320, height: 640 });
      await panel.scrollIntoViewIfNeeded();
      expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
      const queue = await panel.getByRole('button', { name: 'Queue clip' }).boundingBox();
      expect(queue.x + queue.width).toBeLessThanOrEqual(320);
    } finally {
      await page.close();
    }
  });

  // Uniquely catches a frame form that pushes the shot editor sideways on a phone.
  it('keeps the frame form and its request inside a phone', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 390, height: 840 }, hasTouch: true });
    try {
      await page.route('**/film/stills/preview', route => route.fulfill({ json: {
        mode: 'codex', model: 'example-image-model-with-a-long-name', estimateUsd: null,
        shots: [{ hasTake: true, prompt: 'A pier in heavy fog.', sentPrompt: 'A pier in heavy fog. '.repeat(20), promptAdditions: [], references: [
          { filename: 'lead.png', label: 'Example Lead, front view in a long winter coat' }, { filename: 'pier.png', label: 'Example Pier' },
        ] }],
      } }));
      await page.goto(`${fixture.origin}shot-test?frame`, { waitUntil: 'domcontentloaded' });
      const panel = page.getByRole('region', { name: 'Render a take for this shot' });
      await panel.getByRole('button', { name: 'Render new still' }).click();
      await panel.getByLabel('Renderer').selectOption('codex');
      await panel.getByText(/Render 1 still on/).waitFor();
      await panel.getByRole('button', { name: 'Show full prompt' }).click();
      expect(await panel.getByLabel('Model', { exact: true }).isVisible()).toBe(true);
      expect(await panel.getByRole('textbox', { name: 'What this frame shows' }).isVisible()).toBe(true);
      const outside = await panel.evaluate(region => [...region.querySelectorAll('button, select, input, textarea')]
        .filter(control => { const rect = control.getBoundingClientRect(); return rect.width > 0 && (rect.left < 0 || rect.right > innerWidth); })
        .map(control => control.textContent || control.id));
      expect(outside).toEqual([]);
      expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    } finally {
      await page.close();
    }
  });

  it('keeps the whole cut clear of timing controls while scrolling long effect settings and takes', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await openEditor(page, fixture.origin);
      const picture = page.getByLabel('Motion', { exact: true });
      const timing = page.getByRole('group', { name: 'Clip finishing' });
      const initial = await picture.boundingBox();
      await page.getByRole('region', { name: 'Shot takes' }).evaluate(el => el.scrollIntoView({ block: 'start' }));
      const frame = await picture.boundingBox();
      expect((await timing.boundingBox()).y).toBeGreaterThanOrEqual(frame.y + frame.height);
      expect(frame).toEqual(initial);
      const framing = await page.getByRole('combobox', { name: 'Shot framing' }).boundingBox();
      expect(framing.y).toBeGreaterThanOrEqual(frame.y + frame.height);
      expect(framing.y + framing.height).toBeLessThanOrEqual((await timing.boundingBox()).y);
      await page.getByRole('checkbox', { name: 'Mirror' }).click();
      const scrolled = await picture.boundingBox();
      expect((await timing.boundingBox()).y).toBeGreaterThanOrEqual(scrolled.y + scrolled.height);
    } finally {
      await page.close();
    }
  });

  it('fits the preview, controls and Undo in a narrow drawer', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 320, height: 640 }, hasTouch: true });
    try {
      await openEditor(page, fixture.origin);
      const drawer = page.getByRole('dialog', { name: 'Shot editor' });
      expect(await drawer.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
      expect(await drawer.getByRole('group', { name: 'Shot preview and takes' }).evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
      const trim = drawer.getByRole('group', { name: 'Clip finishing' }).getByRole('button', { name: 'Trim to new take' });
      expect(await trim.isEnabled()).toBe(true);
      expect((await trim.boundingBox()).height).toBeGreaterThanOrEqual(44);
      const picture = await page.getByLabel('Motion', { exact: true }).boundingBox();
      expect(picture.y + picture.height).toBeLessThanOrEqual((await drawer.locator('footer').boundingBox()).y);
      const undo = await page.getByRole('button', { name: 'Undo' }).boundingBox();
      expect(undo.y + undo.height).toBeLessThanOrEqual(640);
      await page.getByLabel('Effect 1 Scan lines').scrollIntoViewIfNeeded();
      await page.getByRole('checkbox', { name: 'Mirror' }).click();
      await page.getByRole('button', { name: 'Compare' }).click();
      const transport = await page.getByRole('button', { name: 'Play', exact: true }).boundingBox();
      const header = await drawer.locator('header').first().boundingBox();
      expect(transport.y).toBeGreaterThanOrEqual(header.y + header.height);
      expect(transport.y + transport.height).toBeLessThan(undo.y);
      expect((await page.getByRole('slider', { name: 'Film time' }).boundingBox()).width).toBeGreaterThan(80);
    } finally {
      await page.close();
    }
  });
});
