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
const FPS = 24;
// The clip is two seconds of BT.709 H.264. Its left two thirds are one flat color, and its right third is a gray that
// gets 4 lighter with every frame, which tells which frame is on screen.
const CLIP = join(root, 'src/test/fixtures/flat-and-steps.mp4');
const VIEW = { width: 480, height: 270 };
const FLAT = [160, 135];
const STEPS = [400, 135];
// Written by the page in the same animation frame: the film frame, and whether an effect's canvas covers the picture.
const MARK = [4, 274];

const cut = (a = {}, b = {}) => [{ sceneId: 'a', startSec: 0, endSec: 1, ...a }, { sceneId: 'b', startSec: 1, endSec: 2, ...b }];
const glitch = { style: 'shutter', atSec: 0.5, lengthSec: 0.5 };
const spread = (samples) => Math.max(...[0, 1, 2].map((c) => {
  const values = samples.map(({ flat }) => flat[c]);
  return Math.max(...values) - Math.min(...values);
}));

describe.skipIf(!chrome)('Film Stage brightness under an effect', () => {
  let fixture;
  let playsClip = false;
  beforeAll(async () => {
    const clip = await readFile(CLIP);
    fixture = await startBrowserFixture({
      name: 'film-stage-brightness', createServer, chromium,
      launchOptions: { executablePath: chrome, args: ['--mute-audio'] },
      viteConfig: temp => ({
        configFile: false, root, cacheDir: join(temp, 'vite'),
        optimizeDeps: {
          entries: ['stage/FilmStagePicture.jsx', 'CutEffectOverlay.jsx', '../musicVideo/TransitionGlitch.jsx'].map(file => join('src/components/film', file)),
          include: ['react', 'react-dom/client'],
        },
        plugins: [react(), {
          name: 'film-stage-brightness',
          resolveId(id) { if (id === '/stage-brightness.jsx') return '\0stage-brightness.jsx'; },
          load(id) {
            if (id !== '\0stage-brightness.jsx') return;
            return `
              import React from 'react';
              import { createRoot } from 'react-dom/client';
              import useFilmPlayback from '/src/components/film/useFilmPlayback.js';
              import FilmStagePicture from '/src/components/film/stage/FilmStagePicture.jsx';
              import CutEffectOverlay from '/src/components/film/CutEffectOverlay.jsx';
              import TransitionGlitch from '/src/components/musicVideo/TransitionGlitch.jsx';
              const h = React.createElement;
              const scenes = JSON.parse(new URLSearchParams(location.search).get('scenes'));
              const plan = { scenes, duration: scenes.at(-1).endSec };
              const take = (scene) => ({ name: 'Clip ' + scene.sceneId, src: '/clip.mp4?' + scene.sceneId, video: true });
              // The library's picture of a clip has the clip's own colors, as FFmpeg writes it.
              const poster = Object.assign(document.createElement('canvas'), { width: 640, height: 360 });
              const ink = poster.getContext('2d');
              ink.fillStyle = 'rgb(164,77,78)'; ink.fillRect(0, 0, 640, 360);
              ink.fillStyle = 'rgb(28,28,28)'; ink.fillRect(432, 0, 208, 360);
              const posters = new Map(scenes.map(scene => [scene.sceneId, poster.toDataURL()]));
              function App() {
                const figureRef = React.useRef(null);
                const p = useFilmPlayback(plan, 'a');
                const { shot, position, read } = p;
                const clock = React.useMemo(() => ({ read, playing: position.playing }), [read, position.playing]);
                const nextShot = scenes[scenes.indexOf(shot) + 1];
                window.film = { preview: p.preview, read, clip: () => p.video.current };
                const over = { scenes, figureRef, clock, time: position.t, endSec: plan.duration, fps: ${FPS} };
                return h('div', { style: { position: 'relative', width: ${VIEW.width}, height: ${VIEW.height}, background: '#000' } },
                  h('figure', { ref: figureRef, style: { position: 'absolute', inset: 0, margin: 0 } },
                    h(FilmStagePicture, { scenes, shot, take: take(shot), src: take(shot).src, playing: position.playing,
                      nextShot, nextTake: nextShot && take(nextShot), nextStartSec: 0, clipStartSec: 0, clipVolume: 0,
                      videoRef: p.video, stillRef: p.still, sync: p.sync, setError: p.setError, clock })),
                  h(TransitionGlitch, over),
                  h(CutEffectOverlay, { ...over, posters, endPosters: posters }));
              }
              createRoot(document.getElementById('root')).render(h(App));
              const mark = document.getElementById('mark');
              requestAnimationFrame(function note() {
                requestAnimationFrame(note);
                if (!window.film) return;
                const covered = [...document.querySelectorAll('canvas, [data-testid="film-cut-incoming"]')].some(el => el.style.visibility === 'visible');
                mark.style.background = 'rgb(' + Math.floor(window.film.read().t * ${FPS} + 1e-6) + ',0,' + (covered ? 255 : 0) + ')';
              });
            `;
          },
          configureServer(server) {
            server.middlewares.use('/clip.mp4', (req, res) => {
              // A clip seeks only where the server answers ranges, as PortOS does.
              const [, from, to] = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '') ?? [null, 0, ''];
              const last = to ? Number(to) : clip.length - 1;
              res.writeHead(206, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${from}-${last}/${clip.length}` });
              res.end(clip.subarray(Number(from), last + 1));
            });
            server.middlewares.use('/stage', (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(`<html><head><style>body{margin:0}video,img,canvas{position:absolute;inset:0;width:100%;height:100%;object-fit:contain}
                #mark{width:8px;height:8px}</style></head><body><div id="root" style="height:${VIEW.height}px"></div><div id="mark"></div>
                <script type="module" src="/stage-brightness.jsx"></script></body></html>`);
            });
          },
        }],
      }),
    });
    const page = await fixture.browser.newPage();
    playsClip = await page.evaluate(() => document.createElement('video').canPlayType('video/mp4; codecs="avc1.640016"') !== '');
    await page.close();
  }, BROWSER_FIXTURE_STARTUP_MS);
  afterAll(async () => { await fixture?.close(); });

  const withStage = async (scenes, run) => {
    const page = await fixture.browser.newPage({ viewport: { width: VIEW.width, height: VIEW.height + 10 } });
    try {
      await page.goto(`${fixture.origin}stage?scenes=${encodeURIComponent(JSON.stringify(scenes))}`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => window.film?.clip()?.readyState >= 3 && !window.film.clip().seeking);
      return await run(page);
    } finally { await page.close(); }
  };
  const read = (page, pngs) => page.evaluate(async ({ pngs, points }) => {
    const samples = [];
    for (const png of pngs) {
      const img = new Image();
      img.src = `data:image/png;base64,${png}`;
      await img.decode();
      const canvas = new OffscreenCanvas(img.width, img.height);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const [flat, steps, mark] = points.map(([x, y]) => [...ctx.getImageData(x, y, 1, 1).data].slice(0, 3));
      samples.push({ flat, steps, frame: mark[0], covered: mark[2] > 0 });
    }
    return samples;
  }, { pngs, points: [FLAT, STEPS, MARK] });

  /** Every picture the browser showed while the film played from `fromSec` to `toSec`. */
  const playThrough = async (page, fromSec, toSec) => {
    const session = await page.context().newCDPSession(page);
    const pngs = [];
    session.on('Page.screencastFrame', ({ data, sessionId }) => {
      pngs.push(data);
      session.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
    });
    await session.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
    await page.evaluate((t) => window.film.preview(t, true), fromSec);
    await page.waitForFunction((t) => window.film.read().t >= t, toSec);
    await session.send('Page.stopScreencast');
    return (await read(page, pngs)).filter(({ frame }) => frame >= fromSec * FPS);
  };
  /** The settled picture of each film frame, paused. */
  const pauseOn = async (page, frames) => {
    const pngs = [];
    for (const frame of frames) {
      await page.evaluate(async (t) => {
        window.film.preview(t, false);
        const painted = () => new Promise(requestAnimationFrame);
        await painted(); await painted();
        while (window.film.clip().seeking) await painted();
        for (let i = 0; i < 4; i++) await painted();
      }, (frame + 0.5) / FPS);
      pngs.push((await page.screenshot()).toString('base64'));
    }
    return read(page, pngs);
  };

  const expectSteady = (samples) => {
    // A closed shutter is black.
    const open = samples.filter(({ flat }) => flat[0] > 0);
    expect(open.some(({ covered }) => covered) && open.some(({ covered }) => !covered), 'frames with and without the effect').toBe(true);
    expect(spread(open), JSON.stringify(open)).toBeLessThanOrEqual(2);
  };

  it.for(Object.entries({
    wipe: { wipeOut: { style: 'iris', lengthSec: 0.5 } },
    glitch: { glitches: [glitch] },
    dissolve: { cutEffect: { style: 'dissolve', enabled: true, overlapSec: 0.5 } },
    'beat toggle': { cutEffect: { style: 'beat-toggle', enabled: true, overlapSec: 0.5 } },
  }))('keeps a flat area as bright during a %s as before and after it, while the film plays', async ([, effect], { skip }) => {
    skip(!playsClip, 'this Chrome has no H.264');
    await withStage(cut(effect), async (page) => { expectSteady(await playThrough(page, 0.25, 1.75)); });
  }, 30000);

  it('keeps it as bright when paused on a frame of the effect, and shows that frame', async ({ skip }) => {
    skip(!playsClip, 'this Chrome has no H.264');
    const frames = [20, 23, 24, 26, 34, 35, 36, 11, 12, 15, 13];
    const plain = await withStage(cut(), (page) => pauseOn(page, frames));
    expect(plain.some(({ covered }) => covered), 'a film without effects plays in its video elements').toBe(false);
    const stepped = await withStage(cut({ wipeOut: { style: 'iris', lengthSec: 0.5 }, glitches: [glitch] }), (page) => pauseOn(page, frames));
    expectSteady(stepped);
    // The wipe still shows the previous shot at the right edge in its first half.
    const ownFrame = (_, i) => frames[i] < 24 || frames[i] > 32;
    const steps = (samples) => samples.filter(ownFrame).map(({ steps: [gray] }) => gray);
    for (const [i, gray] of steps(stepped).entries()) expect(Math.abs(gray - steps(plain)[i]), `${steps(stepped)} / ${steps(plain)}`).toBeLessThanOrEqual(2);
  }, 30000);
});
