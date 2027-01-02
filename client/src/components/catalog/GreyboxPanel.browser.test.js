// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createServer } from 'vite';
import react from '../../../vite.react.js';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../test/browserFixture.js';
import { resolveTestChrome } from '../../../../scripts/lib/testChrome.js';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');
const chrome = resolveTestChrome();
const isolate = origin => route => {
  const url = new URL(route.request().url());
  return url.origin === new URL(origin).origin && !url.pathname.startsWith('/api/') ? route.continue() : route.abort();
};

describe.skipIf(!chrome)('manual greybox in Chromium', () => {
  let fixture;
  beforeAll(async () => {
    fixture = await startBrowserFixture({ name: 'greybox-edit', createServer, chromium,
      launchOptions: { executablePath: chrome, args: ['--enable-unsafe-swiftshader'] },
      viteConfig: temp => ({
        configFile: false, cacheDir: join(temp, 'vite-cache'),
        root: join(import.meta.dirname, '../../..'),
        resolve: { dedupe: ['three'] },
        optimizeDeps: { entries: ['src/components/catalog/GreyboxPanel.jsx', 'src/components/catalog/GreyboxViewer.jsx'], include: ['react', 'react-dom/client', 'three'] },
        plugins: [react(), {
          name: 'greybox-fixture', enforce: 'pre',
          resolveId(id) {
            if (id === '/greybox-fixture.jsx') return '\0greybox-fixture.jsx';
            if (id.endsWith('/apiCatalog')) return '\0api-stub';
            if (id.endsWith('/MusicVideoLlmPicker')) return '\0picker-stub';
          },
          load(id) {
            if (id === '\0picker-stub') return 'export default () => null;';
            if (id === '\0api-stub') return `
              export const saveCatalogGreybox = async (id, greybox) => { await window.saveHold; return {id, payload: {greybox}}; };
              export const detachCatalogIngredientMedia = async () => ({});
              export const uploadCatalogIngredientMediaFile = async () => ({});
              export const captureCatalogGreyboxShot = async (...args) => { window.capturedShot = args.slice(0, 3); return {}; };
              export const renderCatalogGreyboxShot = async () => { throw Error('Unexpected headless render'); };
              export const draftCatalogGreybox = async () => { throw Error('Unexpected provider call'); };
              export const previewCatalogGreyboxPrompt = async () => ({});
            `;
            if (id !== '\0greybox-fixture.jsx') return;
            return `
              import React, {useState} from 'react';
              import {createRoot} from 'react-dom/client';
              import {MemoryRouter} from '/src/lib/router/index.js';
              import {PerspectiveCamera, Vector3} from 'three';
              import GreyboxPanel from '/src/components/catalog/GreyboxPanel.jsx';
              import {blankGreybox, fovFromFocalLength} from '/src/lib/greybox.js';
              import '/src/index.css';
              const scene = blankGreybox();
              scene.anchors = [{id:'figure', label:'Example figure', kind:'figure', position:[0,0,0], facingDegrees:0, heightMeters:1.7}];
              scene.shots[0].figures = [{anchorId:'figure'}];
              const query = new URLSearchParams(location.search);
              const dense = query.has('dense');
              const delayedMedia = query.has('delayed-media');
              const media = dense ? Array.from({length: 36}, (_, index) => ({
                mediaKey: 'reference-' + index + '.png', kind:'reference',
                caption: index === 35 ? 'A very long reference caption ' + 'x'.repeat(100) : 'Reference ' + index,
              })) : [];
              if (dense) {
                scene.shots = Array.from({length: 24}, (_, index) => ({
                  ...scene.shots[0], id: 'shot-' + index, label: index === 23 ? 'Selected camera with a very long unbroken label ' + 'x'.repeat(100) : 'Camera ' + index,
                  ...(index === 23 ? {plate:'reference-35.png'} : {}),
                }));
              }
              function Fixture() {
                const [record, setRecord] = useState({id:'example', payload:{greybox:scene}});
                const [availableMedia, setAvailableMedia] = useState(delayedMedia ? media.slice(0, 35) : media);
                window.arriveMedia = () => setAvailableMedia(media);
                window.refreshMedia = () => setAvailableMedia(previous => previous.map((item, index) => index === 0 ? { ...item, caption:'Reference 0 refreshed' } : { ...item }));
                return React.createElement(MemoryRouter, {initialEntries:[dense ? '/?shot=shot-23' : '/?shot=wide']}, React.createElement(GreyboxPanel, {record, media:availableMedia, onSaved:next => {window.saveCount=(window.saveCount||0)+1;window.savedScene=next.payload.greybox;setRecord(next);}}));
              }
              window.figurePoint = () => {
                const rect = document.querySelector('canvas').getBoundingClientRect();
                const camera = new PerspectiveCamera(fovFromFocalLength(28), rect.width/rect.height, .1, 2000);
                camera.position.set(0,6,16); camera.lookAt(0,1,0); camera.updateMatrixWorld();
                const p = new Vector3(0,.85,0).project(camera);
                return {x:rect.x+(p.x+1)*rect.width/2,y:rect.y+(1-p.y)*rect.height/2};
              };
              if (dense) {
                const resizeRoot = () => Object.assign(document.getElementById('root').style, {marginLeft:innerWidth >= 1024 ? '248px' : '0',width:innerWidth >= 1024 ? 'calc(100% - 248px)' : '100%',minWidth:'0'});
                resizeRoot();
                addEventListener('resize', resizeRoot);
              }
              createRoot(document.getElementById('root')).render(React.createElement(Fixture));
            `;
          },
          configureServer(vite) {
            vite.middlewares.use('/greybox-test', async (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(await vite.transformIndexHtml('/greybox-test', '<div id="root" style="padding:8px"></div><script type="module" src="/greybox-fixture.jsx"></script>'));
            });
          },
        }], server: { host: '127.0.0.1', port: 0 },
      }),
      warmup: async (page, origin) => {
        await page.route('**/*', isolate(origin));
        const runtimeError = new Promise((_, reject) => page.once('pageerror', reject));
        await Promise.race([runtimeError, (async () => {
          await page.goto(`${origin}greybox-test`);
          await page.getByTestId('greybox-viewer').locator('.port-media-overlay-strong').waitFor();
        })()]);
      },
    });
  }, BROWSER_FIXTURE_STARTUP_MS);
  afterAll(() => fixture?.close());

  it('walks the camera independently of the lens and saves a clean frame with the changed view', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1000, height: 900 } });
    try {
      await page.route('**/*', isolate(fixture.origin));
      await page.goto(`${fixture.origin}greybox-test`);
      const viewer = page.getByTestId('greybox-viewer');
      await viewer.locator('.port-media-overlay-strong').waitFor();
      await page.getByRole('button', { name: 'Scout camera', exact: true }).click();
      const scout = viewer.getByRole('button', { name: 'Scout camera view' });
      await scout.press('w');
      await scout.press('e');
      const rect = await scout.boundingBox();
      await page.mouse.move(rect.x + 70, rect.y + 55);
      await page.mouse.down();
      await page.mouse.move(rect.x + 130, rect.y + 55);
      await page.mouse.up();
      await page.getByRole('slider', { name: /Lens/ }).fill('50');
      await page.getByLabel('New shot name').fill('Scout angle');
      await page.getByRole('button', { name: 'Save view' }).click();
      await page.waitForFunction(() => window.savedScene?.shots.some((shot) => shot.label === 'Scout angle'));
      const shot = await page.evaluate(() => window.savedScene.shots.find((shot) => shot.label === 'Scout angle'));
      expect(shot.position).toEqual([0, 6.35, 15.65]);
      expect(shot.target[0]).toBeGreaterThan(1);
      expect(shot.focalLengthMm).toBe(50);
      await page.getByRole('button', { name: 'Capture reference image', exact: true }).click();
      await page.waitForFunction(() => Boolean(window.capturedShot));
      const [id, shotId, image] = await page.evaluate(() => window.capturedShot);
      expect([id, shotId]).toEqual(['example', shot.id]);
      const png = Buffer.from(image, 'base64');
      expect(png.readUInt32BE(16)).toBe(1280);
      expect(png.readUInt32BE(20)).toBe(720);
      await scout.press('Escape');
      expect(await page.getByRole('button', { name: 'Scout camera', exact: true }).getAttribute('aria-pressed')).toBe('false');
    } finally { await page.close(); }
  }, 30000);

  it.each([320, 768, 1100, 1440])('keeps many photo plates and cameras inside a %spx viewport', async width => {
    const page = await fixture.browser.newPage({ viewport: { width, height: 900 } });
    try {
      // Every thumbnail fails over to its original. Record the plate list's height while each is broken.
      await page.addInitScript(() => {
        window.brokenPlateHeights = [];
        addEventListener('error', event => {
          const list = event.target.closest?.('ul');
          if (list) window.brokenPlateHeights.push(list.scrollHeight);
        }, true);
      });
      await page.route('**/*', route => {
        if (/\/data\/image-thumbnails\//.test(route.request().url())) return route.fulfill({ status: 404 });
        if (/\/data\/images\//.test(route.request().url())) return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#123456"/></svg>' });
        return isolate(fixture.origin)(route);
      });
      await page.goto(`${fixture.origin}greybox-test?dense`);
      await page.getByTestId('greybox-viewer').locator('.port-media-overlay-strong').waitFor();
      const plates = page.getByRole('list', { name: 'Photo plate choices' });
      expect(await plates.getByRole('button').count()).toBe(37);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      const geometry = await plates.evaluate(list => ({ width: list.clientWidth, scrollWidth: list.scrollWidth, rows: new Set([...list.children].map(item => item.offsetTop)).size }));
      expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.width + 1);
      expect(geometry.rows).toBeGreaterThan(1);
      const plateSelected = plates.getByRole('button', { pressed: true });
      expect(await plateSelected.count()).toBe(1);
      // The reveal is a passive effect, so it can trail the first paint on a loaded runner.
      await expect.poll(() => plateSelected.evaluate(button => {
        const list = button.closest('ul');
        const a = button.getBoundingClientRect(), b = list.getBoundingClientRect();
        return a.top >= b.top - 1 && a.bottom <= b.bottom + 1;
      })).toBe(true);
      // A broken image that changed the list's height could push the revealed plate out for good.
      await plates.scrollIntoViewIfNeeded(); // thumbnails are lazy
      await expect.poll(() => page.evaluate(() => window.brokenPlateHeights.length)).toBeGreaterThan(0);
      const brokenHeights = await page.evaluate(() => window.brokenPlateHeights);
      expect(new Set(brokenHeights)).toEqual(new Set([await plates.evaluate(list => list.scrollHeight)]));
      const surface = await page.getByTestId('greybox-viewer').boundingBox();
      const sidebar = await plates.boundingBox();
      expect(surface.x).toBeGreaterThanOrEqual(width >= 1024 ? 248 : 0);
      expect(surface.x + surface.width).toBeLessThanOrEqual(width);
      expect(sidebar.x + sidebar.width).toBeLessThanOrEqual(width);
      if (width === 1440) expect(sidebar.x).toBeGreaterThanOrEqual(surface.x + surface.width);
      else expect(sidebar.y).toBeGreaterThan(surface.y + surface.height);
      const saved = page.getByRole('list', { name: 'Saved shots' });
      const selected = saved.getByRole('button', { pressed: true });
      expect(await selected.count()).toBe(1);
      await expect.poll(() => selected.evaluate(button => {
        const list = button.closest('[role=list]');
        const a = button.getBoundingClientRect(), b = list.getBoundingClientRect();
        return a.top >= b.top - 1 && a.bottom <= b.bottom + 1;
      })).toBe(true);
      const first = plates.getByRole('button', { name: 'Reference 0', exact: true });
      await first.focus();
      // Hold the save open across rendered frames: keyboard focus must outlast the busy state.
      await page.evaluate(() => { window.saveHold = new Promise(resolve => { window.releaseSave = resolve; }); });
      await first.press('Enter');
      await expect.poll(() => first.getAttribute('aria-disabled')).toBe('true');
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      expect(await first.evaluate(button => button === document.activeElement)).toBe(true);
      await page.evaluate(() => window.releaseSave());
      await page.waitForFunction(() => window.savedScene?.shots.find(shot => shot.id === 'shot-23')?.plate === 'reference-0.png');
      await expect.poll(() => first.getAttribute('aria-disabled')).toBe(null);
      expect(await first.getAttribute('aria-pressed')).toBe('true');
      expect(await first.evaluate(button => button === document.activeElement)).toBe(true);
      expect(await first.evaluate(button => getComputedStyle(button).outlineOffset)).toBe('-2px');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    } finally { await page.close(); }
  }, 30000);

  it('re-reveals the selected plate on resize and delayed arrival without resetting manual scroll', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await page.route('**/*', isolate(fixture.origin));
      await page.goto(`${fixture.origin}greybox-test?dense&delayed-media`);
      await page.getByTestId('greybox-viewer').locator('.port-media-overlay-strong').waitFor();
      const plates = page.getByRole('list', { name: 'Photo plate choices' });
      const selected = plates.getByRole('button', { pressed: true });
      expect(await selected.count()).toBe(0);
      await page.evaluate(() => window.arriveMedia());
      await selected.waitFor();
      const inScroller = () => selected.evaluate(button => {
        const box = button.closest('ul').getBoundingClientRect();
        const rect = button.getBoundingClientRect();
        return rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1;
      });
      await expect.poll(inScroller).toBe(true);
      await page.setViewportSize({ width: 320, height: 900 });
      await expect.poll(inScroller).toBe(true);
      expect(await selected.count()).toBe(1);
      expect(await page.evaluate(() => window.saveCount || 0)).toBe(0);
      // A manual scroll is not reset just because the same media is fetched again.
      await plates.evaluate(list => { list.scrollTop = 0; });
      await page.evaluate(() => window.refreshMedia());
      await plates.getByRole('button', { name: 'Reference 0 refreshed', exact: true }).waitFor();
      expect(await plates.evaluate(list => list.scrollTop)).toBe(0);
      expect(await inScroller()).toBe(false);
      expect(await selected.count()).toBe(1);
      expect(await page.evaluate(() => window.saveCount || 0)).toBe(0);
    } finally { await page.close(); }
  }, 30000);

  it.each([360, 768, 1440])('keeps the editor within %spx and drags the real anchor without orbiting', async width => {
    const page = await fixture.browser.newPage({ viewport: { width, height: 1000 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.route('**/*', isolate(fixture.origin));
      await page.goto(`${fixture.origin}greybox-test`);
      await page.getByTestId('greybox-viewer').locator('.port-media-overlay-strong').waitFor();
      const point = await page.evaluate(() => window.figurePoint());
      await page.mouse.move(point.x, point.y);
      await page.mouse.down();
      await page.mouse.move(point.x + 30, point.y + 10, { steps: 5 });
      await page.mouse.up();
      await page.getByRole('button', { name: 'Save layout edits', exact: true }).waitFor();
      await page.getByText('Anchors (1)', { exact: true }).click();
      const x = page.getByLabel('Position (m) X', { exact: true });
      const z = page.getByLabel('Position (m) Z', { exact: true });
      expect(Math.abs(Number(await x.inputValue()))).toBeGreaterThan(0);
      for (const value of [await x.inputValue(), await z.inputValue()]) expect(Number(value) * 10).toBeCloseTo(Math.round(Number(value) * 10));
      await page.getByRole('button', { name: 'Add anchor', exact: true }).click();
      const newAnchorRow = page.getByRole('button', { name: 'New anchor', exact: true }).locator('../..');
      await newAnchorRow.getByLabel('Label', { exact: true }).fill('New figure');
      const fields = await page.locator('input:visible,select:visible,button:visible').evaluateAll(elements => elements.map(element => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left, right: rect.right, width: rect.width };
      }));
      for (const rect of fields) {
        expect(rect.left).toBeGreaterThanOrEqual(0);
        expect(rect.right).toBeLessThanOrEqual(width);
        expect(rect.width).toBeGreaterThan(0);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await page.getByRole('button', { name: 'Save layout edits', exact: true }).click();
      await page.getByRole('button', { name: 'Capture reference image', exact: true }).waitFor();
      expect(await page.evaluate(() => window.savedScene.anchors.map(anchor => anchor.label))).toEqual(['Example figure', 'New figure']);
      await page.getByRole('button', { name: 'Update “Wide” to this view', exact: true }).click();
      await page.waitForFunction(() => window.saveCount === 2);
      expect(await page.evaluate(() => window.savedScene.shots[0].position)).toEqual([0,6,16]);
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  }, 30000);
});
