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
              import src from '/src/test/fixtures/lightbox-controls.webm?url';
              import '/src/index.css';
              const noop = () => {};
              const clip = { video: true, filename: 'test.webm', name: 'Motion', src };
              const takes = [clip, { ...clip, filename: 'two.webm', name: 'Alternate motion', src: src + '#t=0.2' }];
              const shot = { sceneId: 'opening', startSec: 0, endSec: 1, takes,
                glitches: [{ atSec: 0, style: 'signal-tune', wholeShot: true }] };
              createRoot(document.getElementById('root')).render(React.createElement(FilmShotEditor, {
                shot, scenes: [shot], choices: takes, frameAspect: '4:3', effectsOpen: true,
                shotLength: { scope: 'film', filmSec: 1, minSec: 0.1, maxSec: 5, onChange: noop },
                onPatchFinishing: noop, onPreviewFinishing: noop, onTrimTake: noop,
                onReview: noop, onRemove: noop, onDelete: noop, onRefine: noop,
                continuity: { stable: true }, onClose: noop,
              }));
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

  it('fits the preview, controls and save action in a narrow drawer', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 320, height: 640 }, hasTouch: true });
    try {
      await openEditor(page, fixture.origin);
      const drawer = page.getByRole('dialog', { name: 'Shot editor' });
      expect(await drawer.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
      expect(await drawer.getByRole('group', { name: 'Shot preview and takes' }).evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
      const picture = await page.getByLabel('Motion', { exact: true }).boundingBox();
      expect(picture.y + picture.height).toBeLessThanOrEqual((await drawer.locator('footer').boundingBox()).y);
      const save = await page.getByRole('button', { name: 'Save draft' }).boundingBox();
      expect(save.y + save.height).toBeLessThanOrEqual(640);
      await page.getByLabel('Effect 1 Scan lines').scrollIntoViewIfNeeded();
      await page.getByRole('checkbox', { name: 'Mirror' }).click();
      await page.getByRole('button', { name: 'Compare' }).click();
      const transport = await page.getByRole('button', { name: 'Play', exact: true }).boundingBox();
      const header = await drawer.locator('header').first().boundingBox();
      expect(transport.y).toBeGreaterThanOrEqual(header.y + header.height);
      expect(transport.y + transport.height).toBeLessThan(save.y);
      expect((await page.getByRole('slider', { name: 'Film time' }).boundingBox()).width).toBeGreaterThan(80);
    } finally {
      await page.close();
    }
  });
});
