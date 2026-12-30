// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createServer } from 'vite';
import react from '../../vite.react.js';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../test/browserFixture.js';
import { resolveTestChrome } from '../../../scripts/lib/testChrome.js';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');
const executablePath = resolveTestChrome();

// Minimal valid 1x1 PNG fixture (RGBA).
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+X9cAAAAASUVORK5CYII=',
  'base64',
);
// Minimal valid ftyp+moov MP4 header stub so <video> receives video/mp4 bytes.
const MP4_BYTES = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');

const ACCOUNT_ID = '00000000-0000-4000-8000-000000000001';

describe.skipIf(!executablePath)('X draft media browser lifecycle', () => {
  let fixture;
  let browser;
  let origin;

  const state = {
    account: {
      id: ACCOUNT_ID,
      label: 'Studio X',
      username: 'studio_user',
      enabled: true,
      notes: '',
      profileSnapshot: {},
      lastSyncAt: null,
      lastError: '',
    },
    images: {
      'hero.png': { filename: 'hero.png', path: '/data/images/hero.png', width: 1280, height: 720, fileSizeBytes: PNG_BYTES.length, prompt: 'Hero still' },
      'second.png': { filename: 'second.png', path: '/data/images/second.png', width: 800, height: 600, fileSizeBytes: PNG_BYTES.length, prompt: 'Second still' },
    },
    videos: {
      'vid-cut-1': { id: 'vid-cut-1', filename: 'launch-cut.mp4', width: 1920, height: 1080, numFrames: 192, fps: 24, fileSizeBytes: MP4_BYTES.length, prompt: 'Launch video cut' },
    },
    drafts: [],
    handoffCalls: [],
  };

  function hydrateAttachments(refs = []) {
    return refs.map((item) => {
      if (item.kind === 'video') {
        const vid = state.videos[item.ref];
        return {
          kind: 'video',
          ref: item.ref,
          mediaKey: `video:${item.ref}`,
          filename: vid ? vid.filename : `${item.ref}.mp4`,
          mimeType: 'video/mp4',
          mediaUrl: vid ? `/data/videos/${vid.filename}` : null,
          previewUrl: null,
          thumbnailUrl: null,
          width: vid?.width ?? null,
          height: vid?.height ?? null,
          durationSec: vid ? Math.round((vid.numFrames / vid.fps) * 10) / 10 : null,
          fileSizeBytes: vid?.fileSizeBytes ?? null,
          missing: !vid,
        };
      }
      const img = state.images[item.ref];
      return {
        kind: 'image',
        ref: item.ref,
        mediaKey: `image:${item.ref}`,
        filename: item.ref,
        ...(item.altText ? { altText: item.altText } : {}),
        mimeType: 'image/png',
        mediaUrl: img ? `/data/images/${item.ref}` : null,
        previewUrl: img ? `/data/images/${item.ref}` : null,
        thumbnailUrl: img ? `/data/images/${item.ref}` : null,
        width: img?.width ?? null,
        height: img?.height ?? null,
        durationSec: null,
        fileSizeBytes: img?.fileSizeBytes ?? null,
        missing: !img,
      };
    });
  }

  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      });
      req.on('error', reject);
    });
  }

  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'x-draft-media',
      createServer,
      chromium,
      launchOptions: { executablePath },
      viteConfig: (temp) => ({
        cacheDir: join(temp, 'vite'),
        optimizeDeps: {
          entries: ['src/pages/X.jsx', 'src/components/review/ActionQueueRow.jsx'],
          include: ['react', 'react-dom/client'],
        },
        configFile: false,
        root: join(import.meta.dirname, '../..'),
        plugins: [react(), {
          name: 'x-draft-media-fixture',
          resolveId(id) {
            if (id === '/x-draft-fixture.jsx') return '\0x-draft-fixture.jsx';
          },
          load(id) {
            if (id.endsWith('/src/services/socket.js')) return 'export default { on() {}, off() {} };';
            if (id !== '\0x-draft-fixture.jsx') return;
            return [
              "import React, { useEffect, useState } from 'react';",
              "import { createRoot } from 'react-dom/client';",
              "import { createBrowserRouter, createRoutesFromElements, Link, Outlet, Route, RouterProvider } from '/src/lib/router/index.js';",
              "import XPage from '/src/pages/X.jsx';",
              "import ActionQueueRow from '/src/components/review/ActionQueueRow.jsx';",
              "import '/src/index.css';",
              'function MiniReviewHub() {',
              '  const [items, setItems] = useState([]);',
              "  useEffect(() => { fetch('/api/review/x-pending').then(r => r.json()).then(d => setItems(d.items || [])); }, []);",
              '  return React.createElement("main", { className: "p-4 space-y-3" },',
              '    React.createElement("h1", { className: "text-lg font-semibold text-white" }, "Review Hub"),',
              `    React.createElement(Link, { to: "/x/${ACCOUNT_ID}/drafts", className: "text-port-accent underline" }, "Back to X drafts"),`,
              '    items.map((item) => React.createElement(ActionQueueRow, { key: item.id, item, onSelect: () => {}, onDrill: () => {} }))',
              '  );',
              '}',
              'function Layout() {',
              '  return React.createElement("div", { className: "min-h-screen bg-port-bg text-white" },',
              '    React.createElement("nav", { className: "p-2 border-b border-port-border flex gap-4 text-xs" },',
              `      React.createElement(Link, { to: "/x/${ACCOUNT_ID}/drafts", className: "text-port-accent underline" }, "X Drafts"),`,
              '      React.createElement(Link, { to: "/review", className: "text-port-accent underline" }, "Open Review Hub")',
              '    ),',
              '    React.createElement(Outlet)',
              '  );',
              '}',
              'const router = createBrowserRouter(createRoutesFromElements(',
              '  React.createElement(Route, { element: React.createElement(Layout) },',
              '    React.createElement(Route, { path: "/x", element: React.createElement(XPage) }),',
              '    React.createElement(Route, { path: "/x/:accountId/:tab", element: React.createElement(XPage) }),',
              '    React.createElement(Route, { path: "/review", element: React.createElement(MiniReviewHub) })',
              '  )',
              '));',
              "createRoot(document.getElementById('root')).render(React.createElement(RouterProvider, { router }));",
            ].join('\n');
          },
          configureServer(vite) {
            vite.middlewares.use(async (req, res, next) => {
              const url = new URL(req.url, 'http://127.0.0.1');
              const pathname = url.pathname;
              const json = (status, data) => {
                res.statusCode = status;
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify(data));
              };

              if (pathname.startsWith('/data/images/')) {
                res.setHeader('Content-Type', 'image/png');
                res.end(PNG_BYTES);
                return;
              }
              if (pathname.startsWith('/data/videos/')) {
                res.setHeader('Content-Type', 'video/mp4');
                res.end(MP4_BYTES);
                return;
              }
              if (pathname === '/api/x/accounts' && req.method === 'GET') {
                return json(200, { accounts: [state.account] });
              }
              if (pathname === `/api/x/accounts/${ACCOUNT_ID}/posts` && req.method === 'GET') {
                return json(200, { posts: [] });
              }
              if (pathname === `/api/x/accounts/${ACCOUNT_ID}/drafts` && req.method === 'GET') {
                return json(200, {
                  drafts: state.drafts.map((d) => ({ ...d, attachments: hydrateAttachments(d.attachmentRefs) })),
                });
              }
              if (pathname === '/api/x/drafts' && req.method === 'POST') {
                const body = await readJsonBody(req);
                const draft = {
                  id: `draft-${state.drafts.length + 1}`,
                  accountId: body.accountId,
                  accountLabel: state.account.label,
                  username: state.account.username,
                  body: body.body,
                  attachmentRefs: Array.isArray(body.attachments) ? body.attachments : [],
                  state: 'draft',
                  reviewNote: '',
                  result: {},
                  approvedAt: null,
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                };
                state.drafts.unshift(draft);
                return json(201, { ...draft, attachments: hydrateAttachments(draft.attachmentRefs) });
              }
              const draftMatch = /^\/api\/x\/drafts\/([^/]+)$/.exec(pathname);
              if (draftMatch && req.method === 'PATCH') {
                const body = await readJsonBody(req);
                const draft = state.drafts.find((d) => d.id === draftMatch[1]);
                if (!draft || !['draft', 'rejected'].includes(draft.state)) return json(409, { error: 'Not editable' });
                if (body.body !== undefined) draft.body = body.body;
                if (body.attachments !== undefined) draft.attachmentRefs = body.attachments;
                draft.state = 'draft';
                draft.reviewNote = '';
                draft.approvedAt = null;
                draft.updatedAt = new Date().toISOString();
                return json(200, { ...draft, attachments: hydrateAttachments(draft.attachmentRefs) });
              }
              const reviewMatch = /^\/api\/x\/drafts\/([^/]+)\/review$/.exec(pathname);
              if (reviewMatch && req.method === 'POST') {
                const body = await readJsonBody(req);
                const draft = state.drafts.find((d) => d.id === reviewMatch[1]);
                if (!draft) return json(404, { error: 'Not found' });
                draft.state = body.state;
                if (body.state === 'approved') draft.approvedAt = new Date().toISOString();
                draft.updatedAt = new Date().toISOString();
                return json(200, { ...draft, attachments: hydrateAttachments(draft.attachmentRefs) });
              }
              const openMatch = /^\/api\/x\/drafts\/([^/]+)\/open$/.exec(pathname);
              if (openMatch && req.method === 'POST') {
                const draft = state.drafts.find((d) => d.id === openMatch[1]);
                if (!draft || draft.state !== 'approved') return json(409, { error: 'Not approved' });
                // Record exact handoff text — never inject paths or URLs.
                state.handoffCalls.push({ kind: 'compose', value: draft.body });
                draft.state = 'opened';
                draft.result = {
                  handoffOpened: true,
                  url: `https://x.com/compose/post?text=${encodeURIComponent(draft.body)}`,
                  manualMediaAttachmentRequired: draft.attachmentRefs.length > 0,
                  attachmentCount: draft.attachmentRefs.length,
                };
                draft.updatedAt = new Date().toISOString();
                return json(200, { ...draft, attachments: hydrateAttachments(draft.attachmentRefs) });
              }
              if (pathname === '/api/review/x-pending' && req.method === 'GET') {
                const pending = state.drafts
                  .filter((d) => d.state === 'pending_review')
                  .map((d) => {
                    const attachments = hydrateAttachments(d.attachmentRefs);
                    return {
                      id: `x:${d.id}`,
                      source: 'x',
                      sourceLabel: 'X drafts',
                      title: 'X draft awaiting review',
                      summary: d.body,
                      drillTo: `/x/${d.accountId}/drafts`,
                      meta: { account: d.accountLabel, attachmentCount: attachments.length },
                      xDraft: { body: d.body, attachments },
                    };
                  });
                return json(200, { items: pending });
              }
              if (pathname === '/api/image-gen/gallery' && req.method === 'GET') {
                const kind = url.searchParams.get('kind');
                if (kind === 'video') {
                  const items = Object.values(state.videos).map((data) => ({ kind: 'video', data }));
                  return json(200, { items, total: items.length, hasMore: false });
                }
                const items = Object.values(state.images);
                return json(200, { items, total: items.length, hasMore: false });
              }
              if (pathname === '/api/image-gen/gallery/facets' && req.method === 'GET') {
                return json(200, { universes: [], categories: [], kinds: [], collections: [] });
              }
              if (pathname === '/api/universe-builder/names' && req.method === 'GET') {
                return json(200, []);
              }
              if (pathname === '/x' || pathname.startsWith('/x/') || pathname === '/review') {
                res.setHeader('Content-Type', 'text/html');
                res.end(await vite.transformIndexHtml(pathname,
                  '<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module" src="/x-draft-fixture.jsx"></script>'));
                return;
              }
              next();
            });
          },
        }],
        server: { host: '127.0.0.1', port: 0 },
      }),
    });
    ({ browser, origin } = fixture);
  }, BROWSER_FIXTURE_STARTUP_MS);

  afterAll(() => fixture?.close());

  it('runs create → preview → edit/replace/remove → reload → review → compose handoff without outbound posting', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(10_000);
    const externalRequests = [];
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('request', (req) => {
      if (!req.url().startsWith(origin) && !req.url().startsWith('data:') && !req.url().startsWith('blob:')) {
        externalRequests.push(req.url());
      }
    });

    try {
      await page.goto(`${origin}x/${ACCOUNT_ID}/drafts`);
      await page.getByRole('heading', { name: 'Draft a post for review' }).waitFor();

      // 1. Create draft with an image from the PortOS gallery.
      await page.getByLabel('X draft text').fill('Shipping the new cut today');
      await page.getByRole('button', { name: 'Attach image' }).click();
      await page.getByRole('dialog', { name: 'Pick an image from your gallery' }).getByRole('img').first().click();
      await page.getByText('hero.png', { exact: true }).waitFor();
      await page.getByText(/Image · PNG · 1280×720/).waitFor();
      await page.getByLabel('Alt text for hero.png').fill('A blue opening frame.');
      await page.getByRole('button', { name: 'Save draft' }).click();

      // 2. Reload and verify the saved draft + image preview round-trip.
      const card = page.locator('article').filter({ hasText: 'Shipping the new cut today' });
      await card.waitFor();
      await page.reload();
      await card.getByRole('img', { name: 'A blue opening frame.' }).waitFor();
      await card.getByRole('button', { name: 'Copy alt text' }).waitFor();
      expect(state.drafts[0].attachmentRefs).toEqual([{ kind: 'image', ref: 'hero.png', altText: 'A blue opening frame.' }]);

      // 3. Edit: remove image and cancel — unsaved edits must be discarded.
      await card.getByRole('button', { name: 'Edit' }).click();
      await card.getByRole('button', { name: 'Remove hero.png' }).click();
      await card.getByRole('button', { name: 'Cancel' }).click();
      await card.getByRole('img', { name: 'A blue opening frame.' }).waitFor();

      // Edit only alt text and verify the existing draft retains it after reload.
      await card.getByRole('button', { name: 'Edit' }).click();
      await card.getByLabel('Alt text for hero.png').fill('A revised blue opening frame.');
      await card.getByRole('button', { name: 'Save changes' }).click();
      await card.getByRole('img', { name: 'A revised blue opening frame.' }).waitFor();
      await page.reload();
      await card.getByRole('img', { name: 'A revised blue opening frame.' }).waitFor();
      expect(state.drafts[0].attachmentRefs).toEqual([{ kind: 'image', ref: 'hero.png', altText: 'A revised blue opening frame.' }]);

      // 4. Edit: replace image with a video cut, save, and reload.
      await card.getByRole('button', { name: 'Edit' }).click();
      await card.getByRole('button', { name: 'Remove hero.png' }).click();
      await card.getByRole('button', { name: 'Attach video' }).click();
      await page.getByRole('dialog', { name: 'Pick a video from your gallery' }).locator('.grid button').first().click();
      await card.locator('video[aria-label="Video preview: launch-cut.mp4"]').waitFor();
      await card.getByRole('button', { name: 'Save changes' }).click();

      await page.reload();
      const updatedCard = page.locator('article').filter({ hasText: 'Shipping the new cut today' });
      await updatedCard.locator('video[aria-label="Video preview: launch-cut.mp4"]').waitFor();
      await updatedCard.getByText(/Video · MP4 · 1920×1080 · 8s/).waitFor();

      // 5. Submit for review, verify Edit is protected, and verify Review Hub shows the same video.
      await updatedCard.getByRole('button', { name: 'Submit for review' }).click();
      await updatedCard.getByText('Awaiting review').waitFor();
      expect(await updatedCard.getByRole('button', { name: 'Edit' }).count()).toBe(0);

      await page.getByRole('link', { name: 'Open Review Hub' }).click();
      await page.getByRole('heading', { name: 'Review Hub' }).waitFor();
      await page.locator('video[aria-label="Video preview: launch-cut.mp4"]').waitFor();
      await page.getByText('1 attachment').waitFor();

      // 6. Approve and open manual compose handoff.
      await page.getByRole('link', { name: 'Back to X drafts' }).click();
      const reviewCard = page.locator('article').filter({ hasText: 'Shipping the new cut today' });
      await reviewCard.getByRole('button', { name: 'Approve' }).click();
      await reviewCard.getByText(/Manual media step:/).waitFor();
      expect(await reviewCard.getByRole('link', { name: /Download file/ }).getAttribute('href')).toBe('/data/videos/launch-cut.mp4');

      await reviewCard.getByRole('button', { name: /Open compose in X/ }).click();
      await reviewCard.getByText('Opened in X').waitFor();
      await page.getByText(/Manually attach the 1 approved media file/).waitFor();

      // 7. Verify text-only compose handoff, zero page errors, and zero outbound posting requests.
      expect(state.handoffCalls).toEqual([{ kind: 'compose', value: 'Shipping the new cut today' }]);
      expect(externalRequests).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 45_000);
});
