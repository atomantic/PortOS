// @vitest-environment node
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveTestChrome } from '../../../../scripts/lib/testChrome.js';
import { filmLookExactFrameAttributes, filmLookFilterMarkup, normalizeFilmLook } from '../../lib/filmLook.js';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../test/browserFixture.js';

const chrome = resolveTestChrome();
if (!chrome && process.env.CI) {
  throw new Error('FilmLookFrame.browser.test.js requires Chrome in CI');
}

const compareRgbaScreenshots = (page, patchedPng, referencePng, width, height) => page.evaluate(
  async ({ patchedB64, referenceB64, w, h }) => {
    const decode = async (b64) => {
      const res = await fetch(`data:image/png;base64,${b64}`);
      const bitmap = await createImageBitmap(await res.blob());
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      return ctx.getImageData(0, 0, canvas.width, canvas.height);
    };
    const [a, b] = await Promise.all([decode(patchedB64), decode(referenceB64)]);
    const expectedBytes = w * h * 4;
    if (a.width !== w || a.height !== h || b.width !== w || b.height !== h || a.data.length !== expectedBytes || b.data.length !== expectedBytes) {
      return { ok: false, widthA: a.width, heightA: a.height, widthB: b.width, heightB: b.height, diffPixels: -1 };
    }
    let diffPixels = 0;
    for (let i = 0; i < expectedBytes; i += 4) {
      if (a.data[i] !== b.data[i] || a.data[i + 1] !== b.data[i + 1] || a.data[i + 2] !== b.data[i + 2] || a.data[i + 3] !== b.data[i + 3]) {
        diffPixels += 1;
      }
    }
    return { ok: true, widthA: a.width, heightA: a.height, widthB: b.width, heightB: b.height, diffPixels };
  },
  { patchedB64: patchedPng.toString('base64'), referenceB64: referencePng.toString('base64'), w: width, h: height },
);

describe.skipIf(!chrome)('FilmLookFrame exact-mode Chrome RGBA parity', () => {
  let fixture;

  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'film-look-exact-parity',
      createServer,
      chromium,
      launchOptions: { executablePath: chrome },
      viteConfig: (temp) => ({
        configFile: false,
        cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: { entries: ['src/lib/filmLook.js'] },
        server: { host: '127.0.0.1', port: 0 },
        plugins: [{
          name: 'film-look-parity-fixture',
          configureServer(vite) {
            vite.middlewares.use('/film-look-parity', (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end('<!doctype html><title>Film look parity</title><body></body>');
            });
          },
        }],
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);

  afterAll(async () => {
    await fixture?.close();
  });

  it('matches unannotated exact-mode RGBA pixels byte-for-byte when patching annotated filters across active/inactive scratches, weave and transparency', async () => {
    const w = 1280;
    const h = 720;
    const look = normalizeFilmLook({ scratches: 0.4, weave: 1 });
    const frames = [14, 0, 7, 11, 14];
    const fixtures = [
      '<div id="box" style="position:fixed;inset:0;background:linear-gradient(35deg,#261349,#e8bf43)"></div>',
      '<div id="box" style="position:fixed;inset:0"><div style="position:absolute;left:120px;top:80px;width:480px;height:360px;background:rgba(220,90,40,0.5);border-radius:40px"></div><div style="position:absolute;left:500px;top:240px;width:520px;height:340px;background:linear-gradient(90deg,rgba(40,180,220,0),rgba(40,180,220,1))"></div></div>',
    ];
    const pageDoc = (body, svg) => `<!doctype html><html><head><style>html,body{margin:0;width:100%;height:100%;background:transparent}</style></head><body>${body}${svg}</body></html>`;
    const patchedPage = await fixture.browser.newPage({ viewport: { width: w, height: h } });
    const referencePage = await fixture.browser.newPage({ viewport: { width: w, height: h } });
    try {
      for (const markup of fixtures) {
        const base = filmLookFilterMarkup(look, { frame: 0, width: w, height: h, annotate: true });
        await patchedPage.setContent(pageDoc(markup, base.svg));
        await patchedPage.evaluate((css) => {
          document.getElementById('box').style.filter = css;
          window.__mountedFilter = document.querySelector('filter');
        }, base.css);

        for (const frame of frames) {
          const attrs = filmLookExactFrameAttributes(look, { frame, width: w, height: h });
          const sameFilterNode = await patchedPage.evaluate((nextAttrs) => {
            for (const [key, values] of Object.entries(nextAttrs)) {
              const el = document.querySelector(`[data-fl="${key}"]`);
              if (!el) continue;
              for (const [attr, value] of Object.entries(values)) el.setAttribute(attr, value);
            }
            return document.querySelector('filter') === window.__mountedFilter;
          }, attrs);
          expect(sameFilterNode).toBe(true);

          const unannotated = filmLookFilterMarkup(look, { frame, width: w, height: h });
          await referencePage.setContent(pageDoc(markup, unannotated.svg));
          await referencePage.evaluate((css) => { document.getElementById('box').style.filter = css; }, unannotated.css);

          const [patchedPng, referencePng] = await Promise.all([
            patchedPage.screenshot({ omitBackground: true }),
            referencePage.screenshot({ omitBackground: true }),
          ]);
          const diff = await compareRgbaScreenshots(referencePage, patchedPng, referencePng, w, h);
          expect(diff).toEqual({ ok: true, widthA: w, heightA: h, widthB: w, heightB: h, diffPixels: 0 });
        }
      }
    } finally {
      await patchedPage.close();
      await referencePage.close();
    }
  }, 60000);
});
