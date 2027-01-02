// @vitest-environment node
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveTestChrome } from '../../../../scripts/lib/testChrome.js';
import react from '../../../vite.react.js';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../test/browserFixture.js';

const chrome = resolveTestChrome();

async function openPanel(page, origin) {
  await page.goto(`${origin}soundtrack-test`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('slider', { name: 'Score cue Example hit level' }).waitFor();
}

// Only a real layout can tell that a flexing slider was squeezed to nothing (#28734).
describe.skipIf(!chrome)('Film soundtrack cue layout', () => {
  let fixture;
  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'film-soundtrack-layout', createServer, chromium, launchOptions: { executablePath: chrome, args: ['--mute-audio'] },
      warmup: openPanel,
      viteConfig: temp => ({
        configFile: false, root: join(import.meta.dirname, '../../..'), cacheDir: join(temp, 'vite'),
        optimizeDeps: { entries: ['src/components/film/FilmSoundtrackPanel.jsx'], include: ['react', 'react-dom/client'] },
        plugins: [react(), {
          name: 'film-soundtrack-layout',
          resolveId(id) { if (id === '/soundtrack-layout.jsx') return '\0soundtrack-layout.jsx'; },
          load(id) {
            if (id !== '\0soundtrack-layout.jsx') return;
            return `
              import React from 'react';
              import { createRoot } from 'react-dom/client';
              import FilmSoundtrackPanel from '/src/components/film/FilmSoundtrackPanel.jsx';
              import '/src/index.css';
              const cue = { id: 'c1', role: 'score', filename: 'hit.wav', label: 'Example hit', anchorShotId: 'a', offsetSec: 0, gain: 1, muted: false };
              const soundtrack = { available: true, tracks: [cue], voices: {}, canAddCue: true, libraryEpoch: 0 };
              // The Studio layout's left column at a 1440px window.
              createRoot(document.getElementById('root')).render(React.createElement('div', { style: { width: '300px', padding: '8px' } },
                React.createElement(FilmSoundtrackPanel, { soundtrack, missing: {}, shots: [{ sceneId: 'a', startSec: 0, endSec: 4 }], shotId: 'a' })));
            `;
          },
          configureServer(server) {
            server.middlewares.use('/soundtrack-test', (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end('<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module" src="/soundtrack-layout.jsx"></script>');
            });
          },
        }],
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);
  afterAll(async () => { await fixture?.close(); });

  it.each([
    ['a desktop window', { viewport: { width: 1440, height: 900 } }],
    ['a touch screen', { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }],
  ])('gives the Level slider its width clear of Mute, and leaves an unset length empty, on %s', async (_name, options) => {
    const page = await fixture.browser.newPage(options);
    try {
      await openPanel(page, fixture.origin);
      const slider = await page.getByRole('slider', { name: 'Score cue Example hit level' }).boundingBox();
      const mute = await page.getByRole('checkbox', { name: 'Mute Score cue Example hit' }).locator('..').boundingBox();
      const percent = await page.getByText('100%').boundingBox();
      expect(slider.width).toBeGreaterThanOrEqual(80);
      for (const box of [slider, percent]) {
        const overlaps = box.x < mute.x + mute.width && mute.x < box.x + box.width && box.y < mute.y + mute.height && mute.y < box.y + box.height;
        expect(overlaps).toBe(false);
      }
      const length = page.getByRole('spinbutton', { name: 'Score cue Example hit length in seconds' });
      expect(await length.inputValue()).toBe('');
      expect(await length.getAttribute('placeholder')).toBe('whole file');
    } finally {
      await page.close();
    }
  });
});
