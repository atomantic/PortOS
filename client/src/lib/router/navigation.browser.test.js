// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import react from '../../../vite.react.js';
import { CLIENT_FS_ALLOW } from '../../../vite.fsAllow.js';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../test/browserFixture.js';
import { resolveTestChrome } from '../../../../scripts/lib/testChrome.js';

const chrome = resolveTestChrome();
const root = join(import.meta.dirname, '../../..');
const startPath = '/apps';
const editPath = '/settings/general';
const stylesheetPath = '/src/index.css';

const fixtureModule = `
  import { createElement as h, useEffect, useLayoutEffect, useRef, useState } from 'react';
  import { createRoot } from 'react-dom/client';
  import { createBrowserRouter, Link, Outlet, RouterProvider, useLocation, useNavigate } from '/src/lib/router/index.js';
  import PageLayout from '/src/components/PageLayout.jsx';
  import { FullWidthMain, PaddedMain } from '/src/components/PageShell.jsx';
  import Drawer from '/src/components/Drawer.jsx';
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

  function EditorDrawer({ onClose }) {
    const [note, setNote] = useState('');
    const guard = useUnsavedChangesGuard(note !== '');
    return h(Drawer, { open: true, onClose, title: 'Example drawer' },
      h(UnsavedChangesConfirm, {
        guard, question: 'Discard the drawer note?', label: 'Discard drawer note',
        onDiscard() {
          setNote('');
          guard.proceed();
        },
      }),
      h('label', { htmlFor: 'fixture-note' }, 'Example note'),
      h('input', { id: 'fixture-note', value: note, onChange: (event) => setNote(event.target.value) }));
  }

  function Editor() {
    const [drawerOpen, setDrawerOpen] = useState(false);
    const [name, setName] = useState('Saved');
    const guard = useUnsavedChangesGuard(name !== 'Saved');
    return h('section', null,
      h('h1', null, 'Example settings'),
      h('label', { htmlFor: 'fixture-name' }, 'Example name'),
      h('input', { id: 'fixture-name', value: name, onChange: (event) => setName(event.target.value) }),
      h('button', { onClick: () => setDrawerOpen(true) }, 'Open example drawer'),
      drawerOpen && h(EditorDrawer, { onClose: () => setDrawerOpen(false) }),
      h(UnsavedChangesConfirm, {
        guard, question: 'Discard your edits?', label: 'Discard unsaved settings',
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
      if (window.holdFixtureList) {
        const finish = () => setReady(true);
        window.addEventListener('finish-fixture-list', finish, { once: true });
        return () => window.removeEventListener('finish-fixture-list', finish);
      }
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

  function GrowingDashboard() {
    const [stage, setStage] = useState(0);
    useEffect(() => {
      const timers = [1100, 1300, 1500].map((delay, i) => setTimeout(() => setStage(i + 1), delay));
      return () => timers.forEach(clearTimeout);
    }, []);
    const height = [100, 1200, 1600, 2000][stage];
    return h('section', null,
      h('h1', null, 'Dashboard'),
      h('span', { 'data-testid': 'dashboard-stage' }, stage),
      h('div', { style: { height } }),
      Array.from({ length: 7 }, (_, i) => h('div', { key: i, style: { height: 100 } }, 'Example dashboard widget')),
      h('div', { style: { height: 250 } }, 'Example dashboard footer'));
  }

  // Tall on the first visit. After Back it starts short and grows by window.growthSteps steps, one every 500 ms.
  let pagedVisits = 0;
  function PagedList() {
    const [steps, setSteps] = useState(() => pagedVisits++ ? 0 : 10);
    useEffect(() => {
      if (steps >= (window.growthSteps ?? 10)) return;
      const timer = setTimeout(() => setSteps(steps + 1), 500);
      return () => clearTimeout(timer);
    }, [steps]);
    return h('section', null,
      h('h1', null, 'Paged list'),
      h('span', { 'data-testid': 'growth' }, steps),
      h('div', { style: { height: 1000 + steps * 400 } }));
  }

  let visits = 0;
  function SplitPane() {
    const log = useRef();
    const [showLayoutShift, setShowLayoutShift] = useState(false);
    useLayoutEffect(() => {
      visits++;
      log.current.scrollTop = 75;
      if (visits > 1) setShowLayoutShift(true);
    }, []);
    const pane = (name, attrs = {}) => h('div', {
      style: { height: 200, overflowY: 'auto' }, 'data-testid': name, ...attrs,
    }, h('div', { style: { height: 1100 } }, name));
    return h('section', null,
      h('h1', null, 'Split pane'),
      pane('Examples list'),
      showLayoutShift && h('aside', null, 'Later sibling'),
      pane('Example detail', { 'data-scroll-key': 'detail [example]' }),
      h('section', { 'data-scroll-restore': 'off' }, pane('Example log', { ref: log, 'data-scroll-key': 'example-log' })));
  }

  function ScrollFixture() {
    const { pathname } = useLocation();
    const navigate = useNavigate();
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
        h(Link, { to: '/split-pane' }, 'Split pane'),
        h(Link, { to: '/' }, 'Dashboard'),
        h(Link, { to: '/dashboard-growing' }, 'Growing Dashboard'),
        h(Link, { to: '/paged-list' }, 'Paged list'),
        h(Link, { to: '/dashboard-document' }, 'Dashboard document'),
        h(Link, { to: '/scroll-document' }, 'Document'),
        h('button', { onClick: () => navigate('?filter=1') }, 'Push a filter'),
        h('button', { onClick: () => navigate('?preview=1', { preserveScroll: true }) }, 'Open an overlay'),
        h('button', { onClick: () => navigate('?', { replace: true }) }, 'Close the overlay'),
        h('button', { onClick: () => navigate('/scroll-detail', { preserveScroll: true }) }, 'Leave with the overlay option'),
        h('button', { onClick: () => {
          navigate('?', { replace: true, stepBack: true });
          navigate('/scroll-detail');
        } }, 'Close the overlay and leave'),
        pathname === '/scroll-document' && h('a', { href: '#document-anchor' }, 'Anchor')),
      h(Outlet));
  }

  const scrollRoutes = [{ element: h(ScrollFixture), children: [
    { element: h(FullWidthMain), children: [
      { path: '/apps/:tab?', element: h(ScrollList) },
      { path: '/split-pane', element: h(SplitPane) },
    ] },
    { element: h(PaddedMain), children: [
      { path: '/', element: h(ScrollContent, { title: 'Dashboard' }) },
      { path: '/dashboard-growing', element: h(GrowingDashboard) },
      { path: '/paged-list', element: h(PagedList) },
      { path: '/scroll-detail', element: h(ScrollContent, { title: 'Detail' }) },
    ] },
    { path: '/scroll-document', element: h(ScrollContent, { title: 'Document' }) },
    { path: '/dashboard-document', element: h(GrowingDashboard) },
  ] }];
  async function realPageRoutes() {
    const [, { default: ChiefOfStaff }, { default: Settings }, { default: Models }] = await Promise.all([
      import('${stylesheetPath}'),
      import('/src/pages/ChiefOfStaff.jsx'),
      import('/src/pages/Settings.jsx'),
      import('/src/pages/Models.jsx'),
    ]);
    function SidebarFixture() {
      return h('div', { style: { height: '100dvh', display: 'flex', flexDirection: 'column' } },
        h('nav', { style: { display: 'flex', gap: '1rem' } },
          h(Link, { to: '/apps' }, 'Return to example apps'),
          h(Link, { to: '/cos/tasks' }, 'Open example tasks'),
          h(Link, { to: '/settings/general' }, 'Open example settings'),
          h(Link, { to: '/models/llms' }, 'Open example LLMs')),
        h(Outlet));
    }
    return [{ element: h(SidebarFixture), children: [{ element: h(FullWidthMain), children: [
      { path: '/apps', element: h(FixturePage) },
      { path: '/cos/:tab', element: h(ChiefOfStaff) },
      { path: '/settings/:tab', element: h(Settings) },
      { path: '/models/:tab', element: h(Models) },
    ] }] }];
  }

  if (window.showVersionGuide || window.showFixtureStyles) {
    window.navigationFixtureStage = 'stylesheet-import';
    const stylesheetStarted = performance.now();
    await import('${stylesheetPath}');
    window.navigationFixtureStylesheetMs = performance.now() - stylesheetStarted;
  }
  const Shell = window.showFixtureLayout ? (await import('/src/components/Layout.jsx')).default : Outlet;
  const router = createBrowserRouter(window.showRealPages ? await realPageRoutes() : window.showFixtureScroll ? scrollRoutes : [{ element: h(Shell), children: [
    { element: h(PaddedMain), children: [
      { path: '/settings/general', element: h(Editor) },
      { path: '*', element: h(FixturePage) },
    ] },
  ] }]);
  window.navigationFixtureStage = 'route-mount';
  const mountStarted = performance.now();
  createRoot(document.getElementById('root')).render(h(RouterProvider, { router }));
  window.navigationFixtureMountMs = performance.now() - mountStarted;
`;

const realPageResponses = {
  '/cos': { running: false, config: { avatarStyle: 'svg' }, stats: {} },
  '/cos/tasks': {
    user: { tasks: Array.from({ length: 24 }, (_, i) => ({
      id: `task-${i}`, description: `Example task ${i}`, status: 'pending',
    })) },
    cos: { tasks: [] },
  },
  '/cos/agents': [],
  '/cos/health': { issues: [] },
  '/providers': { providers: [] },
  '/apps': [],
  '/instances': { peers: [] },
  '/settings': { timezone: 'UTC' },
  '/local-llm/status': { ollama: { installed: true, running: true, models: Array.from({ length: 24 }, (_, i) => ({
    id: `example-model-${i}`, name: `Example model ${i}`,
  })) } },
};

async function loadFixture(page, origin, { showLayout, showScroll, showRealPages, showVersionGuide, showStyles } = {}) {
  if (showStyles) await page.addInitScript(() => { window.showFixtureStyles = true; });
  if (showRealPages) await page.addInitScript(() => { window.showRealPages = true; });
  if (showVersionGuide) await page.addInitScript(() => { window.showVersionGuide = true; });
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
    if (url.pathname.startsWith('/api/')) {
      const endpoint = url.pathname.slice(4);
      if (showVersionGuide && endpoint === '/auth/password-risk') return route.fulfill({ json: { enabled: true } });
      return route.fulfill({ json: showRealPages && Object.hasOwn(realPageResponses, endpoint) ? realPageResponses[endpoint] : {} });
    }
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
    const diagnostic = await page.evaluate(() => ({
      stage: window.navigationFixtureStage || 'entry-load',
      stylesheetMs: window.navigationFixtureStylesheetMs,
      mountMs: window.navigationFixtureMountMs,
    })).catch(() => ({ stage: 'entry-load' }));
    throw new Error(`${errors.join('; ') || error.message} (fixture stage: ${diagnostic.stage}; stylesheet ${diagnostic.stylesheetMs ?? 'incomplete'} ms; mount ${diagnostic.mountMs ?? 'incomplete'} ms)`, { cause: error });
  } finally {
    page.off('pageerror', onError);
  }
}

describe.skipIf(!chrome)('browser history with unsaved changes', () => {
  let fixture;

  beforeAll(async () => {
    let warmupOperation;
    fixture = await startBrowserFixture({
      name: 'navigation-chrome',
      createServer,
      chromium,
      launchOptions: { executablePath: chrome },
      warmup: async (page, origin) => {
        warmupOperation = 'stylesheet preparation';
        // Use the CSS module's import URL so Vite caches the transform used by the browser.
        const response = await page.request.get(new URL(`${stylesheetPath}?import`, origin).href);
        const contentType = response.headers()['content-type'];
        await response.dispose();
        if (!response.ok() || !contentType?.includes('javascript')) {
          throw new Error(`Expected a stylesheet module, got HTTP ${response.status()} (${contentType})`);
        }
        warmupOperation = 'page readiness';
        await loadFixture(page, origin, { showLayout: true, showVersionGuide: true });
      },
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
        server: { host: '127.0.0.1', port: 0, fs: { allow: CLIENT_FS_ALLOW } },
      }),
    }).catch(error => {
      if (!warmupOperation) throw error;
      throw new Error(`Navigation warmup failed during ${warmupOperation}: ${error.message}`, { cause: error });
    });
  }, BROWSER_FIXTURE_STARTUP_MS);
  afterAll(() => fixture?.close());

  async function withPage(run, options) {
    const page = await fixture.browser.newPage();
    page.setDefaultTimeout(8000);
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

  it.each([390, 1440])('opens the release and setup guide from the version at %d px', async width => {
    const page = await fixture.browser.newPage({ viewport: { width, height: 800 } });
    try {
      await loadFixture(page, fixture.origin, { showLayout: true, showVersionGuide: true });
      if (width < 1024) await page.getByRole('button', { name: 'Open navigation menu' }).click();
      else await page.getByRole('button', { name: 'Collapse sidebar' }).click();
      const version = page.getByRole('button', { name: /PortOS v.*What's new and setup/ });
      await version.click();
      const dialog = page.getByRole('dialog', { name: "What's new and setup" });
      await dialog.getByRole('region', { name: 'Installed release notes' }).getByRole('heading', { name: /^Release v/ }).waitFor();
      const panel = await dialog.boundingBox();
      expect(panel.x).toBeGreaterThanOrEqual(0);
      expect(panel.x + panel.width).toBeLessThanOrEqual(width);
      expect(panel.y).toBeGreaterThanOrEqual(0);
      expect(panel.y + panel.height).toBeLessThanOrEqual(800);
      const setupLink = dialog.getByRole('link', { name: 'Setup & Capabilities' });
      expect(await setupLink.getAttribute('href')).toBe('/capabilities');
      expect(await dialog.getByRole('link', { name: 'Manage updates' }).getAttribute('href')).toMatch(/^\/apps\/.+\/update$/);
      expect(await dialog.getByRole('button', { name: '2. Set up features' }).count()).toBe(0);
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      expect(await version.evaluate(button => button === document.activeElement)).toBe(true);
      expect(page.url()).toBe(new URL(startPath, fixture.origin).href);
      await version.click();
      await dialog.getByRole('link', { name: 'Setup & Capabilities' }).click();
      await dialog.waitFor({ state: 'hidden' });
      await page.waitForURL(new URL('/capabilities', fixture.origin).href);
      await page.getByRole('heading', { name: '/capabilities', exact: true }).waitFor();
    } finally {
      await page.close();
    }
  }, 30000);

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

  // The question of an editor under a drawer (#26228): the drawer makes the page behind it inert.
  describe.each([390, 1440])('with a drawer over the edited page at %d px', width => {
    const withDrawer = run => withPage(async page => {
      await page.setViewportSize({ width, height: 800 });
      await editSettings(page);
      await page.getByRole('button', { name: 'Open example drawer' }).click();
      const drawer = page.getByRole('dialog', { name: 'Example drawer' });
      await drawer.waitFor();
      await run(page, { drawer, question: page.getByRole('dialog', { name: 'Discard unsaved settings' }) });
    }, { showLayout: true, showStyles: true });

    async function jumpToAgenda(page) {
      await page.keyboard.press('ControlOrMeta+k');
      await page.getByRole('combobox', { name: 'Command palette' }).fill('agenda');
      await page.getByRole('option').first().waitFor();
      await page.keyboard.press('Enter');
    }

    it('asks in a dialog above the drawer, and Keep editing returns to the drawer', async () => {
      await withDrawer(async (page, { drawer, question }) => {
        await jumpToAgenda(page);
        await question.waitFor();
        expect(await question.evaluate(dialog => dialog.contains(document.activeElement))).toBe(true);
        // A trial click checks that nothing covers the button.
        await question.getByRole('button', { name: 'Discard', exact: true }).click({ trial: true });

        await question.getByRole('button', { name: 'Keep editing' }).click();
        await question.waitFor({ state: 'detached' });
        expect(await drawer.isVisible()).toBe(true);
        expect(await drawer.evaluate(dialog => dialog.contains(document.activeElement))).toBe(true);
        // By id: the open drawer still hides the page from role queries.
        expect(await page.locator('#fixture-name').inputValue()).toBe('Draft');
        expect(new URL(page.url()).pathname).toBe(editPath);
      });
    }, 30000);

    it('asks about the drawer first, then about the page, and Discard goes to the chosen page', async () => {
      await withDrawer(async (page, { drawer, question }) => {
        await drawer.getByRole('textbox', { name: 'Example note' }).fill('Note');
        await jumpToAgenda(page);
        const drawerQuestion = drawer.getByRole('group', { name: 'Discard drawer note' });
        await drawerQuestion.waitFor();
        expect(await question.count()).toBe(0);

        await drawerQuestion.getByRole('button', { name: 'Discard', exact: true }).click();
        await question.getByRole('button', { name: 'Discard', exact: true }).click();
        await page.getByRole('heading', { name: '/calendar/agenda', exact: true }).waitFor();
      });
    }, 30000);
  });

  it('asks in the page itself when the palette was the only thing over it', async () => {
    await withPage(async page => {
      await editSettings(page);
      await page.keyboard.press('ControlOrMeta+k');
      await page.getByRole('combobox', { name: 'Command palette' }).fill('agenda');
      await page.getByRole('option').first().waitFor();
      await page.keyboard.press('Enter');
      const row = page.getByRole('main').getByRole('group', { name: 'Discard unsaved settings' });
      await row.waitFor();
      expect(await row.evaluate(element => element === document.activeElement)).toBe(true);
      expect(await page.getByRole('dialog').count()).toBe(0);
    }, { showLayout: true, showStyles: true });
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

  it('starts a same-page push at the top, unless it asks to keep the scroll position', async () => {
    await withPage(async page => {
      const button = (name) => page.getByRole('button', { name, exact: true });
      const list = page.locator(listBody);
      await page.getByText('Ready', { exact: true }).waitFor();
      await scrollToAndRecord(list, 600);
      await button('Open an overlay').click();
      await page.waitForURL(url => url.search === '?preview=1');
      await expectScroll(page, listBody, 600);
      await button('Close the overlay').click();
      await page.waitForURL(url => url.search === '');
      await expectScroll(page, listBody, 600);

      await button('Push a filter').click();
      await expectScroll(page, listBody, 0);
      await scrollToAndRecord(list, 500);
      await button('Leave with the overlay option').click();
      await page.getByRole('heading', { name: 'Detail' }).waitFor();
      await expectScroll(page, paddedBody, 0);
    }, { showScroll: true });
  }, 30000);

  it('closes an overlay by going back, and a navigation asked for with it lands after that', async () => {
    await withPage(async page => {
      const button = (name) => page.getByRole('button', { name, exact: true });
      await button('Open an overlay').click();
      await page.waitForURL(url => url.search === '?preview=1');
      await button('Close the overlay and leave').click();
      await page.getByRole('heading', { name: 'Detail' }).waitFor();
      await page.goBack();
      await page.getByRole('heading', { name: '/apps', exact: true }).waitFor();
      expect(new URL(page.url()).search).toBe('');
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
      // Keep the list short until the real wheel input has canceled the pending restore.
      await page.evaluate(() => { window.holdFixtureList = true; });
      await page.goBack();
      await page.getByText('Loading', { exact: true }).waitFor();
      expect(await scroller.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
      await scroller.hover();
      await page.mouse.wheel(0, -100);
      await expectScroll(page, listBody, 0);
      await page.evaluate(() => {
        window.holdFixtureList = false;
        window.dispatchEvent(new Event('finish-fixture-list'));
      });
      await ready.waitFor();
      const top = await scroller.evaluate(element => new Promise(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(element.scrollTop)));
      }));
      expect(top).toBe(0);
    }, { showScroll: true });
  }, 30000);

  describe('a list that loads page by page', () => {
    const leaveAndReturn = async (page, growthSteps, { onBeforeReturn } = {}) => {
      const scroller = page.locator(paddedBody);
      await page.getByRole('link', { name: 'Paged list' }).click();
      await page.getByRole('heading', { name: 'Paged list' }).waitFor();
      await scrollToAndRecord(scroller, 4500);
      await page.getByRole('link', { name: 'Detail' }).click();
      await page.getByRole('heading', { name: 'Detail' }).waitFor();
      await page.evaluate(steps => { window.growthSteps = steps; }, growthSteps);
      if (onBeforeReturn) await onBeforeReturn();
      await page.goBack();
      await page.getByRole('heading', { name: 'Paged list' }).waitFor();
      return scroller;
    };
    const growth = (page, steps) => page.getByTestId('growth').getByText(String(steps), { exact: true }).waitFor({ timeout: 8000 });

    it('reaches the place while the list keeps growing for 5 seconds', async () => {
      await withPage(async page => {
        await leaveAndReturn(page, 10);
        await growth(page, 10);
        await expectScroll(page, paddedBody, 4500);
      }, { showScroll: true });
    }, 30000);

    it('lets go 2 seconds after the last growth, and at once when the wheel turns', async () => {
      await withPage(async page => {
        const scroller = await leaveAndReturn(page, 3, {
          onBeforeReturn: () => page.clock.install(),
        });
        await page.clock.runFor(1600);
        await growth(page, 3);
        const place = () => scroller.evaluate(element => element.scrollTop);
        const bottom = () => scroller.evaluate(element => element.scrollHeight - element.clientHeight);
        await expectScroll(page, paddedBody, await bottom());
        // Not reached: a script's scroll is put back while the place is still awaited, and stays afterwards.
        await page.clock.runFor(2500);
        await scroller.evaluate(element => { element.scrollTop = 100; });
        await page.clock.runFor(100);
        await expect.poll(place).toBe(100);
      }, { showScroll: true });
      await withPage(async page => {
        const scroller = await leaveAndReturn(page, 10);
        await growth(page, 2);
        await scroller.hover();
        await page.mouse.wheel(0, -5000);
        await expectScroll(page, paddedBody, 0);
        await growth(page, 4);
        expect(await scroller.evaluate(element => element.scrollTop)).toBe(0);
      }, { showScroll: true });
    }, 30000);
  });

  it('restores both page panes after a keyed pane moves, and keeps the log’s own position', async () => {
    await withPage(async page => {
      await page.getByRole('link', { name: 'Split pane' }).click();
      const list = page.getByTestId('Examples list');
      const detail = page.getByTestId('Example detail');
      const log = page.getByTestId('Example log');
      await scrollToAndRecord(list, 425);
      await scrollToAndRecord(detail, 560);
      await scrollToAndRecord(log, 310);
      await page.getByRole('link', { name: 'List', exact: true }).click();
      await page.getByRole('heading', { name: '/apps', exact: true }).waitFor();
      await page.goBack();
      await page.getByText('Later sibling', { exact: true }).waitFor({ timeout: 5000 });
      await expectScroll(page, '[data-testid="Examples list"]', 425);
      await expectScroll(page, '[data-testid="Example detail"]', 560);
      await expectScroll(page, '[data-testid="Example log"]', 75);
    }, { showScroll: true });
  }, 30000);

  it('restores real CoS Tasks, General Settings and LLM Library page scrollers on Back', async () => {
    await withPage(async page => {
      await page.setViewportSize({ width: 1120, height: 480 });
      const home = page.getByRole('link', { name: 'Return to example apps' });
      for (const [linkName, readyText, selector] of [
        ['Open example tasks', 'Example task 23', '#main-content .overflow-y-auto:has(#cos-task-user-task-23)'],
        ['Open example settings', 'Location', '#main-content .overflow-auto:has(input)'],
        ['Open example LLMs', 'Example model 23', '#main-content .overflow-auto:has(#llm-management-panel-library)'],
      ]) {
        const ready = page.getByText(readyText, { exact: true }).first();
        const link = page.getByRole('link', { name: linkName });
        await link.click();
        await ready.waitFor();
        await scrollToAndRecord(page.locator(selector), 450);
        await home.click();
        await page.getByRole('heading', { name: '/apps', exact: true }).waitFor();
        await page.goBack();
        await ready.waitFor();
        await expectScroll(page, selector, 450);
        await home.click();
      }
    }, { showRealPages: true });
  }, 30000);

  it.each([
    ['Growing Dashboard', paddedBody],
    ['Dashboard document', null],
  ])('settles the %s at 1,500 through three asynchronous growth steps', async (label, selector) => {
    await withPage(async page => {
      const link = name => page.getByRole('link', { name, exact: true });
      const heightStage = page.getByTestId('dashboard-stage');
      await link(label).click();
      await expect.poll(() => heightStage.textContent(), { timeout: 5000 }).toBe('3');
      const scroller = page.locator(selector ?? 'html');
      await scrollToAndRecord(scroller, 1500);
      await link('List').click();
      await page.getByRole('heading', { name: '/apps', exact: true }).waitFor();
      await page.goBack();
      await expect.poll(() => heightStage.textContent(), { timeout: 5000 }).toBe('3');
      await expectScroll(page, selector, 1500);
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
