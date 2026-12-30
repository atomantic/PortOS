// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { createServer } from 'vite';
import react from '../../../../vite.react.js';
import { chromium } from 'playwright-core';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../../test/browserFixture.js';
import { resolveTestChrome } from '../../../../../scripts/lib/testChrome.js';

const chrome = resolveTestChrome();
const root = join(import.meta.dirname, '../../../..');

function isolateFixturePage(page, origin) {
  const fixtureOrigin = new URL(origin).origin;
  return page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    return url.origin === fixtureOrigin && !/^\/(api|data|socket\.io)(\/|$)/.test(url.pathname)
      ? route.continue() : route.abort();
  });
}

describe.skipIf(!chrome)('ShotTimeline fine-pointer target hit-testing', () => {
  let fixture;

  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'shot-timeline-pointer-targets',
      createServer,
      chromium,
      launchOptions: { executablePath: chrome, args: ['--mute-audio'] },
      warmup: async (page, origin) => {
        await isolateFixturePage(page, origin);
        await page.goto(`${origin}shot-timeline-test`, { waitUntil: 'domcontentloaded' });
        await page.getByRole('slider', { name: 'In point' }).waitFor();
      },
      viteConfig: (temp) => ({
        configFile: false,
        root,
        cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: { entries: ['src/components/musicVideo/shot/ShotTimeline.jsx'], include: ['react', 'react-dom', 'react-dom/client'] },
        plugins: [react(), {
          name: 'shot-timeline-fixture',
          resolveId(id) { if (id === '/shot-timeline-fixture.jsx') return '\0shot-timeline-fixture.jsx'; },
          load(id) {
            if (id !== '\0shot-timeline-fixture.jsx') return;
            return `
              import React from 'react';
              import { createRoot } from 'react-dom/client';
              import { flushSync } from 'react-dom';
              import { MemoryRouter } from '/src/lib/router/index.js';
              import ShotTimeline from '/src/components/musicVideo/shot/ShotTimeline.jsx';
              import '/src/index.css';

              const h = React.createElement;
              const project = {
                id: 'mv-browser-fixture',
                audioAnalysis: { durationSec: 20, sections: [{ label: 'Verse', startSec: 0, endSec: 20 }] },
                lyricCues: [],
                scenes: [
                  { sceneId: 's1', order: 0, startSec: 0, endSec: 10 },
                  { sceneId: 's2', order: 1, startSec: 10, endSec: 20 },
                ],
              };

              const params = new URLSearchParams(window.location.search);
              const opening = params.has('opening');
              if (opening) {
                project.scenes.unshift({ sceneId: 'before', preMusic: { durationSec: 5 } });
                project.audioAnalysis.features = { envelopes: { fps: 1, rms: [0, 0.5, 1] } };
              }

              function App() {
                const [range, setRange] = React.useState(opening ? null : { start: 6, end: 6 });
                const playhead = React.useRef(0);
                const [selectedCues, setSelectedCues] = React.useState([]);
                window.setTimelineRange = (next) => flushSync(() => setRange(next));
                window.getTimelineState = () => ({ range, selectedCues });
                window.resetSelectedCues = () => flushSync(() => setSelectedCues([]));
                const cueTracks = [{
                  label: 'Camera',
                  cues: [
                    { id: 'c1', startSec: 0, endSec: 0.25, text: 'Wide', label: 'Shot 1 Wide', tone: 'cut', onSelect: () => setSelectedCues((prev) => [...prev, 'c1']) },
                    { id: 'c2', startSec: 0.25, endSec: 0.5, text: 'Close', label: 'Shot 2 Close', tone: 'cut', onSelect: () => setSelectedCues((prev) => [...prev, 'c2']) },
                    { id: 'c3', startSec: 0.5, endSec: 0.75, text: 'POV', label: 'Shot 3 POV', tone: 'warning', onSelect: () => setSelectedCues((prev) => [...prev, 'c3']) },
                    { id: 'c4', startSec: 1.2, endSec: 1.45, text: 'Two-shot', label: 'Shot 4 Two-shot', tone: 'cut', onSelect: () => setSelectedCues((prev) => [...prev, 'c4']) },
                  ],
                }];
                return h(MemoryRouter, null,
                  h('div', { style: { position: 'relative', width: '520px', height: '320px', margin: '16px' } },
                    h(ShotTimeline, {
                      project,
                      activeSceneId: 's1',
                      shotName: (scene) => 'Shot ' + scene.sceneId,
                      onOpenShot: () => {},
                      songClock: () => ({ t: playhead.current, playing: false, start: 0, end: opening ? 25 : 20 }),
                      onSeek: (t) => { playhead.current = t; },
                      onMoveCut: () => Promise.resolve(),
                      onReorder: params.has('reorder') ? () => {} : undefined,
                      range,
                      onRangeChange: setRange,
                      cueTracks,
                    }),
                  ),
                );
              }

              createRoot(document.getElementById('root')).render(h(App));
            `;
          },
          configureServer(server) {
            server.middlewares.use((req, res, next) => {
              if (!req.url?.startsWith('/shot-timeline-test')) return next();
              res.setHeader('Content-Type', 'text/html');
              res.end('<!doctype html><html><body><div id="root"></div><script type="module" src="/shot-timeline-fixture.jsx"></script></body></html>');
            });
          },
        }],
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);

  afterAll(async () => {
    await fixture?.close();
  });

  it('keeps both move labels readable alongside shot navigation in a compact timeline', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 640, height: 420 } });
    try {
      await isolateFixturePage(page, fixture.origin);
      await page.goto(`${fixture.origin}shot-timeline-test?reorder`, { waitUntil: 'domcontentloaded' });
      const moves = page.getByRole('group', { name: 'Reorder shot' });
      // Screen-reader-only labels still have accessible names and a 1px bounding box.
      const earlier = await moves.getByText('Move earlier').boundingBox();
      const later = await moves.getByText('Move later').boundingBox();
      expect(earlier.width).toBeGreaterThan(40);
      expect(later.width).toBeGreaterThan(40);
      expect(earlier.y).toBe(later.y);
      expect(earlier.x + earlier.width).toBeLessThanOrEqual(later.x);
      await page.getByRole('button', { name: 'Next shot on timeline' }).click();
      await page.getByText('Shot 2', { exact: true }).waitFor();
    } finally {
      await page.close();
    }
  });

  it('scrubs opening pictures from the left edge of the ruler and aligns the song waveform with the first musical shot', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 640, height: 420 } });
    try {
      await isolateFixturePage(page, fixture.origin);
      await page.goto(`${fixture.origin}shot-timeline-test?opening`, { waitUntil: 'domcontentloaded' });
      const ruler = page.getByRole('slider', { name: 'Seek' });
      const opening = page.getByRole('button', { name: /^Open Shot before,/ });
      const music = page.getByRole('button', { name: /^Open Shot s1,/ });
      const playhead = page.getByTestId('shot-timeline-playhead');
      await page.getByText('Shot 1', { exact: true }).waitFor();
      const box = await ruler.boundingBox();
      const before = await opening.boundingBox();
      expect(Math.abs(before.x - box.x)).toBeLessThan(1);
      expect(Math.abs((await playhead.boundingBox()).x - box.x)).toBeLessThan(1);
      const song = await music.boundingBox();
      expect(Math.abs(song.x - before.x - before.width)).toBeLessThan(1);
      expect(Math.abs((await page.getByTestId('shot-timeline-waveform').boundingBox()).x - song.x)).toBeLessThan(1);
      const x = before.x + before.width / 2;
      await page.mouse.click(x, box.y + box.height / 2);
      await expect.poll(async () => Math.abs((await playhead.boundingBox()).x - x)).toBeLessThan(1);
      expect(await opening.getAttribute('aria-current')).toBe('true');
      await page.getByRole('button', { name: 'Next shot on timeline' }).click();
      await page.getByText('Shot 2', { exact: true }).waitFor();
      expect(Math.abs((await playhead.boundingBox()).x - song.x)).toBeLessThan(1);
      expect(await music.getAttribute('aria-current')).toBe('true');
      const fit = await page.getByTestId('shot-timeline-scroller').evaluate((node) => node.scrollWidth - node.clientWidth);
      expect(fit).toBeLessThanOrEqual(1);
    } finally {
      await page.close();
    }
  });

  it('keeps coincident and closely spaced range handles independently hittable and draggable', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 640, height: 420 } });
    try {
      await isolateFixturePage(page, fixture.origin);
      await page.goto(`${fixture.origin}shot-timeline-test`, { waitUntil: 'domcontentloaded' });

      const inSlider = page.getByRole('slider', { name: 'In point' });
      const outSlider = page.getByRole('slider', { name: 'Out point' });
      const ruler = page.getByRole('slider', { name: 'Seek' });
      await inSlider.waitFor();

      // Coincident points (start = 6, end = 6): both handles must be >= 24x24px, vertically disjoint, and aligned with Time label.
      const metrics = await page.evaluate(() => {
        const inEl = document.querySelector('[role="slider"][aria-label="In point"]');
        const outEl = document.querySelector('[role="slider"][aria-label="Out point"]');
        const rulerEl = document.querySelector('[role="slider"][aria-label="Seek"]');
        const timeLabel = document.querySelector('[data-timeline-track-label="time"]');
        const inBox = inEl.getBoundingClientRect();
        const outBox = outEl.getBoundingClientRect();
        const rulerBox = rulerEl.getBoundingClientRect();
        const labelBox = timeLabel.getBoundingClientRect();
        const hitIn = document.elementFromPoint(inBox.left + inBox.width / 2, inBox.top + inBox.height / 2)?.closest('[role="slider"]')?.getAttribute('aria-label');
        const hitOut = document.elementFromPoint(outBox.left + outBox.width / 2, outBox.top + outBox.height / 2)?.closest('[role="slider"]')?.getAttribute('aria-label');
        return { inBox, outBox, rulerBox, labelBox, hitIn, hitOut };
      });

      expect(metrics.inBox.width).toBeGreaterThanOrEqual(24);
      expect(metrics.inBox.height).toBeGreaterThanOrEqual(24);
      expect(metrics.outBox.width).toBeGreaterThanOrEqual(24);
      expect(metrics.outBox.height).toBeGreaterThanOrEqual(24);
      expect(metrics.inBox.bottom).toBeLessThanOrEqual(metrics.outBox.top + 0.5);
      expect(Math.abs(metrics.rulerBox.height - metrics.labelBox.height)).toBeLessThanOrEqual(0.5);
      expect(metrics.hitIn).toBe('In point');
      expect(metrics.hitOut).toBe('Out point');

      // Drag In point left by 40px from coincident points, then drag Out point right by 40px.
      const inCx = metrics.inBox.left + metrics.inBox.width / 2;
      const inCy = metrics.inBox.top + metrics.inBox.height / 2;
      await page.mouse.move(inCx, inCy);
      await page.mouse.down();
      await page.mouse.move(inCx - 40, inCy);
      await page.mouse.up();

      const afterInDrag = await page.evaluate(() => window.getTimelineState().range);
      expect(afterInDrag.start).toBeLessThan(6);
      expect(afterInDrag.end).toBe(6);

      // Reset to a closely spaced range (start = 6, end = 6.2 -> ~4px apart at fit zoom) and drag Out right.
      await page.evaluate(() => window.setTimelineRange({ start: 6, end: 6.2 }));
      const closeOutBox = await outSlider.boundingBox();
      const outCx = closeOutBox.x + closeOutBox.width / 2;
      const outCy = closeOutBox.y + closeOutBox.height / 2;
      const closeHitOut = await page.evaluate(
        ({ x, y }) => document.elementFromPoint(x, y)?.closest('[role="slider"]')?.getAttribute('aria-label'),
        { x: outCx, y: outCy },
      );
      expect(closeHitOut).toBe('Out point');

      await page.mouse.move(outCx, outCy);
      await page.mouse.down();
      await page.mouse.move(outCx + 40, outCy);
      await page.mouse.up();

      const afterOutDrag = await page.evaluate(() => window.getTimelineState().range);
      expect(afterOutDrag.start).toBe(6);
      expect(afterOutDrag.end).toBeGreaterThan(6.2);
      expect(await ruler.boundingBox()).not.toBeNull();
    } finally {
      await page.close();
    }
  });

  it('keeps adjacent short selectable cues non-overlapping and independently clickable', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 640, height: 420 } });
    try {
      await isolateFixturePage(page, fixture.origin);
      await page.goto(`${fixture.origin}shot-timeline-test`, { waitUntil: 'domcontentloaded' });
      await page.getByRole('group', { name: 'Camera' }).waitFor();

      const layout = await page.evaluate(() => {
        const group = document.querySelector('[role="group"][aria-label="Camera"]');
        const label = document.querySelector('[data-timeline-track-label="cue:Camera:0"]');
        const buttons = [...group.querySelectorAll('button')];
        const rects = buttons.map((btn) => {
          const r = btn.getBoundingClientRect();
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          const hit = document.elementFromPoint(cx, cy)?.closest('button')?.getAttribute('aria-label');
          return {
            label: btn.getAttribute('aria-label'),
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
            width: r.width,
            height: r.height,
            cx,
            cy,
            hit,
          };
        });
        return {
          groupHeight: group.getBoundingClientRect().height,
          labelHeight: label.getBoundingClientRect().height,
          rects,
        };
      });

      expect(layout.rects).toHaveLength(4);
      expect(Math.abs(layout.groupHeight - layout.labelHeight)).toBeLessThanOrEqual(0.5);

      for (const rect of layout.rects) {
        expect(rect.width).toBeGreaterThanOrEqual(24);
        expect(rect.height).toBeGreaterThanOrEqual(24);
        expect(rect.hit).toBe(rect.label);
      }

      // No pair of cue buttons may overlap.
      for (let i = 0; i < layout.rects.length; i += 1) {
        for (let j = i + 1; j < layout.rects.length; j += 1) {
          const a = layout.rects[i];
          const b = layout.rects[j];
          const overlaps = a.right > b.left + 0.5 && a.left < b.right - 0.5 && a.bottom > b.top + 0.5 && a.top < b.bottom - 0.5;
          expect(overlaps, `${a.label} overlaps ${b.label}`).toBe(false);
        }
      }

      // Clicking the center of each cue button selects its exact shot.
      await page.evaluate(() => window.resetSelectedCues());
      for (const rect of layout.rects) {
        await page.mouse.click(rect.cx, rect.cy);
      }
      const { selectedCues } = await page.evaluate(() => window.getTimelineState());
      expect(selectedCues).toEqual(['c1', 'c2', 'c3', 'c4']);
    } finally {
      await page.close();
    }
  });
});
