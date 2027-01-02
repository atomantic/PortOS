// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import react from '../../vite.react.js';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../test/browserFixture.js';
import { resolveTestChrome } from '../../../scripts/lib/testChrome.js';

const chrome = resolveTestChrome();
const root = join(import.meta.dirname, '../..');
const route = '/media/publish/mp-example';
const entry = '/media-publish-fixture.jsx';
const release = {
  id: 'mp-example', name: 'Example film · final render 2', renderHistoryId: 'example', status: 'complete',
  source: { timelineId: 'cut', kind: 'film', workId: 'work', filename: 'finished.mp4' },
  audioAnalysis: { durationSec: 90 }, renderMedia: { width: 1280, height: 720, durationSec: 90 },
  treatment: { brief: { aspectRatio: '16:9' } }, publishKit: { skippedTargets: [] }, trackId: 'song',
};

describe.skipIf(!chrome)('Media Publish release title and soundtrack', () => {
  let fixture;
  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'media-publish-title', createServer, chromium,
      launchOptions: { executablePath: chrome },
      viteConfig: temp => ({
        configFile: false, root, cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: { entries: ['src/pages/MediaPublish.jsx'], include: ['react', 'react-dom/client', 'react/jsx-runtime'] },
        plugins: [react(), {
          name: 'media-publish-title-fixture',
          resolveId: id => id === entry ? '\0' + entry : undefined,
          load(id) {
            if (id !== '\0' + entry) return;
            return `
              import React from 'react';
              import { createRoot } from 'react-dom/client';
              import MediaPublish from '/src/pages/MediaPublish.jsx';
              import { createMemoryRouter, RouterProvider } from '/src/lib/router/index.js';
              import '/src/index.css';
              const h = React.createElement;
              const router = createMemoryRouter([{ path: '/media/publish/:releaseId', element: h(MediaPublish) }], { initialEntries: [location.pathname] });
              createRoot(document.getElementById('root')).render(h('main', { className: 'min-w-0 p-3' }, h(RouterProvider, { router })));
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

  it.each([320, 768, 1440])('keeps the title edit controls and soundtrack player in bounds at %ipx', async width => {
    const page = await fixture.browser.newPage({ viewport: { width, height: 900 } });
    let saved = structuredClone(release);
    const writes = [];
    try {
      await page.route('**/api/**', async request => {
        const path = new URL(request.request().url()).pathname;
        const method = request.request().method();
        let json = {};
        if (path === `/api/video-timeline/releases/${release.id}`) json = saved;
        else if (path === `/api/video-timeline/releases/${release.id}/name` && method === 'PATCH') {
          const body = request.request().postDataJSON();
          writes.push(body);
          saved = { ...saved, name: body.name };
          json = { id: saved.id, name: saved.name };
        } else if (path === '/api/music-video/publish/platforms') json = { platforms: { youtube: { enabled: true }, suno: { enabled: true } } };
        else if (path === '/api/tracks') json = [{ id: 'song', title: 'Example soundtrack', audioFilename: 'score.wav' }];
        else if (path.endsWith('/drafts')) json = { drafts: [] };
        else if (path.endsWith('/preview')) json = { ready: true, parts: [] };
        else if (path === '/api/providers/active') json = null;
        await request.fulfill({ json });
      });
      // Only synthetic fixture metadata is served. No live media requests or playback.
      await page.route('**/data/**', request => request.fulfill({ status: 404, body: '' }));
      await page.goto(new URL(route, fixture.origin).href);
      const rename = page.getByRole('button', { name: 'Rename release' });
      await rename.waitFor();
      await rename.click();
      const field = page.getByLabel('Publish title', { exact: true });
      const save = page.getByRole('button', { name: 'Save title' });
      const player = page.getByLabel('Preview soundtrack: Example soundtrack');
      await player.waitFor();
      for (const control of [field, save, player]) {
        const bounds = await control.boundingBox();
        expect(bounds.x).toBeGreaterThanOrEqual(0);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(width + 1);
        expect(bounds.width).toBeGreaterThan(0);
      }
      expect(await player.getAttribute('src')).toBe('/data/music/score.wav');
      expect(await player.getAttribute('autoplay')).toBeNull();
      await field.fill('A new film title');
      await save.click();
      await page.getByRole('heading', { name: 'A new film title' }).waitFor();
      expect(writes).toEqual([{ name: 'A new film title', source: { timelineId: 'cut', filename: 'finished.mp4' } }]);
      expect(await page.getByLabel('Release master').getAttribute('src')).toBe('/data/videos/finished.mp4');
    } finally {
      await page.close();
    }
  });
});
