// @vitest-environment node
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer } from 'vite';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../../test/browserFixture.js';
import { resolveTestChrome } from '../../../../../scripts/lib/testChrome.js';

const chrome = resolveTestChrome();
const root = resolve(import.meta.dirname, '../../../..');

describe.skipIf(!chrome)('native DAW delay returns', () => {
  let fixture;
  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'daw-return-audio',
      createServer,
      chromium,
      launchOptions: { executablePath: chrome, args: ['--mute-audio'] },
      viteConfig: (temp) => ({
        root, configFile: false,
        cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: { entries: ['src/components/music/daw/dawReturnAudio.js'] },
        server: { host: '127.0.0.1', port: 0, fs: { allow: [resolve(root, '..')] } },
        plugins: [{
          name: 'daw-return-blank-page',
          configureServer(vite) {
            vite.middlewares.use('/daw-return-test', (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end('<!doctype html><title>DAW return test</title>');
            });
          },
        }],
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);
  afterAll(async () => fixture?.close());

  it('keeps the first echo and the feedback echo on the bounce sample grid', async () => {
    const page = await fixture.browser.newPage();
    try {
      await page.goto(`${fixture.origin}daw-return-test`);
      await page.addScriptTag({
        type: 'module',
        content: "import * as audio from '/src/components/music/daw/dawReturnAudio.js'; window.dawReturnAudio = audio;",
      });
      await page.waitForFunction(() => Boolean(window.dawReturnAudio));
      const result = await page.evaluate(async () => {
        const { createDawReturnEffect, measureDawDelayFeedback } = window.dawReturnAudio;
        const latency = await measureDawDelayFeedback(48000);
        const context = new OfflineAudioContext(2, 8192, 48000);
        const source = context.createBufferSource();
        source.buffer = context.createBuffer(2, 1, context.sampleRate);
        source.buffer.getChannelData(0)[0] = 0.5;
        const { input } = createDawReturnEffect(context, {
          kind: 'delay', timeSec: 0.05, feedback: 0.5, pingPong: true, toneHz: 3000,
        }, 120, context.destination, latency);
        source.connect(input);
        source.start();
        const rendered = await context.startRendering();
        const left = rendered.getChannelData(0);
        const right = rendered.getChannelData(1);
        return {
          first: left.findIndex((value) => Math.abs(value) > 0.001),
          second: right.findIndex((value) => Math.abs(value) > 0.001),
          third: left.findIndex((value, index) => index >= 4800 && Math.abs(value) > 0.001),
          gainRatio: right[4804] / left[2404],
        };
      });
      expect(result).toEqual({ first: 2400, second: 4800, third: 7200, gainRatio: expect.closeTo(0.5, 4) });
    } finally {
      await page.close();
    }
  });
});
