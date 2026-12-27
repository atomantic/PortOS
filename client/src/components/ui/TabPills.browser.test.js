// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { createServer } from 'vite';
import react from '../../../vite.react.js';
import { chromium } from 'playwright-core';
import { BROWSER_FIXTURE_STARTUP_MS, startBrowserFixture } from '../../test/browserFixture.js';
import { resolveTestChrome } from '../../../../scripts/lib/testChrome.js';

const chrome = resolveTestChrome();
const root = join(import.meta.dirname, '../../..');
const fixturePath = 'tab-pills-mask-geometry-test';

// Parses a computed Chromium `mask-image: linear-gradient(to right, ...)` into
// resolved pixel stops `[offsetPx, alpha]` across `stripWidth`.
function parseMaskGradientStops(maskImage, stripWidth) {
  if (!maskImage || maskImage === 'none') return null;
  const match = maskImage.match(/linear-gradient\(to right,\s*(.+)\)$/);
  if (!match) return null;
  // Split on commas outside parentheses (e.g. `rgba(0, 0, 0, 0)` / `calc(...)`).
  const parts = [];
  let depth = 0;
  let current = '';
  for (const ch of match[1]) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());

  return parts.map((part) => {
    const colorMatch = part.match(/^(rgba?\([^)]+\)|transparent)\s+(.+)$/);
    if (!colorMatch) throw new Error(`Unexpected gradient stop: ${part}`);
    const [, color, posExpr] = colorMatch;
    const alpha = color === 'transparent' || color === 'rgba(0, 0, 0, 0)' ? 0 : 1;
    let px;
    if (posExpr.endsWith('%')) {
      px = (parseFloat(posExpr) / 100) * stripWidth;
    } else if (posExpr.startsWith('calc(')) {
      const calcMatch = posExpr.match(/^calc\(100%\s*-\s*([0-9.]+)px\)$/);
      if (!calcMatch) throw new Error(`Unexpected calc stop: ${posExpr}`);
      px = stripWidth - parseFloat(calcMatch[1]);
    } else {
      px = parseFloat(posExpr);
    }
    return { px, alpha };
  });
}

// Evaluates the piecewise-linear mask alpha at `x` (in strip-local px).
function evaluateMaskAlpha(stops, x) {
  if (!stops || stops.length === 0) return 1;
  if (x <= stops[0].px) return stops[0].alpha;
  for (let i = 1; i < stops.length; i += 1) {
    const prev = stops[i - 1];
    const next = stops[i];
    if (x <= next.px) {
      if (next.px === prev.px) return next.alpha;
      const t = (x - prev.px) / (next.px - prev.px);
      return prev.alpha + t * (next.alpha - prev.alpha);
    }
  }
  return stops[stops.length - 1].alpha;
}

describe.skipIf(!chrome)('TabPills mask geometry & narrow-container clearance in Chromium', () => {
  let fixture;

  beforeAll(async () => {
    fixture = await startBrowserFixture({
      name: 'tab-pills-mask-geometry',
      createServer,
      chromium,
      launchOptions: { executablePath: chrome, args: ['--mute-audio'] },
      warmup: async (page, origin) => {
        await page.goto(`${origin}${fixturePath}?width=390&variant=underline`, { waitUntil: 'domcontentloaded' });
        await page.getByRole('tablist', { name: 'Sections' }).waitFor();
      },
      viteConfig: (temp) => ({
        configFile: false,
        root,
        cacheDir: join(temp, 'vite-cache'),
        optimizeDeps: { entries: ['src/components/ui/TabPills.jsx'], include: ['react', 'react-dom/client'] },
        plugins: [react(), {
          name: 'tab-pills-mask-geometry-fixture',
          enforce: 'pre',
          resolveId(id) {
            if (id === '/tab-pills-fixture.jsx') return '\0tab-pills-fixture.jsx';
          },
          load(id) {
            if (id !== '\0tab-pills-fixture.jsx') return;
            return `
              import React, { useState } from 'react';
              import { createRoot } from 'react-dom/client';
              import TabPills from '/src/components/ui/TabPills.jsx';
              import '/src/index.css';

              const TABS = [
                { id: 'cast', label: 'Cast' },
                { id: 'places', label: 'Places' },
                { id: 'objects', label: 'Objects' },
                { id: 'events', label: 'Events' },
                { id: 'timeline', label: 'Timeline' },
                { id: 'chapters', label: 'Chapters' },
                { id: 'lore', label: 'Lore' },
                { id: 'notes', label: 'Notes' },
              ];

              function Fixture() {
                const params = new URLSearchParams(location.search);
                const width = Number(params.get('width') || 390);
                const variant = params.get('variant') || 'underline';
                const initialTab = params.get('tab') || 'cast';
                const [activeTab, setActiveTab] = useState(initialTab);
                return React.createElement(
                  'div',
                  { className: 'min-h-screen bg-port-bg text-port-text p-4' },
                  React.createElement(
                    'div',
                    { style: { width: width + 'px' }, 'data-testid': 'strip-host' },
                    React.createElement(TabPills, {
                      variant,
                      ariaLabel: 'Sections',
                      tabs: TABS,
                      activeTab,
                      onChange: setActiveTab,
                    }),
                  ),
                );
              }

              createRoot(document.getElementById('root')).render(React.createElement(Fixture));
            `;
          },
          configureServer(vite) {
            vite.middlewares.use(`/${fixturePath}`, async (_req, res) => {
              res.setHeader('Content-Type', 'text/html');
              res.end(await vite.transformIndexHtml(
                `/${fixturePath}`,
                '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/tab-pills-fixture.jsx"></script></body></html>',
              ));
            });
          },
        }],
        server: { host: '127.0.0.1', port: 0 },
      }),
    });
  }, BROWSER_FIXTURE_STARTUP_MS);

  afterAll(() => fixture?.close());

  async function inspectStrip(page, { width, variant, targetTabName }) {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(`${fixture.origin}${fixturePath}?width=${width}&variant=${variant}`, {
      waitUntil: 'domcontentloaded',
    });
    const tablist = page.getByRole('tablist', { name: 'Sections' });
    await tablist.waitFor();

    // Activate target middle tab via keyboard/DOM click (works even if initially scrolled off-screen).
    await page.evaluate((label) => {
      const tabs = [...document.querySelectorAll('[role="tab"]')];
      const target = tabs.find((t) => t.textContent.trim() === label);
      target?.click();
    }, targetTabName);

    // Wait for layout effect + scroll + re-render to settle.
    await page.waitForFunction((label) => {
      const selected = document.querySelector('[role="tab"][aria-selected="true"]');
      return selected?.textContent.trim() === label;
    }, targetTabName);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

    return page.evaluate(() => {
      const strip = document.querySelector('[role="tablist"]');
      const activeTab = document.querySelector('[role="tab"][aria-selected="true"]');
      const leftChevron = document.querySelector('button[aria-label="Scroll tabs left"]');
      const rightChevron = document.querySelector('button[aria-label="Scroll tabs right"]');
      const stripRect = strip.getBoundingClientRect();
      const tabRect = activeTab.getBoundingClientRect();
      const style = getComputedStyle(strip);
      const maskImage = style.maskImage && style.maskImage !== 'none' ? style.maskImage : style.webkitMaskImage;

      const sampleY = tabRect.top + tabRect.height / 2;
      const hitLeft = document.elementFromPoint(tabRect.left + 2, sampleY);
      const hitCenter = document.elementFromPoint(tabRect.left + tabRect.width / 2, sampleY);
      const hitRight = document.elementFromPoint(tabRect.right - 2, sampleY);

      return {
        scrollFade: strip.getAttribute('data-scroll-fade'),
        scrollLeft: strip.scrollLeft,
        scrollWidth: strip.scrollWidth,
        clientWidth: strip.clientWidth,
        maskImage,
        cssTransparent: strip.style.getPropertyValue('--tab-fade-transparent'),
        cssOpaque: strip.style.getPropertyValue('--tab-fade-opaque'),
        stripRect: { left: stripRect.left, right: stripRect.right, width: stripRect.width },
        tabRect: { left: tabRect.left, right: tabRect.right, width: tabRect.width },
        leftChevronRect: leftChevron ? leftChevron.getBoundingClientRect().toJSON() : null,
        rightChevronRect: rightChevron ? rightChevron.getBoundingClientRect().toJSON() : null,
        tabHitsLeft: Boolean(hitLeft && activeTab.contains(hitLeft)),
        tabHitsCenter: Boolean(hitCenter && activeTab.contains(hitCenter)),
        tabHitsRight: Boolean(hitRight && activeTab.contains(hitRight)),
      };
    });
  }

  it.each(['underline', 'pills'])('keeps the selected middle tab 100% opaque and chevron-free at 180px narrow width (%s)', async (variant) => {
    const page = await fixture.browser.newPage({ viewport: { width: 420, height: 400 } });
    page.setDefaultTimeout(5000);
    try {
      const m = await inspectStrip(page, { width: 180, variant, targetTabName: 'Objects' });
      expect(m.scrollFade).toBe('both');
      expect(m.scrollLeft).toBeGreaterThan(1);

      const stops = parseMaskGradientStops(m.maskImage, m.stripRect.width);
      expect(stops).not.toBeNull();
      // Stops must be monotonically non-decreasing (ramps never cross).
      for (let i = 1; i < stops.length; i += 1) {
        expect(stops[i].px).toBeGreaterThanOrEqual(stops[i - 1].px - 0.5);
      }

      // Opaque ramp must be coupled below the default 68px on a 180px container.
      const opaquePx = parseFloat(m.cssOpaque);
      expect(opaquePx).toBeLessThan(68);
      expect(opaquePx).toBeGreaterThanOrEqual(44);

      // Selected tab must be 100% opaque across its entire left-to-right span.
      const tabLeftLocal = m.tabRect.left - m.stripRect.left;
      const tabRightLocal = m.tabRect.right - m.stripRect.left;
      expect(evaluateMaskAlpha(stops, tabLeftLocal + 0.5)).toBe(1);
      expect(evaluateMaskAlpha(stops, (tabLeftLocal + tabRightLocal) / 2)).toBe(1);
      expect(evaluateMaskAlpha(stops, tabRightLocal - 0.5)).toBe(1);

      // Both 44px chevrons sit inside the transparent zones and never overlap the selected tab.
      expect(m.leftChevronRect).not.toBeNull();
      expect(m.rightChevronRect).not.toBeNull();
      expect(m.leftChevronRect.right).toBeLessThanOrEqual(m.tabRect.left + 0.5);
      expect(m.rightChevronRect.left).toBeGreaterThanOrEqual(m.tabRect.right - 0.5);
      expect(evaluateMaskAlpha(stops, m.leftChevronRect.right - m.stripRect.left - 0.5)).toBe(0);
      expect(evaluateMaskAlpha(stops, m.rightChevronRect.left - m.stripRect.left + 0.5)).toBe(0);

      // Hit-testing confirms no overlaid chevron blocks pointer events on the selected tab.
      expect(m.tabHitsLeft).toBe(true);
      expect(m.tabHitsCenter).toBe(true);
      expect(m.tabHitsRight).toBe(true);
    } finally {
      await page.close();
    }
  });

  it.each(['underline', 'pills'])('omits overlaid chevrons and prevents ramp crossing below 136px (%s at 120px)', async (variant) => {
    const page = await fixture.browser.newPage({ viewport: { width: 420, height: 400 } });
    page.setDefaultTimeout(5000);
    try {
      const m = await inspectStrip(page, { width: 120, variant, targetTabName: 'Objects' });
      expect(m.scrollLeft).toBeGreaterThan(1);

      // 120px cannot fit two 44px chevrons + the selected tab: overlaid chevrons must not render.
      expect(m.leftChevronRect).toBeNull();
      expect(m.rightChevronRect).toBeNull();

      const stops = parseMaskGradientStops(m.maskImage, m.stripRect.width);
      if (stops) {
        // Ramps must never cross.
        for (let i = 1; i < stops.length; i += 1) {
          expect(stops[i].px).toBeGreaterThanOrEqual(stops[i - 1].px - 0.5);
        }
        // Selected tab must remain 100% opaque across its full width.
        const tabLeftLocal = m.tabRect.left - m.stripRect.left;
        const tabRightLocal = m.tabRect.right - m.stripRect.left;
        expect(evaluateMaskAlpha(stops, tabLeftLocal + 0.5)).toBe(1);
        expect(evaluateMaskAlpha(stops, (tabLeftLocal + tabRightLocal) / 2)).toBe(1);
        expect(evaluateMaskAlpha(stops, tabRightLocal - 0.5)).toBe(1);
      }

      // Full selected tab is unobstructed for pointer clicks.
      expect(m.tabHitsLeft).toBe(true);
      expect(m.tabHitsCenter).toBe(true);
      expect(m.tabHitsRight).toBe(true);
    } finally {
      await page.close();
    }
  });

  it('uses the full 44px transparent + 24px fade ramp (68px) on a standard 390px mobile strip', async () => {
    const page = await fixture.browser.newPage({ viewport: { width: 420, height: 400 } });
    page.setDefaultTimeout(5000);
    try {
      const m = await inspectStrip(page, { width: 390, variant: 'underline', targetTabName: 'Timeline' });
      expect(m.scrollFade).toBe('both');
      expect(m.cssTransparent).toBe('44px');
      expect(m.cssOpaque).toBe('68px');

      const stops = parseMaskGradientStops(m.maskImage, m.stripRect.width);
      expect(stops).not.toBeNull();
      const tabLeftLocal = m.tabRect.left - m.stripRect.left;
      const tabRightLocal = m.tabRect.right - m.stripRect.left;
      expect(evaluateMaskAlpha(stops, tabLeftLocal + 0.5)).toBe(1);
      expect(evaluateMaskAlpha(stops, tabRightLocal - 0.5)).toBe(1);
      expect(m.leftChevronRect).not.toBeNull();
      expect(m.rightChevronRect).not.toBeNull();
      expect(evaluateMaskAlpha(stops, 43.5)).toBe(0);
      expect(evaluateMaskAlpha(stops, m.stripRect.width - 43.5)).toBe(0);
      expect(m.tabHitsLeft).toBe(true);
      expect(m.tabHitsCenter).toBe(true);
      expect(m.tabHitsRight).toBe(true);
    } finally {
      await page.close();
    }
  });
});
