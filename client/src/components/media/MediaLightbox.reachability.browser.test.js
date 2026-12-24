// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest';
import { BROWSER_FIXTURE_STARTUP_MS } from '../../test/browserFixture.js';
import { startLightboxFixture } from '../../test/lightbox.testFixtures.js';
import { resolveTestChrome } from '../../../../scripts/lib/testChrome.js';

const chrome = resolveTestChrome();

// Vitest reports a timeout only as "Test timed out in 60000ms". The clock names
// the phase in flight and what each finished phase cost (#12657); phase names
// are a fixed set, so the line stays bounded.
function phaseClock() {
  const finished = new Map();
  const startedAt = performance.now();
  let current = null;
  return {
    async run(name, work) {
      current = { name, at: performance.now() };
      try {
        return await work();
      } finally {
        const prior = finished.get(name) ?? { count: 0, ms: 0 };
        finished.set(name, { count: prior.count + 1, ms: prior.ms + performance.now() - current.at });
        current = null;
      }
    },
    describe() {
      const done = [...finished].map(([name, { count, ms }]) => `${name} ${count}x ${Math.round(ms)}ms`).join(', ');
      const running = current ? `; in flight: ${current.name} ${Math.round(performance.now() - current.at)}ms` : '';
      return `${Math.round(performance.now() - startedAt)}ms elapsed${running}; finished: ${done || 'none'}`;
    },
  };
}

// Counts only, never URLs or messages. The fixture is static (watcher and HMR
// off, #12230), so one navigation and no reload, page error or failing request
// is the baseline; the client's routine "[vite] connecting/connected" lines are
// not counted.
function countPageEvents(page) {
  const seen = { navigations: 0, pageErrors: 0, viteReloads: 0, httpErrors: 0 };
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) seen.navigations += 1; });
  page.on('pageerror', () => { seen.pageErrors += 1; });
  page.on('console', message => { if (/^\[vite\] (page reload|hot updated|server connection lost)/.test(message.text())) seen.viteReloads += 1; });
  page.on('response', response => { if (response.status() >= 400) seen.httpErrors += 1; });
  return () => Object.entries(seen).map(([name, count]) => `${name}=${count}`).join(' ');
}

const REACHABLE_VIEWPORTS = [[360, 640], [390, 667], [360, 800], [768, 1024], [1440, 900]];

// Its own file, apart from MediaLightbox.browser.test.js, so a second worker can
// run this matrix alongside the rest of the lightbox checks (#25542).
describe.skipIf(!chrome)('MediaLightbox reachability across themes and viewports', () => {
  let browser;
  let fixture;
  let origin;
  beforeAll(async () => {
    // Each startup phase is bounded and cleaned up inside the hook (#10543).
    fixture = await startLightboxFixture(chrome);
    ({ browser, origin } = fixture);
  }, BROWSER_FIXTURE_STARTUP_MS);
  afterAll(() => fixture?.close());

  // This catches footer-induced body collapse using real CSS rectangles, not
  // class names. All media and callbacks are synthetic and requests intercepted.
  // One case per theme and viewport, like the cases around it: the combined loop
  // held ~1,300 browser round trips in a single 60s budget, so a loaded host
  // overran it with no single stalled phase (#12657).
  it.each(['classic-midnight', 'kestrel-neon'].flatMap(theme => REACHABLE_VIEWPORTS.map(([width, height]) => [theme, width, height])))(
    'keeps settings and image/video actions reachable in %s at %dx%d', async (theme, width, height) => {
      const phases = phaseClock();
      const page = await browser.newPage({ viewport: { width, height }, hasTouch: true });
      const pageEvents = countPageEvents(page);
      onTestFailed(() => console.error(`❌ lightbox ${theme} ${width}x${height} failed after ${phases.describe()}; ${pageEvents()}`));
      try {
        await page.route('**/api/**', route => route.fulfill({ json: { providers: [], items: [] } }));
        await phases.run('goto', () => page.goto(`${origin}lightbox-test?theme=${theme}`));
        for (const opener of ['#gallery', '#opener']) {
          await phases.run('open', () => page.locator(opener).click());
          const aside = page.locator('aside');
          const prompt = aside.locator('#media-prompt');
          await phases.run('fill', () => prompt.fill('Synthetic multiline prompt\nSecond invented line\nThird invented line'));
          await phases.run('reach', async () => {
            // Every matrix window is above `short-viewport`, so the rows are pinned.
            const body = aside.locator('header + div > div');
            const bounds = await body.boundingBox();
            expect(bounds.height, `${width}x${height} editing region`).toBeGreaterThan(120);
            const header = await aside.locator('header').boundingBox();
            const assertReachable = async locator => {
              await locator.evaluate(el => el.scrollIntoView({ block: 'center', inline: 'nearest' }));
              const rect = await locator.boundingBox();
              const viewport = await body.boundingBox();
              // Pinned footers sit outside the field scroller by design.
              if (!await locator.evaluate(el => !!el.closest('footer'))) {
                expect(rect.y).toBeGreaterThanOrEqual(viewport.y - 1);
                expect(rect.y + rect.height).toBeLessThanOrEqual(viewport.y + viewport.height + 1);
              }
              const close = await aside.getByRole('button', { name: 'Close', exact: true }).boundingBox();
              expect(close.y).toBeGreaterThanOrEqual(0);
              expect(close.y + close.height).toBeLessThanOrEqual(height);
              expect((await aside.locator('header').boundingBox()).y).toBeCloseTo(header.y);
              const card = await aside.evaluate(el => el.parentElement.getBoundingClientRect().toJSON());
              expect(card.y).toBeGreaterThanOrEqual(0);
              expect(card.bottom).toBeLessThanOrEqual(height);
            };
            await assertReachable(prompt);
            await assertReachable(aside.getByRole('button', { name: 'Save prompt' }));
            for (const control of await aside.locator('footer button, footer a, button:has-text("Save prompt")').all()) {
              const rect = await control.boundingBox();
              expect(rect.height).toBeGreaterThanOrEqual(44);
              expect(rect.width).toBeGreaterThanOrEqual(44);
            }
            const fullScreen = page.getByRole('button', { name: 'Full screen', exact: true });
            if (opener === '#opener') {
              expect(await fullScreen.isVisible()).toBe(false);
              const video = page.getByRole('dialog').locator('video');
              expect(await video.evaluate(v => v.controls && v.playsInline && !v.controlsList.contains('nofullscreen'))).toBe(true);
            } else {
              const rect = await fullScreen.boundingBox();
              expect(rect.width).toBeGreaterThanOrEqual(44);
              expect(rect.height).toBeGreaterThanOrEqual(44);
            }
            await assertReachable(aside.getByRole('textbox', { name: 'Note' }));
            for (const control of await aside.locator('footer button, footer a').all()) await assertReachable(control);
          });
          // Pointer overlap from gallery arrows is tracked independently in #10690.
          await phases.run('dismiss', async () => {
            await page.keyboard.press('Escape');
            await page.getByRole('dialog').waitFor({ state: 'detached' });
          });
        }
      } finally {
        await phases.run('teardown', () => page.close());
      }
    }, 60000);

  // Layout on open: nothing here scrolls before the rows are measured. The
  // portrait picture is taller than the space a 60% pane leaves on a phone.
  const OPEN_VIEWPORTS = [[390, 844], [360, 640], [1280, 720], [1440, 780], [1512, 860], [820, 1180], [844, 390]];

  it('opens with both action rows in the window and the picture inside its space', async () => {
    await Promise.all(OPEN_VIEWPORTS.flatMap(([width, height]) => ['#gallery', '#opener'].map(async opener => {
      const label = `${opener === '#opener' ? 'video' : 'image'} ${width}x${height}`;
      const page = await browser.newPage({ viewport: { width, height }, hasTouch: true });
      try {
        await page.route('**/api/**', route => route.fulfill({ json: { providers: [], items: [] } }));
        await page.goto(`${origin}lightbox-test?portrait`);
        await page.locator(opener).click();
        const dialog = page.getByRole('dialog');
        const aside = dialog.locator('aside');
        const media = dialog.locator(opener === '#opener' ? 'video' : 'img');
        // The video clip is landscape; without it the poster sets the size.
        if (opener === '#opener') await media.evaluate(v => { v.removeAttribute('src'); v.load(); });
        await media.evaluate(el => (el.tagName === 'IMG' ? el.decode() : new Promise(resolve => {
          const poster = new Image();
          poster.onload = () => requestAnimationFrame(resolve);
          poster.src = el.poster;
        })));
        const space = await media.locator('..').boundingBox();
        const picture = await media.boundingBox();
        expect(picture.height, `${label} picture height`).toBeGreaterThan(0);
        expect(picture.y, `${label} picture top`).toBeGreaterThanOrEqual(space.y - 1);
        expect(picture.y + picture.height, `${label} picture bottom`).toBeLessThanOrEqual(space.y + space.height + 1);

        // Each detail's label and value share a line (#26628).
        const details = await aside.locator('dl dt').evaluateAll(labels => labels.map(dt => {
          const [name, value] = [dt, dt.nextElementSibling].map(el => el.getBoundingClientRect());
          return value.left >= name.right && value.top < name.bottom;
        }));
        // The fixture's video has no details to list.
        if (opener === '#gallery') expect(details.length, `${label} details`).toBeGreaterThan(0);
        expect(details, `${label} details on one line`).not.toContain(false);

        const rows = aside.locator('footer > div');
        await expect.poll(() => rows.count(), { message: `${label} action rows` }).toBe(2);
        const close = aside.getByRole('button', { name: 'Close', exact: true });
        // `short-viewport`: the rows share the fields' scroller.
        const short = height <= 560;
        if (!short) {
          const fields = await aside.locator('header + div > div').boundingBox();
          expect(fields.height, `${label} field area`).toBeGreaterThan(120);
        }
        for (const control of await aside.locator('footer button, footer a').all()) {
          if (short) await control.scrollIntoViewIfNeeded();
          const rect = await control.boundingBox();
          const pane = await aside.boundingBox();
          expect(rect.y, `${label} control top`).toBeGreaterThanOrEqual(pane.y);
          expect(rect.y + rect.height, `${label} control bottom`).toBeLessThanOrEqual(Math.min(height, pane.y + pane.height));
          const closeRect = await close.boundingBox();
          expect(closeRect.y, `${label} Close top`).toBeGreaterThanOrEqual(0);
          expect(closeRect.y + closeRect.height, `${label} Close bottom`).toBeLessThanOrEqual(height);
        }
      } finally {
        await page.close();
      }
    })));
  }, 60000);
});
