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
describe.skipIf(!chrome)('dashboard first-run card', () => {
  let fixture;
  beforeAll(async () => {
    fixture = await startBrowserFixture({ name: 'first-run-card', createServer, chromium,
      launchOptions: { executablePath: chrome }, viteConfig: temp => ({
        configFile: false, root: fileURLToPath(new URL('../../..', import.meta.url)), cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: { entries: ['src/components/onboarding/FirstRunCard.jsx'], include: ['react', 'react-dom/client'] },
        server: { host: '127.0.0.1', port: 0 },
        plugins: [react(), {
          name: 'first-run-fixture',
          resolveId(id) { if (id === '/card-fixture.jsx') return '\0card-fixture.jsx'; },
          load(id) {
            if (id !== '\0card-fixture.jsx') return;
            return `
              import React from 'react';
              import { createRoot } from 'react-dom/client';
              import { Link, MemoryRouter, Routes, Route } from '/src/lib/router/index.js';
              import FirstRunCard from '/src/components/onboarding/FirstRunCard.jsx';
              import PasswordRiskWarning from '/src/components/PasswordRiskWarning.jsx';
              import Drawer from '/src/components/Drawer.jsx';
              import Modal from '/src/components/ui/Modal.jsx';
              import '/src/index.css';
              const h = React.createElement;
              const at = new URLSearchParams(location.search).get('at') || '/';
              createRoot(document.querySelector('#root')).render(h(MemoryRouter, { initialEntries: [at] },
                h(PasswordRiskWarning, null, h(Routes, null,
                  h(Route, { path: '/', element: h(FirstRunCard) }),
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
              res.end(await vite.transformIndexHtml('/setup-test', '<meta name="viewport" content="width=device-width"><div id="root"></div><script type="module" src="/card-fixture.jsx"></script>'));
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
});
