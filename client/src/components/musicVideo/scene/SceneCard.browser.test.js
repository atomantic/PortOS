// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'vite';
import react from '../../../../vite.react.js';
import { chromium } from 'playwright-core';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../../test/browserFixture.js';
import { resolveTestChrome } from '../../../../../scripts/lib/testChrome.js';

const chrome = resolveTestChrome();
const root = join(import.meta.dirname, '../../../..');
const clipFixture = readFileSync(new URL('../short-clip.fixture.mp4', import.meta.url));

function songFixture() {
  // Two seconds of mono PCM. Use a real media clock without shipping another binary fixture.
  const bytes = Buffer.alloc(44 + 32_000);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24);
  bytes.writeUInt32LE(16000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  return bytes;
}

function fulfillMedia(route, bytes, contentType) {
  const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range || '');
  if (!range) return route.fulfill({ contentType, body: bytes, headers: { 'Accept-Ranges': 'bytes' } });
  const start = Number(range[1]);
  const end = range[2] ? Number(range[2]) : bytes.length - 1;
  return route.fulfill({
    status: 206, contentType, body: bytes.subarray(start, end + 1),
    headers: { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${bytes.length}` },
  });
}

function isolateFixturePage(page, origin) {
  const fixtureOrigin = new URL(origin).origin;
  return page.route('**/*', route => {
    const url = new URL(route.request().url());
    return url.origin === fixtureOrigin && !/^\/(api|data|socket\.io)(\/|$)/.test(url.pathname)
      ? route.continue() : route.abort();
  });
}

describe.skipIf(!chrome)('shot editor render selector layout', () => {
  let fixture;

  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'shot-editor-render-selector', createServer, chromium,
      launchOptions: { executablePath: chrome, args: ['--mute-audio'] },
      // Compile the SceneCard module graph before the interaction deadlines start.
      warmup: async (page, origin) => {
        await isolateFixturePage(page, origin);
        await page.goto(`${origin}shot-editor-test?width=1100&drawer=1`, { waitUntil: 'domcontentloaded' });
        await page.getByRole('checkbox', { name: 'Done', exact: true }).waitFor();
      },
      viteConfig: temp => ({
        configFile: false, root, cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: { entries: ['src/components/musicVideo/scene/SceneCard.jsx'], include: ['react', 'react-dom', 'react-dom/client'] },
        plugins: [react(), {
          name: 'shot-editor-layout-fixture',
          resolveId(id) { if (id === '/shot-editor-fixture.jsx') return '\0shot-editor-fixture.jsx'; },
          load(id) {
            if (id !== '\0shot-editor-fixture.jsx') return;
            return `
              import React from 'react';
              import { createRoot } from 'react-dom/client';
              import { flushSync } from 'react-dom';
              import SceneCard from '/src/components/musicVideo/scene/SceneCard.jsx';
              import Drawer from '/src/components/Drawer.jsx';
              import '/src/index.css';
              const h = React.createElement;
              const params = new URLSearchParams(location.search);
              const longPrompt = Array.from({ length: 26 }, (_, i) => 'Frame direction line ' + (i + 1)).join('\\n');
              const models = [{ id: 'synthetic-long-model', name: 'An exceptionally long local video rendering model name for layout validation',
                runtime: 'ltx25', supportedModes: ['image'] }];
              function Fixture({ width }) {
                const [scene, setScene] = React.useState({ sceneId: 'layout', order: 0, startSec: 0, endSec: 4, referenceImageId: 'synthetic.png',
                  visualIntent: 'Synthetic direction', framePrompt: longPrompt, endFramePrompt: longPrompt,
                  ...(params.has('compare') ? { startSec: 0.25, endSec: 1.75, loop: false, videoHistoryId: 'picked', takes: [
                    { kind: 'video', takeId: 'first', assetId: 'picked', originalName: 'First render', createdAt: '2026-01-01' },
                    { kind: 'video', takeId: 'missing', assetId: 'missing', originalName: 'Missing render', createdAt: '2026-01-02', dependencyState: { status: 'stale' } },
                    { kind: 'video', takeId: 'latest', assetId: 'latest', originalName: 'Latest render', createdAt: '2026-01-03',
                      extend: { parentTakeId: 'first', offsetFrames: 12 } },
                  ] } : params.has('refine') ? { videoHistoryId: 'picked', takes: [
                    { kind: 'video', assetId: 'picked', takeId: 'selected-take' },
                    { kind: 'video', assetId: 'alternate', takeId: 'alternate-take' },
                  ] } : { takes: [] }) });
                const card = h('main', { style: { width: width + 'px', maxWidth: '100%', padding: params.has('drawer') ? '0' : '8px', boxSizing: 'border-box' } },
                  h(SceneCard, { scene, project: params.has('refine') || params.has('compare') ? { id: 'test-project', scenes: [scene] } : undefined, position: { index: 0 }, media: { videoModels: models },
                    ...(params.has('compare') ? { composition: { songAudioUrl: '/data/music/fixture.wav', aspect: '1:1' } } : {}),
                    actions: {
                      onSelectTake: (target, take) => (window.takeSelections ||= []).push([target.videoHistoryId, take.takeId]),
                    onGenerateVideo: () => (window.videoRequests ||= []).push('video'),
                    onGenerateFrame: (_scene, payload) => (window.frameRenderRequests ||= []).push(payload),
                    onGenerateEndFrame: params.has('frames') ? () => {} : undefined,
                    onSetDone: (_id, checked) => setScene(current => ({ ...current, shotSheet: { ...current.shotSheet, checked } })),
                    onEditLocal: (_id, patch) => setScene(current => ({ ...current, ...patch })), onSave: () => {} } }));
                return params.has('drawer') ? h(Drawer, { open: true, showHeader: false, title: 'Shot editor', onClose: () => {} }, card) : card;
              }
              // showShotCard() swaps in a newly mounted card at another container width
              // without reloading the page, so the module graph is fetched only once.
              function Mount() {
                const [mount, setMount] = React.useState({ key: 0, width: Number(params.get('width')) });
                window.showShotCard = width => {
                  // The card remembers the last render choice; every row starts without one.
                  localStorage.clear();
                  sessionStorage.clear();
                  flushSync(() => setMount(({ key }) => ({ key: key + 1, width })));
                };
                return h(Fixture, { key: mount.key, width: mount.width });
              }
              createRoot(document.getElementById('root')).render(h(Mount));
            `;
          },
          configureServer(vite) {
            vite.middlewares.use('/shot-editor-test', async (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(await vite.transformIndexHtml('/shot-editor-test', '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/shot-editor-fixture.jsx"></script></body></html>'));
            });
          },
        }],
        server: { host: '127.0.0.1', port: 0 },
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);

  afterAll(() => fixture?.close());

  it('auditions both takes on one song clock and changes selection only on Use', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 390, height: 840 } });
    page.setDefaultTimeout(4000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    try {
      await isolateFixturePage(page, fixture.origin);
      await page.route('**/api/video-gen/history/*', (route) => {
        const id = new URL(route.request().url()).pathname.split('/').at(-1);
        return id === 'missing' ? route.fulfill({ status: 404, json: {} }) : route.fulfill({ json: {
          id, filename: `${id}.mp4`, fps: 25,
          ...(id === 'latest' ? { modelId: 'local-example', ltxVideoDecoder: 'diffusion' } : {}),
        } });
      });
      await page.route(/\/data\/videos\/(picked|latest)\.mp4$/, (route) => fulfillMedia(route, clipFixture, 'video/mp4'));
      const song = songFixture();
      await page.route('**/data/music/fixture.wav', (route) => fulfillMedia(route, song, 'audio/wav'));
      // The Compare takes button gates readiness. Preview media can keep the load event pending.
      await page.goto(`${fixture.origin}shot-editor-test?width=1100&drawer=1&compare=1`, { waitUntil: 'domcontentloaded' });
      const compare = page.getByRole('button', { name: 'Compare takes', exact: true });
      await compare.click();
      const viewer = page.getByRole('dialog', { name: 'Compare takes', exact: true });
      const audio = viewer.locator('audio');
      const a = viewer.getByRole('region', { name: 'Take A' });
      const b = viewer.getByRole('region', { name: 'Take B' });
      const slider = viewer.getByRole('slider', { name: /Song time/ });
      const clock = () => audio.evaluate((el) => el.currentTime);
      const scrub = (time) => slider.evaluate((el, time) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, time);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }, time);
      await viewer.getByRole('button', { name: 'Play', exact: true }).waitFor();
      await page.waitForFunction(() => {
        const song = document.querySelector('audio[aria-label="Audition song"]');
        return song?.readyState >= 2 && !song.seeking && song.currentTime === 0.25;
      });
      expect(await slider.getAttribute('min')).toBe('0');
      expect(await slider.getAttribute('max')).toBe('2');
      expect(await clock()).toBeCloseTo(0.25);
      expect(await viewer.getByRole('button', { name: 'A/B toggle' }).getAttribute('aria-pressed')).toBe('true');
      expect(await a.isVisible()).toBe(true);
      expect(await b.count()).toBe(0);
      expect(await viewer.locator('video').count()).toBe(2);
      expect(await viewer.locator('audio, video').evaluateAll((els) => els.filter(el => !el.muted).map(el => el.tagName))).toEqual(['AUDIO']);

      await page.keyboard.press('b');
      await b.getByText('Decoder · diffusion').waitFor();
      await b.getByText('local-example').waitFor();
      await b.getByText(/Low resolution/).waitFor();
      await b.getByText(/Aspect mismatch/).waitFor();
      await b.getByText(/Take needs more footage/).waitFor();
      await b.getByRole('button', { name: 'Use this take' }).focus();
      await page.keyboard.press('1');
      expect(await a.isVisible()).toBe(true);
      await page.keyboard.press('2');
      expect(await b.isVisible()).toBe(true);
      expect(await clock()).toBeCloseTo(0.25);
      const frame = b.locator('video');
      const waitFrame = (sec) => expect.poll(
        () => frame.evaluate((el, target) => !el.seeking && el.readyState >= 2 && Math.abs(el.currentTime - target) < 0.002, sec),
        { timeout: 4000 },
      ).toBe(true);
      await waitFrame(0.50);
      await page.keyboard.press('ArrowRight');
      expect(await clock()).toBeCloseTo(0.25 + 1 / 24, 4);
      await waitFrame(0.54);
      await page.keyboard.press('ArrowLeft');
      await waitFrame(0.50);
      await page.keyboard.press('Space');
      await viewer.getByRole('button', { name: 'Pause', exact: true }).waitFor();
      await page.waitForFunction(() => {
        const dialog = document.querySelector('audio[aria-label="Audition song"]').closest('[role="dialog"]');
        const songTime = dialog.querySelector('audio').currentTime;
        const [first, second] = dialog.querySelectorAll('video');
        return songTime > 0.32 && songTime < 0.65
          && Math.abs(first.currentTime - (songTime - 0.25)) < 0.06
          && Math.abs(second.currentTime - (songTime + 0.25)) < 0.06;
      });
      await page.keyboard.press('Space');
      await viewer.getByRole('button', { name: 'Play', exact: true }).waitFor();
      await slider.focus();
      await page.keyboard.press('End');
      await b.getByText('After cut').waitFor();
      await scrub('0.9');
      await b.getByText(/Coverage gap/).waitFor();
      expect(await viewer.locator('img, video[poster]').count()).toBe(0);
      await scrub('1.95');
      await viewer.getByRole('button', { name: 'Play', exact: true }).click();
      await page.waitForFunction(() => {
        const song = document.querySelector('audio[aria-label="Audition song"]');
        return !song.paused && song.currentTime < 0.25;
      });
      await viewer.getByRole('button', { name: 'Pause', exact: true }).click();

      await viewer.getByRole('combobox', { name: 'Take B' }).selectOption('missing');
      await b.getByText(/Take media is missing/).waitFor();
      await b.getByText(/Stale take/).waitFor();
      await viewer.getByRole('combobox', { name: 'Take B' }).selectOption('latest');
      await viewer.getByRole('button', { name: 'Go to cut', exact: true }).click();
      await viewer.getByRole('button', { name: 'Side by side', exact: true }).click();
      expect(await a.isVisible()).toBe(true);
      expect(await b.isVisible()).toBe(true);
      await page.keyboard.press('Escape');
      await viewer.waitFor({ state: 'hidden' });
      expect(await page.evaluate(() => window.takeSelections || [])).toEqual([]);
      expect(await page.evaluate(() => window.videoRequests || [])).toEqual([]);
      await page.reload({ waitUntil: 'domcontentloaded' });

      await page.setViewportSize({ width: 1100, height: 900 });
      await compare.click();
      expect(await viewer.getByRole('button', { name: 'Side by side' }).getAttribute('aria-pressed')).toBe('true');
      const [aBox, bBox] = await viewer.getByRole('region', { name: /^Take / }).evaluateAll(
        (panes) => panes.map((el) => el.getBoundingClientRect().toJSON()),
      );
      expect(aBox.right).toBeLessThan(bBox.x);
      expect(aBox.y).toBeCloseTo(bBox.y);
      expect(await a.getByText(/Decoder/).count()).toBe(0);
      await b.getByRole('button', { name: 'Use this take' }).click();
      expect(await page.evaluate(() => window.takeSelections)).toEqual([['picked', 'latest']]);
      expect(await page.evaluate(() => window.videoRequests || [])).toEqual([]);
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  }, 20_000);

  it('refines an alternate clip on a phone without changing the selected take', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 390, height: 740 } });
    page.setDefaultTimeout(5000);
    try {
      await isolateFixturePage(page, fixture.origin);
      const requests = [];
      await page.route('**/api/music-video/test-project/scenes/layout/clips/*/refine{,/preview}', (route) => {
        const req = route.request();
        requests.push([req.method(), new URL(req.url()).pathname, req.postDataJSON()]);
        if (req.url().endsWith('/refine/preview')) {
          return route.fulfill({ json: {
            source: { id: 'alternate', filename: 'alternate.mp4', revision: 'rev1', sentRange: { startSec: 0, endSec: 4 }, requestedRange: null, audio: 'The whole source file is uploaded.' },
            backend: { id: 'gemini', label: 'Gemini Omni' }, attachments: [], outputAudio: 'The result is silent.',
            effectivePrompt: 'Change the paint. Keep the angle.', cost: { estimateUsd: 0.1, priced: true, basis: 'Fake.' }, blockers: [],
          } });
        }
        return route.fulfill({ json: req.method() === 'GET' ? {
          source: { id: 'alternate', filename: 'alternate.mp4' },
          models: [{ id: 'gemini', label: 'Gemini Omni', enabled: true, limit: 5 }],
          references: [{ id: 'bike.png', imageId: 'bike.png', label: 'Bike', role: 'prop' }],
        } : { job: { jobId: 'fake-job' } } });
      });
      // The refinement controls supply their own readiness check. Avoid waiting
      // for unrelated preview media to finish loading before exercising them.
      await page.goto(`${fixture.origin}shot-editor-test?width=390&drawer=1&refine=1`, { waitUntil: 'domcontentloaded' });
      // Selectable alternate is second in the synthetic strip; do not click Use.
      await page.getByRole('button', { name: 'More actions for clip take 2', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Refine clip', exact: true }).click();
      const form = page.getByRole('dialog', { name: 'Refine clip', exact: true });
      await form.getByRole('button', { name: 'Add reference images' }).click();
      await page.getByRole('button', { name: 'Bike', exact: true }).click();
      const prompt = 'Change the paint. Keep the angle.';
      await form.getByRole('textbox', { name: 'Edit prompt' }).fill(prompt);
      await form.getByRole('button', { name: 'Preview request' }).click();
      await form.getByRole('button', { name: 'Queue refinement' }).click();
      await form.waitFor({ state: 'hidden' });
      const body = { backend: 'gemini', intent: 'free', prompt, referenceImages: ['bike.png'] };
      expect(requests).toEqual([
        ['GET', '/api/music-video/test-project/scenes/layout/clips/alternate/refine', null],
        ['POST', '/api/music-video/test-project/scenes/layout/clips/alternate/refine/preview', body],
        ['POST', '/api/music-video/test-project/scenes/layout/clips/alternate/refine', { ...body, expectedSourceRevision: 'rev1' }],
      ]);
    } finally { await page.close(); }
  });

  it('keeps Done reachable and keyboard-operable on narrow and wide editors', async () => {
    const page = await fixture.browser.newPage();
    await isolateFixturePage(page, fixture.origin);
    try {
      for (const width of [360, 1100]) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(`${fixture.origin}shot-editor-test?width=${width}`);
        const done = page.getByRole('checkbox', { name: 'Done', exact: true });
        await done.waitFor({ state: 'visible' });
        await done.focus();
        await page.keyboard.press('Space');
        await page.waitForFunction(() => document.querySelector('input[id$="-done"]')?.checked);
        expect(await done.isChecked()).toBe(true);
        const bounds = await done.boundingBox();
        expect(bounds.x).toBeGreaterThanOrEqual(0);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
        await done.uncheck();
        expect(await done.isChecked()).toBe(false);
      }
    } finally { await page.close(); }
  });

  it('pins the shot header to the drawer top while scrolling', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1100, height: 700 } });
    try {
      await isolateFixturePage(page, fixture.origin);
      for (const width of [360, 1100]) {
      await page.setViewportSize({ width, height: 700 });
      await page.goto(`${fixture.origin}shot-editor-test?width=${width}&drawer=1`);
      const header = page.getByRole('dialog').locator('header');
      await header.waitFor();
      expect((await header.boundingBox()).y).toBeCloseTo(0, 0);
      const top = await header.evaluate(el => {
        const scroller = el.closest('[role="dialog"]').lastElementChild;
        scroller.scrollTop = 200;
        return scroller.getBoundingClientRect().top;
      });
      await page.waitForTimeout(100);
      expect((await header.boundingBox()).y).toBeCloseTo(top, 0);
      }
    } finally { await page.close(); }
  });

  // Catches measuring a hidden frame as zero, clipping long prompts, and stale heights after edits or wrapping changes.
  it('fits both frame prompts when opened, edited, and rewrapped', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1000, height: 900 } });
    page.setDefaultTimeout(5000);
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.addInitScript(() => {
      window.frameLayoutErrors = [];
      window.addEventListener('error', event => window.frameLayoutErrors.push(event.message));
    });
    await isolateFixturePage(page, fixture.origin);
    try {
      await page.goto(`${fixture.origin}shot-editor-test?width=1000&frames=1`);
      await page.getByRole('tablist', { name: 'Show' }).getByRole('tab', { name: 'Frames' }).click();
      const start = page.getByRole('textbox', { name: 'Start frame prompt' });
      const end = page.getByRole('textbox', { name: 'End frame prompt' });
      const fit = async (locator) => {
        await locator.waitFor({ state: 'visible' });
        await expect.poll(
          () => locator.evaluate(el => el.clientHeight > 0 && el.scrollHeight <= el.clientHeight + 1),
          { timeout: 5000 },
        ).toBe(true);
        return locator.evaluate(el => el.clientHeight);
      };
      const initialHeight = await fit(start);
      expect(initialHeight).toBeGreaterThan(320);
      const initialEndHeight = await fit(end);
      expect(initialEndHeight).toBeGreaterThan(320);
      await end.fill('Short end prompt');
      expect(await fit(end)).toBeLessThan(initialEndHeight);

      await start.fill('Short prompt');
      expect(await fit(start)).toBeLessThan(initialHeight);
      await start.fill(Array(35).fill('A longer frame direction').join('\n'));
      expect(await fit(start)).toBeGreaterThan(initialHeight);

      await start.fill('A wrapping frame direction '.repeat(100));
      await fit(start);
      const wideWidth = await start.evaluate(el => el.clientWidth);
      await page.setViewportSize({ width: 420, height: 900 });
      await expect.poll(
        () => start.evaluate(el => el.clientWidth),
        { timeout: 5000 },
      ).not.toBe(wideWidth);
      const middleHeight = await fit(start);
      const middleWidth = await start.evaluate(el => el.clientWidth);
      await page.locator('main').evaluate(el => { el.style.width = '100px'; });
      await expect.poll(
        () => start.evaluate((el, oldHeight) => el.clientHeight > oldHeight && el.scrollHeight <= el.clientHeight + 1, middleHeight),
        { timeout: 5000 },
      ).toBe(true);
      expect(await start.evaluate(el => el.clientWidth)).toBeLessThan(middleWidth);
      // Exercise the same labeled tabs after the strip starts scrolling.
      const show = page.getByRole('tablist', { name: 'Show', exact: true });
      expect(await show.evaluate(el => el.scrollWidth)).toBeGreaterThan(await show.evaluate(el => el.clientWidth));
      await show.getByRole('tab', { name: 'Clip', exact: true }).click();
      await start.waitFor({ state: 'hidden' });
      await show.getByRole('tab', { name: 'Frames', exact: true }).click();
      await fit(start);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      expect(await page.evaluate(() => window.frameLayoutErrors)).toEqual([]);

      await page.goto(`${fixture.origin}shot-editor-test?width=1000`);
      await page.getByRole('tablist', { name: 'Show' }).getByRole('tab', { name: 'Still' }).click();
      expect(await fit(page.getByRole('textbox', { name: 'Frame prompt' }))).toBeGreaterThan(320);
      const still = page.getByRole('region', { name: 'Still' });
      const frameService = still.getByLabel('Render on');
      await frameService.selectOption('codex');
      const frameModel = still.getByRole('textbox', { name: 'Model', exact: true });
      await frameModel.fill('example-model');
      expect(await frameModel.inputValue()).toBe('example-model');
      await frameService.selectOption('grok');
      await frameModel.waitFor({ state: 'hidden' });
      await still.getByRole('button', { name: 'Image model for this frame take', exact: true }).click();
      const override = still.getByRole('group', { name: 'One-take image model' });
      await override.getByLabel('Render on', { exact: true }).selectOption('codex');
      await override.getByRole('textbox', { name: 'Model', exact: true }).fill('one-take-model');
      const newTake = still.getByRole('button', { name: 'New frame take', exact: true });
      await newTake.click();
      await override.waitFor({ state: 'hidden' });
      expect(await frameService.inputValue()).toBe('grok');
      await newTake.click();
      expect(await page.evaluate(() => window.frameRenderRequests)).toEqual([
        { referenceImageId: null, imageTarget: { mode: 'codex', cloudModel: 'one-take-model' } },
        { referenceImageId: null, imageTarget: { mode: 'grok' } },
      ]);
      await page.getByRole('tablist', { name: 'Show' }).getByRole('tab', { name: 'Clip' }).click();
      expect(await page.getByRole('region', { name: 'Render' }).getByLabel('Render on').inputValue()).toBe('');
      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 30000);

  // Uniquely catches a frame form that pushes the shot editor sideways on a phone.
  it('keeps both frames and their actions inside a phone', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 390, height: 840 }, hasTouch: true });
    try {
      await isolateFixturePage(page, fixture.origin);
      await page.goto(`${fixture.origin}shot-editor-test?width=390&drawer=1&frames=1`);
      await page.getByRole('tablist', { name: 'Show' }).getByRole('tab', { name: 'Frames' }).click();
      const still = page.getByRole('region', { name: 'Still' });
      await still.getByRole('button', { name: 'Image model for this start frame take', exact: true }).click();
      await still.getByRole('button', { name: 'Refine', exact: true }).first().click();
      await still.getByLabel('Render on').first().selectOption('codex');
      await still.getByRole('textbox', { name: 'What to change' }).waitFor();
      const outside = await still.evaluate(region => [...region.querySelectorAll('button, select, input, textarea')]
        .filter(control => { const rect = control.getBoundingClientRect(); return rect.width > 0 && (rect.left < 0 || rect.right > innerWidth); })
        .map(control => control.textContent || control.id));
      expect(outside).toEqual([]);
      expect(await still.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
      expect(await page.getByRole('dialog').evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    } finally { await page.close(); }
  });

  describe('renderer controls', () => {
    // One loaded page serves every size; each row mounts its own card. A failed
    // row discards the page, so the next one starts from a clean load.
    let shared;
    const sharedPage = async () => {
      if (shared && !shared.isClosed()) return shared;
      const page = await fixture.browser.newPage();
      try {
        await isolateFixturePage(page, fixture.origin);
        await page.goto(`${fixture.origin}shot-editor-test?width=320`);
        // React renders after `load`; the hook exists once the first card mounts.
        await page.waitForFunction(() => window.showShotCard);
      } catch (error) {
        await page.close();
        throw error;
      }
      // Cached only once loaded, so a failed load is retried by the next row.
      shared = page;
      return shared;
    };
    afterAll(() => shared?.close());

    it.each([
      [320, 320], [390, 390], [768, 768], [820, 820], [900, 900], [1024, 1024], [1280, 1280], [1440, 1440],
      [1440, 240], [1440, 320], [1440, 480], [1440, 820],
    ])('keeps renderer controls inside the shot column at viewport %i and container %i', async (viewportWidth, containerWidth) => {
      const page = await sharedPage();
      onTestFailed(() => page.close());
      await page.setViewportSize({ width: viewportWidth, height: 1000 });
      await page.evaluate(width => { window.scrollTo(0, 0); window.showShotCard(width); }, containerWidth);
      const renderer = page.getByRole('region', { name: 'Render' }).getByLabel('Render on');
      await page.locator('#mv-scene-layout-frame-render').waitFor({ state: 'hidden' });
      await renderer.waitFor();
      // The settings groups load as their own chunk beside the card.
      await page.locator('[data-testid="shot-group-direction"]').waitFor();
      for (const value of ['', 'grok', 'local']) {
        await renderer.selectOption(value);
        if (value === 'local') {
          const model = page.getByLabel('Model', { exact: true });
          await model.selectOption('synthetic-long-model');
          expect(await model.locator('option:checked').textContent()).toContain('exceptionally long');
          const decoder = page.getByLabel('Video decoder', { exact: true });
          expect(await decoder.inputValue()).toBe('conv');
          await decoder.selectOption('diffusion');
          expect(await decoder.inputValue()).toBe('diffusion');
        }
        const geometry = await renderer.evaluate(select => {
          const section = select.closest('section[aria-label="Render"]');
          const row = select.parentElement.parentElement;
          const direction = document.querySelector('[data-testid="shot-group-direction"]').getBoundingClientRect();
          const bounds = section.getBoundingClientRect();
          const controls = [...row.querySelectorAll('select')].map(control => {
            const rect = control.getBoundingClientRect();
            return { id: control.id, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width };
          });
          return { left: bounds.left, right: bounds.right, direction: { left: direction.left, right: direction.right, top: direction.top, bottom: direction.bottom }, controls };
        });
        for (const control of geometry.controls) {
          expect(control.left, control.id).toBeGreaterThanOrEqual(geometry.left - 1);
          expect(control.right, control.id).toBeLessThanOrEqual(geometry.right + 1);
          expect(control.width, control.id).toBeGreaterThan(20);
          const overlapsDirection = control.left < geometry.direction.right && control.right > geometry.direction.left
            && control.top < geometry.direction.bottom && control.bottom > geometry.direction.top;
          expect(overlapsDirection, control.id).toBe(false);
        }
      }
    }, 60000);
  });
});
