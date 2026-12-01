// @vitest-environment node
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer } from 'vite';
import react from '../../vite.react.js';
import { chromium } from 'playwright-core';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from './browserFixture.js';
import { resolveTestChrome } from '../../../scripts/lib/testChrome.js';

const chrome = resolveTestChrome();
const CLIENT_DIR = resolve(import.meta.dirname, '../..');
const WAIT_MS = 5000;

const COUNTER = (label) => `import { useState } from 'react';
export default function Counter() {
  const [count, setCount] = useState(0);
  return <button type="button" onClick={() => setCount(count + 1)}>${label} {count}</button>;
}
`;
// A non-component export makes this module a boundary only while its value is unchanged.
const BADGE = (text) => `export const BADGE_TEXT = '${text}';
export function Badge() {
  return <output>{BADGE_TEXT}</output>;
}
`;
const MAIN = `import { createRoot } from 'react-dom/client';
import Counter from './Counter.jsx';
import { Badge } from './Badge.jsx';
window.__bootId = Math.random();
createRoot(document.getElementById('root')).render(<><Counter /><Badge /></>);
`;

// Fast Refresh end to end, the path `npm run dev` relies on. The shared browser
// fixture turns HMR off for every other suite because their Vite root is the
// live client tree (#12230); this suite serves a private root, so it turns
// HMR and the watcher back on.
describe.skipIf(!chrome)('React Fast Refresh in the Vite dev server', () => {
  let fixture;
  let page;
  let app;
  const pageErrors = [];

  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'react-refresh',
      createServer: (config) => createServer({ ...config, server: { ...config.server, hmr: true, watch: {} } }),
      chromium,
      launchOptions: { executablePath: chrome },
      viteConfig: (temp) => {
        app = join(temp, 'app');
        mkdirSync(app);
        symlinkSync(join(CLIENT_DIR, 'node_modules'), join(app, 'node_modules'), 'junction');
        writeFileSync(join(app, 'index.html'), '<!doctype html><html><head></head><body><div id="root"></div><script type="module" src="/main.jsx"></script></body></html>');
        writeFileSync(join(app, 'main.jsx'), MAIN);
        writeFileSync(join(app, 'Counter.jsx'), COUNTER('first label'));
        writeFileSync(join(app, 'Badge.jsx'), BADGE('badge one'));
        return {
          configFile: false,
          root: app,
          cacheDir: join(temp, 'vite-cache'),
          logLevel: 'silent',
          optimizeDeps: { entries: ['main.jsx'], include: ['react', 'react-dom/client', 'react/jsx-dev-runtime'] },
          plugins: [react()],
          server: { host: '127.0.0.1', port: 0 },
        };
      },
    });
    page = await fixture.browser.newPage();
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.goto(fixture.origin);
  }, BROWSER_FIXTURE_STARTUP_MS);

  afterAll(async () => {
    await fixture?.close();
  });

  const button = () => page.getByRole('button');
  const bootId = () => page.evaluate(() => window.__bootId);

  it('re-renders an edited component in place and keeps its state', async () => {
    await button().filter({ hasText: 'first label 0' }).waitFor({ timeout: WAIT_MS });
    const before = await bootId();
    await button().click();
    await button().filter({ hasText: 'first label 1' }).waitFor({ timeout: WAIT_MS });

    await writeFile(join(app, 'Counter.jsx'), COUNTER('second label'));

    await button().filter({ hasText: 'second label 1' }).waitFor({ timeout: WAIT_MS });
    expect(await bootId()).toBe(before);
    expect(pageErrors).toEqual([]);
  });

  it('reloads the page when an edit changes a non-component export', async () => {
    const before = await bootId();
    await writeFile(join(app, 'Badge.jsx'), BADGE('badge two'));

    await page.getByText('badge two').waitFor({ timeout: WAIT_MS });
    // Whichever label the counter shows, the reload reset its count.
    await button().filter({ hasText: / 0$/ }).waitFor({ timeout: WAIT_MS });
    expect(await bootId()).not.toBe(before);
    expect(pageErrors).toEqual([]);
  });
});
