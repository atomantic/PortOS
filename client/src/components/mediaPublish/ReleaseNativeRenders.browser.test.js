// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createServer } from 'vite';
import react from '../../../vite.react.js';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../test/browserFixture.js';
import { resolveTestChrome } from '../../../../scripts/lib/testChrome.js';

const { chromium } = createRequire(import.meta.url)('playwright-core');
const executablePath = resolveTestChrome();
describe.skipIf(!executablePath)('Native release render browser flow', () => {
  let fixture;
  const master = { filmVersion: { canPublish: true, currentRenders: [{ renderHistoryId: 'master', filename: 'master.mp4', timelineId: 'wide', width: 1920, height: 1080 }, { renderHistoryId: 'portrait', filename: 'portrait.mp4', timelineId: 'tall', width: 1080, height: 1920 }] }, id: 'mp-synthetic', renderHistoryId: 'master', name: 'Example release',
    source: { timelineId: 'wide', filename: 'master.mp4' }, renderMedia: { width: 1920, height: 1080, durationSec: 100 },
    publishKit: { builtAt: '2026-01-01T00:00:00Z' } };
  const portrait = { name: 'Portrait edit', kind: 'native', renderHistoryId: 'portrait',
    source: { timelineId: 'tall', filename: 'portrait.mp4', renderedAt: '2026-01-01T00:00:00Z' },
    width: 1080, height: 1920, durationSec: 80 };
  const calls = [];
  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'native-release-renders', createServer, chromium, launchOptions: { executablePath },
      viteConfig: temp => ({
        cacheDir: join(temp, 'vite'), configFile: false, root: join(import.meta.dirname, '../../..'),
        optimizeDeps: { entries: ['src/components/mediaPublish/ReleaseNativeRenders.jsx', 'src/components/musicVideo/publish/PublishPostingPanel.jsx'], include: ['react', 'react-dom/client'] },
        plugins: [react(), {
          name: 'native-release-fixture',
          resolveId(id) { if (id === '/native-release.jsx') return '\0native-release.jsx'; },
          load(id) {
            if (id.endsWith('/src/services/socket.js')) return 'export default { on() {}, off() {} };';
            if (id !== '\0native-release.jsx') return;
            return [
              "import React, { useState } from 'react';",
              "import { createRoot } from 'react-dom/client';",
              "import { MemoryRouter } from '/src/lib/router/index.js';",
              "import ReleaseNativeRenders from '/src/components/mediaPublish/ReleaseNativeRenders.jsx';",
              "import PublishPostingPanel from '/src/components/musicVideo/publish/PublishPostingPanel.jsx';",
              "import '/src/index.css';",
              `function App() { const [project, setProject] = useState(${JSON.stringify(master)}); return React.createElement(MemoryRouter, null, React.createElement("main", {className:"p-3 space-y-3"}, React.createElement(ReleaseNativeRenders, {project, replaceProject:setProject}), React.createElement(PublishPostingPanel, {project, publishing:{drafts:{},busy:{},errors:{},enabledTargets:['youtube','shorts'],platforms:{}, prepare:(target, options)=>{window.prepared = {target, options};}}}))); }`,
              "createRoot(document.getElementById('root')).render(React.createElement(App));",
            ].join('\n');
          },
          configureServer(vite) {
            vite.middlewares.use(async (req, res, next) => {
              const path = req.url?.split('?')[0];
              if (path?.startsWith('/api/')) {
                res.setHeader('Content-Type', 'application/json');
                calls.push([req.method, path]);
                if (path.endsWith('/portrait-design')) return res.end(JSON.stringify(null));
                if (path.endsWith('/native-renders')) return res.end(JSON.stringify(req.method === 'POST' ? { ...master, nativeRenders: [portrait] } : [portrait]));
                return res.end(JSON.stringify([]));
              }
              if (path?.startsWith('/data/videos/')) {
                res.statusCode = 200;
                res.setHeader('Content-Type', 'video/mp4');
                return res.end(Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex'));
              }
              if (path === '/') return res.end(await vite.transformIndexHtml('/', '<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module" src="/native-release.jsx"></script>'));
              next();
            });
          },
        }],
        server: { host: '127.0.0.1', port: 0 },
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);
  afterAll(() => fixture?.close());

  it('attaches a portrait without changing master, then selects it only for Shorts', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 390, height: 844 } });
    try {
      await page.goto(fixture.origin);
      await page.getByLabel(/Original master.*1920/).waitFor();
      await page.getByRole('button', { name: 'Find another native render' }).click();
      await page.getByLabel('Finished native render').selectOption('portrait');
      expect(await page.getByLabel('Candidate native render').getAttribute('src')).toBe('/data/videos/portrait.mp4');
      expect(calls.some(([method]) => method === 'POST')).toBe(false);
      await page.getByRole('button', { name: 'Attach this exact render' }).click();
      await page.getByLabel(/Attached native edit.*1080/).waitFor();
      const short = page.locator('li').filter({ has: page.getByRole('button', { name: /YouTube Shorts/ }) }).last();
      const picker = short.getByLabel('Video format and render');
      if (!await picker.isVisible()) await short.getByRole('button', { name: /YouTube Shorts/ }).click();
      await picker.selectOption('portrait');
      expect(await short.getByLabel('Selected native video').getAttribute('src')).toBe('/data/videos/portrait.mp4');
      await short.getByRole('button', { name: 'Fill draft' }).click();
      expect(await page.evaluate(() => window.prepared)).toMatchObject({ target: 'shorts', options: { releaseRenderId: 'portrait' } });
      expect(await page.getByLabel(/Original master.*1920/).getAttribute('src')).toBe('/data/videos/master.mp4');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    } finally { await page.close(); }
  });
});
