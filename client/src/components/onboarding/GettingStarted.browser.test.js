// @vitest-environment node
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '../../../vite.react.js';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveTestChrome } from '../../../../scripts/lib/testChrome.js';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../test/browserFixture.js';

const chrome = resolveTestChrome();
describe.skipIf(!chrome)('dashboard and permanent setup guide', () => {
  let fixture;
  beforeAll(async () => {
    fixture = await startBrowserFixture({ name: 'getting-started', createServer, chromium,
      launchOptions: { executablePath: chrome }, viteConfig: temp => ({
        configFile: false, root: fileURLToPath(new URL('../../..', import.meta.url)), cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: { entries: ['src/components/onboarding/FirstRunCard.jsx'], include: ['react', 'react-dom/client'] },
        server: { host: '127.0.0.1', port: 0 },
        plugins: [react(), {
          name: 'setup-fixture',
          resolveId(id) { if (id === '/guide-fixture.jsx') return '\0guide-fixture.jsx'; },
          load(id) {
            if (id !== '\0guide-fixture.jsx') return;
            return `
              import React from 'react';
              import { createRoot } from 'react-dom/client';
              import { Link, MemoryRouter, Routes, Route } from '/src/lib/router/index.js';
              import FirstRunCard from '/src/components/onboarding/FirstRunCard.jsx';
              import PasswordRiskWarning from '/src/components/PasswordRiskWarning.jsx';
              import Drawer from '/src/components/Drawer.jsx';
              import Modal from '/src/components/ui/Modal.jsx';
              import GettingStarted from '/src/components/onboarding/GettingStarted.jsx';
              import '/src/index.css';
              const h = React.createElement;
              const at = new URLSearchParams(location.search).get('at') || '/';
              createRoot(document.querySelector('#root')).render(h(MemoryRouter, { initialEntries: [at] },
                h(PasswordRiskWarning, null, h(Routes, null,
                  h(Route, { path: '/', element: h(FirstRunCard) }),
                  h(Route, { path: '/capabilities', element: h(GettingStarted) }),
                  h(Route, { path: '/settings/security', element: h(Link, { to: '/' }, 'Back to dashboard') }),
                  h(Route, { path: '/music-video', element: h(Drawer, { open: at.endsWith('?new=project'),
                    title: 'New music video', onClose: () => {} }) }),
                  h(Route, { path: '/route-modal', element: h(Modal, { open: true, ariaLabel: 'Route modal',
                    zIndexClassName: 'z-[9999]' }, h('button', null, 'Route action')) })))));
            `;
          },
          configureServer(vite) {
            vite.middlewares.use('/setup-test', async (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(await vite.transformIndexHtml('/setup-test', '<meta name="viewport" content="width=device-width"><div id="root"></div><script type="module" src="/guide-fixture.jsx"></script>'));
            });
          },
        }],
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);
  afterAll(() => fixture?.close());

  it.each([
    { width: 1440, height: 900, enabled: true },
    { width: 390, height: 560, enabled: false },
  ])('renders the inline FirstRunCard checklist at $width px without stacking an onboarding modal (password enabled: $enabled)', async ({ width, height, enabled }) => {
    const page = await fixture.browser.newPage({ viewport: { width, height } });
    let finishPasswordCheck;
    const passwordCheck = new Promise(resolve => { finishPasswordCheck = resolve; });
    try {
      await page.route('**/api/**', async route => {
        const { pathname: path } = new URL(route.request().url());
        let body = {};
        if (path.endsWith('/password-risk')) {
          await passwordCheck;
          body = { enabled, revision: 'fixture' };
        }
        if (path.endsWith('/settings')) body = {};
        if (path.endsWith('/capabilities')) {
          body = {
            setup: { total: 2, ready: 0, remaining: 2, complete: false },
            capabilities: [
              { id: 'providers', status: 'unconfigured', setupComplete: false, settingsPath: '/ai/presets' },
              { id: 'network', status: 'unconfigured', setupComplete: false, settingsPath: '/capabilities' },
            ],
          };
        }
        await route.fulfill({ json: body });
      });
      const checking = page.waitForRequest(request => request.url().endsWith('/password-risk'));
      await page.goto(`${fixture.origin}setup-test`);
      await checking;
      expect(await page.getByRole('dialog').count()).toBe(0);
      finishPasswordCheck();
      const warning = page.getByRole('dialog', { name: /Protect this PortOS host/ });
      if (!enabled) {
        await warning.waitFor();
        expect(await page.getByRole('dialog').count()).toBe(1);
        await warning.getByRole('checkbox').check();
        await warning.getByRole('button', { name: 'Accept risk and dismiss' }).click();
      }

      // No stacked onboarding modal opens after or alongside the host password check.
      expect(await page.getByRole('dialog').count()).toBe(0);
      await page.getByRole('heading', { name: 'Where do you want to start?' }).waitFor();
      await page.getByRole('button', { name: /Creative studio/ }).waitFor();
      await page.getByRole('button', { name: /Personal knowledge/ }).waitFor();
      await page.getByRole('button', { name: /Run my machines/ }).waitFor();
      await page.getByRole('button', { name: /Delegate work/ }).waitFor();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    } finally {
      finishPasswordCheck();
      await page.close();
    }
  }, 30000);

  it('routes directly to /settings/security when setting a password from the inline checklist', async () => {
    const page = await fixture.browser.newPage();
    let enabled = false;
    try {
      await page.route('**/api/**', async route => {
        const { pathname } = new URL(route.request().url());
        let body = {};
        if (pathname.endsWith('/password-risk')) body = { enabled, revision: 'fixture' };
        if (pathname.endsWith('/settings')) body = {};
        if (pathname.endsWith('/capabilities')) body = { capabilities: [] };
        await route.fulfill({ json: body });
      });
      await page.goto(`${fixture.origin}setup-test`);
      await page.getByRole('link', { name: 'Set a PortOS password' }).click();
      enabled = true;
      await page.evaluate(() => window.dispatchEvent(new Event('portos:auth-changed')));
      await page.getByRole('link', { name: 'Back to dashboard' }).click();
      await page.getByRole('heading', { name: 'Where do you want to start?' }).waitFor();
      expect(await page.getByRole('dialog').count()).toBe(0);
      expect(await page.getByRole('link', { name: 'Review' }).getAttribute('href')).toBe('/settings/security');
    } finally { await page.close(); }
  }, 30000);

  it.each([
    ['/music-video?new=project', 'New music video'],
    ['/route-modal', 'Route modal'],
  ])('lets the password warning take pointer and keyboard input over %s', async (routePath, name) => {
    const page = await fixture.browser.newPage({ viewport: { width: 390, height: 844 } });
    try {
      await page.route('**/api/auth/password-risk', route => route.fulfill({ json: { enabled: false, revision: 'fixture' } }));
      await page.goto(`${fixture.origin}setup-test?at=${encodeURIComponent(routePath)}`);
      const routeOverlay = page.getByRole('dialog', { name });
      const warning = page.getByRole('dialog', { name: /Protect this PortOS host/ });
      await routeOverlay.waitFor();
      const checkbox = warning.getByRole('checkbox');
      await checkbox.click();
      await page.keyboard.press('Tab');
      expect(await warning.getByRole('link').evaluate(el => el === document.activeElement)).toBe(true);
      await page.keyboard.press('Tab');
      await page.keyboard.press('Enter');
      await warning.waitFor({ state: 'hidden' });
      expect(await routeOverlay.isVisible()).toBe(true);
    } finally { await page.close(); }
  }, 30000);

  it.each([375, 1200])('dismisses the inline checklist with Escape and has no horizontal overflow at %i px', async width => {
    const page = await fixture.browser.newPage({ viewport: { width, height: 800 } });
    page.setDefaultTimeout(8000);
    try {
      await page.route('**/api/**', async route => {
        const path = new URL(route.request().url()).pathname;
        let body = path.endsWith('/password-risk') ? { enabled: true } : {};
        if (path.endsWith('/settings')) body = {};
        if (path.endsWith('/capabilities')) body = { capabilities: [] };
        await route.fulfill({ json: body });
      });
      await page.goto(`${fixture.origin}setup-test`);
      const heading = page.getByRole('heading', { name: 'Where do you want to start?' });
      await heading.waitFor();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.keyboard.press('Escape');
      await heading.waitFor({ state: 'hidden' });
    } finally { await page.close(); }
  }, 30000);

  it.each([375, 1200])('groups, skips and reopens categories and reveals integrations by interest at %i px', async width => {
    const page = await fixture.browser.newPage({ viewport: { width, height: 800 } });
    page.setDefaultTimeout(8000);
    const decisions = {};
    let coverage = null;
    const writes = [];
    const row = (id, fields) => ({ id, revision: 1, decision: decisions[id] ?? null, suggest: false, ...fields });
    try {
      await page.route('**/api/**', async route => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        let body = {};
        if (path.endsWith('/getting-started')) body = { welcome: false, recipes: [
          row('voice-avatar', { group: 'Voice', title: 'Animated avatar', route: '/voice/call', state: 'partly_set_up', detail: 'Installing' }),
          row('voice-realtime', { group: 'Voice', title: 'Realtime speech', route: '/voice/call', state: 'unavailable', detail: 'Needs an Apple Silicon Mac' }),
          row('brain', { group: 'Knowledge', title: 'Brain capture and search', route: '/brain/inbox', state: 'ready_to_try' }),
          row('recovery-plan', { group: 'Operations', title: 'Recovery plan', route: '/settings/backup', state: coverage ? 'configured' : 'not_set_up',
            coverage: { portos: 'off', external: coverage && 'asserted', externalKind: coverage, lastSuccessfulRun: null, excludeCount: 4, platform: 'darwin' } }),
          row('calendar', { group: 'Explore', explore: 'planning', title: 'Calendar', route: '/calendar/config', state: 'not_set_up', keywords: 'agenda' }),
        ] };
        if (request.method() !== 'GET') {
          writes.push(`${request.method()} ${path}`);
          const id = path.split('/').pop();
          if (request.method() === 'PATCH') { decisions[id] = request.postDataJSON().decision; body = { decision: decisions[id] }; }
          if (id === 'recovery-coverage') { coverage = request.postDataJSON().kind; body = { kind: coverage, recordedAt: '2026-12-01T00:00:00.000Z' }; }
        }
        await route.fulfill({ json: body });
      });
      await page.goto(`${fixture.origin}setup-test?at=/capabilities`);
      const voice = page.getByRole('region', { name: 'Voice' });
      await voice.getByText('Partly set up · Installing').waitFor();
      expect(await page.getByRole('link', { name: 'Try Brain capture and search' }).getAttribute('href')).toBe('/brain/inbox');
      expect(await page.getByText('Calendar', { exact: true }).count()).toBe(0);
      await page.getByRole('button', { name: 'Planning' }).click();
      await page.getByRole('heading', { name: 'Calendar' }).waitFor();
      await page.getByRole('button', { name: 'Planning' }).click();
      await page.getByRole('searchbox', { name: 'Search setup' }).fill('agenda');
      await page.getByRole('heading', { name: 'Calendar' }).waitFor();
      expect(await page.getByRole('heading', { name: 'Animated avatar' }).count()).toBe(0);
      await page.getByRole('searchbox', { name: 'Search setup' }).fill('');
      await page.getByRole('button', { name: 'I use Time Machine' }).click();
      const recovery = page.getByRole('region', { name: 'Operations' });
      await recovery.getByText('External backup: you reported Time Machine (not verified by PortOS)').waitFor();
      await recovery.getByText('Configured', { exact: true }).waitFor();
      await page.getByRole('searchbox', { name: 'Search setup' }).fill('animated');
      await voice.getByRole('button', { name: 'Skip Voice' }).click();
      await page.getByRole('searchbox', { name: 'Search setup' }).fill('');
      await page.getByRole('heading', { name: 'Voice — skipped' }).waitFor();
      expect(await voice.getByText('Skipped', { exact: true }).count()).toBe(2);
      await page.getByRole('button', { name: 'Reopen Voice' }).click();
      await voice.getByRole('button', { name: 'Not interested' }).waitFor();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(writes).toEqual(['PUT /api/settings/onboarding/recovery-coverage', ...Array(2).fill(['PATCH /api/settings/onboarding/voice-avatar',
        'PATCH /api/settings/onboarding/voice-realtime']).flat()]);
    } finally { await page.close(); }
  }, 30000);
});
