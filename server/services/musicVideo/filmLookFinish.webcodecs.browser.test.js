/**
 * Hardware WebCodecs coverage for the footage finishing pass. A Chrome build
 * with H.264 decode and a GPU encoder supporting quantizer mode runs both cases.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import { browserSuiteCanRun, resolveTestChrome } from '../../lib/browserSuiteGate.js';

import { CW, CH, barField, yuvFrame, barLeft, cardBox, expectSameBox, fieldLevels, TITLE_CARD } from './filmLookFinish.browser.test.fixture.js';

const chrome = resolveTestChrome();
// The pass launches its own headless browser: point that launch at the suite's Chrome.
vi.mock('../browserService.js', () => ({
  loadConfig: async () => ({ chromePath: chrome }),
  cdpRequest: async () => { throw new Error('the finishing pass owns its browser'); },
}));
vi.mock('../../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-mv-film-look-webcodecs-'),
}));

const { PATHS } = await import('../../lib/paths.js');
const { findFfmpeg, probeVideoGeometry } = await import('../../lib/ffmpeg.js');
const { _filmLookFinishTestHooks } = await import('./filmLookFinish.js');
const { encodeFilmLookWeb } = await import('./filmLookWebEncoder.js');
const { openComposition } = await import('../htmlComposition/browser.js');
const { filmLookRuntimeSource, normalizeFilmLook } = await import('../../lib/film/filmLook.js');
const { titleCardRuntime } = await import('./titleCardFonts.js');
const ffmpeg = await findFfmpeg();
const canRun = browserSuiteCanRun('film look WebCodecs', { Chrome: chrome, ffmpeg }, { onUnavailable: cleanupTempDataRoots });

const [W, H] = [320, 180];

describe.skipIf(!canRun)('film look finishing with hardware WebCodecs', () => {
  afterAll(cleanupTempDataRoots);

  // Uniquely catches a WebCodecs frame without the card (the encoder reads the GPU canvas, which a
  // layer over it is not part of), a card that weaves with the film there, one left on frames outside
  // its window, and a flattened frame encoded at other levels than the frames beside it.
  it('flattens the title card onto the WebCodecs frames it shows in, at the levels of the frames around them', async ({ skip }) => {
    const directory = 'web-encoder-card';
    const dir = join(PATHS.data, directory);
    await mkdir(join(dir, 'media'), { recursive: true });
    barField(ffmpeg, join(dir, 'media', 'source.mp4'), 1);
    const look = normalizeFilmLook({ version: 2, weave: 1 });
    const files = _filmLookFinishTestHooks.filmLookFinishPage({ width: CW, height: CH, fps: 24, durationSec: 1, look });
    await Promise.all(Object.entries(files).map(([name, body]) => writeFile(join(dir, name), body)));
    // In its window for song frames 6 to 17 only.
    const page = await openComposition(directory, { streamMedia: true, ownedBrowser: true,
      initScripts: [filmLookRuntimeSource(look), titleCardRuntime({ ...TITLE_CARD, startSec: 0.25, endSec: 0.75 })] });
    try {
      const capabilities = await page.evaluate(`(async () => {
        const gpu = globalThis.__portosFilmLookFinish.gpuInfo().available;
        if (!gpu || typeof VideoEncoder !== 'function' || !document.createElement('video').canPlayType('video/mp4; codecs="avc1.640028"')) return false;
        const result = await VideoEncoder.isConfigSupported({ codec: 'avc1.640028', width: ${CW}, height: ${CH}, framerate: 24,
          bitrateMode: 'quantizer', hardwareAcceleration: 'prefer-hardware', avc: { format: 'annexb' }, latencyMode: 'realtime' });
        return result.supported && result.config.bitrateMode === 'quantizer';
      })()`);
      if (!capabilities) { console.log('⏭️ WebCodecs title card: browser lacks GPU, H.264 or quantizer support'); skip(); }
      expect((await page.evaluate('globalThis.__portosFilmLookFinish.useGpu(true)')).on).toBe(true);
      const output = join(dir, 'encoded.mp4');
      const screenshots = new Map();
      const result = await encodeFilmLookWeb(page, { width: CW, height: CH, fps: 24, durationSec: 1 }, output, {
        // What the PNG path would have captured of the same frames, the look drawn by the GPU.
        captureReference: async (target, n) => {
          if (n !== 2 && n !== 7) return;
          const { data } = await target.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
          const sharp = (await import('sharp')).default;
          screenshots.set(n, { y: await sharp(Buffer.from(data, 'base64')).resize(CW, CH, { fit: 'fill' }).greyscale().raw().toBuffer() });
        },
      });
      expect(result.timing).toMatchObject({ frames: 24, gpuFrames: 24 });
      expect(cardBox(screenshots.get(2)).count).toBe(0);
      expect(cardBox(screenshots.get(7)).count).toBeGreaterThan(300);
      // Frames 7 and 10 sit as far apart in the weave as 2 and 10 do; 2 and 20 are outside the card's window.
      const [before, early, late, after] = [2, 7, 10, 20].map((n) => yuvFrame(ffmpeg, output, n));
      expect(cardBox(before).count).toBe(0);
      expect(cardBox(after).count).toBe(0);
      expect(cardBox(early).count).toBeGreaterThan(300);
      expectSameBox(cardBox(late), cardBox(early));
      expect(Math.abs(barLeft(early) - barLeft(late))).toBeGreaterThanOrEqual(3);
      // A flattened frame and a frame read straight from the GPU canvas carry the same picture.
      const [direct, flattened] = [fieldLevels(before), fieldLevels(early)];
      flattened.forEach((level, plane) => expect(Math.abs(level - direct[plane]), `plane ${plane}`).toBeLessThanOrEqual(2));
    } finally { await page.close(); }
  }, 120000);

  it('encodes the admitted GPU canvas with WebCodecs when the browser supports it', async ({ skip }) => {
    const directory = 'web-encoder-browser';
    const dir = join(PATHS.data, directory);
    await mkdir(join(dir, 'media'), { recursive: true });
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=${W}x${H}:r=24:d=1`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', join(dir, 'media', 'source.mp4')]);
    const look = normalizeFilmLook({ grain: 0.4 });
    const files = _filmLookFinishTestHooks.filmLookFinishPage({ width: W, height: H, fps: 24, durationSec: 1, look });
    await Promise.all(Object.entries(files).map(([name, body]) => writeFile(join(dir, name), body)));
    const page = await openComposition(directory, { streamMedia: true, ownedBrowser: true, initScripts: [filmLookRuntimeSource(look)] });
    try {
      const capabilities = await page.evaluate(`(async () => {
        const gpu = globalThis.__portosFilmLookFinish.gpuInfo().available;
        if (!gpu || typeof VideoEncoder !== 'function' || !document.createElement('video').canPlayType('video/mp4; codecs="avc1.640028"')) return false;
        const result = await VideoEncoder.isConfigSupported({ codec: 'avc1.640028', width: ${W}, height: ${H}, framerate: 24,
          bitrateMode: 'quantizer', hardwareAcceleration: 'prefer-hardware', avc: { format: 'annexb' }, latencyMode: 'realtime' });
        return result.supported && result.config.bitrateMode === 'quantizer';
      })()`);
      if (!capabilities) { console.log('⏭️ WebCodecs adapter: browser lacks GPU, H.264 or quantizer support'); skip(); }
      const switched = await page.evaluate('globalThis.__portosFilmLookFinish.useGpu(true)');
      expect(switched.on).toBe(true);
      const output = join(dir, 'encoded.mp4');
      const result = await encodeFilmLookWeb(page, { width: W, height: H, fps: 24, durationSec: 1 }, output);
      expect(result.timing).toMatchObject({ frames: 24, gpuFrames: 24, svgFrames: 0 });
      expect(await probeVideoGeometry(output)).toMatchObject({ width: W, height: H, fps: 24, numFrames: 24 });
      // A lost context must end this pass: the caller then starts over with PNG frames instead of keeping black ones.
      const loseAtFrame10 = async (target, n) => {
        if (n === 10) await target.evaluate("document.getElementById('film').getContext('webgl2').getExtension('WEBGL_lose_context').loseContext()");
      };
      await expect(encodeFilmLookWeb(page, { width: W, height: H, fps: 24, durationSec: 1 }, output, { captureReference: loseAtFrame10 }))
        .rejects.toThrow('lost its graphics context');
    } finally { await page.close(); }
  }, 120000);
});
