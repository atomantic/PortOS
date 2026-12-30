// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'vite';
import react from '../../vite.react.js';
import { chromium } from 'playwright-core';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../test/browserFixture.js';
import { resolveTestChrome } from '../../../scripts/lib/testChrome.js';
import { ASYNC_UTIL_TIMEOUT_MS } from '../test/timeouts.js';

const chrome = resolveTestChrome();
const root = join(import.meta.dirname, '../..');
const usage = {
  totalSessions: 12, totalMessages: 120, totalTokens: { input: 12000, output: 4000 },
  last7Days: [], hourlyActivity: Array(24).fill(0), topProviders: [], topModels: [],
  coverage: { instanceCount: 2, missingInstances: [], notSyncingInstances: ['Synthetic peer'], incompleteMonths: [],
    classificationUnreported: [], transcriptUnreported: [] },
  fleet: { instances: [
    { instanceId: 'self', name: 'Local', self: true, usesSubscriptions: true, totals: { sessions: 4, messages: 4, tokensIn: 100, tokensOut: 200, estimatedCost: 1 } },
    { instanceId: 'synthetic-peer', name: 'Synthetic peer', usesSubscriptions: true, totals: { sessions: 8, messages: 8, tokensIn: 200, tokensOut: 400, estimatedCost: 2 } },
  ] },
  report: { providers: [{ id: 'example', name: 'Example provider', sessions: 12, tokensIn: 12000, tokensOut: 4000, estimatedCost: 0.12, source: 'measured', models: [{ model: 'example-long-model-name-for-card-layout-verification', sessions: 12, tokensIn: 12000, tokensOut: 4000, estimatedCost: 0.12 }] }], totals: { estimatedCost: 0, source: 'estimate' } },
};
const responses = {
  '/cos': { running: false, config: { avatarStyle: 'svg' }, stats: {} },
  '/cos/tasks': { user: [], cos: [] },
  '/cos/agents': [],
  '/cos/agents/completed': { items: [], total: 0, nextCursor: null },
  '/cos/health': { issues: [] },
  '/cos/activity/today': { isRunning: false, stats: { completed: 0 } },
  '/cos/learning': null,
  '/cos/learning/durations': null,
  '/providers/status': { providers: {} },
  '/cos/learning/summary': null,
  '/cos/budget-usage': { usage: {} },
  '/cos/insights': { insights: [] },
  '/avatar/rigged': { records: [] },
  '/providers': { providers: [] },
  '/apps': [],
  '/instances': { peers: [] },
  '/settings/features': { features: [] },
  // The storage tab scans on arrival.
  '/system-resources/reclaim/scan': { generatedAt: '2026-01-01T00:00:00.000Z', categories: [], safeBytes: 0, unavailable: [], explanations: [] },
  '/code-animation/jobs': { items: [], total: 0, counts: { running: 0, completed: 0 }, nextCursor: null },
  '/usage': usage,
  '/usage/backfill': { status: 'idle' },
  '/usage/rolling-cost': { windowDays: 30, instanceCount: 1, series: [], points: [] },
  '/usage/claude-code/models': { filesScanned: 0, models: [], totals: {} },
  '/usage/providers': { providers: [...['claude', 'agy', 'codex', 'grok'].map(family => ({
    family, label: `Example ${family}`, supported: true, fetchedAt: '2026-01-01T00:00:00.000Z',
    limits: [{ key: 'week', label: 'Weekly usage', percentUsed: 40, percentRemaining: 60 }],
  })), { family: 'codex', label: 'Example codex', supported: true, fetchedAt: '2026-01-02T00:00:00.000Z',
    origin: { self: false, instanceId: 'synthetic-peer', name: 'syntheticpeername'.repeat(6) },
    limits: [{ key: 'week', label: 'Weekly usage', percentUsed: 60, percentRemaining: 40 }] },
  { family: 'codex', label: 'Example codex', supported: true, fetchedAt: '2026-01-01T12:00:00.000Z',
    origin: { self: false, instanceId: 'synthetic-peer-two', name: 'anotherunbrokenpeername'.repeat(6) },
    limits: [{ key: 'session', label: 'Session usage', percentUsed: 30, percentRemaining: 70 }] },
  { family: 'codex', label: 'Example codex', supported: true, fetchedAt: '2025-12-20T00:00:00.000Z',
    origin: { self: false, instanceId: 'synthetic-offline-peer', name: 'synthetic-offline-peer' }, quotaStatus: 'expired',
    limits: [], error: 'Every window in this reading has since reset — refresh for a current one.' }] },
  '/html-pages/models': {
    models: [{ backend: 'example', runtimeLabel: 'Example runtime', modelId: 'example-model' }],
    defaultPages: ['Example brief one.', 'Example brief two.', 'Example brief three.'],
    promptParts: { before: 'Before. ', after: ' After.' }, briefMaxChars: 2000, pageCountMax: 6,
  },
  '/html-pages/runs': Array.from({ length: 24 }, (_, i) => ({
    id: `run-${i}`, modelId: `example-model-${i}`, backend: 'example', status: 'complete', pageCount: 3, pages: [],
    createdAt: '2026-01-01T00:00:00.000Z', startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:01:00.000Z',
  })),
};

// Real route components and Tailwind, synthetic API only. Layout's classification
// test covers its main; this models the available space beside the global rail.
describe.skipIf(!chrome)('routed page chrome and content geometry', () => {
  let fixture;
  beforeAll(async () => {
    fixture = await startBrowserFixture({ name: 'page-layout', createServer, chromium,
      launchOptions: { executablePath: chrome, args: ['--mute-audio'] },
      // Cold compilation belongs to the fixture's bounded warmup phase, not
      // a geometry assertion's interaction timeout.
      warmup: async (page, origin) => {
        await page.route('**/api/**', route => {
          const key = new URL(route.request().url()).pathname.slice(4);
          return route.fulfill({ json: Object.hasOwn(responses, key) ? responses[key] : {} });
        });
        await page.goto(`${origin}layout-test?route=/code-animation/gallery`, { waitUntil: 'domcontentloaded' });
        await page.locator('h1').waitFor();
      },
      viteConfig: temp => ({
        configFile: false, root, cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: {
          entries: ['src/pages/ChiefOfStaff.jsx', 'src/pages/CodeAnimation.jsx', 'src/pages/UsagePage.jsx', 'src/pages/SystemHealthPage.jsx', 'src/pages/HtmlPages.jsx'],
          include: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime'],
        },
        plugins: [react(), {
          name: 'page-layout-fixture', enforce: 'pre',
          resolveId(id) {
            if (id === '/layout-fixture.jsx') return '\0layout-fixture.jsx';
            if (/\/services\/socket(?:\.js)?$/.test(id)) return '\0layout-socket';
          },
          load(id) {
            if (id === '\0layout-socket') return 'export default { connected: false, on() {}, off() {}, emit() {} };';
            if (id !== '\0layout-fixture.jsx') return;
            return `
              import React, { useState } from 'react';
              import { createRoot } from 'react-dom/client';
              import { MemoryRouter, Routes, Route } from '/src/lib/router/index.js';
              import ChiefOfStaff from '/src/pages/ChiefOfStaff.jsx';
              import CodeAnimation from '/src/pages/CodeAnimation.jsx';
              import UsagePage from '/src/pages/UsagePage.jsx';
              import SystemHealthPage from '/src/pages/SystemHealthPage.jsx';
              import HtmlPages from '/src/pages/HtmlPages.jsx';
              import Brain from '/src/pages/Brain.jsx';
              import Models from '/src/pages/Models.jsx';
              import AppDetail from '/src/pages/AppDetail.jsx';
              import TabPills from '/src/components/ui/TabPills.jsx';
              import { Users, MapPin, Package } from '/src/components/icons/index.js';
              import '/src/index.css';
              const path = new URLSearchParams(location.search).get('route') || '/cos/agents';
              const rail = innerWidth >= 768 ? 256 : 0;
              const h = React.createElement;
              const tabs = Array.from({length: 12}, (_, i) => ({id: String(i), label: 'Example section ' + i}));
              const compactThreeIconTabs = [
                { id: 'overview', label: 'Overview', icon: Users },
                { id: 'destinations', label: 'Comprehensive Regional Destinations', icon: MapPin },
                { id: 'inventory', label: 'Extended Supply Chain Inventory', icon: Package },
              ];
              function OverflowingTabs() {
                const [activeTab, onChange] = useState(new URLSearchParams(location.search).get('selected'));
                return h('div', { style: {height: '200dvh', width: 440, paddingTop: 120} },
                  h(TabPills, {tabs, activeTab, onChange}));
              }
              function CompactThreeIconTabs() {
                const [activeTab, onChange] = useState('overview');
                return h('div', { style: { width: '100%', padding: 12 } },
                  h(TabPills, { tabs: compactThreeIconTabs, activeTab, onChange, ariaLabel: 'Three icon tabs' }));
              }
              createRoot(document.getElementById('root')).render(
                h(MemoryRouter, { initialEntries: [path] },
                  h('main', { id: 'fixture-main', style: {height: '100dvh', marginLeft: rail, width: 'calc(100% - ' + rail + 'px)'},
                    // Every fixture route renders in FullWidthMain (App.jsx).
                    className: path === '/overflowing-tabs' ? 'relative overflow-auto' : 'relative overflow-hidden' },
                    h(Routes, null,
                      h(Route, { path: '/cos/:tab', element: h(ChiefOfStaff) }),
                      h(Route, { path: '/code-animation/gallery', element: h(CodeAnimation) }),
                      h(Route, { path: '/devtools/usage', element: h(UsagePage) }),
                      h(Route, { path: '/system-resources/:tab', element: h(SystemHealthPage) }),
                      h(Route, { path: '/html-pages/runs', element: h(HtmlPages) }),
                      h(Route, { path: '/brain/:tab', element: h(Brain) }),
                      h(Route, { path: '/models/llms-runtimes', element: h(Models, {fixedTab: 'llms-runtimes'}) }),
                      h(Route, { path: '/apps/:appId/:tab', element: h(AppDetail) }),
                      h(Route, { path: '/overflowing-tabs', element: h(OverflowingTabs) }),
                      h(Route, { path: '/compact-three-icon-tabs', element: h(CompactThreeIconTabs) })))));

            `;
          },
          configureServer(vite) {
            vite.middlewares.use('/layout-test', async (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(await vite.transformIndexHtml('/layout-test', '<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module" src="/layout-fixture.jsx"></script>'));
            });
          },
        }], server: { host: '127.0.0.1', port: 0 },
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);
  afterAll(() => fixture?.close());

  const tabIsInsideStrip = tab => tab.evaluate(element => {
    const strip = element.parentElement;
    const left = strip.getBoundingClientRect().left + strip.clientLeft;
    const bounds = element.getBoundingClientRect();
    return bounds.left >= left - 1 && bounds.right <= left + strip.clientWidth + 1;
  });

  it.each(['0', '6', '11'])('reveals selected tab %s in an overflowing strip on load', async selected => {
    const page = await fixture.browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await page.goto(`${fixture.origin}layout-test?route=/overflowing-tabs&selected=${selected}`);
      const tab = page.getByRole('tab', { selected: true, name: `Example section ${selected}`, exact: true });
      expect(await tabIsInsideStrip(tab)).toBe(true);
      const bar = page.getByRole('tablist').locator('..');
      expect(await bar.getByRole('button', { name: 'Scroll tabs left' }).count()).toBe(selected === '0' ? 0 : 1);
      expect(await bar.getByRole('button', { name: 'Scroll tabs right' }).count()).toBe(selected === '11' ? 0 : 1);
    } finally { await page.close(); }
  });

  it('opens /brain/config with the active link fully inside the grouped nav at desktop width', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await page.route('**/api/**', route => route.fulfill({ json: {} }));
      await page.goto(`${fixture.origin}layout-test?route=/brain/config`);
      const nav = page.getByRole('navigation', { name: 'Brain sections', exact: true });
      const activeLink = nav.getByRole('link', { name: 'Config', exact: true });
      await activeLink.waitFor();
      expect(await activeLink.getAttribute('aria-current')).toBe('page');
      const geometry = await nav.evaluate((navEl) => {
        const link = navEl.querySelector('a[aria-current="page"]');
        const navRect = navEl.getBoundingClientRect();
        const linkRect = link.getBoundingClientRect();
        return {
          inside: linkRect.left >= navRect.left - 1 && linkRect.right <= navRect.right + 1,
          scrollWidth: navEl.scrollWidth,
          clientWidth: navEl.clientWidth,
        };
      });
      expect(geometry.inside).toBe(true);
      expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth + 1);
    } finally { await page.close(); }
  });

  it.each([
    ['/cos/dashboard', 'Chief of Staff sections'],
    ['/brain/inbox', 'Brain sections'],
  ])('renders %s GroupedRouteTabsHeader in a single desktop row at 1280px with accessible sibling menus', async (routePath, navName) => {
    const page = await fixture.browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
    try {
      await page.route('**/api/**', route => {
        const key = new URL(route.request().url()).pathname.slice(4);
        return route.fulfill({ json: Object.hasOwn(responses, key) ? responses[key] : {} });
      });
      await page.goto(`${fixture.origin}layout-test?route=${encodeURIComponent(routePath)}`, { waitUntil: 'domcontentloaded' });
      const nav = page.getByRole('navigation', { name: navName, exact: true });
      await nav.locator('a[aria-current="page"]').waitFor();
      const rowMetrics = await nav.evaluate((navEl) => {
        const items = [...navEl.querySelectorAll('a, button')].filter((el) => el.getBoundingClientRect().width > 0);
        const tops = items.map((el) => Math.round(el.getBoundingClientRect().top));
        return {
          count: items.length,
          maxTopSpread: Math.max(...tops) - Math.min(...tops),
          navHeight: Math.round(navEl.getBoundingClientRect().height),
        };
      });
      expect(rowMetrics.count).toBeGreaterThan(1);
      expect(rowMetrics.maxTopSpread).toBeLessThanOrEqual(2);
      expect(rowMetrics.navHeight).toBeLessThanOrEqual(56);

      const trigger = nav.getByRole('button').first();
      await trigger.click();
      const menu = page.getByRole('menu');
      await menu.waitFor();
      expect(await menu.getByRole('menuitem').count()).toBeGreaterThan(0);
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'detached' });
      expect(await page.getByRole('menu').count()).toBe(0);
    } finally { await page.close(); }
  });

  it.each([
    ['dashboard', 1280, 800, true],
    ['dashboard', 390, 844, true],
    ['dashboard', 320, 568, true],
    ['tasks', 1280, 800, true],
    ['dashboard', 1280, 800, false],
    ['dashboard', 320, 568, false],
    ['tasks', 1280, 800, false],
  ])('fits CoS %s controls at %sx%s when running is %s', async (tab, width, height, running) => {
    const page = await fixture.browser.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
    try {
      await page.route('**/api/**', route => {
        const key = new URL(route.request().url()).pathname.slice(4);
        const json = key === '/cos'
          ? { ...responses[key], running, stats: { tasksCompleted: 12345 } }
          : Object.hasOwn(responses, key) ? responses[key] : {};
        return route.fulfill({ json });
      });
      await page.goto(`${fixture.origin}layout-test?route=/cos/${tab}`, { waitUntil: 'domcontentloaded' });
      if (tab === 'dashboard' && width === 1280) {
        await page.getByRole('button', { name: 'Collapse Call rail' }).waitFor();
      }
      const group = page.getByRole('group', { name: 'Chief of Staff controls', exact: true });
      await group.waitFor();
      const actions = running ? ['Pause Chief of Staff scheduling', 'Stop Chief of Staff agent'] : ['Start Chief of Staff agent'];
      const [first, second] = await Promise.all(actions.map(name => group.getByRole('button', { name }).boundingBox()));
      const bounds = await group.boundingBox();
      const layout = await group.evaluate(el => {
        const layout = el.parentElement;
        return {
          scrollWidth: layout.scrollWidth,
          clientWidth: layout.clientWidth,
          pageScrollWidth: document.documentElement.scrollWidth,
        };
      });

      expect(layout.scrollWidth).toBe(layout.clientWidth);
      expect(layout.pageScrollWidth).toBe(width);
      expect(first.x).toBeCloseTo(bounds.x, 0);
      if (running) {
        expect(second.y).toBeCloseTo(first.y, 0);
        expect(second.x).toBeGreaterThan(first.x + first.width);
        expect(second.x + second.width).toBeCloseTo(bounds.x + bounds.width, 0);
      } else {
        expect(first.width).toBeCloseTo(bounds.width, 0);
      }

      const learning = await page.getByRole('button', { name: /^Learning:/ }).boundingBox();
      const done = await page.getByRole('group', { name: 'Done: 12,345' }).boundingBox();
      if (tab === 'dashboard' && width === 1280) {
        expect(learning.y).toBeCloseTo(done.y, 0);
        const statusRow = page.getByRole('region', { name: 'Chief of Staff status', exact: true });
        const status = await statusRow.getByText(running ? 'Running' : 'Stopped', { exact: true }).boundingBox();
        expect(status.y).toBeGreaterThanOrEqual(bounds.y);
        expect(status.y + status.height).toBeLessThanOrEqual(bounds.y + bounds.height);
      } else if (tab === 'tasks') {
        expect(learning.width).toBeCloseTo(bounds.width, 0);
        expect(learning.y + learning.height).toBeLessThan(bounds.y);
      } else {
        expect(learning.width).toBeCloseTo(bounds.width, 0);
      }
    } finally { await page.close(); }
  });

  it('keeps multi-tab strips scrollable and labeled at 375px phone width with edge fades and conditional chevrons', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 375, height: 812 }, reducedMotion: 'reduce' });
    try {
      await page.route('**/api/**', route => route.fulfill({ json: {} }));
      await page.goto(`${fixture.origin}layout-test?route=/overflowing-tabs&selected=6`, { waitUntil: 'domcontentloaded' });
      expect(await page.getByRole('combobox').count()).toBe(0);
      const tab = page.getByRole('tab', { selected: true, name: 'Example section 6', exact: true });
      await tab.waitFor();
      expect(await tabIsInsideStrip(tab)).toBe(true);
      expect(await tab.evaluate((el) => el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
      const strip = page.getByRole('tablist');
      expect(await strip.getAttribute('data-scroll-fade')).toBe('both');
      const bar = strip.locator('..');
      expect(await bar.getByRole('button', { name: 'Scroll tabs left' }).count()).toBe(1);
      expect(await bar.getByRole('button', { name: 'Scroll tabs right' }).count()).toBe(1);
    } finally { await page.close(); }
  });

  it('keeps all 3 long icon tab labels visible at 375px with conditional right chevron and zero oscillation', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 375, height: 812 }, reducedMotion: 'reduce' });
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });
    try {
      await page.goto(`${fixture.origin}layout-test?route=/compact-three-icon-tabs`, { waitUntil: 'domcontentloaded' });
      const strip = page.getByRole('tablist', { name: 'Three icon tabs', exact: true });
      await strip.waitFor();

      // Sample across multiple animation frames to verify all labels stay visible with zero layout oscillation
      const frames = await strip.evaluate(async (stripEl) => {
        const samples = [];
        for (let i = 0; i < 6; i++) {
          await new Promise((resolve) => requestAnimationFrame(resolve));
          const buttons = [...stripEl.querySelectorAll('[role="tab"]')];
          const spans = buttons.map((btn) => btn.querySelector('span'));
          samples.push({
            widths: buttons.map((btn) => Math.round(btn.getBoundingClientRect().width)),
            tops: buttons.map((btn) => Math.round(btn.getBoundingClientRect().top)),
            allVisible: spans.every((span) => span.getBoundingClientRect().width > 20),
            scrollFade: stripEl.getAttribute('data-scroll-fade'),
            leftChevrons: stripEl.parentElement.querySelectorAll('button[aria-label="Scroll tabs left"]').length,
            rightChevrons: stripEl.parentElement.querySelectorAll('button[aria-label="Scroll tabs right"]').length,
          });
        }
        return samples;
      });

      expect(errors).toEqual([]);
      for (const frame of frames) {
        expect(frame.allVisible).toBe(true);
        expect(frame.leftChevrons).toBe(0);
        expect(frame.rightChevrons).toBe(1);
        expect(frame.scrollFade).toBe('right');
        expect(Math.max(...frame.tops) - Math.min(...frame.tops)).toBeLessThanOrEqual(2);
      }
      // Every frame must match the first frame (zero layout oscillation)
      for (const frame of frames.slice(1)) {
        expect(frame.widths).toEqual(frames[0].widths);
      }
    } finally { await page.close(); }
  });

  it('closes an open desktop GroupedRouteTabsHeader menu when resizing below sm so only the mobile select is visible', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
    try {
      await page.route('**/api/**', route => {
        const key = new URL(route.request().url()).pathname.slice(4);
        return route.fulfill({ json: Object.hasOwn(responses, key) ? responses[key] : {} });
      });
      await page.goto(`${fixture.origin}layout-test?route=/cos/dashboard`, { waitUntil: 'domcontentloaded' });
      const nav = page.getByRole('navigation', { name: 'Chief of Staff sections', exact: true });
      await nav.locator('a[aria-current="page"]').waitFor();

      const trigger = nav.getByRole('button').first();
      await trigger.click();
      await page.getByRole('menu').waitFor();
      expect(await page.getByRole('menu').count()).toBe(1);

      // Resize below `sm` (640px): the portal unmounts and focus moves to the select.
      await page.setViewportSize({ width: 375, height: 812 });
      await expect.poll(() => page.locator('[role="menu"]').count()).toBe(0);

      const mobileState = await nav.evaluate((navEl) => {
        const select = navEl.querySelector('select');
        const desktopControls = [...navEl.querySelectorAll('a, button')].filter((el) => el.getBoundingClientRect().width > 0 && getComputedStyle(el).visibility !== 'hidden');
        return {
          selectVisible: Boolean(select) && select.getBoundingClientRect().width > 0 && select.getBoundingClientRect().height >= 44,
          visibleDesktopControls: desktopControls.length,
        };
      });
      expect(mobileState.selectVisible).toBe(true);
      expect(mobileState.visibleDesktopControls).toBe(0);
      const select = nav.getByRole('combobox');
      expect(await select.evaluate(el => document.activeElement === el)).toBe(true);

      // Resizing back to desktop keeps the previously closed menu closed
      await page.setViewportSize({ width: 1280, height: 800 });
      expect(await page.getByRole('menu').count()).toBe(0);
      expect(await trigger.getAttribute('aria-expanded')).toBe('false');
      const active = nav.getByRole('link', { name: 'Dashboard', exact: true });
      expect(await active.evaluate(el => document.activeElement === el)).toBe(true);
    } finally { await page.close(); }
  });

  it('opens /models/llms-runtimes with the selected tab fully inside the strip at desktop width', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await page.route('**/api/**', route => route.fulfill({ json: {} }));
      await page.goto(`${fixture.origin}layout-test?route=/models/llms-runtimes`);
      const nav = page.getByRole('navigation', { name: 'Models sections', exact: true });
      const selected = nav.getByRole('link', { name: 'Runtimes', exact: true });
      await selected.waitFor();
      expect(await selected.getAttribute('aria-current')).toBe('page');
      const geometry = await nav.evaluate(el => {
        const link = el.querySelector('a[aria-current="page"]');
        const bounds = el.getBoundingClientRect();
        const selectedBounds = link.getBoundingClientRect();
        return { inside: selectedBounds.left >= bounds.left - 1 && selectedBounds.right <= bounds.right + 1,
          scrollWidth: el.scrollWidth, clientWidth: el.clientWidth };
      });
      expect(geometry.inside).toBe(true);
      expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth + 1);
    } finally { await page.close(); }
  });

  it('groups the actual managed-app routes and falls back to a selected grouped control in a narrow desktop pane and phone', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    try {
      const app = { id: 'portos-default', name: 'Example Managed App', type: 'static', repoPath: '/example/repo', pm2ProcessNames: [], processes: [], hasSubmodules: true, overallStatus: 'online' };
      await page.route('**/api/**', route => {
        const key = new URL(route.request().url()).pathname.slice(4);
        const json = key === '/apps/portos-default' ? app
          : key === '/apps/portos-default/documents' ? { documents: [] }
          : key === '/cos/automation-optimizer' ? { settings: { excludedAppIds: [] }, maintainer: { effective: false }, apps: [], runs: [] }
          : Object.hasOwn(responses, key) ? responses[key] : {};
        return route.fulfill({ json });
      });
      await page.goto(`${fixture.origin}layout-test?route=/apps/portos-default/overview`);
      const nav = page.getByRole('navigation', { name: 'App sections', exact: true });
      const overview = nav.getByRole('link', { name: 'Overview', exact: true });
      await overview.waitFor();
      await page.getByRole('heading', { name: 'Repository Path', level: 2 }).waitFor();
      expect(await overview.getAttribute('aria-current')).toBe('page');
      expect(await nav.getByRole('link', { name: 'Update', exact: true }).count()).toBe(1);
      const resources = nav.getByRole('button', { name: 'Resources', exact: true });
      await resources.focus();
      await page.keyboard.press('ArrowDown');
      const menu = page.getByRole('menu', { name: 'Resources' });
      const docs = menu.getByRole('menuitem', { name: 'Documents' });
      await docs.waitFor();
      expect(await docs.evaluate(el => document.activeElement === el)).toBe(true);
      expect(await docs.getAttribute('href')).toBe('/apps/portos-default/documents');
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'detached' });
      expect(await resources.evaluate(el => document.activeElement === el)).toBe(true);
      const select = nav.getByRole('combobox', { name: 'App sections' });
      await resources.click();
      await menu.waitFor();
      // Keep the 1440px viewport, shrink only the pane. A hidden portaled menu
      // must close and the current destination stays selected without overflow.
      await page.locator('#fixture-main').evaluate(el => { el.style.width = '340px'; });
      await select.waitFor();
      await menu.waitFor({ state: 'detached' });
      expect(await select.inputValue()).toBe('overview');
      expect(await select.evaluate(el => document.activeElement === el)).toBe(true);
      expect(await nav.getByRole('link').count()).toBe(0);
      expect(await nav.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      expect(await select.evaluate(el => el.getBoundingClientRect().height >= 44)).toBe(true);
      await page.locator('#fixture-main').evaluate(el => { el.style.width = '100%'; el.style.marginLeft = '0'; });
      await overview.waitFor();
      expect(await overview.evaluate(el => document.activeElement === el)).toBe(true);
      await page.setViewportSize({ width: 375, height: 812 });
      await select.waitFor();
      expect(await select.inputValue()).toBe('overview');
      expect(await select.evaluate(el => document.activeElement === el)).toBe(true);
      await select.selectOption('documents');
      await page.getByRole('region', { name: 'Documents', exact: true }).waitFor();
      expect(await nav.getByRole('combobox').inputValue()).toBe('documents');
      await page.getByText('No documents found', { exact: true }).waitFor();
      expect(await nav.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    } finally { await page.close(); }
  });

  it.each(['no-preference', 'reduce'])('reveals keyboard selections without moving the page with motion=%s', async reducedMotion => {
    const page = await fixture.browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion });
    try {
      await page.addInitScript(() => {
        window.tabScrollBehaviors = [];
        const scrollBy = Element.prototype.scrollBy;
        Element.prototype.scrollBy = function (options) {
          window.tabScrollBehaviors.push(options.behavior);
          return scrollBy.call(this, options);
        };
      });
      await page.goto(`${fixture.origin}layout-test?route=/overflowing-tabs&selected=0`);
      const main = page.locator('#fixture-main');
      await main.evaluate(element => { element.scrollTop = 300; });
      const initial = page.getByRole('tab', { name: 'Example section 0', selected: true, exact: true });
      expect(await tabIsInsideStrip(initial)).toBe(true);
      await initial.evaluate(element => element.focus({ preventScroll: true }));
      const strip = page.getByRole('tablist');
      await strip.evaluate(element => {
        window.tabScrollEnded = false;
        element.addEventListener('scrollend', () => { window.tabScrollEnded = true; }, { once: true });
      });
      await page.keyboard.press('End');
      await expect.poll(() => page.evaluate(() => window.tabScrollEnded), {
        message: 'Expected the tab strip to finish scrolling after End',
        timeout: ASYNC_UTIL_TIMEOUT_MS,
      }).toBe(true);
      const selected = page.getByRole('tab', { name: 'Example section 11', selected: true, exact: true });
      expect(await tabIsInsideStrip(selected)).toBe(true);
      expect(await selected.textContent()).toBe('Example section 11');
      expect(await main.evaluate(element => element.scrollTop)).toBe(300);
      expect(await page.evaluate(() => window.tabScrollBehaviors)).toEqual([reducedMotion === 'reduce' ? 'instant' : 'smooth']);

      await strip.locator('..').getByRole('button', { name: 'Scroll tabs left' }).evaluate(button => button.click());
      await expect.poll(() => tabIsInsideStrip(selected)).toBe(false);
      expect(await selected.textContent()).toBe('Example section 11');
      expect(await main.evaluate(element => element.scrollTop)).toBe(300);
    } finally { await page.close(); }
  });

  // avatarStyle covers both FullPanel branches: svg renders inline, cyber is a WebGL canvas avatar.
  it.each([[1280, 800, 'svg'], [1440, 900, 'svg'], [1280, 800, 'cyber']])('keeps the CoS StatusPill clear of the Digital Assistant heading and collapse button on /cos/tasks at %ix%i (avatar %s)', async (width, height, avatarStyle) => {
    const page = await fixture.browser.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
    try {
      await page.route('**/api/**', route => {
        const key = new URL(route.request().url()).pathname.slice(4);
        const json = key === '/cos' ? { ...responses[key], config: { avatarStyle } } : Object.hasOwn(responses, key) ? responses[key] : {};
        return route.fulfill({ json });
      });
      await page.goto(`${fixture.origin}layout-test?route=/cos/tasks`, { waitUntil: 'domcontentloaded' });
      const pill = page.locator('[title][class*="cos-wide:truncate"]');
      const heading = page.getByText('Digital Assistant', { exact: true });
      const collapse = page.getByRole('button', { name: 'Collapse Chief of Staff panel', exact: true });
      // Fail on a missing or hidden element before any geometry comparison can pass vacuously.
      for (const locator of [pill, heading, collapse]) {
        await locator.waitFor({ state: 'visible' });
        expect(await locator.count()).toBe(1);
      }
      const [pillBox, headingBox, collapseBox] = await Promise.all([pill, heading, collapse].map(locator => locator.boundingBox()));
      const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
      expect(overlaps(pillBox, headingBox)).toBe(false);
      expect(overlaps(pillBox, collapseBox)).toBe(false);
      // The pill's bottom edge must sit above the heading's top edge.
      expect(pillBox.y + pillBox.height).toBeLessThanOrEqual(headingBox.y);
    } finally { await page.close(); }
  });

  it('keeps the CoS tasks page free of horizontal overflow at 390px phone width', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
    try {
      await page.route('**/api/**', route => {
        const key = new URL(route.request().url()).pathname.slice(4);
        return route.fulfill({ json: Object.hasOwn(responses, key) ? responses[key] : {} });
      });
      await page.goto(`${fixture.origin}layout-test?route=/cos/tasks`, { waitUntil: 'domcontentloaded' });
      // The Tasks tab starts the mobile panel collapsed, so wait for the always-visible section nav.
      await page.getByRole('navigation', { name: 'Chief of Staff sections', exact: true }).waitFor();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    } finally { await page.close(); }
  });

  it.each([1440, 1024, 390, 320])('keeps chrome flush and card edges inside the scroll body at %i px', async width => {
    const page = await fixture.browser.newPage({ viewport: { width, height: 900 }, reducedMotion: 'reduce' });
    let billed = false;
    const quotaScopes = [];
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== new URL(fixture.origin).origin) return route.abort();
      if (!url.pathname.startsWith('/api/')) return route.continue();
      const key = url.pathname.slice(4);
      if (key === '/usage/fleet-billing' && route.request().method() === 'PUT') {
        const body = route.request().postDataJSON();
        billed = !body.usesSubscriptions;
        return route.fulfill({ json: { ...body, apiBilledInstanceIds: billed ? ['synthetic-peer'] : [] } });
      }
      if (key === '/usage/providers') {
        const scope = url.searchParams.get('scope');
        quotaScopes.push(scope);
        const providers = responses[key].providers.filter(card => !(billed && card.origin?.instanceId === 'synthetic-peer'))
          .filter(card => scope !== 'peers' || card.origin?.self === false);
        return route.fulfill({ json: { providers, federationUnavailable: false, excludedInstanceIds: billed ? ['synthetic-peer'] : [] } });
      }
      return route.fulfill({ json: Object.hasOwn(responses, key) ? responses[key] : {} });
    });
    try {
      for (const path of ['/code-animation/gallery', '/cos/agents', '/system-resources/storage', '/devtools/usage']) {
        await page.goto(`${fixture.origin}layout-test?route=${encodeURIComponent(path)}`, { waitUntil: 'domcontentloaded' });
        await page.locator('h1').waitFor();
        if (path.startsWith('/cos/')) await page.getByRole('navigation', { name: 'Chief of Staff sections' }).waitFor();
        if (path === '/code-animation/gallery') await page.getByText('Animations you generate in Run appear here.').waitFor();
        if (path === '/cos/agents') await page.getByRole('heading', { name: 'Active Agents', exact: true }).waitFor();
        if (path === '/devtools/usage') await page.getByText('Example claude', { exact: true }).first().waitFor();
        expect(await page.getByRole('alert').count(), path).toBe(0);
        const geometry = await page.locator('main').evaluate(main => {
          const shell = main.firstElementChild;
          const [header, nav, body] = shell.children;
          const rect = el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, bottom: r.bottom }; };
          return {
            main: rect(main), header: rect(header), nav: rect(nav), body: rect(body),
            mainWidth: main.clientWidth, mainScrollWidth: main.scrollWidth,
            bodyWidth: body.clientWidth, bodyScrollWidth: body.scrollWidth,
            h1s: main.querySelectorAll('h1').length,
          };
        });
        expect(geometry.h1s, path).toBe(1);
        expect(geometry.header.x, path).toBe(geometry.main.x);
        expect(geometry.header.y, path).toBe(geometry.main.y);
        expect(geometry.header.right, path).toBe(geometry.main.right);
        expect(geometry.nav.x, path).toBe(geometry.main.x);
        expect(geometry.nav.y, path).toBe(geometry.header.bottom);
        expect(geometry.nav.right, path).toBe(geometry.main.right);
        expect(geometry.body.bottom, path).toBeLessThanOrEqual(geometry.main.bottom + 1);
        expect(geometry.mainScrollWidth, path).toBeLessThanOrEqual(geometry.mainWidth + 1);
        expect(geometry.bodyScrollWidth, path).toBeLessThanOrEqual(geometry.bodyWidth + 1);
        if (path === '/devtools/usage') {
          expect(await page.getByText('Usage sync is off for Synthetic peer. Their saved history remains included.').count()).toBe(1);
          expect(await page.getByText(/Partial chart: some instance history/).count()).toBe(0);
          expect(await page.getByRole('heading', { name: 'Example codex', exact: true }).count()).toBe(1);
          expect(await page.getByText('60% used', { exact: true }).count()).toBe(1);
          expect(await page.getByText(/readings from the same provider are assumed to share an account/i).count()).toBe(1);
          expect(await page.getByText(/syntheticpeername|anotherunbrokenpeername/).count()).toBe(0);
          expect(await page.getByText(/Every window in this reading has since reset/).count()).toBe(0);
          const edges = await page.evaluate(() => {
            const body = document.querySelector('main').firstElementChild.lastElementChild;
            const style = getComputedStyle(body);
            const r = body.getBoundingClientRect();
            const cards = [...body.querySelectorAll('.bg-port-card')].filter(el => el.getBoundingClientRect().width > 0);
            return { padding: [style.paddingLeft, style.paddingRight], count: cards.length,
              outside: cards.filter(el => { const c = el.getBoundingClientRect(); return c.x < r.x + parseFloat(style.paddingLeft) - 1 || c.right > r.x + body.clientWidth - parseFloat(style.paddingRight) + 1; }).map(el => el.textContent.slice(0, 80)),
              unbalanced: cards.filter(el => { const s = getComputedStyle(el); return s.paddingLeft !== s.paddingRight; }).length,
              overflowing: cards.filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.textContent.slice(0, 80)),
            };
          });
          expect(edges.padding).toEqual(width < 768 ? ['16px', '16px'] : ['24px', '24px']);
          expect(edges.count).toBeGreaterThan(5);
          expect(edges.outside).toEqual([]);
          expect(edges.unbalanced).toBe(0);
          expect(edges.overflowing).toEqual([]);
          const body = page.locator('main > div > div').last();
          const before = await page.locator('h1').boundingBox();
          await body.evaluate(el => { el.scrollTop = el.scrollHeight; });
          expect((await page.locator('h1').boundingBox()).y).toBe(before.y);
          expect(await body.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
          await body.evaluate(el => { el.scrollTop = 0; });
          const readsBeforeToggle = quotaScopes.length;
          await page.getByRole('switch', { name: 'Count Synthetic peer toward subscription totals' }).click();
          const codexCard = page.getByRole('heading', { name: 'Example codex', exact: true }).locator('..').locator('..');
          await codexCard.getByText('40% used', { exact: true }).waitFor();
          expect(await codexCard.getByText('60% used', { exact: true }).count()).toBe(0);
          await expect.poll(() => quotaScopes.length - readsBeforeToggle, { timeout: 10000 }).toBeGreaterThan(0);
          expect(quotaScopes.slice(readsBeforeToggle).every(scope => scope === 'peers')).toBe(true);
          if (process.env.PORTOS_LAYOUT_SCREENSHOTS) {
            await mkdir(process.env.PORTOS_LAYOUT_SCREENSHOTS, { recursive: true });
            await codexCard.scrollIntoViewIfNeeded();
            await page.screenshot({ path: join(process.env.PORTOS_LAYOUT_SCREENSHOTS, `_usage-quota-${width}.png`) });
          }
        }
        if (process.env.PORTOS_LAYOUT_SCREENSHOTS) {
          if (path === '/devtools/usage') await page.getByText('Usage sync is off for Synthetic peer. Their saved history remains included.').scrollIntoViewIfNeeded();
          await mkdir(process.env.PORTOS_LAYOUT_SCREENSHOTS, { recursive: true });
          await page.screenshot({ path: join(process.env.PORTOS_LAYOUT_SCREENSHOTS, `${path.replaceAll('/', '_')}-${width}.png`) });
        }
      }
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  }, 60000);

  // A page without its own scroll body is clipped by FullWidthMain's overflow and cannot scroll at all.
  it.each([1440, 390])('scrolls a long HTML Pages run list inside its own body at %i px', async width => {
    const page = await fixture.browser.newPage({ viewport: { width, height: 900 }, reducedMotion: 'reduce' });
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== new URL(fixture.origin).origin) return route.abort();
      if (!url.pathname.startsWith('/api/')) return route.continue();
      const key = url.pathname.slice(4);
      return route.fulfill({ json: Object.hasOwn(responses, key) ? responses[key] : {} });
    });
    try {
      await page.goto(`${fixture.origin}layout-test?route=/html-pages/runs`, { waitUntil: 'domcontentloaded' });
      await page.getByText('example-model-23', { exact: true }).waitFor();
      const body = page.locator('main > div > div').last();
      const before = await page.locator('h1').boundingBox();
      expect(await body.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
      await page.mouse.move(width / 2, 800);
      await page.mouse.wheel(0, 4000);
      await expect.poll(() => body.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
      expect((await page.locator('h1').boundingBox()).y).toBe(before.y);
    } finally { await page.close(); }
  }, 60000);
});
