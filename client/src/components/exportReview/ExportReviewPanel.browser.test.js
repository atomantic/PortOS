// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import react from '../../../vite.react.js';
import { resolveTestChrome } from '../../../../scripts/lib/testChrome.js';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../test/browserFixture.js';

const chrome = resolveTestChrome();
const root = join(import.meta.dirname, '../../..');

describe.skipIf(!chrome)('Export review on small and large screens', () => {
  let fixture;
  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'export-review', createServer, chromium, launchOptions: { executablePath: chrome },
      viteConfig: temp => ({
        configFile: false, root, cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: { entries: ['src/components/exportReview/ExportReviewPanel.jsx'], include: ['react', 'react-dom/client'] },
        plugins: [react(), {
          name: 'export-review-fixture', enforce: 'pre',
          resolveId(id) {
            if (id === '/review-fixture.jsx') return '\0review-fixture.jsx';
            if (/\/services\/apiExportReview(?:\.js)?$/.test(id)) return '\0review-fixture-api';
          },
          load(id) {
            if (id === '\0review-fixture-api') return `
              const range = { startSec: 2, endSec: 3 };
              const row = { kind: 'action', label: 'Expected action with a long descriptive phrase', mapping: { status: 'mapped', ranges: [range] }, window: range, evidence: [], verdict: null };
              const items = [
                ...Array.from({ length: 96 }, (_, i) => ({ ...row, id: 'action-' + i, label: row.label + ' ' + i })),
                ...Array.from({ length: 6 }, (_, i) => ({ ...row, id: 'motion-' + i, kind: 'motion', label: 'Possible repeated frame during movement ' + i, motion: { kind: 'repeat' }, mapping: { status: 'measured', ranges: [range] } })),
              ];
              const review = { id: 'r', filename: 'example.mp4', mediaRevision: 'a'.repeat(64), durationSec: 7, hasAudio: true, subject: { kind: 'film', label: 'Example film', workId: 'work' }, state: 'current', items, summary: { total: 102, observed: 0, missing: 0, unverified: 102, partial: false }, handoff: { items: [], text: '' }, motionScan: { status: 'complete' } };
              export const startExportReview = async () => review;
              export const listExportReviews = async () => [];
              export const getExportReview = startExportReview;
              const unavailable = async () => { throw Error('Fixture is read-only'); };
              export const addExportReviewItem = unavailable, recordExportVerdict = unavailable, setExportItemTiming = unavailable, scanExportMotion = unavailable, getExportListeningSample = unavailable, getExportMotionFrames = unavailable, getExportReviewContactSheet = unavailable;
            `;
            if (id !== '\0review-fixture.jsx') return;
            return `
              import React from 'react';
              import { createRoot } from 'react-dom/client';
              import { MemoryRouter } from '/src/lib/router/index.js';
              import ExportReviewPanel from '/src/components/exportReview/ExportReviewPanel.jsx';
              import '/src/index.css';
              const h = React.createElement;
              createRoot(document.getElementById('root')).render(h(MemoryRouter, null, h(ExportReviewPanel, { open: true, historyId: 'render', title: 'Example film', onClose() {} })));
            `;
          },
          configureServer(vite) {
            vite.middlewares.use('/export-review-test', async (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(await vite.transformIndexHtml('/export-review-test', '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/review-fixture.jsx"></script></body></html>'));
            });
          },
        }],
        server: { host: '127.0.0.1', port: 0 },
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);

  afterAll(() => fixture?.close());

  it.each([320, 390, 1200])('fits %ipx and renders only priority rows initially', async width => {
    const page = await fixture.browser.newPage({ viewport: { width, height: 800 } });
    try {
      await page.goto(`${fixture.origin}export-review-test`);
      await page.getByRole('heading', { name: 'Review candidates and notes (6)' }).waitFor();
      const rows = page.locator('[data-item-id]');
      expect(await rows.count()).toBe(6);
      const video = page.getByLabel('Exported video');
      expect((await video.boundingBox()).height).toBeLessThanOrEqual(336);
      const assertFits = async () => {
        expect(await page.evaluate(() => Math.max(document.documentElement.scrollWidth,
          ...[...document.querySelectorAll('[role="dialog"] *')].filter(element => element.getClientRects().length > 0).map(element => Math.ceil(element.getBoundingClientRect().right))))).toBeLessThanOrEqual(width);
      };
      await assertFits();
      await page.getByText('Evidence and verdict', { exact: true }).first().click();
      await assertFits();
      await page.getByRole('button', { name: 'Show expected checklist (96 other checks)' }).click();
      expect(await rows.count()).toBe(102);
      await assertFits();
      await page.getByRole('button', { name: 'Hide expected checklist' }).click();
      expect(await page.locator('[data-item-id="action-95"]').isVisible()).toBe(false);
    } finally { await page.close(); }
  }, 60_000);
});
