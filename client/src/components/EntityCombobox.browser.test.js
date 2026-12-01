// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import react from '../../vite.react.js';
import { resolveTestChrome } from '../../../scripts/lib/testChrome.js';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../test/browserFixture.js';

const chrome = resolveTestChrome();

describe.skipIf(!chrome)('EntityCombobox browser focus', () => {
  let fixture;

  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'entity-combobox-focus',
      createServer,
      chromium,
      launchOptions: { executablePath: chrome },
      viteConfig: temp => ({
        configFile: false,
        cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: { entries: ['src/components/EntityCombobox.jsx'], include: ['react-dom/client'] },
        root: fileURLToPath(new URL('../..', import.meta.url)),
        plugins: [react(), {
          name: 'entity-combobox-fixture',
          resolveId(id) { if (id === '/entity-combobox-fixture.jsx') return '\0entity-combobox-fixture.jsx'; },
          load(id) {
            if (id !== '\0entity-combobox-fixture.jsx') return;
            return `
              import { createElement as h, Fragment, useState } from 'react';
              import { createRoot } from 'react-dom/client';
              import EntityCombobox from '/src/components/EntityCombobox.jsx';
              import '/src/index.css';

              const items = Array.from({ length: 20 }, (_, i) => ({
                id: String(i), name: 'Option ' + (i + 1),
              }));
              function Fixture() {
                const [value, setValue] = useState('');
                const [selectedId, setSelectedId] = useState(null);
                return h(Fragment, null,
                  h('button', { type: 'button' }, 'Before'),
                  h(EntityCombobox, {
                    items, inputId: 'entity', value, selectedId, onChange: setValue,
                    onPick: item => { setSelectedId(item.id); setValue(item.name); },
                  }),
                  h('button', { type: 'button' }, 'After'),
                );
              }
              createRoot(document.getElementById('root')).render(h(Fixture));
            `;
          },
          configureServer(vite) {
            vite.middlewares.use('/entity-combobox-test', async (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(await vite.transformIndexHtml('/entity-combobox-test',
                '<div id="root"></div><script type="module" src="/entity-combobox-fixture.jsx"></script>'));
            });
          },
        }],
        server: { host: '127.0.0.1', port: 0 },
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);

  afterAll(() => fixture?.close());

  it('skips a scrollable list in both tab directions and closes it when focus leaves', async () => {
    const page = await fixture.browser.newPage();
    try {
      await page.goto(`${fixture.origin}entity-combobox-test`);
      const before = page.getByRole('button', { name: 'Before' });
      const after = page.getByRole('button', { name: 'After' });
      const input = page.getByRole('combobox');
      const list = page.getByRole('listbox');
      const expectFocus = async locator => {
        expect(await locator.evaluate(el => document.activeElement === el)).toBe(true);
      };

      await before.focus();
      await page.keyboard.press('Tab');
      await expectFocus(input);
      const { scrollHeight, clientHeight } = await list.evaluate(el => ({
        scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
      }));
      expect(scrollHeight).toBeGreaterThan(clientHeight);
      await page.keyboard.press('Tab');
      await expectFocus(after);
      expect(await list.count()).toBe(0);

      await page.keyboard.press('Shift+Tab');
      await expectFocus(input);
      expect(await list.count()).toBe(1);
      await page.keyboard.press('Shift+Tab');
      await expectFocus(before);
      expect(await list.count()).toBe(0);

      // Explicit focus inside the popup keeps it open until focus leaves the wrapper.
      await input.focus();
      await list.focus();
      await expectFocus(list);
      await after.focus();
      expect(await list.count()).toBe(0);

      await input.focus();
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('ArrowUp');
      await expectFocus(input);
      expect(await input.getAttribute('aria-activedescendant')).toBe(
        await page.getByRole('option', { name: 'Option 2', exact: true }).getAttribute('id'),
      );
      await page.keyboard.press('Enter');
      expect(await input.inputValue()).toBe('Option 2');
      expect(await list.count()).toBe(0);
      await page.keyboard.press('ArrowDown');
      expect(await list.count()).toBe(1);
      await page.keyboard.press('Escape');
      await expectFocus(input);
      expect(await list.count()).toBe(0);

      await page.keyboard.press('ArrowDown');
      await page.getByRole('option', { name: 'Option 3', exact: true }).click();
      expect(await input.inputValue()).toBe('Option 3');
      await expectFocus(input);
      expect(await list.count()).toBe(0);
    } finally {
      await page.close();
    }
  }, 60000);
});
