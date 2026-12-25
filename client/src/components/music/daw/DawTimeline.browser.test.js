// @vitest-environment node
// Rendered check that the arrangement playhead stays above the lane time selection after a horizontal
// scroll (clip-path on its wrapper makes a stacking context) and is hidden under the sticky track headers.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { createServer } from 'vite';
import react from '../../../../vite.react.js';
import { chromium } from 'playwright-core';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../../test/browserFixture.js';
import { resolveTestChrome } from '../../../../../scripts/lib/testChrome.js';

const chrome = resolveTestChrome();
const root = join(import.meta.dirname, '../../../..');
const fixturePath = 'daw-playhead-clip-test';
const entry = '/daw-playhead-clip-fixture.jsx';

describe.skipIf(!chrome)('DAW arrangement playhead in Chromium', () => {
  let fixture;

  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'daw-playhead-clip',
      createServer,
      chromium,
      launchOptions: { executablePath: chrome, args: ['--mute-audio'] },
      viteConfig: (temp) => ({
        configFile: false,
        root,
        cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: { entries: ['src/components/music/daw/DawTimeline.jsx'], include: ['react', 'react-dom/client'] },
        plugins: [react(), {
          name: 'daw-playhead-clip-fixture',
          enforce: 'pre',
          resolveId(id) {
            if (id === entry) return '\0daw-playhead-clip-fixture.jsx';
          },
          load(id) {
            if (id !== '\0daw-playhead-clip-fixture.jsx') return;
            return [
              "import React from 'react';",
              "import { createRoot } from 'react-dom/client';",
              "import DawTimeline from '/src/components/music/daw/DawTimeline.jsx';",
              "import '/src/index.css';",
              "const lane = { id: 'lane-1', name: 'Bass', kind: 'audio', gainDb: 0, pan: 0, muted: false, solo: false,",
              "  eq: { lowDb: 0, midDb: 0, highDb: 0 }, groupId: null, duckByLaneId: null, duckAmount: 0, clips: [] };",
              "const session = { id: 'daw-demo', bpm: 120, timeSignature: [4, 4], bars: 30, loopRange: null, groups: [], lanes: [lane] };",
              "const engine = { position: () => 10, lanePeak: () => 0 };",
              "const noop = () => {};",
              "createRoot(document.getElementById('root')).render(React.createElement('div', { style: { width: 900 } },",
              "  React.createElement(DawTimeline, {",
              "    session, seconds: 60, sources: {}, engine, playing: false, positionRevision: 0, pxPerSec: 40, snap: 'bar',",
              "    selection: null, onSelect: noop, onEdit: noop, onSeek: noop,",
              "    timeSelection: { laneIds: ['lane-1'], startSec: 0, endSec: 30 }, onTimeSelection: noop,",
              "  })));",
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

  it('keeps the playhead above the time selection after scrolling and hides it under the track headers', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1000, height: 400 }, deviceScaleFactor: 1 });
    try {
      await page.goto(new URL(fixturePath, fixture.origin).href, { waitUntil: 'domcontentloaded' });
      await page.locator('[data-playhead]').waitFor();
      await expect.poll(() => page.locator('[data-time-selection]').count()).toBe(1);
      // Paint the selection an opaque, distinct color so it covering the playhead is unmistakable.
      await page.addStyleTag({ content: '[data-time-selection]{background:#ff0000 !important;border-color:#ff0000 !important}' });

      const geometry = () => page.evaluate(() => {
        const timeline = document.querySelector('[data-daw-timeline]');
        const lane = document.querySelector('[data-daw-lane-id="lane-1"]');
        const header = lane.querySelector('.sticky');
        const playhead = document.querySelector('[data-playhead]').getBoundingClientRect();
        const laneRect = lane.getBoundingClientRect();
        const headerRect = header.getBoundingClientRect();
        return {
          scrollLeft: timeline.scrollLeft,
          x: playhead.left + playhead.width / 2,
          y: laneRect.top + laneRect.height / 2,
          headerLeft: headerRect.left,
          headerRight: headerRect.right,
        };
      });
      const pixel = async (x, y) => {
        const shot = await page.screenshot({ clip: { x: Math.floor(x), y: Math.floor(y), width: 1, height: 1 } });
        return page.evaluate(async (data) => {
          const image = new Image();
          image.src = 'data:image/png;base64,' + data;
          await image.decode();
          const canvas = document.createElement('canvas');
          canvas.width = 1;
          canvas.height = 1;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(image, 0, 0);
          return [...ctx.getImageData(0, 0, 1, 1).data];
        }, shot.toString('base64'));
      };
      const scrollTo = (left) => page.evaluate((value) => {
        const timeline = document.querySelector('[data-daw-timeline]');
        timeline.scrollLeft = value;
        timeline.dispatchEvent(new Event('scroll'));
      }, left);
      const distance = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);

      // Playhead at 10 s = 400 px into the lanes. scrollLeft 0 and 150 both leave it over the lanes.
      const samples = [];
      for (const left of [0, 150]) {
        await scrollTo(left);
        const g = await geometry();
        expect(g.x).toBeGreaterThan(g.headerRight + 4);
        samples.push({ left, g, onLine: await pixel(g.x, g.y), beside: await pixel(g.x + 12, g.y) });
      }
      // The selection beside the line is red; the line itself must not be, at rest or after scrolling.
      for (const s of samples) {
        expect(s.beside.slice(0, 3), JSON.stringify(s)).toEqual([255, 0, 0]);
        expect(distance(s.onLine, s.beside), JSON.stringify(s)).toBeGreaterThan(60);
      }
      expect(distance(samples[0].onLine, samples[1].onLine), JSON.stringify(samples)).toBeLessThan(12);

      // Scroll far enough that the playhead's position is under the header column.
      await scrollTo(420);
      const g = await geometry();
      expect(g.x).toBeLessThan(g.headerRight - 4);
      expect(g.x).toBeGreaterThan(g.headerLeft + 4);
      const hidden = await pixel(g.x, g.y);
      const headerBeside = await pixel(g.x + 12, g.y);
      expect(distance(hidden, headerBeside), JSON.stringify({ g, hidden, headerBeside })).toBeLessThan(12);
    } finally {
      await page.close();
    }
  });
});
