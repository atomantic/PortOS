// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '../../../vite.react.js';
import { chromium } from 'playwright-core';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../test/browserFixture.js';
import { resolveTestChrome } from '../../../../scripts/lib/testChrome.js';

const chrome = resolveTestChrome();
const root = fileURLToPath(new URL('../../../', import.meta.url));
const PATH = 'settings/ai-assignments';

async function loadAssignments(page, origin) {
  await page.goto(`${origin}${PATH}`, { waitUntil: 'domcontentloaded' });
  // Clean rows are summaries; open one so its selects are measured.
  await page.getByRole('button', { name: 'Edit Production planning model a' }).click();
  await page.getByLabel('Model for Production planning model a').waitFor({ state: 'visible' });
}

const API = `
  const providers = Array.from({ length: 10 }, (_, i) => ({ id: 'example-' + i, name: 'Example provider ' + i, type: 'api', enabled: true, defaultModel: 'example-model', models: ['example-model', 'example-model-with-a-rather-long-name-for-a-phone-width-select'] }));
  const entry = (id, provider) => ({ id, area: 'Creative Director', label: 'Production planning model ' + id, source: 'settings.creativeDirector.plan.with.a.long.path.' + id, link: '/settings/example',
    scope: 'global', assignmentType: 'Creative workflows', editable: true, providerEditable: true, modelEditable: true, effortEditable: true, providerTypes: ['api'], providerOptions: null, modelOptions: null,
    modelFilter: null, needsTools: false, providerId: provider.id, model: 'example-model', effort: '' });
  export const getAiAssignments = async () => ({ activeProvider: providers[0].id, providers, assignments: providers.map((provider, i) => entry(i === 0 ? 'a' : String(i), provider)) });
  export const updateAiAssignment = async () => ({});
`;

// Uniquely catches what happy-dom cannot measure: the real Tailwind layout of the phone and tablet cards.
describe.skipIf(!chrome)('AI assignments layout in Chromium', () => {
  let fixture;

  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'ai-assignments-layout-15179', createServer, chromium,
      launchOptions: { executablePath: chrome, args: ['--mute-audio'] },
      // Compile the cold Vite graph within the fixture's bounded setup.
      warmup: loadAssignments,
      viteConfig: (temp) => ({
        configFile: false, root, cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: { entries: ['src/components/settings/AiAssignmentsTab.jsx'], include: ['react', 'react-dom/client'] },
        plugins: [react(), {
          name: 'ai-assignments-layout-fixture', enforce: 'pre',
          resolveId(id) {
            if (id === '/ai-assignments-layout-fixture.jsx') return '\0ai-assignments-layout-fixture.jsx';
            if (id === '../../services/apiSystem.js') return '\0ai-assignments-api';
            if (id === '../services/apiLocalLlm') return '\0ai-assignments-llm';
            if (id === '../ui/Toast') return '\0ai-assignments-toast';
          },
          load(id) {
            if (id === '\0ai-assignments-api') return API;
            if (id === '\0ai-assignments-llm') return 'export const getVisionModels = async () => ({ models: [] }); export const getToolUseModels = async () => ({ models: [] });';
            if (id === '\0ai-assignments-toast') return 'export default { success() {}, error() {}, info() {} };';
            if (id !== '\0ai-assignments-layout-fixture.jsx') return;
            return `
              import React from 'react';
              import { createRoot } from 'react-dom/client';
              import { MemoryRouter } from '/src/lib/router/index.js';
              import AiAssignmentsTab from '/src/components/settings/AiAssignmentsTab.jsx';
              import '/src/index.css';
              const rail = innerWidth >= 1024 ? 256 : 0;
              createRoot(document.getElementById('root')).render(React.createElement(MemoryRouter, { initialEntries: [location.pathname] },
                React.createElement('main', { className: 'max-w-full p-2', style: { marginLeft: rail, width: 'calc(100% - ' + rail + 'px)' } },
                  React.createElement(AiAssignmentsTab))));`;
          },
          configureServer(vite) {
            vite.middlewares.use(`/${PATH}`, async (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(await vite.transformIndexHtml(`/${PATH}`, '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/ai-assignments-layout-fixture.jsx"></script></body></html>'));
            });
          },
        }],
        server: { host: '127.0.0.1', port: 0 },
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);

  afterAll(() => fixture?.close());

  const open = async (width) => {
    const context = await fixture.browser.newContext({ viewport: { width, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await loadAssignments(page, fixture.origin);
    return { context, page };
  };

  it.each([390, 768])('stacks each assignment as a card with nothing wider than the page at %i px', async (width) => {
    const { context, page } = await open(width);
    try {
      expect(await page.locator('table').count()).toBe(0);
      const overflowing = await page.evaluate((limit) => [...document.querySelectorAll('main *')]
        .filter((element) => element.getBoundingClientRect().right > limit + 0.5)
        .map((element) => element.tagName), width);
      expect(overflowing).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      const name = await page.getByText('Production planning model a', { exact: true }).boundingBox();
      const model = await page.getByLabel('Model for Production planning model a').boundingBox();
      expect(model.y).toBeGreaterThan(name.y);
      expect(model.y - name.y).toBeLessThan(260);
      const link = await page.getByRole('link', { name: 'Open' }).first().boundingBox();
      expect(link.height).toBeGreaterThanOrEqual(44);
    } finally {
      await context.close();
    }
  });

  it('keeps the table at desktop width', async () => {
    const { context, page } = await open(1100);
    try {
      expect(await page.locator('table').count()).toBe(1);
    } finally {
      await context.close();
    }
  });

  it.each([1440, 390])('shows all provider filters inside their group at %i px', async (width) => {
    const { context, page } = await open(width);
    try {
      const group = page.getByRole('group', { name: 'Filter by provider' });
      expect(await group.getByRole('button').count()).toBe(11);
      const layout = await group.evaluate(element => {
        const bounds = element.getBoundingClientRect();
        const chips = [...element.querySelectorAll('button')].map(chip => chip.getBoundingClientRect());
        return {
          scrollable: element.scrollWidth > element.clientWidth,
          rows: new Set(chips.map(chip => chip.top)).size,
          clipped: chips.some(chip => chip.left < bounds.left || chip.right > bounds.right || chip.bottom > bounds.bottom),
        };
      });
      expect(layout).toEqual({ scrollable: false, rows: expect.any(Number), clipped: false });
      expect(layout.rows).toBeGreaterThan(1);
    } finally {
      await context.close();
    }
  });
});
