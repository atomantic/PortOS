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
  import { createElement as h, useEffect, useState } from 'react';
  import { createRoot } from 'react-dom/client';
  import { createBrowserRouter, Link, Outlet, RouterProvider, useLocation, useNavigate, useScrollRestoration } from '/src/lib/router/index.js';
  import PageLayout from '/src/components/PageLayout.jsx';
  import { FullWidthMain, PaddedMain } from '/src/components/PageShell.jsx';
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

  function ScrollContent({ delayed = false, title }) {
    const [ready, setReady] = useState(!delayed);
    useEffect(() => {
      if (!delayed) return;
      const timer = setTimeout(() => setReady(true), 500);
      return () => clearTimeout(timer);
    }, [delayed]);
    return h('section', { style: { height: ready ? 3000 : 360 } },
      title && h('h1', null, title),
      delayed && h('span', { 'data-testid': 'list-state' }, ready ? 'Ready' : 'Loading'),
      title === 'Document' && h('div', { id: 'document-anchor', style: { marginTop: 1100 } }, 'Anchor target'));
  }

  function ScrollList() {
    const { pathname } = useLocation();
    return h(PageLayout, { className: 'history-layout', header: h('h1', null, pathname) },
      h(ScrollContent, { delayed: true }));
  }

  function ScrollFixture() {
    useScrollRestoration();
    const { pathname } = useLocation();
    return h('div', null,
      h('style', null, [
        'nav { position: sticky; top: 0; display: flex; gap: 12px; background: white; }',
        'main[data-shell=padded] { height: 300px; overflow: auto; }',
        '.history-layout > .overflow-auto { height: 300px; overflow: auto; }',
      ].join(' ')),
      h('nav', null,
        h(Link, { to: '/apps' }, 'List'),
        h(Link, { to: '/apps/recent', replace: true }, 'Recent tab'),
        h(Link, { to: '/scroll-detail' }, 'Detail'),
        h(Link, { to: '/' }, 'Dashboard'),
        h(Link, { to: '/scroll-document' }, 'Document'),
        pathname === '/scroll-document' && h('a', { href: '#document-anchor' }, 'Anchor')),
      h(Outlet));
  }

  const scrollRoutes = [{ element: h(ScrollFixture), children: [
    { element: h(FullWidthMain), children: [{ path: '/apps/:tab?', element: h(ScrollList) }] },
    { element: h(PaddedMain), children: [
      { path: '/', element: h(ScrollContent, { title: 'Dashboard' }) },
      { path: '/scroll-detail', element: h(ScrollContent, { title: 'Detail' }) },
    ] },
    { path: '/scroll-document', element: h(ScrollContent, { title: 'Document' }) },
  ] }];
  const Shell = window.showFixtureLayout ? (await import('/src/components/Layout.jsx')).default : Outlet;
  const router = createBrowserRouter(window.showFixtureScroll ? scrollRoutes : [{ element: h(Shell), children: [
    { element: h(PaddedMain), children: [
      { path: '/settings/general', element: h(Editor) },
      { path: '*', element: h(FixturePage) },
    ] },
  ] }]);
  createRoot(document.getElementById('root')).render(h(RouterProvider, { router }));
`;

async function loadFixture(page, origin, { showLayout, showScroll } = {}) {
  if (showLayout) await page.addInitScript(() => { window.showFixtureLayout = true; });
  if (showScroll) await page.addInitScript(() => {
    window.showFixtureScroll = true;
    window.storageWrites = 0;
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (...args) {
      window.storageWrites += 1;
      return setItem.apply(this, args);
    };
  });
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
      warmup: (page, origin) => loadFixture(page, origin, { showLayout: true }),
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
                '<!doctype html><div id="root"></div><script type="module" src="/navigation-fixture.jsx"></script>'));
            });
          },
        }],
        server: { host: '127.0.0.1', port: 0 },
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);
  afterAll(() => fixture?.close());

  async function withPage(run, options) {
    const page = await fixture.browser.newPage();
    try {
      await loadFixture(page, fixture.origin, options);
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

  const listBody = '.history-layout > .overflow-auto';
  const paddedBody = 'main[data-shell=padded]';

  async function expectScroll(page, selector, top) {
    await page.waitForFunction(({ selector, top }) => {
      const scroller = selector ? document.querySelector(selector) : document.scrollingElement;
      return scroller?.scrollTop === top;
    }, { selector, top }, { timeout: 5000 });
  }

  async function scrollToAndRecord(scroller, top) {
    const actual = await scroller.evaluate((element, offset) => {
      element.scrollTop = offset;
      return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(element.scrollTop))));
    }, top);
    expect(actual).toBe(top);
  }

  it('restores separate Back and Forward offsets after loading, resets new visits, and preserves a replaced tab', async () => {
    await withPage(async page => {
      const ready = page.getByText('Ready', { exact: true });
      const link = (name) => page.getByRole('link', { name, exact: true });
      await ready.waitFor();
      await scrollToAndRecord(page.locator(listBody), 600);
      await link('Recent tab').click();
      await page.getByRole('heading', { name: '/apps/recent' }).waitFor();
      await expectScroll(page, listBody, 600);

      await link('Detail').click();
      await page.getByRole('heading', { name: 'Detail' }).waitFor();
      await expectScroll(page, paddedBody, 0);
      await scrollToAndRecord(page.locator(paddedBody), 420);
      await page.goBack();
      await page.getByText('Loading', { exact: true }).waitFor();
      await ready.waitFor();
      await expectScroll(page, listBody, 600);
      await page.goForward();
      await page.getByRole('heading', { name: 'Detail' }).waitFor();
      await expectScroll(page, paddedBody, 420);

      await link('List').click();
      await ready.waitFor();
      await expectScroll(page, listBody, 0);
      await link('Detail').click();
      await page.getByRole('heading', { name: 'Detail' }).waitFor();
      await expectScroll(page, paddedBody, 0);
      expect(await page.evaluate(() => window.storageWrites)).toBe(0);
    }, { showScroll: true });
  }, 30000);

  it('cancels a pending restore when the user scrolls during the loading window', async () => {
    await withPage(async page => {
      const ready = page.getByText('Ready', { exact: true });
      const scroller = page.locator(listBody);
      await ready.waitFor();
      await scrollToAndRecord(scroller, 600);
      await page.getByRole('link', { name: 'Detail' }).click();
      await page.getByRole('heading', { name: 'Detail' }).waitFor();
      await page.goBack();
      await page.getByText('Loading', { exact: true }).waitFor();
      await scroller.hover();
      await page.mouse.wheel(0, -100);
      await expectScroll(page, listBody, 0);
      await ready.waitFor();
      const top = await scroller.evaluate(element => new Promise(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(element.scrollTop)));
      }));
      expect(top).toBe(0);
    }, { showScroll: true });
  }, 30000);

  it('restores Dashboard and document offsets and leaves native fragment scrolling in place', async () => {
    await withPage(async page => {
      const link = (name) => page.getByRole('link', { name, exact: true });
      const heading = (name) => page.getByRole('heading', { name, exact: true });
      expect(await page.evaluate(() => history.scrollRestoration)).toBe('manual');
      await link('Dashboard').click();
      await heading('Dashboard').waitFor();
      await scrollToAndRecord(page.locator(paddedBody), 1500);
      await link('Document').click();
      await heading('Document').waitFor();
      await expectScroll(page, null, 0);
      await scrollToAndRecord(page.locator('html'), 900);
      await page.goBack();
      await heading('Dashboard').waitFor();
      await expectScroll(page, paddedBody, 1500);
      await page.goForward();
      await heading('Document').waitFor();
      await expectScroll(page, null, 900);

      await link('Anchor').click();
      await page.waitForURL(url => url.hash === '#document-anchor', { timeout: 5000 });
      await page.waitForFunction(() => document.scrollingElement.scrollTop > 1100, undefined, { timeout: 5000 });
      await page.goBack();
      await expectScroll(page, null, 900);
      await page.goForward();
      await page.waitForFunction(() => document.scrollingElement.scrollTop > 1100, undefined, { timeout: 5000 });
    }, { showScroll: true });
  }, 30000);
});
