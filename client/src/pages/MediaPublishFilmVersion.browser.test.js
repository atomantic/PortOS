// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createServer } from 'vite';
import react from '../../vite.react.js';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../test/browserFixture.js';
import { resolveTestChrome } from '../../../scripts/lib/testChrome.js';

const { chromium } = createRequire(import.meta.url)('playwright-core');
const executablePath = resolveTestChrome();
describe.skipIf(!executablePath)('Film release version browser flow', () => {
  let fixture;
  const project = { id: 'mp-synthetic', name: 'Example Film', renderHistoryId: 'original',
    source: { kind: 'film', workId: 'film', timelineId: 'wide', filename: 'old.mp4', renderedAt: '2026-07-01T06:30:00Z' },
    audioAnalysis: { durationSec: 100 }, renderMedia: { width: 1920, height: 1080, durationSec: 100 },
    publishKit: { skippedTargets: [], posts: { youtube: { url: 'https://example.org/old', postedAt: '2026-01-01' } }, copy: { x: { hook: 'Earlier draft' } }, coverArt: { filename: 'cover.png' } }, treatment: { brief: { aspectRatio: '16:9' } },
    filmVersion: { state: 'earlier', canPublish: false, canonicalId: 'mp-synthetic', latestReleaseId: 'mp-current', latestFilename: 'new.mp4', latestRenderedAt: '2026-01-01T07:30:00Z', currentRenders: [{ releaseId: 'mp-current', renderHistoryId: 'current', timelineId: 'wide', filename: 'new.mp4', renderedAt: '2026-01-01T07:30:00Z', timelineCutHash: 'a'.repeat(64), width: 1920, height: 1080 }] },
  };
  const updated = { ...project, publishKit: { skippedTargets: [] }, renderHistoryId: 'current', source: { ...project.source, filename: 'new.mp4', renderedAt: '2026-01-01T07:30:00Z' },
    filmVersion: { state: 'current', canPublish: true, canonicalId: project.id },
    versionHistory: [{ ...project, publishKit: { posts: { youtube: { url: 'https://example.org/earlier', postedAt: '2026-01-01T00:00:00Z' } } } }],
  };
  let current = project;
  let updates = 0;
  let platforms = { youtube: { enabled: true } };
  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'film-release-version', createServer, chromium, launchOptions: { executablePath },
      viteConfig: temp => ({
        cacheDir: join(temp, 'vite'), configFile: false, root: join(import.meta.dirname, '../..'),
        optimizeDeps: { entries: ['src/pages/MediaPublish.jsx'], include: ['react', 'react-dom/client'] },
        plugins: [react(), {
          name: 'film-release-version-fixture',
          resolveId(id) { if (id === '/release-fixture.jsx') return '\0release-fixture.jsx'; },
          load(id) {
            if (id.endsWith('/src/services/socket.js')) return 'export default { on() {}, off() {}, emit() {}, connected: true };';
            if (id !== '\0release-fixture.jsx') return;
            return [
              "import React from 'react';",
              "import { createRoot } from 'react-dom/client';",
              "import { createMemoryRouter, RouterProvider } from '/src/lib/router/index.js';",
              "import MediaPublish from '/src/pages/MediaPublish.jsx';",
              "import RenderDownloads from '/src/components/media/RenderDownloads.jsx';",
              "import '/src/index.css';",
              "const router=createMemoryRouter([{path:'/film/example',element:React.createElement(RenderDownloads,{name:'Example Film',lastRender:{historyId:'current',filename:'new.mp4'}})},{path:'/media/publish/:releaseId',element:React.createElement(MediaPublish)}],{initialEntries:['/film/example']});",
              "createRoot(document.getElementById('root')).render(React.createElement(RouterProvider,{router}));",
            ].join('\n');
          },
          configureServer(vite) {
            vite.middlewares.use(async (req, res, next) => {
              const path = req.url?.split('?')[0];
              if (path?.startsWith('/api/')) {
                res.setHeader('Content-Type', 'application/json');
                if (path === '/api/settings') return res.end(JSON.stringify({ timezone: 'America/Los_Angeles' }));
                if (path.endsWith('/update-film-render')) { updates++; current = updated; return res.end(JSON.stringify({ id: current.id })); }
                if (path.endsWith('/releases/mp-current')) return res.end(JSON.stringify({ ...updated, id: 'mp-current', filmVersion: { state: 'current', canPublish: false, canonicalId: project.id, currentRenders: project.filmVersion.currentRenders } }));
                if (path.endsWith('/releases/mp-synthetic')) return res.end(JSON.stringify(current));
                if (path.endsWith('/publish/platforms')) return res.end(JSON.stringify({ platforms, history: {} }));
                if (path === '/api/tracks') return res.end(JSON.stringify({ tracks: [] }));
                if (path.endsWith('/publish/drafts')) return res.end(JSON.stringify({ drafts: [] }));
                return res.end(JSON.stringify({}));
              }
              if (path?.startsWith('/data/videos/')) {
                res.setHeader('Content-Type', 'video/mp4');
                return res.end(Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex'));
              }
              if (path === '/') return res.end(await vite.transformIndexHtml('/', '<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module" src="/release-fixture.jsx"></script>'));
              next();
            });
          },
        }],
        server: { host: '127.0.0.1', port: 0 },
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);
  afterAll(() => fixture?.close());

  it('blocks stale publication, confirms exact replacement and keeps old posted receipt', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'en-US', timezoneId: 'UTC' });
    try {
      await page.goto(fixture.origin);
      await page.getByRole('link', { name: 'Publish Example Film' }).click();
      await page.getByText('Latest Film render is ready', { exact: true }).waitFor();
      await page.getByText(/Latest export: new.mp4.*Dec 31, 2025, 11:30 PM/).waitFor();
      expect(await page.getByLabel('Current Film candidate').getAttribute('src')).toBe('/data/videos/new.mp4');
      expect(await page.getByRole('link', { name: 'Open timeline' }).count()).toBe(0);
      expect(await page.getByText(/Earlier Film release · read only/).count()).toBe(0);
      expect(await page.getByLabel('Include YouTube').count()).toBe(0);
      await page.getByText('This render’s saved draft and receipts').click();
      expect(await page.getByRole('link', { name: 'Posted link' }).getAttribute('href')).toBe('https://example.org/old');
      await page.getByText('Saved draft copy and files').click();
      expect(await page.getByText('Earlier draft', { exact: false }).count()).toBe(1);
      expect(await page.getByRole('link', { name: 'Download Cover art' }).getAttribute('href')).toBe('/data/video-thumbnails/cover.png');
      expect(updates).toBe(0);
      await page.getByRole('button', { name: 'Use latest render' }).click();
      await page.getByText('Current Film version').waitFor();
      await page.getByText('Rendered Dec 31, 2025, 11:30 PM', { exact: false }).waitFor();
      expect(updates).toBe(1);
      expect(await page.getByLabel('Release master').getAttribute('src')).toBe('/data/videos/new.mp4');
      await page.getByText('Earlier releases and receipts').click();
      expect(await page.getByRole('link', { name: 'Posted link' }).getAttribute('href')).toBe('https://example.org/earlier');
      expect(await page.getByText('Example Film · Jun 30, 2026, 11:30 PM').isVisible()).toBe(true);
    } finally { await page.close(); }
  });
  it.each([390, 1440])('groups artwork with its own destinations at viewport width %i', async (width) => {
    current = { ...updated, publishKit: { skippedTargets: [], builtAt: '2026-01-01', master: { renderHistoryId: 'current', filename: 'new.mp4' },
      youtubeThumbnail: { filename: 'thumbnail.jpg', title: 'Thumbnail title' }, coverArt: { filename: 'cover.png', title: 'Cover title' } } };
    platforms = { youtube: { enabled: true }, shorts: { enabled: true }, suno: { enabled: true }, sunoHook: { enabled: true }, distrokid: { enabled: true } };
    const page = await fixture.browser.newPage({ viewport: { width, height: 844 }, locale: 'en-US', timezoneId: 'UTC' });
    try {
      await page.goto(fixture.origin);
      await page.getByRole('link', { name: 'Publish Example Film' }).click();
      await page.getByText('Current Film version', { exact: true }).waitFor();
      const youtube = page.getByRole('region', { name: 'YouTube publishing', exact: true });
      const music = page.getByRole('region', { name: 'Music services', exact: true });
      const thumbnail = youtube.getByRole('region', { name: 'YouTube thumbnail', exact: true });
      const cover = music.getByRole('region', { name: 'Cover art', exact: true });
      await youtube.getByLabel('Include YouTube', { exact: true }).waitFor();
      await music.getByLabel('Include DistroKid', { exact: true }).waitFor();
      expect(await page.getByRole('region', { name: 'YouTube thumbnail', exact: true }).count()).toBe(1);
      expect(await page.getByRole('region', { name: 'Cover art', exact: true }).count()).toBe(1);
      expect(await youtube.getByLabel('Include YouTube Shorts').count()).toBe(0);
      expect(await page.getByLabel('Include YouTube Shorts').count()).toBe(1);
      expect(await music.getByLabel('Include Suno', { exact: true }).count()).toBe(1);
      expect(await music.getByLabel('Include Suno Hook', { exact: true }).count()).toBe(1);
      expect(await music.getByLabel('Soundtrack for music services').count()).toBe(1);
      await thumbnail.getByRole('button', { name: /YouTube thumbnail/ }).click();
      await cover.getByRole('button', { name: /Cover art/ }).click();
      expect(await thumbnail.getByRole('link', { name: 'Download' }).getAttribute('href')).toBe('/data/video-thumbnails/thumbnail.jpg');
      expect(await cover.getByRole('link', { name: 'Download' }).getAttribute('href')).toBe('/data/video-thumbnails/cover.png');
      // Keep each grouped destination usable at narrow and wide widths.
      for (const group of [youtube, music]) {
        const bounds = await group.boundingBox();
        expect(bounds.x).toBeGreaterThanOrEqual(0);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(width + 1);
        expect(await group.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(2);
      }
      await page.getByLabel('Jump to destination').selectOption('distrokid');
      expect(await music.getByLabel('Include DistroKid').evaluate(el => el === document.activeElement)).toBe(true);
    } finally {
      await page.close();
      platforms = { youtube: { enabled: true } };
      current = project;
    }
  });

});
