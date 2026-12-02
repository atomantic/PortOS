// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import react from '../../../vite.react.js';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../test/browserFixture.js';
import { resolveTestChrome } from '../../../../scripts/lib/testChrome.js';

const chrome = resolveTestChrome();
const root = fileURLToPath(new URL('../../..', import.meta.url));
const startPath = '/apps';
const editPath = '/settings/general';

const fixtureModule = `
  import { createElement as h, useState } from 'react';
  import { createRoot } from 'react-dom/client';
  import { createBrowserRouter, Link, Outlet, RouterProvider, useLocation, useNavigate } from '/src/lib/router/index.js';
  import { PaddedMain } from '/src/components/PageShell.jsx';
  import UnsavedChangesConfirm from '/src/components/ui/UnsavedChangesConfirm.jsx';
  import useUnsavedChangesGuard from '/src/hooks/useUnsavedChangesGuard.js';

  function FixturePage() {
    const { pathname, search } = useLocation();
    const navigate = useNavigate();
    function addHistoryEntries() {
      for (let step = 1; step <= 10; step++) navigate('/apps?step=' + step);
    }
    return h('section', null,
      h('h1', null, pathname + search),
      h(Link, { to: '/calendar/agenda' }, 'Open example agenda'),
      h('button', { onClick: addHistoryEntries }, 'Add history entries'),
      h(Link, { to: '/settings/general' }, 'Edit example settings'),
      h('a', { href: '#example-anchor', id: 'example-anchor' }, 'Open native fragment'));
  }

  function Editor() {
    const [name, setName] = useState('Saved');
    const guard = useUnsavedChangesGuard(name !== 'Saved');
    return h('section', null,
      h('h1', null, 'Example settings'),
      h('label', { htmlFor: 'fixture-name' }, 'Example name'),
      h('input', { id: 'fixture-name', value: name, onChange: (event) => setName(event.target.value) }),
      h(UnsavedChangesConfirm, {
        guard, question: 'Discard your edits?',
        onDiscard() {
          setName('Saved');
          guard.proceed();
        },
      }));
  }

  const Shell = window.showFixtureLayout ? (await import('/src/components/Layout.jsx')).default : Outlet;
  const router = createBrowserRouter([{ element: h(Shell), children: [
    { element: h(PaddedMain), children: [
      { path: '/settings/general', element: h(Editor) },
      { path: '*', element: h(FixturePage) },
    ] },
  ] }]);
  createRoot(document.getElementById('root')).render(h(RouterProvider, { router }));
`;

async function loadFixture(page, origin, showLayout = false) {
  if (showLayout) await page.addInitScript(() => { window.showFixtureLayout = true; });
  const fixtureOrigin = new URL(origin).origin;
  await page.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== fixtureOrigin || request.method() !== 'GET') return route.abort();
    if (url.pathname === '/api/notifications') return route.fulfill({ json: { notifications: [], count: 0 } });
    if (url.pathname.startsWith('/api/')) return route.fulfill({ json: {} });
    if (url.pathname.startsWith('/socket.io/')) return route.abort();
    return route.continue();
  });
  const errors = [];
  const onError = error => errors.push(error.message);
  page.on('pageerror', onError);
  try {
    await page.goto(new URL(startPath, origin).href);
    await page.getByRole('heading', { name: startPath, exact: true }).waitFor({ timeout: 8000 });
  } catch (error) {
    throw new Error(errors.join('; ') || error.message, { cause: error });
  } finally {
    page.off('pageerror', onError);
  }
}

describe.skipIf(!chrome)('browser history with unsaved changes', () => {
  let fixture;

  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'navigation-chrome',
      createServer,
      chromium,
      launchOptions: { executablePath: chrome },
      warmup: (page, origin) => loadFixture(page, origin, true),
      viteConfig: temp => ({
        root,
        configFile: false,
        define: { __APP_VERSION__: JSON.stringify("0.0.0-test"), __BUILD_STAMP__: JSON.stringify("example") },
        cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: {
          entries: ['src/components/Layout.jsx', 'src/components/PageShell.jsx'],
          include: ['react', 'react-dom/client'],
        },
        plugins: [react(), {
          name: 'navigation-fixture',
          enforce: 'pre',
          resolveId(id) {
            if (id === '/navigation-fixture.jsx') return '\0navigation-fixture.jsx';
            if (/\/services\/socket(?:\.js)?$/.test(id) || id === './socket') return '\0navigation-socket';
          },
          load(id) {
            if (id === '\0navigation-socket') return `
              export const onSocketReconnect = () => () => {};
              export default { connected: false, on() {}, off() {}, emit() {} };
            `;
            if (id === '\0navigation-fixture.jsx') return fixtureModule;
          },
          configureServer(vite) {
            vite.middlewares.use(startPath, async (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(await vite.transformIndexHtml(startPath,
                '<div id="root"></div><script type="module" src="/navigation-fixture.jsx"></script>'));
            });
          },
        }],
        server: { host: '127.0.0.1', port: 0 },
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);
  afterAll(() => fixture?.close());

  async function withPage(run, { showLayout } = {}) {
    const page = await fixture.browser.newPage();
    try {
      await loadFixture(page, fixture.origin, showLayout);
      await run(page);
    } finally {
      await page.close();
    }
  }

  async function editSettings(page) {
    await page.getByRole('link', { name: 'Edit example settings' }).click();
    const input = page.getByRole('textbox', { name: 'Example name' });
    await input.fill('Draft');
    return input;
  }

  async function expectBlocked(page) {
    const keepEditing = page.getByRole('button', { name: 'Keep editing' });
    await keepEditing.waitFor({ timeout: 5000 });
    await page.waitForURL(new URL(editPath, fixture.origin).href, { timeout: 5000 });
    return keepEditing;
  }

  it('focuses main without changing the URL or adding history', async () => {
    await withPage(async page => {
      const length = await page.evaluate(() => history.length);
      const skip = page.getByRole('link', { name: 'Skip to main content' });
      await skip.focus();
      await page.keyboard.press('Enter');
      expect(await page.evaluate(() => ({ id: document.activeElement.id, length: history.length })))
        .toEqual({ id: 'main-content', length });
      expect(page.url()).toBe(new URL(startPath, fixture.origin).href);
    }, { showLayout: true });
  }, 30000);

  it('guards Back to a native fragment and allows Forward after discard', async () => {
    await withPage(async page => {
      const fragment = new URL(`${startPath}#example-anchor`, fixture.origin).href;
      await page.getByRole('link', { name: 'Open native fragment' }).click();
      await page.waitForURL(fragment);
      // Exercise an untracked landing even if Chrome notified the router when
      // it initially created the native fragment.
      await page.evaluate(() => history.replaceState(null, ''));
      const input = await editSettings(page);
      await page.evaluate(() => history.back());
      await (await expectBlocked(page)).click();
      expect(await input.inputValue()).toBe('Draft');
      expect(page.url()).toBe(new URL(editPath, fixture.origin).href);

      await page.evaluate(() => history.back());
      await expectBlocked(page);
      await page.getByRole('button', { name: 'Discard', exact: true }).click();
      await page.waitForURL(fragment);
      await page.getByRole('heading', { name: startPath, exact: true }).waitFor();
      await page.evaluate(() => history.forward());
      await input.waitFor();
      expect(page.url()).toBe(new URL(editPath, fixture.origin).href);
      expect(await input.inputValue()).toBe('Saved');
    });
  }, 30000);

  it('restores the editor after two queued Backs and guards the next Back', async () => {
    await withPage(async page => {
      await page.getByRole('link', { name: 'Open example agenda' }).click();
      const input = await editSettings(page);
      await page.evaluate(() => {
        history.back();
        history.back();
      });
      await (await expectBlocked(page)).click();
      expect(await input.inputValue()).toBe('Draft');
      expect(page.url()).toBe(new URL(editPath, fixture.origin).href);

      await page.evaluate(() => history.back());
      await expectBlocked(page);
      await page.getByRole('button', { name: 'Discard', exact: true }).click();
      await page.getByRole('heading', { name: '/calendar/agenda' }).waitFor();
      expect(page.url()).toBe(new URL('/calendar/agenda', fixture.origin).href);
    });
  }, 30000);

  it('honors ten queued Backs with no dirty form', async () => {
    await withPage(async page => {
      await page.getByRole('button', { name: 'Add history entries' }).click();
      expect(page.url()).toBe(new URL('/apps?step=10', fixture.origin).href);
      await page.evaluate(() => {
        for (let step = 0; step < 10; step++) history.back();
      });
      await page.getByRole('heading', { name: startPath, exact: true }).waitFor();
      expect(page.url()).toBe(new URL(startPath, fixture.origin).href);
    });
  }, 30000);
});
