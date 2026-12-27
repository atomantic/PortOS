// @vitest-environment node
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveTestChrome } from '../../../../scripts/lib/testChrome.js';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../test/browserFixture.js';
import { buildToneFrameDoc, CODE_FRAME_SOURCE } from './strudelFrame';

const chrome = resolveTestChrome();
const toneStub = '<script>'
  + 'const transport = { start() { parent.postMessage({ type: "song-start" }, "*"); }, stop() {}, cancel() {} };'
  + 'window.Tone = { getTransport: () => transport, getContext: () => ({ rawContext: { state: "running" } }) };'
  + '</script>';
const frameDoc = buildToneFrameDoc().replace(/<script src="[^"]+"[^>]*><\/script>/, toneStub);

describe.skipIf(!chrome)('Tone.js native syntax diagnostics', () => {
  let fixture;
  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'tone-syntax',
      createServer,
      chromium,
      launchOptions: { executablePath: chrome },
      viteConfig: (temp) => ({
        configFile: false,
        cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: { entries: ['src/components/music/strudelFrame.js'] },
        server: { host: '127.0.0.1', port: 0 },
        plugins: [{
          name: 'tone-syntax-fixture',
          configureServer(vite) {
            vite.middlewares.use('/tone-test', (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end('<!doctype html><title>Tone syntax test</title><body></body>');
            });
          },
        }],
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);
  afterAll(async () => { await fixture?.close(); });

  it.each([
    ['missing initializer', 'const a = 1;\nconst b = ;\nconst c = 3;', 2],
    ['missing binding', 'const = 1;\nconst c = 3;', 1],
    ['unfinished call', 'const a = 1;\nfoo(1,', 2],
    ['trailing brace', 'a();\nb();\n}', 3],
    ['unfinished block', 'if (x) {\n  a();\n', 3],
    ['invalid token', 'let x = 1;\nlet y = 2;\nlet z = #;\n', 3],
    ['await in a non-async song', 'const a = 1;\nawait foo();\n', 2],
    ['duplicate binding', 'let a = 1;\nlet a = 2;\n', 2],
    ['CRLF line endings', 'const a = 1;\r\nconst b = ;\r\n', 2],
    ['token after a stray brace', 'a();\n}\nb();\nc();', 3],
    ['unterminated template', 'let x = \x60abc\nlet y = 2;', 2],
  ])('reports the browser line for %s without running the song', async (_name, code, line) => {
    const page = await fixture.browser.newPage();
    try {
      await page.goto(fixture.origin + 'tone-test');
      const replies = await page.evaluate(({ html, song }) => new Promise((resolve) => {
        const frame = document.createElement('iframe');
        frame.setAttribute('sandbox', 'allow-scripts');
        frame.srcdoc = html;
        const replies = [];
        const receive = (event) => {
          if (event.source !== frame.contentWindow) return;
          const message = event.data;
          if (message.type === 'ready') {
            frame.contentWindow.postMessage({ type: 'play', code: song }, '*');
            return;
          }
          replies.push(message);
          if (message.state === 'stopped') {
            // Play a valid song as a protocol barrier and positive execution control.
            frame.contentWindow.postMessage({ type: 'play', code: 'Tone.getTransport().start();' }, '*');
          }
          if (message.state === 'playing') {
            window.removeEventListener('message', receive);
            resolve(replies);
          }
        };
        window.addEventListener('message', receive);
        document.body.append(frame);
      }), { html: frameDoc, song: 'Tone.getTransport().start(); ' + code });
      expect(replies).toEqual([
        { source: CODE_FRAME_SOURCE, type: 'error', message: expect.stringMatching(new RegExp(' \\(line ' + line + '\\)$')) },
        { source: CODE_FRAME_SOURCE, type: 'state', state: 'stopped' },
        { type: 'song-start' },
        { source: CODE_FRAME_SOURCE, type: 'state', state: 'playing' },
      ]);
    } finally {
      await page.close();
    }
  });

  it('records stereo WAV via on-demand AudioWorkletNode under the iframe CSP without deprecation warnings', async () => {
    const page = await fixture.browser.newPage();
    const warnings = [];
    page.on('console', (msg) => {
      if (msg.type() === 'warning' || msg.type() === 'error') warnings.push(msg.text());
    });
    const audioToneStub = '<script>'
      + 'const ctx = new AudioContext();'
      + 'let osc = null;'
      + 'const transport = {'
      + '  start() {'
      + '    if (osc) { try { osc.stop(); osc.disconnect(); } catch {} }'
      + '    osc = ctx.createOscillator();'
      + '    osc.frequency.value = 440;'
      + '    osc.connect(ctx.destination);'
      + '    osc.start();'
      + '  },'
      + '  stop() { if (osc) { try { osc.stop(); osc.disconnect(); } catch {} osc = null; } },'
      + '  cancel() {},'
      + '};'
      + 'window.Tone = { getTransport: () => transport, getContext: () => ({ rawContext: ctx }), start: () => ctx.resume() };'
      + '</script>';
    const audioFrameDoc = buildToneFrameDoc().replace(/<script src="[^"]+"[^>]*><\/script>/, audioToneStub);
    try {
      await page.goto(fixture.origin + 'tone-test');
      const resultPromise = page.evaluate(({ html }) => new Promise((resolve, reject) => {
        const frame = document.createElement('iframe');
        frame.setAttribute('sandbox', 'allow-scripts');
        frame.srcdoc = html;
        const seen = [];
        const timeout = setTimeout(() => reject(new Error('Timed out waiting for recording; seen=' + JSON.stringify(seen))), 8000);
        const receive = (event) => {
          if (event.source !== frame.contentWindow) return;
          const message = event.data;
          seen.push(message.type === 'recorded' ? { type: 'recorded', durationSec: message.durationSec } : message);
          if (message.type === 'ready') {
            frame.contentWindow.postMessage({ type: 'record', code: 'Tone.getTransport().start();', seconds: 1, recordingId: 42 }, '*');
            return;
          }
          if (message.type === 'error') {
            clearTimeout(timeout);
            window.removeEventListener('message', receive);
            reject(new Error(message.message));
            return;
          }
          if (message.type === 'recorded') {
            clearTimeout(timeout);
            window.removeEventListener('message', receive);
            const view = new DataView(message.wav);
            let peak = 0;
            for (let i = 44; i + 1 < view.byteLength; i += 2) {
              peak = Math.max(peak, Math.abs(view.getInt16(i, true)));
            }
            resolve({
              recordingId: message.recordingId,
              durationSec: message.durationSec,
              byteLength: view.byteLength,
              riff: view.getUint32(0),
              channels: view.getUint16(22, true),
              bitsPerSample: view.getUint16(34, true),
              peak,
            });
          }
        };
        window.addEventListener('message', receive);
        document.body.append(frame);
      }), { html: audioFrameDoc });
      const unlockBtn = page.frameLocator('iframe').locator('#unlock');
      await unlockBtn.waitFor({ state: 'visible', timeout: 3000 }).then(() => unlockBtn.click()).catch(() => {});
      const result = await resultPromise;
      expect(result.recordingId).toBe(42);
      expect(result.riff).toBe(0x52494646); // RIFF
      expect(result.channels).toBe(2);
      expect(result.bitsPerSample).toBe(16);
      expect(result.durationSec).toBeCloseTo(1, 1);
      expect(result.peak).toBeGreaterThan(1000);
      expect(warnings.filter((text) => /ScriptProcessorNode|Content Security Policy/i.test(text))).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
