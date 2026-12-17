// @vitest-environment node
import { afterAll, beforeAll, expect, it } from 'vitest';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import react from '../../../../vite.react.js';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../../test/browserFixture.js';
import { resolveTestChrome } from '../../../../../scripts/lib/testChrome.js';

const chrome = resolveTestChrome();
let fixture;

beforeAll(async () => {
  if (!chrome) return;
  fixture = await startBrowserFixture({
    name: 'mind-header',
    createServer,
    chromium,
    launchOptions: { executablePath: chrome },
    viteConfig: temp => ({
      configFile: false,
      root: fileURLToPath(new URL('../../../..', import.meta.url)),
      cacheDir: join(temp, 'vite-cache'),
      optimizeDeps: { entries: ['src/components/cos/tabs/MindTab.jsx'], include: ['react', 'react-dom/client'] },
      plugins: [react(), {
        name: 'mind-header-fixture',
        resolveId(id) {
          if (id === '/mind-fixture.jsx') return '\0mind-fixture.jsx';
        },
        load(id) {
          if (id !== '\0mind-fixture.jsx') return;
          return `
            import React from 'react';
            import { createRoot } from 'react-dom/client';
            import { MemoryRouter } from '/src/lib/router/index.js';
            import MindTab from '/src/components/cos/tabs/MindTab.jsx';
            import '/src/index.css';
            createRoot(document.querySelector('main')).render(React.createElement(MemoryRouter, null, React.createElement(MindTab)));
          `;
        },
        configureServer(vite) {
          vite.middlewares.use('/cos/mind', async (_req, res) => {
            res.setHeader('Content-Type', 'text/html');
            res.end(await vite.transformIndexHtml('/cos/mind',
              '<meta name="viewport" content="width=device-width,initial-scale=1"><main class="@container/cos" style="height:700px"></main><script type="module" src="/mind-fixture.jsx"></script>'));
          });
        },
      }],
      server: { host: '127.0.0.1', port: 0 },
    }),
  });
}, BROWSER_FIXTURE_STARTUP_MS);

afterAll(async () => { await fixture?.close(); });

it.skipIf(!chrome)('puts controls beside chat when the workspace fits and stacks them at a touch-friendly size otherwise', async () => {
  const page = await fixture.browser.newPage({ viewport: { width: 1440, height: 800 }, hasTouch: true });
  try {
    await page.route('**/socket.io/**', route => route.abort());
    const state = { enabled: true, started: true, status: 'paused' };
    const mind = {
      identity: { name: 'Sample Mind' },
      profile: { providerId: 'example', model: 'example-model-with-a-long-qualified-name', effectiveModel: 'example-model-with-a-long-qualified-name', ready: true, enabled: true },
      state, events: [], hasMore: false,
    };
    await page.route('**/api/**', route => {
      const { pathname } = new URL(route.request().url());
      return route.fulfill({ json: pathname === '/api/cos/mind' ? mind : pathname === '/api/providers' ? { providers: [] } : {} });
    });
    await page.goto(`${fixture.origin}cos/mind`);
    const toolbar = page.getByRole('group', { name: 'Persistent mind lifecycle' });
    await page.getByRole('heading', { name: 'Sample Mind' }).waitFor({ timeout: 12000 });
    const controls = toolbar.getByRole('button');
    const chat = page.getByRole('region', { name: 'Persistent mind chat' });
    const header = page.locator('header').filter({ has: toolbar });
    const rail = page.getByRole('complementary', { name: 'Mind state' });

    const fullChat = await chat.boundingBox();
    const rightHeader = await header.boundingBox();
    expect(fullChat.y).toBeCloseTo(rightHeader.y);
    expect(fullChat.height).toBeGreaterThanOrEqual(699);
    expect(fullChat.x + fullChat.width).toBeLessThan(rightHeader.x);
    expect((await rail.boundingBox()).x).toBeCloseTo(rightHeader.x);
    expect(await controls.count()).toBe(6);
    expect((await controls.first().boundingBox()).height).toBeGreaterThanOrEqual(44);

    for (const width of [240, 320, 390, 768, 1024, 1280, 1440]) {
      await page.locator('main').evaluate((element, px) => { element.style.width = `${px}px`; }, width);
      const top = await header.boundingBox();
      const conversation = await chat.boundingBox();
      if (width < 1000) {
        expect(top.y + top.height).toBeLessThan(conversation.y);
      } else {
        expect(top.y).toBeCloseTo(conversation.y);
      }
      for (const action of await controls.all()) {
        const box = await action.boundingBox();
        expect(box.width).toBeGreaterThanOrEqual(44);
        expect(box.x).toBeGreaterThanOrEqual(top.x);
        expect(box.x + box.width).toBeLessThanOrEqual(top.x + top.width);
      }
    }
  } finally {
    await page.close();
  }
}, 30_000);

it.skipIf(!chrome)('fits the repository shortcut on a phone and updates the previously opened Tools panel', async () => {
  const page = await fixture.browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    const app = { id: 'example', name: 'Example', available: true, repository: 'example/project', forge: 'github' };
    const config = {
      persistentMindCapabilities: { createTasks: true, allowedAppIds: [] },
      persistentMindMaintainer: { enabled: false, appIds: [], intervalMinutes: 60 },
    };
    await page.route('**/socket.io/**', route => route.abort());
    await page.route('**/api/**', route => {
      const request = route.request();
      const { pathname } = new URL(request.url());
      if (pathname === '/api/cos/config' && request.method() === 'PUT') {
        const patch = request.postDataJSON();
        Object.assign(config.persistentMindCapabilities, patch.persistentMindCapabilities);
        Object.assign(config.persistentMindMaintainer, patch.persistentMindMaintainer);
      }
      const roster = [{ ...app, granted: config.persistentMindCapabilities.allowedAppIds.includes(app.id) }];
      const payloads = {
        '/api/cos/mind': { state: { status: 'paused' }, identity: { name: 'Sample Mind' }, events: [], capabilities: config.persistentMindCapabilities },
        '/api/cos/mind/tools': { capabilities: config.persistentMindCapabilities, managedApps: roster, tools: [] },
        '/api/cos/mind/maintainer': { role: config.persistentMindMaintainer, availableApps: roster },
        '/api/cos/config': config,
        '/api/providers': { providers: [] },
      };
      return route.fulfill({ json: payloads[pathname] ?? {} });
    });
    await page.goto(`${fixture.origin}cos/mind`);
    await page.getByRole('button', { name: 'Tools & permissions' }).click();
    const grant = page.getByRole('checkbox', { name: 'Example', exact: true });
    expect(await grant.isChecked()).toBe(false);
    await page.getByRole('tab', { name: 'Context' }).click();
    const scope = page.getByRole('group', { name: 'Repository scope' });
    await scope.getByRole('button', { name: 'Select and allow all' }).click();
    await page.setViewportSize({ width: 320, height: 700 });
    const rect = await scope.boundingBox();
    expect(rect.x).toBeGreaterThanOrEqual(0);
    expect(rect.x + rect.width).toBeLessThanOrEqual(320);
    expect(await scope.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    for (const button of await scope.getByRole('button').all()) {
      const box = await button.boundingBox();
      expect(box.x).toBeGreaterThanOrEqual(rect.x);
      expect(box.x + box.width).toBeLessThanOrEqual(rect.x + rect.width);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
    await page.getByRole('button', { name: 'Save maintainer settings' }).click();
    await page.getByText('Maintainer settings saved.').waitFor();
    await page.getByRole('button', { name: 'Review app permissions' }).click();
    await grant.and(page.locator(':checked')).waitFor();
    expect(await page.getByRole('button', { name: 'Allow all listed apps' }).isDisabled()).toBe(true);
    expect(config.persistentMindMaintainer).toMatchObject({ enabled: false, appIds: ['example'] });
  } finally {
    await page.close();
  }
}, 30_000);
