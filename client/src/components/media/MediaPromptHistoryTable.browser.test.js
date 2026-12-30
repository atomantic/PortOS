// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { createServer } from 'vite';
import react from '../../../vite.react.js';
import { chromium } from 'playwright-core';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../test/browserFixture.js';
import { resolveTestChrome } from '../../../../scripts/lib/testChrome.js';

const chrome = resolveTestChrome();
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
// Only the page's own media: a checkout under a `data/` folder has it in its module paths too.
const isMedia = url => url.pathname.startsWith('/data/');

describe.skipIf(!chrome)('saved examination responsive table', () => {
  let fixture;
  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'examination-history-table', createServer, chromium, launchOptions: { executablePath: chrome },
      viteConfig: temp => ({
        cacheDir: join(temp, 'vite'), configFile: false, root: join(import.meta.dirname, '../../..'),
        optimizeDeps: { entries: ['src/components/media/MediaPromptHistoryTable.jsx'], include: ['react', 'react-dom/client'] },
        plugins: [react(), {
          name: 'prompt-history-fixture',
          resolveId(id) { if (id === '/prompt-history-fixture.jsx') return '\0prompt-history-fixture.jsx'; },
          load(id) {
            if (id.endsWith('/src/services/socket.js')) return 'export default { on() {}, off() {} };';
            if (id !== '\0prompt-history-fixture.jsx') return;
            return [
              "import React from 'react';",
              "import { createRoot } from 'react-dom/client';",
              "import MediaPromptHistoryTable from '/src/components/media/MediaPromptHistoryTable.jsx';",
              "import '/src/index.css';",
              "const row = { id: 'image', source: { sourceKind: 'image', filename: 'a'.repeat(120) + '.png' }, createdAt: '2026-01-01T00:00:00Z', imagePromptPreview: 'A lantern reflected in the rain. '.repeat(12), videoPromptPreview: 'b'.repeat(350) };",
              "const history = { items: [row, {...row, id: 'video', source: { sourceKind: 'video', filename: 'evening train.mp4' }}], hasMore: true };",
              "createRoot(document.getElementById('root')).render(React.createElement('main', { className: 'p-3 max-w-full' }, React.createElement(MediaPromptHistoryTable, { history, offset: 0, onOpen: id => { window.openedId = id; }, onOpenSource: source => { window.openedSource = source.filename; }, onNewer() {}, onOlder() {} })));",
            ].join('\n');
          },
          configureServer(vite) {
            vite.middlewares.use('/prompt-history-test', async (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(await vite.transformIndexHtml('/prompt-history-test', '<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module" src="/prompt-history-fixture.jsx"></script>'));
            });
          },
        }],
        server: { host: '127.0.0.1', port: 0 },
      }),
      warmup: async (page, origin) => {
        await page.route(isMedia, route => route.fulfill({ contentType: 'image/png', body: pixel }));
        await page.goto(`${origin}prompt-history-test`);
        await page.getByRole('heading', { name: 'Saved examinations' }).waitFor();
      },
    });
  }, BROWSER_FIXTURE_STARTUP_MS);
  afterAll(() => fixture?.close());

  it.each([[1200, 1100], [390, 390], [1200, 420]])('reflows at %ipx viewport and %ipx container', async (width, containerWidth) => {
    const page = await fixture.browser.newPage({ viewport: { width, height: 900 } });
    try {
      await page.route(isMedia, route => route.fulfill({ contentType: 'image/png', body: pixel }));
      await page.goto(`${fixture.origin}prompt-history-test`);
      await page.locator('main').evaluate((element, size) => { element.style.width = `${size}px`; }, containerWidth);
      await page.getByRole('heading', { name: 'Saved examinations' }).waitFor();
      const layout = await page.locator('table').evaluate(table => ({
        display: getComputedStyle(table).display,
        width: table.clientWidth,
        scrollWidth: table.scrollWidth,
        rowOverflow: [...table.querySelectorAll('td')].some(cell => cell.scrollWidth > cell.clientWidth + 1),
      }));
      expect(layout.display).toBe(containerWidth > 900 ? 'table' : 'block');
      expect(layout.scrollWidth).toBeLessThanOrEqual(layout.width + 1);
      expect(layout.rowOverflow).toBe(false);
      await page.getByRole('button', { name: 'Open source media evening train.mp4' }).click();
      expect(await page.evaluate(() => window.openedSource)).toBe('evening train.mp4');
      await page.getByRole('button', { name: /Open examination evening train/ }).click();
      expect(await page.evaluate(() => window.openedId)).toBe('video');
    } finally { await page.close(); }
  });
});
