/**
 * The film look finishing pass with real Chrome and ffmpeg: what the pass does
 * to the pixels of a finished render. The stubbed suite (filmLookFinish.test.js)
 * covers what the pass stages and asks for; only a real browser shows what the
 * look's filter paints over the page's base.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import { browserSuiteCanRun, resolveTestChrome } from '../../lib/browserSuiteGate.js';

import { canaryServer } from '../../../scripts/lib/testCanaryServer.js';
import { escapingTitleCode } from '../../lib/film/title/titleWorker.browser.test.fixture.js';
import { barField, CH, yuvFrame, barLeft, cardBox, expectSameBox, fieldLevels, TITLE_CARD } from './filmLookFinish.browser.test.fixture.js';

const chrome = resolveTestChrome();
// The pass launches its own headless browser: point that launch at the suite's Chrome.
vi.mock('../browserService.js', () => ({
  loadConfig: async () => ({ chromePath: chrome }),
  cdpRequest: async () => { throw new Error('the finishing pass owns its browser'); },
}));
vi.mock('../../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-mv-film-look-browser-'),
}));

const { PATHS } = await import('../../lib/paths.js');
const { findFfmpeg, probeVideoGeometry } = await import('../../lib/ffmpeg.js');
const { applyFilmLookFinish } = await import('./filmLookFinish.js');
const { titleCodeProblem } = await import('../../lib/film/title/titleDesign.js');
const { filmLookPreset } = await import('../../lib/film/filmLook.js');
const ffmpeg = await findFfmpeg();
const canRun = browserSuiteCanRun('film look finishing pass', { Chrome: chrome, ffmpeg }, { onUnavailable: cleanupTempDataRoots });

const [W, H] = [320, 180];
/** The luma plane of the render's third frame. */
const lumaFrame = (path) => execFileSync(ffmpeg, ['-v', 'error', '-i', path, '-vf', 'select=eq(n\\,2)', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 16 * 1024 * 1024 });
const at = (frame, x, y) => frame[y * W + x];

describe.skipIf(!canRun)('film look finishing pass with real Chrome and ffmpeg', () => {
  afterAll(cleanupTempDataRoots);

  // Rendered boundary regression: the second shot alone changes, surrounding
  // frames retain the base look, and every window paints the steady card above it.
  it('applies a middle shot look without changing its neighbours or moving the steady card', async () => {
    await mkdir(PATHS.data, { recursive: true });
    const baseline = join(PATHS.data, 'three-shots-base.mp4');
    const overridden = join(PATHS.data, 'three-shots-override.mp4');
    barField(ffmpeg, baseline, 0.5);
    barField(ffmpeg, overridden, 0.5);
    const filmLook = { version: 2, vignette: 0.2 };
    const scenes = [{ startSec: 0, endSec: 4 / 24 }, { startSec: 4 / 24, endSec: 8 / 24,
      filmLook: { version: 2, vignette: 0.95, weave: 0.8 } }, { startSec: 8 / 24, endSec: 0.5 }];
    const titleCard = { ...TITLE_CARD, startSec: 0, endSec: 1 };
    await applyFilmLookFinish({ project: { filmLook }, path: baseline, jobId: 'three-base', titleCard, useGpu: false, workers: 1 });
    await applyFilmLookFinish({ project: { filmLook, scenes }, shotLooks: true, path: overridden, jobId: 'three-override', titleCard, useGpu: false, workers: 1 });
    expect((await probeVideoGeometry(overridden)).numFrames).toBe(12);
    for (const n of [2, 6, 10]) {
      const reference = yuvFrame(ffmpeg, baseline, n), actual = yuvFrame(ffmpeg, overridden, n);
      const difference = Math.abs(fieldLevels(reference)[0] - fieldLevels(actual)[0]);
      if (n === 6) expect(difference).toBeGreaterThan(5);
      else expect(difference).toBeLessThan(2);
      expect(cardBox(actual).count).toBeGreaterThan(100);
      expectSameBox(cardBox(actual), cardBox(reference));
    }
  }, 120000);

  it('retains the periodic CRT mask when the footage finishing pass selects its renderer', async ({ skip }) => {
    await mkdir(PATHS.data, { recursive: true });
    const path = join(PATHS.data, 'crt-flat-white.mp4');
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `color=white:s=${W}x${H}:r=12:d=0.5`,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-color_primaries', 'bt709', '-color_trc', 'bt709',
      '-colorspace', 'bt709', '-color_range', 'tv', '-y', path]);
    const look = { ...filmLookPreset('crt'), maskScale: 48 };
    try {
      expect(await applyFilmLookFinish({ look, path, jobId: 'job-crt', workers: 1 })).toBe(true);
    } catch (error) {
      if (error?.code === 'COMPOSITION_BROWSER_CODEC' && !process.env.PORTOS_REQUIRE_BROWSER_SUITES) skip();
      throw error;
    }
    const frame = lumaFrame(path);
    const pitch = 8; // 48 px scaled from 1080p to 180p.
    const samples = Array.from({ length: pitch }, (_, x) => at(frame, 144 + x, 92));
    expect(Math.max(...samples) - Math.min(...samples)).toBeGreaterThan(35);
    for (let x = 0; x < pitch; x++) expect(Math.abs(samples[x] - at(frame, 144 + pitch + x, 92))).toBeLessThan(8);
  }, 60000);

  it('darkens the corners of a finished render for a vignette and leaves its middle at the level it was encoded at', async () => {
    await mkdir(PATHS.data, { recursive: true });
    const path = join(PATHS.data, 'flat-gray.mp4');
    // A flat mid-gray render: every difference across the frame is the look's own.
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `color=c=0x808080:s=${W}x${H}:r=12:d=0.5`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv', '-y', path]);
    const before = at(lumaFrame(path), W / 2, H / 2);
    const finished = await applyFilmLookFinish({ look: { version: 2, vignette: 0.6 }, path, jobId: 'job-vignette', useGpu: false, workers: 1 })
      .catch((error) => (error?.code === 'COMPOSITION_BROWSER_CODEC' && !process.env.PORTOS_REQUIRE_BROWSER_SUITES ? error.code : Promise.reject(error)));
    if (finished === 'COMPOSITION_BROWSER_CODEC') {
      console.log('⏭️ film look finishing pass: this Chrome cannot decode H.264, so the pass cannot play a render');
      return;
    }
    expect(finished).toBe(true);
    const frame = lumaFrame(path);
    const middle = at(frame, W / 2, H / 2);
    // A look that changes no tone keeps the render's levels: the browser's BT.709 → sRGB conversion lifted middle gray by 12.
    expect(Math.abs(middle - before)).toBeLessThanOrEqual(3);
    // The fall-off is partly transparent: over the browser's white base it read lighter than the middle.
    for (const [x, y] of [[3, 3], [W - 4, 3], [3, H - 4], [W - 4, H - 4]]) expect(at(frame, x, y), `corner ${x},${y}`).toBeLessThan(middle - 25);
    expect(at(frame, 3, H / 2), 'left edge').toBeLessThan(middle - 10);
  }, 90000);
  it('keeps frame cadence, copied audio and final progress through an automatically selected finish', async () => {
    await mkdir(PATHS.data, { recursive: true });
    const path = join(PATHS.data, 'motion-audio.mp4');
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=${W}x${H}:r=24:d=10`, '-f', 'lavfi', '-i', 'sine=frequency=440:duration=10',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-y', path]);
    const audioHash = () => execFileSync(ffmpeg, ['-v', 'error', '-i', path, '-map', '0:a:0', '-c', 'copy', '-f', 'hash', '-hash', 'sha256', '-']).toString();
    const before = audioHash();
    let progress = 0;
    const finished = await applyFilmLookFinish({ look: { grain: 0.4 }, path, jobId: 'job-auto-web', workers: 1, onProgress: value => { progress = value; } })
      .catch((error) => (error?.code === 'COMPOSITION_BROWSER_CODEC' && !process.env.PORTOS_REQUIRE_BROWSER_SUITES ? error.code : Promise.reject(error)));
    if (finished === 'COMPOSITION_BROWSER_CODEC') return;
    expect(finished).toBe(true);
    expect(progress).toBe(1);
    expect(audioHash()).toBe(before);
    const geometry = await probeVideoGeometry(path);
    expect(geometry).toMatchObject({ width: W, height: H, fps: 24, numFrames: 240 });
    expect(geometry.durationSec).toBeCloseTo(10, 2);
  }, 180000);

  // Uniquely catches a steady card the pass never draws (the join left it out), one drawn under the
  // look's SVG filter (it would weave with the film), or one a page screenshot does not hold.
  it('draws a title card it is handed over the look: in every frame, and still while the film weaves under it', async () => {
    await mkdir(PATHS.data, { recursive: true });
    const path = join(PATHS.data, 'card-svg.mp4');
    barField(ffmpeg, path, 0.5);
    const finished = await applyFilmLookFinish({ look: { version: 2, weave: 1 }, path, jobId: 'job-card-svg', useGpu: false, workers: 1,
      titleCard: { ...TITLE_CARD, startSec: 0, endSec: 5 } })
      .catch((error) => (error?.code === 'COMPOSITION_BROWSER_CODEC' && !process.env.PORTOS_REQUIRE_BROWSER_SUITES ? error.code : Promise.reject(error)));
    if (finished === 'COMPOSITION_BROWSER_CODEC') {
      console.log('⏭️ film look finishing pass: this Chrome cannot decode H.264, so the pass cannot play a render');
      return;
    }
    expect(finished).toBe(true);
    // Song frames 2 and 10: the weave puts the film about three and a half pixels apart on them at this width.
    const [early, late] = [yuvFrame(ffmpeg, path, 2), yuvFrame(ffmpeg, path, 10)];
    // The look moves the film between these frames...
    expect(Math.abs(barLeft(early) - barLeft(late))).toBeGreaterThanOrEqual(3);
    // ...and the card is on both, in the same place.
    expect(cardBox(early).count).toBeGreaterThan(300);
    expectSameBox(cardBox(late), cardBox(early));
  }, 120000);

  /** Renders half a second with `code` as the shot's designed title in its middle; the cream pixels on a frame before, in and after it. */
  async function designedTitle(name, code) {
    await mkdir(PATHS.data, { recursive: true });
    const path = join(PATHS.data, `${name}.mp4`);
    barField(ffmpeg, path, 0.5);
    const textEffect = { text: 'Harbor', font: 'sans', position: 'center', entrance: 'fade', size: 70, entranceSec: 0.8, startSec: 0.125, endSec: 0.375, design: { active: 'a', versions: [{ id: 'a', code }] } };
    const finished = await applyFilmLookFinish({ project: { scenes: [{ startSec: 0, endSec: 0.5, textEffect }] }, path, jobId: `job-${name}`, useGpu: false, workers: 1 })
      .catch((error) => (error?.code === 'COMPOSITION_BROWSER_CODEC' && !process.env.PORTOS_REQUIRE_BROWSER_SUITES ? error.code : Promise.reject(error)));
    if (finished === 'COMPOSITION_BROWSER_CODEC') return null;
    expect(finished).toBe(true);
    return [1, 5, 10].map((n) => cardBox(yuvFrame(ffmpeg, path, n)).count);
  }
  const DRAW_TITLE = `ctx.fillStyle = '#fff'; ctx.textBaseline = 'bottom'; ctx.font = '700 ' + 200 * env.u + 'px ' + env.fonts.sans;
      ctx.fillText(env.title, env.safe.x, env.safe.y + env.safe.h);`;

  it('burns a shot\'s designed title into its own window of a film with no look', async () => {
    const drawn = await designedTitle('designed-title', `function render(ctx, env) { ${DRAW_TITLE} }`);
    if (!drawn) return;
    expect(drawn[0]).toBe(0);
    expect(drawn[1]).toBeGreaterThan(300);
    expect(drawn[2]).toBe(0);
  }, 120000);

  it('gives a designed title no way to send the words anywhere from the render', async () => {
    const canary = await canaryServer();
    try {
      const code = escapingTitleCode(canary.origin, { height: CH, then: DRAW_TITLE });
      // The source check lets it through, so it is the runtime that stops it.
      expect(titleCodeProblem(code)).toBeNull();
      // Drawn after every attempt, so a title on screen means they all ran.
      const drawn = await designedTitle('escaping-title', code);
      if (drawn) expect(drawn[1]).toBeGreaterThan(300);
      expect(canary.hits).toEqual([]);
    } finally {
      await canary.close();
    }
  }, 120000);
});
