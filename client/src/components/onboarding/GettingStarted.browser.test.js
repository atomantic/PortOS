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
              import { MemoryRouter, Routes, Route } from '/src/lib/router/index.js';
              import FirstRunCard from '/src/components/onboarding/FirstRunCard.jsx';
              import GettingStarted from '/src/components/onboarding/GettingStarted.jsx';
              import '/src/index.css';
              const h = React.createElement;
              createRoot(document.querySelector('#root')).render(h(MemoryRouter, { initialEntries: [new URLSearchParams(location.search).get('at') || '/'] }, h(Routes, null,
                h(Route, { path: '/', element: h(FirstRunCard) }),
                h(Route, { path: '/capabilities', element: h(GettingStarted) }))));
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

  it.each([375, 1200])('supports keyboard dismissal, Later, decline and explicit reopen at %i px', async width => {
    const page = await fixture.browser.newPage({ viewport: { width, height: 800 } });
    page.setDefaultTimeout(8000);
    let decision = null;
    const writes = [];
    try {
      await page.route('**/api/**', async route => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        let body = {};
        if (path.endsWith('/getting-started')) body = { welcome: false, recipes: [
          { id: 'local-coding', revision: 1, proactive: true, group: 'Local coding', state: 'not_set_up', title: 'Run AI locally', decision, suggest: !decision },
          { id: 'voice-avatar', revision: 1, group: 'Voice', route: '/voice/call', state: 'configured', title: 'Animated avatar', decision: null, suggest: false },
        ] };
        if (request.method() !== 'GET') {
          writes.push(path);
          if (path.endsWith('/present')) body = { welcome: false, suggestions: ['local-coding'], presentationId: 'fixture' };
          if (path.endsWith('/local-coding')) { decision = request.postDataJSON().decision; body = { decision }; }
        }
        await route.fulfill({ json: body });
      });
      await page.goto(`${fixture.origin}setup-test`);
      const offer = page.getByRole('button', { name: '1 new setup option' });
      await offer.focus();
      await page.keyboard.press('Enter');
      const dialog = page.getByRole('dialog', { name: 'Getting started' });
      await dialog.waitFor();
      expect(await dialog.evaluate(el => el.contains(document.activeElement))).toBe(true);
      expect(await dialog.getByText('Animated avatar').count()).toBe(0);
      expect(await dialog.getByRole('button').evaluateAll(buttons => buttons.every(el => el.getBoundingClientRect().right <= innerWidth))).toBe(true);
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      expect(await offer.evaluate(el => el === document.activeElement)).toBe(true);
      await offer.click();
      await dialog.getByRole('button', { name: 'Later' }).click();
      await dialog.getByRole('button', { name: 'Reopen Run AI locally' }).click();
      await dialog.getByRole('button', { name: 'Not interested' }).click();
      await dialog.getByRole('link', { name: /Open Setup/ }).click();
      await page.getByRole('button', { name: 'Reopen Run AI locally' }).click();
      await page.getByRole('button', { name: 'Not interested' }).waitFor();
      expect(decision).toBe('reopen');
      expect(writes).toEqual(['/api/settings/onboarding/present', '/api/settings/onboarding/presented', ...Array(4).fill('/api/settings/onboarding/local-coding')]);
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
