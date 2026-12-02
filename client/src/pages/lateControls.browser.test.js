// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import react from '../../vite.react.js';
import { resolveTestChrome } from '../../../scripts/lib/testChrome.js';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../test/browserFixture.js';

const chrome = resolveTestChrome();

describe.skipIf(!chrome)('Late-loading controls in Chrome', () => {
  let fixture;

  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'late-controls', createServer, chromium, launchOptions: { executablePath: chrome },
      viteConfig: temp => ({
        configFile: false,
        cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: { entries: ['src/pages/Browser.jsx', 'src/components/videoGen/VideoGenLaneSwitches.jsx'], include: ['react', 'react-dom/client'] },
        root: fileURLToPath(new URL('../..', import.meta.url)),
        plugins: [react(), {
          name: 'late-controls-fixture',
          resolveId(id) { if (id === '/late-controls.jsx') return '\0late-controls.jsx'; },
          load(id) {
            if (id !== '\0late-controls.jsx') return;
            return `
              import React from 'react';
              import { createRoot } from 'react-dom/client';
              import BrowserPage from '/src/pages/Browser.jsx';
              import { VideoGenBackendSwitch } from '/src/components/videoGen/VideoGenLaneSwitches.jsx';
              import { useVideoGenServiceStatus } from '/src/hooks/useVideoGenServiceStatus.js';
              import '/src/index.css';
              const h = React.createElement;
              function VideoFixture() {
                const { laneEnabled, lanesLoading } = useVideoGenServiceStatus();
                return h('main', { className: 'space-y-2' },
                  h(VideoGenBackendSwitch, { laneEnabled, loading: lanesLoading, backend: 'local' }),
                  h('button', null, 'Next control'));
              }
              createRoot(document.getElementById('root')).render(
                location.search === '?browser' ? h(BrowserPage) : h(VideoFixture)
              );
            `;
          },
          configureServer(vite) {
            vite.middlewares.use('/late-controls-test', async (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(await vite.transformIndexHtml('/late-controls-test',
                '<div id="root"></div><script type="module" src="/late-controls.jsx"></script>'));
            });
          },
        }],
        server: { host: '127.0.0.1', port: 0 },
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);

  afterAll(() => fixture?.close());

  it.each([
    {
      view: 'browser', width: 1440, path: '/api/browser', nextName: 'Open Pages',
      visibleRole: 'heading', visibleName: 'Open URL',
      response: { connected: true, process: { exists: true, status: 'online' }, version: { Browser: 'Chrome/156' } },
    },
    {
      view: 'video', width: 320, path: '/api/video-gen/model-context', nextName: 'Next control',
      visibleRole: 'button', visibleName: 'Gemini Omni 1.2 Flash',
      response: { falEnabled: true, runwayEnabled: true, geminiEnabled: true, higgsfieldEnabled: true, reactorEnabled: true, googleEnabled: true },
    },
  ])('keeps the next control in place in $view', async ({ view, width, path, nextName, visibleRole, visibleName, response }) => {
    const page = await fixture.browser.newPage({ viewport: { width, height: 900 } });
    const release = Promise.withResolvers();
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== new URL(fixture.origin).origin || url.pathname.startsWith('/socket.io')) return route.abort();
      if (url.pathname === path) {
        await release.promise;
        return route.fulfill({ json: response });
      }
      if (url.pathname.startsWith('/api/')) return route.fulfill({ json: { connected: true } });
      return route.continue();
    });
    try {
      await page.goto(`${fixture.origin}late-controls-test?${view}`);
      const next = page.getByRole('button', { name: nextName });
      await next.waitFor();
      const incoming = page.getByRole(visibleRole, { name: visibleName });
      expect(await incoming.count()).toBe(0);
      const initialTop = (await next.boundingBox()).y;
      release.resolve();
      await incoming.waitFor();
      expect((await next.boundingBox()).y).toBe(initialTop);
    } finally {
      release.resolve();
      await page.close();
    }
  }, 60_000);
});
