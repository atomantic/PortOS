// @vitest-environment node
// Rendered check of the embedded project list: each project name gets its own full-width line so a
// narrow window does not cut it, and the rating, Export and Delete controls stay below it.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { createServer } from 'vite';
import react from '../../../../vite.react.js';
import { chromium } from 'playwright-core';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../../test/browserFixture.js';
import { resolveTestChrome } from '../../../../../scripts/lib/testChrome.js';

const chrome = resolveTestChrome();
const root = join(import.meta.dirname, '../../../..');
const fixturePath = 'daw-project-browser-test';
const entry = '/daw-project-browser-fixture.jsx';
const LONG_NAME = 'Quiet Harbour Sketch Number 7'; // 30 characters

describe.skipIf(!chrome)('DAW project browser layout in Chromium', () => {
  let fixture;

  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'daw-project-browser',
      createServer,
      chromium,
      launchOptions: { executablePath: chrome, args: ['--mute-audio'] },
      viteConfig: (temp) => ({
        configFile: false,
        root,
        cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: { entries: ['src/components/music/daw/DawProjectBrowser.jsx'], include: ['react', 'react-dom/client'] },
        plugins: [react(), {
          name: 'daw-project-browser-fixture',
          enforce: 'pre',
          resolveId(id) {
            if (id === entry) return '\0daw-project-browser-fixture.jsx';
          },
          load(id) {
            if (id !== '\0daw-project-browser-fixture.jsx') return;
            const sessions = [LONG_NAME, 'Short', 'Mid Length Project Title'].map((title, i) => ({
              id: `daw-${i}`, title, bpm: 120, timeSignature: [4, 4], laneCount: 3 + i, kinds: ['synth', 'tonejs'],
              updatedAt: '2026-12-01T00:00:00.000Z',
            }));
            return [
              `const sessions = ${JSON.stringify(sessions)};`,
              "window.fetch = async (input) => {",
              "  const url = String(input);",
              "  const body = url.includes('/daw/projects') ? { sessions, library: [] } : {};",
              "  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });",
              "};",
              "import React from 'react';",
              "import { createRoot } from 'react-dom/client';",
              "import DawProjectBrowser from '/src/components/music/daw/DawProjectBrowser.jsx';",
              "import '/src/index.css';",
              "const width = Number(new URLSearchParams(location.search).get('w') || 1280);",
              "createRoot(document.getElementById('root')).render(React.createElement('div', { style: { width: width - 260 } },",
              "  React.createElement(DawProjectBrowser, { embedded: true, onOpenSession: () => {} })));",
            ].join('\n');
          },
          configureServer(vite) {
            vite.middlewares.use('/' + fixturePath, async (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(await vite.transformIndexHtml(
                '/' + fixturePath,
                '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="' + entry + '"></script></body></html>',
              ));
            });
          },
        }],
        server: { host: '127.0.0.1', port: 0 },
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);

  afterAll(() => fixture?.close());

  // The fixture subtracts a 260px sidebar from `w`; a phone has none, so it passes its own `w`.
  async function openAt(width, w = width) {
    const page = await fixture.browser.newPage({ viewport: { width, height: 900 }, deviceScaleFactor: 1 });
    await page.goto(new URL(`${fixturePath}?w=${w}`, fixture.origin).href, { waitUntil: 'domcontentloaded' });
    await page.locator('section[aria-label="DAW projects"] li').first().waitFor();
    return page;
  }

  it.each([1280, 1440])('shows a 30-character project name in full at %ipx with the sidebar open', async (width) => {
    const page = await openAt(width);
    try {
      const rows = await page.evaluate((long) => [...document.querySelectorAll('section[aria-label="DAW projects"] li')].map((li) => {
        const name = li.querySelector('button span.truncate');
        const nameLine = name.parentElement.parentElement.getBoundingClientRect();
        const meta = li.querySelector('button').parentElement.nextElementSibling;
        return {
          title: name.textContent,
          fullTitle: name.title,
          visibleWidth: name.clientWidth,
          clipped: name.scrollWidth > name.clientWidth,
          cardWidth: li.getBoundingClientRect().width,
          nameTop: nameLine.top,
          metaTop: meta.getBoundingClientRect().top,
          long: name.textContent === long,
        };
      }), LONG_NAME);
      const longRow = rows.find((row) => row.long);
      expect(longRow).toBeTruthy();
      expect(longRow.clipped).toBe(false);
      expect(longRow.fullTitle).toBe(LONG_NAME);
      expect(longRow.visibleWidth).toBeGreaterThanOrEqual(200);
      // The meta line sits below the name line on every card.
      for (const row of rows) expect(row.metaTop).toBeGreaterThan(row.nameTop);
    } finally {
      await page.close();
    }
  });

  it('gives the project details a full line above the controls on a 390px phone', async () => {
    const page = await openAt(390, 650);
    try {
      const rows = await page.evaluate(() => [...document.querySelectorAll('section[aria-label="DAW projects"] li')].map((li) => {
        const meta = li.querySelector('button').parentElement.nextElementSibling;
        const text = meta.querySelector('span');
        return {
          textLines: Math.round(text.getBoundingClientRect().height / parseFloat(getComputedStyle(text).lineHeight)),
          metaBottom: meta.getBoundingClientRect().bottom,
          exportTop: li.querySelector('a[download]').getBoundingClientRect().top,
        };
      }));
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect(row.textLines).toBeLessThanOrEqual(2);
        expect(row.exportTop).toBeGreaterThanOrEqual(row.metaBottom);
      }
    } finally {
      await page.close();
    }
  });

  it('keeps rating, Export and Delete inside each card at 390px without overlap', async () => {
    const page = await openAt(390);
    try {
      const overflow = await page.evaluate(() => [...document.querySelectorAll('section[aria-label="DAW projects"] li')].map((li) => {
        const box = li.getBoundingClientRect();
        const controls = [...li.querySelectorAll('a, button')].map((el) => el.getBoundingClientRect());
        const inside = controls.every((rect) => rect.left >= box.left - 0.5 && rect.right <= box.right + 0.5);
        let overlaps = 0;
        for (let i = 0; i < controls.length; i += 1) {
          for (let j = i + 1; j < controls.length; j += 1) {
            const a = controls[i];
            const b = controls[j];
            if (a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5) overlaps += 1;
          }
        }
        return { inside, overlaps, documentWidth: document.documentElement.scrollWidth, viewport: window.innerWidth };
      }));
      for (const row of overflow) {
        expect(row.inside).toBe(true);
        expect(row.overlaps).toBe(0);
        expect(row.documentWidth).toBeLessThanOrEqual(row.viewport);
      }
    } finally {
      await page.close();
    }
  });
});
