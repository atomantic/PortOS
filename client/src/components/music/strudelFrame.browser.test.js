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
});
