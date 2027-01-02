// @vitest-environment node
// Browser geometry and interaction tests for DockWorkspace across themes and viewports.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encodePcmToWav } from '../../../lib/audioRecorder.js';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'vite';
import react from '../../../../vite.react.js';
import { chromium } from 'playwright-core';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../../test/browserFixture.js';
import { resolveTestChrome } from '../../../../../scripts/lib/testChrome.js';

const chrome = resolveTestChrome();
const root = join(import.meta.dirname, '../../../..');

const SYNTHETIC_WORK = {
  id: 'film-demo',
  title: 'Example Short Film',
  activeDraftVersionId: 'v1',
  updatedAt: '2026-01-01T00:00:00.000Z',
  drafts: [{ id: 'v1', label: 'Draft 1', contentHash: 'a'.repeat(64) }],
  activeDraftBody: `Title: Example Short Film

EXT. HARBOUR - DAWN

[[SHOT 01 6s | Wide on the empty pier in morning fog.]]
A lantern swings beside the dock.

NARRATOR (V.O.)
Every voyage starts before sunrise.
[[SOUND Distant foghorn and water lapping.]]

[[SHOT 02 8s | Low push-in on the mooring rope.]]
The hawser creaks tight as the tide turns.

INT. WHEELHOUSE - DAWN

[[SHOT 03 6s | Tight profile over the compass.]]
A gloved hand rests on the brass throttle.

CAPTAIN
Cast off.
[[SOUND Diesel engine turns over.]]`,
};

const SYNTHETIC_DAW = {
  id: 'daw-demo',
  title: 'Example Session',
  trackId: null,
  bpm: 120,
  timeSignature: [4, 4],
  key: 'Am',
  bars: 8,
  sampleRate: 48000,
  loopRange: null,
  sections: [],
  groups: [],
  ingredients: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  deleted: false,
  master: { gainDb: 0, limiterTruePeak: true, targetLufs: null, preserveDynamics: false, eq: { lowDb: 0, midDb: 0, highDb: 0 } },
  lanes: [{
    id: 'lane-1',
    name: 'Synth',
    kind: 'synth',
    gainDb: 0,
    pan: 0,
    duckAmount: 0,
    muted: false,
    solo: false,
    eq: { lowDb: 0, midDb: 0, highDb: 0 },
    synthSource: 'export default {};',
    clips: [],
  }],
};

describe.skipIf(!chrome)('DockWorkspace browser geometry, drag, resize and themes', () => {
  let fixture;

  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'dock-workspace',
      createServer,
      chromium,
      launchOptions: { executablePath: chrome, args: ['--mute-audio'] },
      warmup: async (page, origin) => {
        await page.route('**/api/**', (route) => route.fulfill({ json: {} }));
        await page.goto(`${origin}dock-test?route=/film/film-demo&theme=classic-midnight`, { waitUntil: 'domcontentloaded' });
        await page.locator('h1').waitFor();
      },
      viteConfig: (temp) => ({
        configFile: false,
        define: { __APP_VERSION__: JSON.stringify('preview') },
        root,
        cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: {
          entries: ['src/pages/Film.jsx', 'src/components/music/daw/DawStudio.jsx'],
          include: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime'],
        },
        plugins: [react(), {
          name: 'dock-fixture',
          enforce: 'pre',
          resolveId(id) {
            if (id === '/dock-fixture.jsx') return '\0dock-fixture.jsx';
            if (/\/services\/socket(?:\.js)?$/.test(id)) return '\0dock-socket';
          },
          load(id) {
            if (id === '\0dock-socket') return 'export default { connected: false, on() {}, off() {}, emit() {} }; export const onSocketReconnect = () => () => {};';
            if (id !== '\0dock-fixture.jsx') return;
            return `
              import React from 'react';
              import { createRoot } from 'react-dom/client';
              import { MemoryRouter, Routes, Route } from '/src/lib/router/index.js';
              import { getTheme } from '/src/themes/portosThemes.js';
              import Film from '/src/pages/Film.jsx';
              import VoiceStudio from '/src/pages/VoiceStudio.jsx';
              import DawStudio from '/src/components/music/daw/DawStudio.jsx';
              import Dashboard from '/src/pages/Dashboard.jsx';
              import SidebarNav from '/src/components/SidebarNav.jsx';
              import { NotificationBellProvider } from '/src/components/NotificationBell.jsx';
              import DashboardDockView from '/src/components/dashboard/DashboardDockView.jsx';
              import '/src/index.css';
              import '/src/styles/themes/day.css';
              import '/src/styles/themes/glass.css';
              import '/src/styles/themes/terminal.css';
              import '/src/styles/themes/blueprint.css';
              import '/src/styles/themes/wizardry.css';

              const params = new URLSearchParams(location.search);
              const route = params.get('route') || '/film/film-demo';
              const sidebar = params.has('sidebar');
              const theme = getTheme(params.get('theme') || 'lumen-glass-day');
              const rootEl = document.documentElement;
              rootEl.dataset.portTheme = theme.id;
              rootEl.dataset.portThemeFamily = theme.family;
              rootEl.dataset.portThemeMode = theme.mode;
              rootEl.style.colorScheme = theme.colorScheme ?? 'dark';
              for (const [k, v] of Object.entries({ ...theme.colors, ...theme.tokens })) {
                rootEl.style.setProperty(k, v);
              }

              const h = React.createElement;
              createRoot(document.getElementById('root')).render(
                h(MemoryRouter, { initialEntries: [route] },
                  sidebar && h(NotificationBellProvider, null, h(SidebarNav, { collapsed: false, setCollapsed() {}, mobileOpen: false, closeMobileNav() {}, desktopNav: true })),
                  h('main', { style: { height: '100dvh', marginLeft: sidebar ? '16rem' : 0, overflow: 'hidden' } },
                    h(Routes, null,
                      h(Route, { path: '/voices/:profileId?', element: h(VoiceStudio) }),
                      h(Route, { path: '/film/:workId', element: h(Film) }),
                      h(Route, { path: '/film/:workId/shot/:shotId', element: h(Film) }),
                      h(Route, { path: '/film/:workId/script/:shotId?', element: h(Film, { script: true }) }),
                      h(Route, { path: '/music/daw/:id?', element: h(DawStudio) }),
                      h(Route, { path: '/music/daw/track/:trackId', element: h(DawStudio) }),
                      h(Route, { path: '/dashboard', element: h(Dashboard) }),
                      h(Route, {
                        path: '/dashboard-dock',
                        element: h('div', { className: 'flex h-full flex-col p-2' },
                          h(DashboardDockView, {
                            layoutId: 'demo',
                            grid: ['w-health', 'w-cos', 'w-apps', 'w-activity'].map((id, index) =>
                              ({ id, x: (index % 2) * 6, w: 6, order: index, h: 3 })),
                            visibleWidgets: [
                              { id: 'w-health', label: 'System Health' },
                              { id: 'w-cos', label: 'Chief of Staff' },
                              { id: 'w-apps', label: 'Managed Apps' },
                              { id: 'w-activity', label: 'Recent Activity' },
                            ],
                            renderWidget: (w) => h('div', { className: 'text-xs text-port-text-muted' }, 'Widget body: ' + w.id, h('button', { type: 'button' }, 'Refresh')),
                          })
                        ),
                      }),
                    )
                  )
                )
              );
            `;
          },
          configureServer(vite) {
            vite.middlewares.use('/dock-test', async (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(await vite.transformIndexHtml(
                '/dock-test',
                '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module" src="/dock-fixture.jsx"></script>',
              ));
            });
          },
        }],
        server: { host: '127.0.0.1', port: 0 },
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);

  afterAll(() => fixture?.close());

  async function wireRoutes(page, { dashboardPreview = false } = {}) {
    let activeDashboardLayout = dashboardPreview ? 'default' : 'fixture';
    await page.route('**/api/**', (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/api/system/health/details') return route.fulfill({
        json: {
          overallHealth: 'healthy', warnings: [], apps: { online: 0, total: 0 },
          system: {
            uptimeFormatted: '1 hour',
            memory: { usagePercent: 25, usedFormatted: '4 GB', totalFormatted: '16 GB' },
            cpu: { usagePercent: 20, cores: 10 },
            disk: { usagePercent: 30, usedFormatted: '30 GB', totalFormatted: '100 GB' },
          },
        },
      });
      if (pathname === '/api/production-rules') return route.fulfill({ json: { rules: [], projectsOff: [], suggestions: [] } });
      if (pathname === '/api/network-exposure/status') return route.fulfill({
        json: { scheme: 'https', httpsEnabled: true, bind: { host: '127.0.0.1', port: 5555, audience: 'loopback-only' }, cert: { mode: 'self-signed' }, loopbackMirror: { enabled: false }, setup: { complete: true } },
      });
      if (pathname === '/api/dashboard/layouts/active') {
        activeDashboardLayout = route.request().postDataJSON().id;
        return route.fulfill({ json: { activeLayoutId: activeDashboardLayout } });
      }
      if (pathname === '/api/dashboard/layouts') {
        const widgets = dashboardPreview ? [
          'daily-actions', 'quick-task', 'quick-brain', 'quick-image', 'open-threads', 'upcoming-tasks',
          'review-hub', 'active-processing', 'system-health', 'apps', 'backup', 'quick-stats', 'network-exposure', 'cos',
        ] : ['quick-brain', 'quick-task', 'quick-stats', 'active-processing', 'system-health', 'review-hub', 'network-exposure', 'apps'];
        const grid = widgets.map((id, order) => ({ id, x: order === 0 ? 0 : ((order - 1) % 3) * 4, w: order === 0 ? 12 : 4, order, h: 4 }));
        const layouts = [{ id: dashboardPreview ? 'default' : 'fixture', name: 'Everything', widgets, grid }];
        if (dashboardPreview) {
          layouts.push({ id: 'focus', name: 'Focus', widgets: ['quick-task', 'upcoming-tasks', 'system-health'], grid: [] });
        }
        return route.fulfill({ json: { activeLayoutId: activeDashboardLayout, layouts } });
      }
      if (pathname === '/api/writers-room/works/film-demo/film/ingredients') return route.fulfill({ json: { items: [], ingredientIds: [] } });
      if (pathname.startsWith('/api/writers-room/works/')) return route.fulfill({ json: SYNTHETIC_WORK });
      if (dashboardPreview && pathname === '/api/apps') return route.fulfill({ json: [
        { id: 'demo', name: 'Example App', overallStatus: 'online', processes: [] },
      ] });
      if (dashboardPreview && pathname === '/api/system/activity') return route.fulfill({ json: {
        activity: { idle: true, activeCount: 0, queuedCount: 0 }, jobs: [], renders: [],
      } });
      if (dashboardPreview && pathname === '/api/review/queue') return route.fulfill({ json: {
        sources: {}, partial: false,
        items: [
          { id: 'product:plan', source: 'product', title: 'Set a focus for today', isRecommendation: true },
          { id: 'product:inbox', source: 'product', title: 'Review saved ideas', isRecommendation: true },
        ],
      } });
      if (dashboardPreview && pathname === '/api/cos/upcoming') return route.fulfill({ json: [
        { taskType: 'code-quality', description: 'Review pending changes', status: 'ready', intervalType: 'cron' },
        { taskType: 'documentation', description: 'Refresh project notes', status: 'scheduled', intervalType: 'cron', eligibleInFormatted: '25m', successRate: null },
      ] });
      if (pathname === '/api/daw/projects') return route.fulfill({ json: { sessions: [
        { id: 'daw-demo', title: SYNTHETIC_DAW.title, bpm: 120, timeSignature: [4, 4], laneCount: 1 },
        { id: 'daw-next', title: 'Second session', bpm: 120, timeSignature: [4, 4], laneCount: 1 },
      ], library: [{ trackId: 'track-example', title: 'Existing coded song', language: 'synth' }] } });
      if (pathname === '/api/daw/sessions') return route.fulfill({ json: [] });
      if (pathname === '/api/daw/projects/open-track') return route.fulfill({ json: { id: 'daw-library' } });
      if (pathname === '/api/daw/sessions/daw-library') return route.fulfill({ json: { ...SYNTHETIC_DAW, id: 'daw-library', title: 'Existing coded song' } });
      if (pathname === '/api/daw/sessions/daw-next') return route.fulfill({ json: { ...SYNTHETIC_DAW, id: 'daw-next', title: 'Second session' } });
      if (pathname.startsWith('/api/daw/sessions/')) return route.fulfill({ json: SYNTHETIC_DAW });
      if (pathname === '/api/tracks') {
        const items = Array.from({ length: 12 }, (_, i) => ({ id: 'tape-' + i, title: 'Fictional tape ' + i }));
        return route.fulfill({ json: { items, total: items.length } });
      }
      if (pathname.startsWith('/api/tracks/tape-')) {
        const id = pathname.split('/').at(-1);
        return route.fulfill({ json: { id, title: 'Fictional tape ' + id.slice(5), audioFilename: 'fixture.wav', renders: [] } });
      }
      return route.fulfill({ json: [] });
    });
  }

  it('edits and exports a Voice Studio recording and reopens its original and saved controls', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(6000);
    const screenshot = async name => {
      if (!process.env.PORTOS_DOCK_SCREENSHOTS) return;
      await mkdir(process.env.PORTOS_DOCK_SCREENSHOTS, { recursive: true });
      await page.screenshot({ path: join(process.env.PORTOS_DOCK_SCREENSHOTS, `voice-${name}.png`) });
    };
    try {
      await wireRoutes(page);
      const pcm = Float32Array.from({ length: 96000 }, (_, i) => Math.sin(i / 37) * Math.sin(i / 6300) ** 2 * 0.6);
      const wav = Buffer.from(encodePcmToWav(pcm, 48000));
      let stored;
      let profile;
      await page.route('**/api/voice/studio/status', route => route.fulfill({ json: { supported: true, ready: true } }));
      await page.route('**/api/voice/studio/profiles?*', route => route.fulfill({ json: {
        items: profile ? [profile] : [], total: profile ? 1 : 0, nextCursor: null,
      } }));
      await page.route('**/api/voice/studio/samples', route => {
        stored = route.request().postDataJSON();
        profile = { id: 'voice-1', label: stored.label, library: true, kind: 'sample', engine: 'sample',
          sourceAssets: [{ filename: 'base.wav' }], sample: { frames: pcm.length, outputs: [
            { ...stored.output, frames: Math.round(pcm.length / stored.output.settings.pace), id: 'take-1', createdAt: '2026-01-01T00:00:00Z' },
          ] } };
        return route.fulfill({ json: { profile } });
      });
      await page.route('**/api/voice/profiles/voice-1', route => route.fulfill({ json: { profile } }));
      await page.route('**/data/voice-profiles/voice-1/source/base.wav', route =>
        route.fulfill({ contentType: 'audio/wav', body: Buffer.from(stored.baseBase64, 'base64') }));
      await page.goto(`${fixture.origin}dock-test?route=/voices&theme=classic-midnight`);
      await page.getByText('Start with a voice').waitFor();
      await screenshot('empty');
      const button = name => page.getByRole('button', { name, exact: true });
      await page.getByLabel('Upload audio').setInputFiles({ name: 'Example.wav', mimeType: 'audio/wav', buffer: wav });
      await page.getByLabel('Voice name').waitFor();
      await page.getByLabel('Starting sound').selectOption({ label: 'Narrator' });
      await page.getByLabel('Output name').fill('Warm narrator');
      await button('Loop').click();
      await button('Play').click();
      await button('A · Original').click();
      await button('B · Edit').click();
      await button('Pause').click();
      const download = page.waitForEvent('download');
      await button('WAV').click();
      const outputPath = join(fixture.temp, 'voice-export.wav');
      await (await download).saveAs(outputPath);
      const edited = await readFile(outputPath);
      expect(edited.readUInt32LE(24)).toBe(48000);
      expect(edited.length).toBe(44 + 2 * Math.round(pcm.length / 0.94));
      await button('Save output').click();
      await page.getByRole('link', { name: 'Download Warm narrator WAV' }).waitFor();
      expect(stored.output.audioBase64 === edited.toString('base64')).toBe(true);
      expect(stored.baseBase64 === stored.output.audioBase64).toBe(false);
      await page.getByLabel('Seek in recording').waitFor();
      expect(await page.getByRole('slider', { name: 'Pitch', exact: true }).inputValue()).toBe('-1.5');
      await button('Reset').click();
      await button('Recall').click();
      expect(await page.getByLabel('Starting sound').inputValue()).toBe('Narrator');
      await page.getByText(/Peak .*dBFS/).waitFor();
      const recallDownload = page.waitForEvent('download');
      await button('WAV').click();
      const recalledPath = join(fixture.temp, 'voice-recalled.wav');
      await (await recallDownload).saveAs(recalledPath);
      expect((await readFile(recalledPath)).equals(edited)).toBe(true);
      await screenshot('saved');
      for (const width of [1280, 1024, 768, 480, 390, 320, 240]) {
        await page.setViewportSize({ width, height: 820 });
        await expect.poll(() => page.evaluate(() => {
          const panels = [...document.querySelectorAll('[role="tabpanel"]:not([hidden])')];
          const clipped = panels.flatMap(panel => {
            const bounds = panel.getBoundingClientRect();
            const overflow = panel.scrollWidth > panel.clientWidth + 1 ? [panel.id] : [];
            const controls = [...panel.querySelectorAll('input, select, button, a')].filter(el => {
              const rect = el.getBoundingClientRect();
              if (!rect.width || (rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1)) return false;
              const tablist = el.matches('[role="tab"][aria-selected="false"]') && el.closest('[role="tablist"]');
              if (tablist) {
                const { overflowX } = getComputedStyle(tablist);
                const stripBounds = tablist.getBoundingClientRect();
                if ((overflowX === 'auto' || overflowX === 'scroll') && stripBounds.left >= bounds.left - 1 && stripBounds.right <= bounds.right + 1) {
                  return false;
                }
              }
              return true;
            });
            return [...overflow, ...controls.map(el => el.getAttribute('aria-label') || el.textContent || el.outerHTML)];
          });
          return [document.documentElement.scrollWidth - window.innerWidth, ...clipped];
        }), { message: `Voice Studio controls must fit at ${width}px` }).toEqual([0]);
        if (width === 390) await screenshot('phone');
      }
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.getByRole('link', { name: 'New take' }).click();
      await page.getByText('Using settings from Warm narrator').waitFor();
      expect(await page.getByLabel('Starting sound').inputValue()).toBe('Narrator');
      await button('Record').waitFor();
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 30000);

  it('keeps reference permission separate from acting direction in Voice Studio', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 390, height: 800 } });
    const renders = [];
    page.setDefaultTimeout(8000);
    try {
      await wireRoutes(page);
      const wav = Buffer.from(encodePcmToWav(Float32Array.from({ length: 24000 }, (_, i) => 0.3 * Math.sin(i / 29)), 24000));
      const items = ['first', 'second'].map(id => ({ id, label: id, engine: 'sample', canReference: true }));
      await page.route('**/api/voice/studio/status', route => route.fulfill({ json: { supported: true, ready: true, zonos: { supported: true, small: true } } }));
      await page.route('**/api/voice/studio/profiles?*', route => route.fulfill({ json: { items, total: 2 } }));
      await page.route('**/api/voice/studio/render', route => {
        renders.push(route.request().postDataJSON());
        return route.fulfill({ contentType: 'audio/wav', body: wav });
      });
      await page.goto(`${fixture.origin}dock-test?route=/voices&theme=lumen-glass-day`);
      await page.getByRole('button', { name: 'Generate', exact: true }).click();
      await page.getByLabel('Speech engine').selectOption('zonos-small');
      await page.getByLabel('Line to speak').fill('Is anyone there?');
      await page.getByLabel('Acting direction').fill('Trying to sound brave');
      const reference = page.getByLabel('Speaker reference');
      await reference.selectOption('first');
      const generate = page.getByRole('button', { name: 'Generate base' });
      expect(await generate.isEnabled()).toBe(false);
      const consent = page.getByLabel(/I have permission/);
      await consent.check();
      await reference.selectOption('second');
      expect(await consent.isChecked()).toBe(false);
      await consent.check();
      await page.getByRole('button', { name: 'Vary', exact: true }).click();
      await generate.click();
      await page.getByLabel('Seek in recording').waitFor();
      expect(renders).toEqual([{ engine: 'zonos-small', instructions: '', direction: 'Trying to sound brave', seed: 43,
        text: 'Is anyone there?', referenceId: 'second', rightsConfirmed: true }]);
    } finally {
      await page.close();
    }
  }, 30000);

  it('brings generated and microphone bases into Voice Studio on demand without losing the draft on resize', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1280, height: 900 } });
    const renders = [];
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(6000);
    try {
      await wireRoutes(page);
      const wav = Buffer.from(encodePcmToWav(Float32Array.from({ length: 24000 }, (_, i) => 0.3 * Math.sin(i / 29)), 24000));
      await page.route('**/api/voice/studio/status', route => route.fulfill({ json: { supported: true, ready: true } }));
      await page.route('**/api/voice/studio/profiles?*', route => route.fulfill({ json: { items: [], total: 0 } }));
      await page.route('**/api/voice/voices?*', route => {
        const engine = new URL(route.request().url()).searchParams.get('engine');
        const voice = engine === 'piper' ? { name: 'example', downloaded: true } : { voice: 'warm-narrator', name: 'Warm Narrator' };
        return route.fulfill({ json: { engine, voices: [voice] } });
      });
      await page.route('**/api/voice/studio/render', route => {
        renders.push(route.request().postDataJSON());
        return route.fulfill({ contentType: 'audio/wav', body: wav });
      });
      // Feed the test recording into a real MediaRecorder without requesting device access.
      await page.addInitScript(base64 => {
        navigator.mediaDevices.getUserMedia = async () => {
          const context = new AudioContext();
          const target = context.createMediaStreamDestination();
          const node = context.createBufferSource();
          node.buffer = await context.decodeAudioData(Uint8Array.from(atob(base64), c => c.charCodeAt(0)).buffer);
          node.loop = true;
          node.connect(target);
          node.start();
          window.testMic = target.stream;
          return target.stream;
        };
      }, wav.toString('base64'));
      await page.goto(`${fixture.origin}dock-test?route=/voices&theme=lumen-glass-day`);
      const button = name => page.getByRole('button', { name, exact: true });
      await button('Generate').click();
      const engine = page.getByLabel('Speech engine');
      await engine.selectOption('auk');
      await page.getByLabel('Voice direction').fill('Calm, close voice');
      const text = 'Line one';
      await page.getByLabel('Line to speak').fill(text);
      await page.setViewportSize({ width: 390, height: 800 });
      await page.getByRole('tab', { name: 'Editor', exact: true }).waitFor();
      expect(await page.getByLabel('Line to speak').inputValue()).toBe(text);
      expect(renders).toEqual([]);
      await button('Generate base').click();
      await page.getByLabel('Seek in recording').waitFor();
      expect(renders).toEqual([{ engine: 'auk', instructions: 'Calm, close voice', seed: 42, text }]);
      await button('Shape voice').click();
      await page.getByLabel('Starting sound').selectOption('Gravel');
      await button('Save & export').click();
      await button('Save output').waitFor();
      await button('Discard take').click();
      await button('Discard').click();
      await button('Generate').click();
      await engine.selectOption('qwen3-tts');
      await page.getByLabel('Voice', { exact: true }).waitFor();
      await engine.selectOption('piper');
      await button('Generate base').click();
      await page.getByLabel('Seek in recording').waitFor();
      expect(renders[1]).toMatchObject({ engine: 'piper', voice: 'example' });
      await button('Discard take').click();
      await button('Discard').click();
      await button('Record').click();
      await page.locator('meter').waitFor();
      await page.getByText(/0:0[1-9]\.\d/).waitFor();
      await button('Stop recording').click();
      await page.getByLabel('Seek in recording').waitFor();
      expect(await page.evaluate(() => window.testMic.getAudioTracks()[0].readyState)).toBe('ended');
      expect(renders).toHaveLength(2);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 30000);

  it.each(['lumen-glass-day', 'classic-midnight', 'black-ice-terminal', 'blueprint-ops', 'wizardry-day', 'kestrel-neon'])(
    'renders Film Editor dock workspace without clipping or vertical page scroll in %s',
    async (theme) => {
      const page = await fixture.browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
      try {
        await wireRoutes(page);
        await page.goto(`${fixture.origin}dock-test?route=/film/film-demo&theme=${theme}`);
        await page.getByRole('heading', { level: 1, name: 'Example Short Film' }).waitFor();
        await page.getByRole('region', { name: 'Timeline' }).waitFor();
        await expect.poll(async () => page.evaluate(() => {
          const rights = [...document.querySelectorAll('[data-pane-id]')].map((el) => el.getBoundingClientRect().right);
          return Math.max(0, ...rights);
        })).toBeGreaterThanOrEqual(1425);

        const metrics = await page.evaluate(() => {
          const header = document.querySelector('h1').closest('.border-b');
          const panes = [...document.querySelectorAll('[data-pane-id]')].map((el) => {
            const r = el.getBoundingClientRect();
            const cs = getComputedStyle(el);
            return { id: el.dataset.paneId, x: r.x, y: r.y, right: r.right, bottom: r.bottom, w: r.width, h: r.height, radius: parseFloat(cs.borderRadius) };
          });
          return {
            activeTheme: document.documentElement.dataset.portTheme,
            headerHeight: header.getBoundingClientRect().height,
            docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            docOverflowY: document.documentElement.scrollHeight - document.documentElement.clientHeight,
            maxRight: Math.max(...panes.map((p) => p.right)),
            maxBottom: Math.max(...panes.map((p) => p.bottom)),
            panes,
          };
        });

        expect(metrics.activeTheme).toBe(theme);
        expect(metrics.headerHeight).toBeLessThanOrEqual(52);
        expect(metrics.docOverflowX).toBeLessThanOrEqual(1);
        expect(metrics.docOverflowY).toBeLessThanOrEqual(1);
        expect(metrics.maxRight).toBeGreaterThanOrEqual(1425);
        expect(metrics.maxBottom).toBeGreaterThanOrEqual(885);
        expect(metrics.panes.length).toBe(5);
        for (const pane of metrics.panes) {
          expect(pane.w).toBeGreaterThan(150);
          expect(pane.h).toBeGreaterThan(100);
          expect(pane.radius).toBeLessThanOrEqual(8.5);
        }

        if (process.env.PORTOS_DOCK_SCREENSHOTS) {
          await mkdir(process.env.PORTOS_DOCK_SCREENSHOTS, { recursive: true });
          await page.screenshot({ path: join(process.env.PORTOS_DOCK_SCREENSHOTS, `film-${theme}.png`) });
        }
      } finally {
        await page.close();
      }
    },
    30000,
  );

  // #25818: the title and the shots come first, on a desktop and on a phone.
  it.each([
    ['desktop', 1440, 900, false],
    ['phone', 390, 844, true],
  ])('keeps the Film header compact and the shots or picture first on a %s', async (_name, width, height, phone) => {
    const page = await fixture.browser.newPage({ viewport: { width, height }, reducedMotion: 'reduce', hasTouch: phone, isMobile: phone });
    const title = 'The Lighthouse Keeper and the Last Ferry'; // 40 characters
    try {
      await wireRoutes(page);
      const work = { ...SYNTHETIC_WORK, title, activeDraftBody: SYNTHETIC_WORK.activeDraftBody.replace('[[SHOT 01 6s | Wide on the empty pier in morning fog.]]', '$&\n[[TAKE pier.png | Frame]]') };
      await page.route(({ pathname }) => pathname === '/api/writers-room/works/film-demo', (route) => route.fulfill({ json: work }));
      // The checkout path itself can contain /data/, so match the served media root only.
      await page.route(`${fixture.origin}data/**`, (route) => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#468"/></svg>' }));
      const header = () => page.evaluate(() => {
        const h1 = document.querySelector('h1');
        const bar = h1.closest('.border-b');
        const boxes = [h1, ...bar.querySelectorAll('a, button, summary')]
          .filter((el) => el.checkVisibility() && el.getBoundingClientRect().width > 1)
          .map((el) => ({ name: el.textContent.trim() || el.getAttribute('aria-label') || el.tagName, box: el.getBoundingClientRect() }));
        const overlaps = boxes.flatMap((a, i) => boxes.slice(i + 1)
          .filter((b) => a.box.left < b.box.right - 0.5 && b.box.left < a.box.right - 0.5 && a.box.top < b.box.bottom - 0.5 && b.box.top < a.box.bottom - 0.5)
          .map((b) => `${a.name} / ${b.name}`));
        return { height: bar.getBoundingClientRect().height, titleClipped: h1.scrollWidth - h1.clientWidth, titleWidth: h1.getBoundingClientRect().width, overlaps, names: boxes.map((b) => b.name) };
      });

      await page.goto(`${fixture.origin}dock-test?route=/film/film-demo&theme=classic-midnight`);
      await page.getByRole('img', { name: 'Frame' }).waitFor();
      const clean = await header();
      expect(clean.overlaps).toEqual([]);
      if (phone) {
        expect(clean.height).toBeLessThanOrEqual(110);
        const picture = await page.getByRole('img', { name: 'Frame' }).boundingBox();
        expect(picture.height).toBeGreaterThan(50);
        expect(picture.y + picture.height).toBeLessThanOrEqual(height);
      } else {
        expect(clean.titleClipped).toBeLessThanOrEqual(0);
        const list = await page.getByRole('list', { name: 'Shot list' }).boundingBox();
        const panel = await page.getByRole('tabpanel', { name: /^Shots/ }).boundingBox();
        expect(list.y - panel.y).toBeLessThanOrEqual(160);
      }

      // The general work fixture returns an object for an unknown route. A bad cut list must leave Film usable.
      const exportsButton = page.getByRole('button', { name: 'Render & export' });
      await exportsButton.click();
      const exportsPanel = page.getByRole('region', { name: 'Render & export' });
      await exportsPanel.getByText(/Could not check saved cuts/).waitFor();
      await page.route('**/api/writers-room/works/film-demo/film-cuts', route => route.fulfill({ json: [
        { name: 'Full film', projectId: 'example', contentHash: work.drafts[0].contentHash, createdAt: work.updatedAt },
      ] }));
      await exportsPanel.getByRole('button', { name: 'Retry' }).click();
      await exportsPanel.getByRole('button', { name: 'Render Full film' }).waitFor();
      const bounds = await exportsPanel.boundingBox();
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(height);
      expect(await exportsPanel.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0);
      await page.keyboard.press('Escape');
      await exportsPanel.waitFor({ state: 'hidden' });

      // Unsaved changes add Save, the widest the header gets.
      await page.getByRole('button', { name: 'Read & edit script' }).click();
      await page.getByRole('button', { name: 'Edit full text' }).click();
      await page.getByLabel('Full screenplay').press('End');
      await page.getByLabel('Full screenplay').pressSequentially(' x');
      await page.getByRole('button', { name: 'Save script' }).waitFor();
      const dirty = await header();
      expect(dirty.overlaps).toEqual([]);
      if (phone) expect(dirty.height).toBeLessThanOrEqual(110);
      else expect(dirty.titleClipped).toBeLessThanOrEqual(0);

      // The Project popover stays on screen.
      await page.locator('summary', { hasText: /^Project$/ }).click();
      const menu = await page.locator('details[open] > summary + div').first().boundingBox();
      expect(menu.x).toBeGreaterThanOrEqual(0);
      expect(menu.x + menu.width).toBeLessThanOrEqual(width);
      expect(menu.y + menu.height).toBeLessThanOrEqual(height);
      if (process.env.PORTOS_DOCK_SCREENSHOTS) {
        await mkdir(process.env.PORTOS_DOCK_SCREENSHOTS, { recursive: true });
        await page.screenshot({ path: join(process.env.PORTOS_DOCK_SCREENSHOTS, `film-menu-${width}.png`) });
        await page.locator('summary', { hasText: /^Project$/ }).click();
        await page.screenshot({ path: join(process.env.PORTOS_DOCK_SCREENSHOTS, `film-header-${width}.png`) });
      }
    } finally {
      await page.close();
    }
  }, 60000);

  // #27408: on a laptop with the sidebar open, the timeline toolbar stays within two rows and the Shots lane stays in view.
  it.each([[1280, 720], [1440, 900]])('keeps the Film timeline toolbar to two rows and the Shots lane in view at %d×%d with the sidebar open', async (width, height) => {
    const page = await fixture.browser.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
    try {
      await wireRoutes(page);
      await page.goto(`${fixture.origin}dock-test?route=/film/film-demo&theme=classic-midnight&sidebar=1`);
      await page.getByRole('region', { name: 'Timeline' }).waitFor();
      const layout = await page.evaluate(() => {
        const toolbar = document.querySelector('[role="group"][aria-label="Zoom"]').closest('.flex-wrap');
        const controls = [...toolbar.querySelectorAll('button, output')].filter((el) => el.getBoundingClientRect().width > 1);
        // Controls in one row differ by a few pixels of baseline, so a new row starts only after a 10px gap.
        const tops = controls.map((el) => el.getBoundingClientRect().top).sort((x, y) => x - y);
        const rows = tops.filter((top, i) => i === 0 || top - tops[i - 1] > 10).length;
        const lane = document.querySelector('[role="group"][aria-label="Shots"]').getBoundingClientRect();
        const pane = document.querySelector('[role="group"][aria-label="Shots"]').closest('[data-pane-id]')?.getBoundingClientRect();
        const bottomLimit = Math.min(window.innerHeight, pane?.bottom ?? Infinity);
        return { rows, laneTop: lane.top, laneBottom: lane.bottom, bottomLimit, sidebarLeft: document.querySelector('main').getBoundingClientRect().left };
      });
      expect(layout.sidebarLeft).toBeGreaterThanOrEqual(255);
      expect(layout.rows).toBeLessThanOrEqual(2);
      expect(layout.laneTop).toBeGreaterThanOrEqual(0);
      expect(layout.laneBottom).toBeLessThanOrEqual(layout.bottomLimit + 0.5);
      const moves = page.getByRole('group', { name: 'Reorder shot' });
      // Screen-reader-only labels still have accessible names and a 1px bounding box.
      const earlier = await moves.getByRole('button', { name: 'Move earlier', exact: true }).boundingBox();
      const later = await moves.getByRole('button', { name: 'Move later', exact: true }).boundingBox();
      expect(earlier.width).toBeGreaterThan(40);
      expect(later.width).toBeGreaterThan(40);
      expect(earlier.y).toBe(later.y);
      expect(earlier.x + earlier.width).toBeLessThanOrEqual(later.x);
      for (const name of ['Move earlier', 'Move later']) {
        const label = await moves.getByRole('button', { name, exact: true }).getByText('Move', { exact: true }).boundingBox();
        expect(label.width).toBeGreaterThan(20);
      }
      for (const name of ['Merge with previous', 'Merge with next']) {
        const button = page.getByRole('button', { name, exact: true });
        const label = await button.getByText('Merge', { exact: true }).boundingBox();
        expect((await button.locator('svg').boundingBox()).width).toBeGreaterThan(10);
        expect(label.width).toBeGreaterThan(20);
        expect(label.x).toBeGreaterThanOrEqual(layout.sidebarLeft);
        expect(label.x + label.width).toBeLessThanOrEqual(width);
      }
      await page.getByRole('button', { name: 'Next shot on timeline' }).click();
      await expect.poll(() => page.getByTitle('Shot at the playhead').textContent()).toBe('Shot 2');
    } finally {
      await page.close();
    }
  }, 60000);

  it('supports pointer tab drag-to-dock, splitter dragging, rail collapse, and mobile fallback', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    try {
      await wireRoutes(page);
      await page.goto(`${fixture.origin}dock-test?route=/film/film-demo&theme=lumen-glass-day`);
      await page.getByRole('region', { name: 'Timeline' }).waitFor();
      await expect.poll(async () => page.evaluate(() => {
        const rights = [...document.querySelectorAll('[data-pane-id]')].map((el) => el.getBoundingClientRect().right);
        return Math.max(0, ...rights);
      })).toBeGreaterThanOrEqual(1425);

      // 1) Drag the first vertical splitter 80px to the right -> left Shots pane widens
      const shotsBefore = await page.locator('[data-pane-id="left-shots"]').boundingBox();
      const splitter = page.locator('.port-dock-splitter[data-orientation="vertical"]').first();
      const sBox = await splitter.boundingBox();
      await page.mouse.move(sBox.x + sBox.width / 2, sBox.y + sBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(sBox.x + sBox.width / 2 + 80, sBox.y + sBox.height / 2, { steps: 6 });
      await page.mouse.up();
      const shotsAfter = await page.locator('[data-pane-id="left-shots"]').boundingBox();
      expect(shotsAfter.width).toBeGreaterThan(shotsBefore.width + 50);

      // 2) Drag the Script tab from center-stage onto the right-takes tab bar -> merges into right-takes!
      const scriptTab = page.getByRole('tab', { name: 'Script' });
      const takesHeader = page.locator('[data-pane-id="right-takes"] .port-dock-header');
      const from = await scriptTab.boundingBox();
      const to = await takesHeader.boundingBox();
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(to.x + to.width * 0.55, to.y + to.height / 2, { steps: 10 });
      await page.mouse.up();
      const scriptInRight = await page.locator('[data-pane-id="right-takes"]').getByRole('tab', { name: 'Script' }).count();
      expect(scriptInRight).toBe(1);

      // 3) Collapse right column -> shrinks to 32px vertical rail
      await page.locator('[data-pane-id="right-takes"]').getByRole('button', { name: /^Collapse / }).click();
      const railBox = await page.locator('.port-dock-rail').boundingBox();
      expect(railBox.width).toBeLessThanOrEqual(34);

      // 4) Switch to 390px mobile viewport -> single-column tabbed fallback with zero horizontal overflow
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole('tablist', { name: 'Film editor workspace panels' }).waitFor();
      const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(mobileOverflow).toBeLessThanOrEqual(1);
      if (process.env.PORTOS_DOCK_SCREENSHOTS) {
        await mkdir(process.env.PORTOS_DOCK_SCREENSHOTS, { recursive: true });
        await page.screenshot({ path: join(process.env.PORTOS_DOCK_SCREENSHOTS, 'film-mobile-390.png') });
      }
    } finally {
      await page.close();
    }
  }, 30000);

  it.each([390, 1440])('loads and switches DAW projects directly inside the full-screen DAW at %dpx', async (width) => {
    const page = await fixture.browser.newPage({ viewport: { width, height: 900 }, reducedMotion: 'reduce' });
    try {
      await wireRoutes(page);
      await page.goto(`${fixture.origin}dock-test?route=/music/daw&theme=lumen-glass-day`);
      const search = page.getByRole('searchbox', { name: 'Search DAW projects and tracks' });
      await search.waitFor();
      await search.fill('Existing coded song');
      await page.getByRole('button', { name: /^Existing coded song/ }).click();
      // The first open loads the studio chunk, which the empty page does not.
      await expect.poll(() => page.getByRole('textbox', { name: 'Project', exact: true }).inputValue(), { timeout: 10000 }).toBe('Existing coded song');
      expect(await page.getByRole('form', { name: 'New DAW project' }).count()).toBe(0);

      await page.getByRole('button', { name: 'Open DAW project' }).click();
      const dialog = page.getByRole('dialog', { name: 'DAW projects and tracks' });
      await dialog.waitFor();
      await dialog.getByRole('button', { name: /^Second session/ }).click();
      await expect.poll(() => page.getByRole('textbox', { name: 'Project', exact: true }).inputValue()).toBe('Second session');
      const overflowX = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflowX).toBeLessThanOrEqual(1);
    } finally {
      await page.close();
    }
  }, 30000);

  it('keeps the DAW project title readable and editable with a 44px touch browser trigger at 390px coarse pointer', async () => {
    const context = await fixture.browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      reducedMotion: 'reduce',
    });
    const page = await context.newPage();
    try {
      await wireRoutes(page);
      await page.goto(`${fixture.origin}dock-test?route=/music/daw/daw-demo&theme=classic-midnight`);
      const titleInput = page.getByRole('textbox', { name: 'Project', exact: true });
      await titleInput.waitFor();

      const metrics = await page.evaluate(() => {
        const coarseMatches = window.matchMedia('(pointer: coarse)').matches;
        const group = document.querySelector('[role="group"][aria-label="Project"]');
        const input = group.querySelector('input[aria-label="Project"]');
        const buttons = [...group.querySelectorAll('button')];
        const header = document.querySelector('header.port-studio-bar');
        const groupRect = group.getBoundingClientRect();
        const inputRect = input.getBoundingClientRect();
        const buttonRect = buttons[0].getBoundingClientRect();
        const headerRect = header.getBoundingClientRect();
        return {
          coarseMatches,
          buttonCount: buttons.length,
          groupWidth: Math.round(groupRect.width),
          groupHeight: Math.round(groupRect.height),
          inputWidth: Math.round(inputRect.width),
          inputHeight: Math.round(inputRect.height),
          buttonWidth: Math.round(buttonRect.width),
          buttonHeight: Math.round(buttonRect.height),
          headerHeight: Math.round(headerRect.height),
          fitsInsideHeader: groupRect.top >= headerRect.top - 1 && groupRect.bottom <= headerRect.bottom + 1,
          docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });

      expect(metrics.coarseMatches).toBe(true);
      expect(metrics.buttonCount).toBe(1);
      expect(metrics.buttonWidth).toBeGreaterThanOrEqual(44);
      expect(metrics.buttonHeight).toBeGreaterThanOrEqual(44);
      expect(metrics.inputWidth).toBeGreaterThanOrEqual(120);
      expect(metrics.inputHeight).toBeGreaterThanOrEqual(40);
      expect(metrics.fitsInsideHeader).toBe(true);
      expect(metrics.docOverflowX).toBeLessThanOrEqual(1);

      // Realistic project title fits and can be edited on a touch viewport.
      await titleInput.fill('Midnight Synth Session');
      await titleInput.press('Enter');
      await expect.poll(() => titleInput.inputValue()).toBe('Midnight Synth Session');
    } finally {
      await context.close();
    }
  }, 30000);

  it('renders Music DAW dock workspace cleanly with zero vertical page overflow', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    try {
      await wireRoutes(page);
      await page.goto(`${fixture.origin}dock-test?route=/music/daw/daw-demo&theme=lumen-glass-day`);
      await page.getByRole('region', { name: 'Mixer' }).waitFor();
      await expect.poll(async () => page.evaluate(() => {
        const rights = [...document.querySelectorAll('[data-pane-id]')].map((el) => el.getBoundingClientRect().right);
        return Math.max(0, ...rights);
      })).toBeGreaterThanOrEqual(1425);
      const metrics = await page.evaluate(() => ({
        docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        docOverflowY: document.documentElement.scrollHeight - document.documentElement.clientHeight,
        paneCount: document.querySelectorAll('[data-pane-id]').length,
      }));
      expect(metrics.docOverflowX).toBeLessThanOrEqual(1);
      expect(metrics.docOverflowY).toBeLessThanOrEqual(1);
      expect(metrics.paneCount).toBe(5);
      if (process.env.PORTOS_DOCK_SCREENSHOTS) {
        await mkdir(process.env.PORTOS_DOCK_SCREENSHOTS, { recursive: true });
        await page.screenshot({ path: join(process.env.PORTOS_DOCK_SCREENSHOTS, 'daw-lumen-glass-day.png') });
      }
    } finally {
      await page.close();
    }
  }, 30000);

  // #26143: a frame that moves in the page to come before its panel must not take a panel along. A moved iframe loads again.
  it.each([
    ['DAW', '/music/daw/daw-demo', 'Mixer', 'Code'],
    ['Film', '/film/film-demo', 'Timeline', 'Stage'],
    ['Dashboard', '/dashboard-dock', 'Chief of Staff', 'System Health'],
  ])('goes from a tab into its panel and reloads no panel in the %s', async (_name, route, moved, target) => {
    const page = await fixture.browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    try {
      await wireRoutes(page);
      await page.goto(`${fixture.origin}dock-test?route=${route}&theme=classic-midnight`);
      const arrange = page.getByRole('button', { name: `Arrange ${moved}` });
      await arrange.waitFor();
      const loads = () => page.evaluate(() => window.panelLoads);
      const panelCount = await page.evaluate(() => {
        window.panelLoads = 0;
        const layers = document.querySelectorAll('.port-dock-layer');
        for (const layer of layers) {
          const frame = document.createElement('iframe');
          frame.style.display = 'none';
          frame.onload = () => { window.panelLoads += 1; };
          layer.append(frame);
        }
        return layers.length;
      });
      await expect.poll(loads).toBe(panelCount);

      const selected = () => page.evaluate(() => {
        const { textContent, ariaSelected } = document.activeElement;
        return ariaSelected === 'true' && textContent;
      });
      const tabToPanel = async () => {
        const buttons = await page.evaluate(() => {
          window.itsPanel = document.getElementById(document.activeElement.getAttribute('aria-controls'));
          return document.activeElement.closest('[data-pane-id]').querySelectorAll('button:not([role="tab"])').length;
        });
        for (let i = 0; i <= buttons; i += 1) await page.keyboard.press('Tab');
        return page.evaluate(() => window.itsPanel.contains(document.activeElement));
      };

      await arrange.focus();
      await page.keyboard.press('Enter');
      await page.getByRole('menuitem', { name: `Into ${target}` }).press('Enter');
      await expect.poll(selected).toContain(moved);
      expect(await tabToPanel()).toBe(true);
      await page.getByRole('tab', { name: moved }).press('ArrowLeft');
      await expect.poll(selected).not.toBe(false);
      expect(await selected()).not.toContain(moved);
      expect(await tabToPanel()).toBe(true);

      // With the mouse: select the moved panel again and drag it out into a column of its own.
      const tab = await page.getByRole('tab', { name: moved }).boundingBox();
      const canvas = await page.locator('.port-dock-canvas').boundingBox();
      await page.mouse.move(tab.x + tab.width / 2, tab.y + tab.height / 2);
      await page.mouse.down();
      await page.mouse.up();
      await expect.poll(() => page.getByRole('tab', { name: moved }).getAttribute('aria-selected')).toBe('true');
      await page.mouse.down();
      await page.mouse.move(canvas.x + 5, canvas.y + canvas.height / 2, { steps: 10 });
      await page.mouse.up();
      await expect.poll(async () => (await page.getByRole('tab', { name: moved }).boundingBox()).x).toBeLessThan(canvas.x + 20);
      expect(await page.getByRole('tabpanel', { name: moved }).isVisible()).toBe(true);
      expect(await loads()).toBe(panelCount);
    } finally {
      await page.close();
    }
  }, 30000);

  // #26144: 640×360 is a 1280×720 window at 200% zoom.
  it.each([[1280, 800, false], [640, 360, true]])('gives the DAW panels the window at %d×%d', async (width, height, scrolls) => {
    const page = await fixture.browser.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
    try {
      await wireRoutes(page);
      await page.goto(`${fixture.origin}dock-test?route=/music/daw/daw-demo&theme=classic-midnight`);
      const laneHeader = page.locator('[data-daw-lane] > div').first();
      await laneHeader.waitFor();
      const overflow = await page.locator('.port-studio-bar').evaluate((bar) => bar.parentElement.scrollHeight - bar.parentElement.clientHeight);
      expect(overflow > 0).toBe(scrolls);
      await page.locator('.port-studio-bar').hover({ position: { x: 5, y: 5 } });
      await page.mouse.wheel(0, 1000);
      await expect.poll(async () => {
        const lane = await laneHeader.boundingBox();
        return lane.y >= 0 && lane.y + lane.height <= height;
      }).toBe(true);
    } finally {
      await page.close();
    }
  }, 30000);

  it('renders DashboardDockView with reusable split panes and zero overflow', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    try {
      await wireRoutes(page);
      await page.goto(`${fixture.origin}dock-test?route=/dashboard-dock&theme=classic-midnight`);
      await page.getByRole('tab', { name: 'System Health' }).waitFor();
      await expect.poll(async () => page.evaluate(() => {
        const rights = [...document.querySelectorAll('[data-pane-id]')].map((el) => el.getBoundingClientRect().right);
        return Math.max(0, ...rights);
      })).toBeGreaterThanOrEqual(1410);
      const metrics = await page.evaluate(() => ({
        docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        docOverflowY: document.documentElement.scrollHeight - document.documentElement.clientHeight,
        paneCount: document.querySelectorAll('[data-pane-id]').length,
      }));
      expect(metrics.docOverflowX).toBeLessThanOrEqual(1);
      expect(metrics.docOverflowY).toBeLessThanOrEqual(1);
      expect(metrics.paneCount).toBe(4);
      if (process.env.PORTOS_DOCK_SCREENSHOTS) {
        await mkdir(process.env.PORTOS_DOCK_SCREENSHOTS, { recursive: true });
        await page.screenshot({ path: join(process.env.PORTOS_DOCK_SCREENSHOTS, 'dashboard-dock-midnight.png') });
      }
    } finally {
      await page.close();
    }
  }, 30000);
  async function openDashboardViewMenu(page) {
    const trigger = page.getByRole('button', { name: 'Dashboard view options' });
    await trigger.waitFor({ timeout: 8000 });
    await trigger.click();
    return page.getByRole('group', { name: 'Dashboard view menu' });
  }

  async function selectDashboardView(page, name) {
    const menu = await openDashboardViewMenu(page);
    await menu.getByRole('button', { name, exact: true }).click({ timeout: 8000 });
  }

  it('keeps the Dashboard header flush, groups Everything into tabs, and falls back to grid on narrow screens', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1440, height: 740 }, reducedMotion: 'reduce' });
    try {
      await wireRoutes(page);
      await page.goto(`${fixture.origin}dock-test?route=/dashboard&theme=black-ice-terminal`, { waitUntil: 'domcontentloaded' });
      const header = page.getByRole('heading', { name: 'Dashboard', exact: true });
      const headerGeometry = () => header.evaluate((el) => {
        const bounds = el.closest('.border-b').getBoundingClientRect();
        return [bounds.x, bounds.y, bounds.width];
      });
      await page.getByRole('button', { name: 'Dashboard view options' }).waitFor({ timeout: 8000 });
      expect(await headerGeometry()).toEqual([0, 0, 1440]);
      await selectDashboardView(page, 'Dock view');
      const dock = page.locator('[aria-label="Dashboard dock workspace"]');
      await dock.waitFor({ timeout: 8000 });
      expect(await headerGeometry()).toEqual([0, 0, 1440]);
      await expect.poll(() => dock.locator('[data-pane-id]').count()).toBeLessThan(8);
      expect(await dock.locator('[data-pane-id]').count()).toBeGreaterThan(1);
      const divider = dock.getByRole('separator').and(page.locator('[aria-orientation="vertical"]')).first();
      await divider.waitFor({ timeout: 3000 });
      const dividerBefore = await divider.getAttribute('aria-valuenow');
      await divider.press('ArrowRight');
      await expect.poll(() => divider.getAttribute('aria-valuenow')).not.toBe(dividerBefore);

      const overflow = dock.locator('[data-pane-id="more-widgets"]');
      const tabs = overflow.getByRole('tab');
      expect(await tabs.count()).toBeGreaterThan(1);
      const moved = await tabs.last().textContent();
      // The pane keeps reflowing for a few frames after the divider nudge, so boxes read earlier
      // go stale. hover() waits for a stable, unobscured tab, so mouse.down() lands on it; the drop
      // point is then re-read once the drag is armed.
      await tabs.last().hover();
      const start = await tabs.last().boundingBox();
      await page.mouse.down();
      await page.mouse.move(start.x + start.width / 2 - 12, start.y + start.height / 2, { steps: 3 });
      const target = await tabs.first().boundingBox();
      await page.mouse.move(target.x + target.width * 0.3, target.y + target.height / 2, { steps: 10 });
      await page.mouse.up();
      await expect.poll(() => tabs.first().textContent()).toBe(moved);
      await tabs.first().click();
      expect(await tabs.first().getAttribute('aria-selected')).toBe('true');
      const bounds = await dock.boundingBox();
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(740);
      const minHeight = await dock.locator('[data-pane-id]').evaluateAll((panes) =>
        Math.min(...panes.map((pane) => pane.getBoundingClientRect().height)));
      expect(minHeight).toBeGreaterThan(120);

      if (process.env.PORTOS_DOCK_SCREENSHOTS) {
        await mkdir(process.env.PORTOS_DOCK_SCREENSHOTS, { recursive: true });
        await page.screenshot({ path: join(process.env.PORTOS_DOCK_SCREENSHOTS, 'dashboard-everything-terminal.png') });
      }
      await page.setViewportSize({ width: 390, height: 780 });
      await dock.waitFor({ state: 'detached' });
      expect(await headerGeometry()).toEqual([0, 0, 390]);
      const narrowViewMenu = await openDashboardViewMenu(page);
      expect(await narrowViewMenu.getByRole('button', { name: 'Dock view', exact: true }).count()).toBe(0);
      expect(await narrowViewMenu.getByRole('button', { name: 'Grid view', exact: true }).count()).toBe(0);
      await page.keyboard.press('Escape');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

      await page.setViewportSize({ width: 1440, height: 740 });
      await dock.waitFor({ timeout: 8000 });
      expect(await tabs.first().textContent()).toBe(moved);
      expect(await tabs.first().getAttribute('aria-selected')).toBe('true');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await dock.waitFor({ timeout: 8000 });
      await expect.poll(() => tabs.first().textContent()).toBe(moved);
      expect(await tabs.first().getAttribute('aria-selected')).toBe('true');
    } finally {
      await page.close();
    }
  }, 30000);

  it('shows the curated Dock flush under its page-header menu and keeps the sidebar compact', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1512, height: 850 }, reducedMotion: 'reduce' });
    try {
      await wireRoutes(page, { dashboardPreview: true });
      await page.addInitScript(() => localStorage.setItem('portos-nav-pinned', JSON.stringify(['/cos/tasks', '/music/daw'])));
      await page.goto(`${fixture.origin}dock-test?route=/dashboard&theme=lumen-glass-day&sidebar=1`, { waitUntil: 'domcontentloaded' });
      await selectDashboardView(page, 'Dock view');
      await page.getByPlaceholder('Thought, URL, or YouTube link...').waitFor({ timeout: 8000 });
      await page.getByRole('region', { name: 'Daily recommendations' }).getByText('Set a focus for today', { exact: true }).waitFor({ timeout: 8000 });
      await page.getByText('Review pending changes', { exact: true }).waitFor({ timeout: 8000 });
      await page.getByText('idle', { exact: true }).waitFor({ timeout: 8000 });
      const menu = page.getByRole('button', { name: 'Dashboard dock layout' });
      // The body drops its grid-mode padding as Dock mounts; the dock re-fits on the next
      // ResizeObserver tick, so wait for panes to reach the header edges before measuring.
      await page.waitForFunction(() => {
        const header = document.querySelector('[aria-label="Dashboard dock layout"]')?.closest('.border-b')?.getBoundingClientRect();
        const rects = [...document.querySelectorAll('[data-pane-id]')].map((el) => el.getBoundingClientRect());
        return header && rects.length === 6
          && Math.round(Math.min(...rects.map(({ left }) => left))) === Math.round(header.left)
          && Math.round(Math.min(...rects.map(({ top }) => top))) === Math.round(header.bottom)
          && Math.round(Math.max(...rects.map(({ right }) => right))) === Math.round(header.right);
      }, undefined, { timeout: 8000 });
      const geometry = await menu.evaluate((button) => {
        const aside = document.getElementById('app-sidebar');
        const header = button.closest('.border-b').getBoundingClientRect();
        const paneRects = [...document.querySelectorAll('[data-pane-id]')].map((el) => el.getBoundingClientRect());
        return {
          inPageHeader: button.closest('.border-b').querySelector('h1')?.textContent,
          left: Math.min(...paneRects.map(({ left }) => left)),
          top: Math.min(...paneRects.map(({ top }) => top)),
          right: Math.max(...paneRects.map(({ right }) => right)),
          bottom: Math.max(...paneRects.map(({ bottom }) => bottom)),
          header: [header.left, header.bottom, header.right],
          sidebarHeaderHeight: aside.firstElementChild.getBoundingClientRect().height,
          count: paneRects.length,
        };
      });
      expect(geometry.inPageHeader).toBe('Dashboard');
      expect([geometry.left, geometry.top, geometry.right].map(Math.round)).toEqual(geometry.header);
      expect(Math.round(geometry.bottom)).toBe(850);
      expect(geometry.count).toBe(6);
      expect(geometry.sidebarHeaderHeight).toBeLessThanOrEqual(50);
      expect(await page.getByText(/Drag tabs to group|Product recommendations only/).count()).toBe(0);
      await menu.click();
      await page.getByRole('menuitemradio', { name: 'Match Everything arrangement' }).waitFor({ timeout: 3000 });
      await page.keyboard.press('Escape');
      if (process.env.PORTOS_DOCK_SCREENSHOTS) {
        await mkdir(process.env.PORTOS_DOCK_SCREENSHOTS, { recursive: true });
        await page.screenshot({ path: join(process.env.PORTOS_DOCK_SCREENSHOTS, 'PortOS-dashboard-dock-preview.png') });
      }
    } finally {
      await page.close();
    }
  }, 30000);

  it('restores the selected dashboard arrangement, view, and separate Dock preset on reload', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1440, height: 800 }, reducedMotion: 'reduce' });
    try {
      await wireRoutes(page, { dashboardPreview: true });
      await page.goto(`${fixture.origin}dock-test?route=/dashboard`, { waitUntil: 'domcontentloaded' });
      const selectArrangement = async (from, to) => {
        await page.getByRole('button', { name: `Dashboard layout: ${from}` }).click({ timeout: 8000 });
        const saved = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/dashboard/layouts/active'
          && response.ok() && response.request().postDataJSON().id === (to === 'Everything' ? 'default' : 'focus'));
        await page.getByRole('group', { name: 'Dashboard layout menu' }).getByRole('button', { name: to, exact: true }).click({ timeout: 5000 });
        await saved;
        await page.getByRole('button', { name: `Dashboard layout: ${to}` }).waitFor({ timeout: 8000 });
      };
      const dock = page.locator('[aria-label="Dashboard dock workspace"]');
      const dockMenu = page.getByRole('button', { name: 'Dashboard dock layout' });
      const twoColumns = page.getByRole('menuitemradio', { name: 'Two tabbed columns' });
      await selectArrangement('Everything', 'Focus');
      await selectDashboardView(page, 'Dock view');
      await dockMenu.click();
      await page.getByRole('menuitemradio', { name: 'Match Focus arrangement' }).waitFor();
      await twoColumns.click();
      // Confirm the preset was applied to Focus before switching away.
      await expect.poll(() => page.evaluate(() => {
        const saved = localStorage.getItem('portos.dock.dashboard-focus.v1');
        return saved ? JSON.parse(saved).presetId : null;
      })).toBe('cols-2');

      await selectArrangement('Focus', 'Everything');
      await dockMenu.click();
      expect(await page.getByRole('menuitemradio', { name: 'Match Everything arrangement' }).getAttribute('aria-checked')).toBe('true');
      await page.keyboard.press('Escape');
      await selectArrangement('Everything', 'Focus');
      await selectDashboardView(page, 'Grid view');

      // Omit the local same-day override so the selection must come from the instance.
      await page.evaluate(() => {
        for (const key of Object.keys(localStorage)) {
          if (key.startsWith('dashboard:userPick:')) localStorage.removeItem(key);
        }
      });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: 'Dashboard layout: Focus' }).waitFor({ timeout: 8000 });
      expect(await dock.count()).toBe(0);
      await selectDashboardView(page, 'Dock view');

      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: 'Dashboard layout: Focus' }).waitFor({ timeout: 8000 });
      const reloadedViewMenu = await openDashboardViewMenu(page);
      await reloadedViewMenu.getByRole('button', { name: 'Grid view', exact: true }).waitFor({ timeout: 8000 });
      await page.keyboard.press('Escape');
      await dockMenu.click();
      await page.getByRole('menuitemradio', { name: 'Match Focus arrangement' }).waitFor();
      await expect.poll(() => twoColumns.getAttribute('aria-checked')).toBe('true');
    } finally {
      await page.close();
    }
  }, 30000);

});
