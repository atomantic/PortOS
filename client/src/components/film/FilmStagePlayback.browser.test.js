// @vitest-environment node
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveTestChrome } from '../../../../scripts/lib/testChrome.js';
import react from '../../../vite.react.js';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../test/browserFixture.js';

const chrome = resolveTestChrome();
const root = join(import.meta.dirname, '../../..');

describe.skipIf(!chrome)('Film Stage buffering in a mobile viewport', () => {
  let fixture;
  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'film-stage-buffering', createServer, chromium,
      launchOptions: { executablePath: chrome, args: ['--mute-audio'] },
      viteConfig: temp => ({
        configFile: false, root, cacheDir: join(temp, 'vite'),
        optimizeDeps: { entries: ['src/components/film/stage/FilmStagePicture.jsx'], include: ['react', 'react-dom/client'] },
        plugins: [react(), {
          name: 'film-stage-buffering',
          resolveId(id) { if (id === '/stage-buffering.jsx') return '\0stage-buffering.jsx'; },
          load(id) {
            if (id !== '\0stage-buffering.jsx') return;
            return `
              import React from 'react';
              import { createRoot } from 'react-dom/client';
              import useFilmPlayback from '/src/components/film/useFilmPlayback.js';
              import FilmStagePicture from '/src/components/film/stage/FilmStagePicture.jsx';
              const h = React.createElement;
              const plan = { duration: 1.8, scenes: [
                { sceneId: 'a', startSec: 0, endSec: .8 },
                { sceneId: 'b', startSec: .8, endSec: 1.8 },
              ] };
              const takes = {
                a: { name: 'First clip', src: '/first.webm', video: true },
                b: { name: 'Second clip', src: '/second.webm', video: true },
              };
              function App() {
                const p = useFilmPlayback(plan, 'a');
                const nextShot = p.shot.sceneId === 'a' ? plan.scenes[1] : null;
                window.previewState = () => ({ ...p.read(), buffering: !!p.position.buffering,
                  video: p.video.current?.currentTime, audio: p.voice.current?.currentTime,
                  audioPaused: p.voice.current?.paused, shot: p.shot.sceneId });
                return h('div', null,
                  h('button', { onClick: () => p.preview(p.read().t, !p.position.playing) }, p.position.playing ? 'Pause' : 'Play'),
                  h('div', { style: { position: 'relative', height: '210px', width: '360px' } },
                    h(FilmStagePicture, { scenes: plan.scenes, shot: p.shot, take: takes[p.shot.sceneId],
                      src: takes[p.shot.sceneId].src, playing: p.position.playing, nextShot,
                      nextTake: nextShot && takes[nextShot.sceneId], nextStartSec: 0,
                      clipStartSec: 0, clipVolume: 0, videoRef: p.video, stillRef: p.still,
                      sync: p.sync, setError: p.setError })),
                  h('audio', { ref: p.voice, src: '/soundtrack.webm', preload: 'auto',
                    onLoadedMetadata: e => p.sync(e.currentTarget, 0) }),
                  p.position.buffering && h('p', { role: 'status' }, 'Buffering preview'),
                  p.error && h('p', { role: 'alert' }, p.error));
              }
              createRoot(document.getElementById('root')).render(h(App));
            `;
          },
          configureServer(server) {
            server.middlewares.use('/stage-buffering-test', (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end('<html><meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module" src="/stage-buffering.jsx"></script></html>');
            });
          },
        }],
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);
  afterAll(async () => { await fixture?.close(); });

  it('preloads the next real video, holds the editorial clock and audio on a slow response, then resumes at the cut', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const body = await readFile(join(root, 'src/test/fixtures/lightbox-controls.webm'));
    let releaseSecond;
    const secondGate = new Promise(resolve => { releaseSecond = resolve; });
    let requested = false;
    const media = async route => {
      if (new URL(route.request().url()).pathname === '/second.webm') {
        requested = true;
        await secondGate;
      }
      await route.fulfill({ contentType: 'video/webm', body });
    };
    try {
      await page.route('**/*.webm', media);
      await page.goto(`${fixture.origin}stage-buffering-test`, { waitUntil: 'domcontentloaded' });
      await expect.poll(() => requested, { timeout: 10000 }).toBe(true);
      await page.waitForFunction(() => document.querySelector('video[aria-label="First clip"]')?.readyState >= 3
        && document.querySelector('audio')?.readyState >= 3);
      await page.getByRole('button', { name: 'Play' }).click();
      await page.getByRole('status').waitFor();
      const held = await page.evaluate(() => window.previewState());
      expect(held.shot).toBe('b');
      expect(held.playing).toBe(true);
      expect(held.t).toBeGreaterThanOrEqual(.8);
      expect(held.t).toBeLessThan(.9);
      expect(held.audioPaused).toBe(true);
      const samples = await page.evaluate(() => new Promise(resolve => {
        const frames = [];
        const sample = () => {
          frames.push(window.previewState());
          if (frames.length === 24) resolve(frames);
          else requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      }));
      expect(samples.every(frame => frame.t === held.t && frame.audioPaused && frame.buffering)).toBe(true);

      releaseSecond();
      await page.waitForFunction(() => !window.previewState().buffering && window.previewState().t > 1.1);
      const resumed = await page.evaluate(() => window.previewState());
      expect(resumed.shot).toBe('b');
      expect(resumed.playing).toBe(true);
      expect(Math.abs(resumed.video - (resumed.t - .8))).toBeLessThan(.25);
      expect(Math.abs(resumed.audio - resumed.t)).toBeLessThan(.25);
      await page.getByRole('button', { name: 'Pause' }).click();
      await page.waitForFunction(() => !window.previewState().playing && window.previewState().audioPaused);
      expect(await page.getByRole('alert').count()).toBe(0);
    } finally {
      releaseSecond();
      await page.close();
    }
  }, 30000);
});
