/**
 * Real-Chrome proof of Film Development file isolation, through the actual
 * routes and served headers: a self-contained interactive viewer (inline data,
 * an inline module, an import map resolving to a data: module and a blob:
 * module) works offline both embedded the way the editor embeds it and opened
 * directly, while it gets an opaque origin, no PortOS API, no network, no
 * storage, no cookies and no top navigation. A hostile SVG shows as an image
 * and never runs script, embedded or opened directly. No provider or live data.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { chromium } from 'playwright-core';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { closeLoopbackServer, startLoopbackServer } from '../../lib/testHelper.js';
import { browserSuiteCanRun, resolveTestChrome } from '../../lib/browserSuiteGate.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const ROOT = () => lazyTempDataRoot('portos-film-development-browser-');
vi.mock('../../lib/paths.js', async (original) => makePathsProxy(await original(), { dataRoot: ROOT }));
vi.mock('../../lib/fileUtils.js', async (original) => makePathsProxy(await original(), { dataRoot: ROOT }));
vi.mock('../../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: vi.fn(async () => []) }));

const chrome = resolveTestChrome();
const canRun = browserSuiteCanRun('Film Development isolation', { Chrome: chrome }, { onUnavailable: cleanupTempDataRoots });

// Every probe reports `allowed` or `blocked`; the viewer still draws and computes from embedded data.
const VIEWER = `<!doctype html><html><head><meta charset="utf-8"><title>Blocking viewer</title>
<script type="importmap">{"imports":{"geometry":"data:text/javascript,export const area=(w,h)=>w*h;"}}</script>
</head><body><canvas id="stage" width="64" height="64"></canvas>
<script type="application/json" id="scene">{"seats":[[0,1],[2,3],[4,5]]}</script>
<script type="module">
import { area } from 'geometry';
const blobUrl = URL.createObjectURL(new Blob(['export const twice = (n) => n * 2;'], { type: 'text/javascript' }));
const { twice } = await import(blobUrl);
const scene = JSON.parse(document.getElementById('scene').textContent);
const ctx = document.getElementById('stage').getContext('2d');
ctx.fillStyle = '#c33'; ctx.fillRect(0, 0, 32, 32);
const probe = async (fn) => { try { await fn(); return 'allowed'; } catch { return 'blocked'; } };
const result = {
  modules: area(2, 3) + twice(5),
  seats: scene.seats.length,
  drawn: ctx.getImageData(1, 1, 1, 1).data[0],
  origin: self.origin,
  dataFetch: await probe(() => fetch('data:text/plain,inline').then((r) => r.text())),
  api: await probe(() => fetch('/api/writers-room/works')),
  network: await probe(() => fetch(location.origin + '/api/writers-room/works')),
  remote: await probe(() => fetch('https://example.com/')),
  storage: await probe(() => localStorage.setItem('k', 'v')),
  cookie: await probe(() => { if (document.cookie.includes('portos')) return; throw new Error('no cookie'); }),
};
document.body.dataset.result = JSON.stringify(result);
if (window !== window.top) setTimeout(() => { try { window.top.location.href = '/navigated'; } catch {} document.body.dataset.navAttempted = '1'; }, 0);
</script></body></html>`;
const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20" onload="document.title='pwned'">
<script>document.title = 'pwned'</script><rect width="40" height="20" fill="#36c"/></svg>`;

let server;
afterAll(async () => {
  if (server) await closeLoopbackServer(server);
  cleanupTempDataRoots();
});

async function upload(origin, workId, name, body, kind) {
  const form = new FormData();
  form.append('kind', kind);
  form.append('file', new Blob([body]), name);
  const res = await fetch(`${origin}/api/writers-room/works/${workId}/development`, { method: 'POST', body: form });
  expect(res.status).toBe(201);
  return (await res.json()).artifact;
}

describe.skipIf(!canRun)('Film Development files in a real browser', () => {
  it('runs an offline module viewer and shows SVG only as an image, isolated embedded and direct', { timeout: 60_000 }, async () => {
    const { default: writersRoomRoutes } = await import('../writersRoom.js');
    const app = express();
    app.use(express.json());
    app.use('/api/writers-room', writersRoomRoutes);
    // The editor's embedding: a sandboxed frame without allow-same-origin, SVG as <img>.
    app.get('/host', (req, res) => {
      res.type('html').send(`<!doctype html><iframe id="viewer" sandbox="allow-scripts" referrerpolicy="no-referrer" src="${req.query.viewer}"></iframe><img id="diagram" src="${req.query.svg}" alt="diagram">`);
    });
    app.get('/navigated', (_req, res) => res.type('html').send('navigated'));
    app.use(errorMiddleware);
    server = await startLoopbackServer(app);
    const origin = `http://127.0.0.1:${server.address().port}`;

    const work = await (await fetch(`${origin}/api/writers-room/works`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Example Reel', kind: 'screenplay' }),
    })).json();
    const viewer = await upload(origin, work.id, 'viewer.html', VIEWER, 'viewer');
    const diagram = await upload(origin, work.id, 'floor.svg', SVG, 'diagram');
    const viewerUrl = `/api/writers-room/works/${work.id}/development/${viewer.id}/file`;
    const svgUrl = `/api/writers-room/works/${work.id}/development/${diagram.id}/file`;

    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    try {
      const context = await browser.newContext();
      await context.addCookies([{ name: 'portos_probe', value: 'secret', url: origin }]);
      const page = await context.newPage();
      const expected = {
        modules: 16, seats: 3, drawn: 204, origin: 'null', dataFetch: 'allowed',
        api: 'blocked', network: 'blocked', remote: 'blocked', storage: 'blocked', cookie: 'blocked',
      };

      // Embedded exactly as the editor embeds it.
      await page.goto(`${origin}/host?viewer=${encodeURIComponent(viewerUrl)}&svg=${encodeURIComponent(svgUrl)}`);
      const frame = page.frames().find((f) => f.url().endsWith(viewerUrl));
      await frame.waitForFunction(() => document.body?.dataset.result, null, { timeout: 15_000 });
      expect(JSON.parse(await frame.evaluate(() => document.body.dataset.result))).toEqual(expected);
      await frame.waitForFunction(() => document.body?.dataset.navAttempted === '1', null, { timeout: 15_000 });
      await page.waitForFunction(() => {
        const img = document.getElementById('diagram');
        return img?.complete && img.naturalWidth === 40;
      });
      // biome-ignore lint/plugin/lint-no-playwright-discouraged-waits: Security-negative observation window after navAttempted so any unblocked async top navigation to /navigated would commit before asserting the host URL.
      await page.waitForTimeout(300);
      expect(page.url()).toContain('/host?');
      expect(await page.evaluate(() => localStorage.getItem('k'))).toBeNull();

      // Opened directly in a tab: the served CSP sandbox applies on its own.
      await page.goto(`${origin}${viewerUrl}`);
      await page.waitForFunction(() => document.body?.dataset.result, null, { timeout: 15_000 });
      expect(JSON.parse(await page.evaluate(() => document.body.dataset.result))).toEqual(expected);

      await page.goto(`${origin}${svgUrl}`);
      await page.waitForLoadState('load');
      await page.waitForFunction(() => document.readyState === 'complete');
      expect(await page.title()).not.toBe('pwned');
      expect(await page.evaluate(() => document.title)).not.toBe('pwned');
    } finally {
      await browser.close();
    }
  });
});
