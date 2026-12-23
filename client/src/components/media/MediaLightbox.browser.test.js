// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest';
import { BROWSER_FIXTURE_STARTUP_MS } from '../../test/browserFixture.js';
import { startLightboxFixture } from '../../test/lightbox.testFixtures.js';
import { resolveTestChrome } from '../../../../scripts/lib/testChrome.js';

const chrome = resolveTestChrome();

async function waitForVideoData(video) {
  await video.evaluate(element => new Promise((resolve, reject) => {
    const finish = error => {
      clearTimeout(deadline);
      element.removeEventListener('loadeddata', ready);
      element.removeEventListener('error', ready);
      if (error) reject(error);
      else resolve();
    };
    const ready = () => {
      if (element.error) finish(new Error(`Synthetic video failed to decode (code=${element.error.code})`));
      else if (element.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) finish();
    };
    const deadline = setTimeout(() => finish(new Error(
      `Synthetic video data timed out (readyState=${element.readyState}, networkState=${element.networkState})`,
    )), 30000);
    element.addEventListener('loadeddata', ready);
    element.addEventListener('error', ready);
    ready();
  }));
}

// The document's activeElement stays VIDEO throughout native control traversal.
// CDP reads its user-agent shadow root without changing the player or tab order.
async function nativeFocusReader(page) {
  const cdp = await page.context().newCDPSession(page);
  const { root } = await cdp.send('DOM.getDocument');
  const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: 'video' });
  const { node } = await cdp.send('DOM.describeNode', { nodeId, depth: 1, pierce: true });
  const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: node.shadowRoots[0].backendNodeId });
  return async () => {
    const { result } = await cdp.send('Runtime.callFunctionOn', {
      objectId: object.objectId,
      functionDeclaration: 'function() { return this.activeElement?.getAttribute("pseudo") || null; }',
      returnByValue: true,
    });
    return result.value;
  };
}

describe.skipIf(!chrome)('MediaLightbox native video keyboard controls', () => {
  let browser;
  let fixture;
  let origin;
  beforeAll(async () => {
    // Each startup phase is bounded and cleaned up inside the hook (#10543).
    fixture = await startLightboxFixture(chrome);
    ({ browser, origin } = fixture);
  }, BROWSER_FIXTURE_STARTUP_MS);
  afterAll(() => fixture?.close());

  it.each(['kestrel-neon-day', 'kestrel-neon'])('keeps the image edit form and prompt preview readable in %s', async theme => {
    const page = await browser.newPage();
    try {
      await page.route('**/api/**', route => route.fulfill({ json: { providers: [], items: [] } }));
      await page.route('**/api/image-gen/prompt-preview', route => route.fulfill({
        json: {
          sentPrompt: 'Edit the sample. Keep everything else.',
          promptAdditions: [{ id: 'preserve', label: 'Preserve the rest', text: 'Keep everything else.' }],
          referenceInputProvenance: 'cli-attachments',
          referenceImages: [{ filename: 'synthetic-0.png', source: 'Input image 1', status: 'included' }],
        },
      }));
      await page.goto(`${origin}lightbox-test?theme=${theme}`);
      await page.getByRole('button', { name: 'Open image gallery' }).click();
      const dialog = page.getByRole('dialog');
      // `alpha` matches the theme remap for mid-weight utility ink (text-gray-200/300).
      const expectInk = async (locator, role, pseudo = null, alpha = null) => {
        const { actual, expected } = await locator.evaluate((element, { role, pseudo, alpha }) => {
          const ink = document.createElement('span');
          ink.style.color = alpha == null ? `rgb(var(--port-${role}))` : `rgb(var(--port-${role}) / ${alpha})`;
          element.after(ink);
          const expected = getComputedStyle(ink).color;
          ink.remove();
          return { actual: getComputedStyle(element, pseudo).color, expected };
        }, { role, pseudo, alpha });
        expect(actual, `${role} for ${locator}`).toBe(expected);
      };
      // The settings pane is a themed card inside the always-dark lightbox, so
      // its utility ink must follow the theme rather than the dark-overlay pin.
      await expectInk(dialog.getByLabel('Prompt', { exact: true }), 'text');
      await expectInk(dialog.getByLabel('Note', { exact: true }), 'text');
      await expectInk(dialog.locator('dt', { hasText: /^Seed$/ }), 'text-muted');
      await expectInk(dialog.locator('dd', { hasText: /^123$/ }), 'text', null, 0.85);
      await expectInk(dialog.getByText('Quality & Anatomy Verification', { exact: true }), 'text', null, 0.85);
      await expectInk(dialog.getByLabel('Verification profile'), 'text', null, 0.85);
      await expectInk(dialog.getByRole('link', { name: 'Download' }), 'text');
      await dialog.getByRole('button', { name: 'Edit', exact: true }).click();
      const form = dialog.locator('form').filter({ has: page.getByLabel('What should change?') });
      const instruction = form.getByLabel('What should change?');
      await instruction.fill('Edit the sample');
      await expectInk(instruction, 'text');
      await expectInk(instruction, 'text', '::selection');
      await expectInk(form.getByLabel('Edit with'), 'text');
      await expectInk(form.getByText('What should change?', { exact: true }), 'text-muted');
      await expectInk(form.getByRole('button', { name: 'Add reference' }), 'text');
      await expectInk(form.getByRole('heading', { name: 'Reference inputs' }), 'text');
      await expectInk(form.getByText('Input image 1', { exact: true }), 'text-muted');
      const addition = form.getByRole('button', { name: '+ Preserve the rest' });
      await addition.click();
      await expectInk(addition, 'text');
      await expectInk(form.getByText('Keep everything else.', { exact: true }), 'text');
    } finally {
      await page.close();
    }
  }, 30000);

  it('decodes a video frame in a card when the hosted poster times out', async () => {
    const page = await browser.newPage();
    try {
      await page.route('**/data/video-thumbnails/unavailable.jpg', route => route.fulfill({ status: 502 }));
      await page.goto(`${origin}lightbox-test?missingPoster=1`);
      const video = page.locator('#fallback-card video');
      await waitForVideoData(video);
      const pixel = await video.evaluate(element => {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const context = canvas.getContext('2d');
        context.drawImage(element, 0, 0, 1, 1);
        return [...context.getImageData(0, 0, 1, 1).data];
      });
      expect(pixel[2]).toBeGreaterThan(100);
      expect(pixel[3]).toBe(255);
      expect(await page.locator('#fallback-card').getByText('Syncing').count()).toBe(0);
    } finally {
      await page.close();
    }
  });

  it('decodes a peer image thumbnail or its original after a thumbnail timeout', async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1200 } });
    const paths = [];
    let pageErrors = 0;
    page.on('pageerror', () => { pageErrors += 1; });
    onTestFailed(() => console.error(`Image fallback fixture failed: requests=${paths.length}, pageErrors=${pageErrors}`));
    try {
      const png = await page.evaluate(() => {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 2;
        canvas.getContext('2d').fillRect(0, 0, 2, 2);
        return canvas.toDataURL('image/png').split(',')[1];
      });
      await page.route(/^https?:\/\/[^/]+\/data\/(image-thumbnails|images)\//, route => {
        const path = new URL(route.request().url()).pathname;
        paths.push(path);
        if (path === '/data/image-thumbnails/unavailable.webp') return route.fulfill({ status: 502 });
        return route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from(png, 'base64') });
      });
      await page.goto(`${origin}lightbox-test?peerImages=1`);
      const working = page.locator('#working-image-card img');
      const fallback = page.locator('#unavailable-image-card img');
      await working.waitFor({ timeout: 5000 });
      await working.scrollIntoViewIfNeeded();
      await working.evaluate(image => image.decode());
      await fallback.scrollIntoViewIfNeeded();
      await page.waitForFunction(() => document.querySelector('#unavailable-image-card img')?.getAttribute('src') === '/data/images/unavailable.png', null, { timeout: 5000 });
      await fallback.evaluate(image => image.decode());
      expect(await working.getAttribute('src')).toBe('/data/image-thumbnails/working.webp');
      expect(await fallback.getAttribute('src')).toBe('/data/images/unavailable.png');
      expect(paths).toContain('/data/image-thumbnails/unavailable.webp');
      expect(paths).toContain('/data/images/unavailable.png');
      expect(await page.getByText('Syncing').count()).toBe(0);
      expect(pageErrors).toBe(0);
    } finally {
      await page.close();
    }
  });

  it.each([false, true])('includes native controls in both directions (fullscreen=%s)', async fullScreen => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    try {
      await page.route('**/api/**', route => route.fulfill({ json: { providers: [], items: [] } }));
      await page.goto(`${origin}lightbox-test`);
      await page.locator('#opener').click();
      const video = page.locator('video');
      await waitForVideoData(video);
      expect(await video.evaluate(v => Number.isFinite(v.duration) && v.duration > 0)).toBe(true);
      expect(await video.evaluate(v => [v.videoWidth, v.videoHeight])).toEqual([640, 360]);
      await video.evaluate(v => { v.pause(); v.currentTime = 0; });
      if (fullScreen) await page.getByRole('button', { name: 'Full screen', exact: true }).click();
      const close = page.locator('button[title="Close (Esc)"]');
      await close.focus();
      await page.keyboard.press('Tab');
      expect(await video.evaluate(v => v === document.activeElement)).toBe(true);
      const readNativeFocus = await nativeFocusReader(page);
      const fullScreenButton = page.getByRole('button', { name: fullScreen ? 'Exit full screen' : 'Full screen', exact: true });
      const forward = [await readNativeFocus()];
      for (let i = 0; i < 12; i += 1) {
        await page.keyboard.press('Tab');
        expect(await page.getByRole('dialog').evaluate(el => el.contains(document.activeElement))).toBe(true);
        if (await fullScreenButton.evaluate(el => el === document.activeElement)) break;
        expect(await video.evaluate(v => v === document.activeElement)).toBe(true);
        const control = await readNativeFocus();
        forward.push(control);
        if (control === '-webkit-media-controls-play-button') {
          await page.keyboard.press('Enter');
          await page.waitForFunction(() => !document.querySelector('video').paused);
          await page.keyboard.press('Enter');
          await page.waitForFunction(() => document.querySelector('video').paused);
        }
        if (control === '-webkit-media-controls-volume-slider') {
          const volume = await video.evaluate(v => v.volume);
          await page.keyboard.press('ArrowLeft');
          expect(await video.evaluate(v => v.volume)).toBeLessThan(volume);
        }
      }
      expect(await fullScreenButton.evaluate(el => el === document.activeElement)).toBe(true);
      expect(forward).toContain('-webkit-media-controls-play-button');
      expect(forward).toContain('-webkit-media-controls-volume-slider');
      expect(forward).toContain('-webkit-media-controls-timeline');
      // Reverse traversal must visit the same native stops in reverse order,
      // including the host stop, then return to Close without leaving the trap.
      const reverse = [];
      for (let i = 0; i < forward.length; i += 1) {
        await page.keyboard.press('Shift+Tab');
        expect(await video.evaluate(v => v === document.activeElement)).toBe(true);
        reverse.push(await readNativeFocus());
      }
      expect(reverse).toEqual([...forward].reverse());
      await page.keyboard.press('Shift+Tab');
      expect(await close.evaluate(el => el === document.activeElement)).toBe(true);
      // Boundary wrapping still works around the whole lightbox.
      await page.keyboard.press('Shift+Tab');
      expect(await page.getByRole('dialog').evaluate(el => el.contains(document.activeElement))).toBe(true);
      await page.keyboard.press('Tab');
      expect(await close.evaluate(el => el === document.activeElement)).toBe(true);
      if (fullScreen) {
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: 'Full screen', exact: true }).waitFor();
        expect(await page.getByRole('dialog').count()).toBe(1);
      }
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('[role="dialog"]') && document.activeElement.id === 'opener');
    } finally {
      await page.close();
    }
  }, 60000);

  it('preserves image gallery navigation and restores focus after the fullscreen Escape cascade', async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    try {
      await page.route('**/api/**', route => route.fulfill({ json: { providers: [], items: [] } }));
      await page.goto(`${origin}lightbox-test`);
      await page.locator('#gallery').click();
      await page.getByRole('dialog').getByRole('img', { name: 'Synthetic image 0', exact: true }).waitFor();
      await page.getByRole('button', { name: 'Next media' }).click();
      await page.getByRole('dialog').getByRole('img', { name: 'Synthetic image 1', exact: true }).waitFor();
      await page.getByRole('button', { name: 'Previous media' }).click();
      await page.getByRole('dialog').getByRole('img', { name: 'Synthetic image 0', exact: true }).waitFor();
      const close = page.locator('button[title="Close (Esc)"]');
      await close.focus();
      await page.keyboard.press('Tab');
      expect(await page.getByRole('button', { name: 'Full screen', exact: true }).evaluate(el => el === document.activeElement)).toBe(true);
      await page.keyboard.press('Enter');
      await page.getByRole('button', { name: 'Exit full screen' }).waitFor();
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: 'Full screen', exact: true }).waitFor();
      expect(await page.getByRole('dialog').count()).toBe(1);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('[role="dialog"]') && document.activeElement.id === 'gallery');
    } finally {
      await page.close();
    }
  }, 60000);

  it.each([[360, 568], [1440, 900]])('keeps the lightbox footer compact and More tools keyboard reachable at %dx%d', async (width, height) => {
    const page = await browser.newPage({ viewport: { width, height } });
    try {
      await page.route('**/api/**', route => route.fulfill({ json: { providers: [], items: [] } }));
      await page.goto(`${origin}lightbox-test`);
      const opener = page.getByRole('button', { name: 'Open image gallery' });
      await opener.click();
      const viewer = page.getByRole('dialog', { name: /^Media viewer/ });
      const footer = viewer.locator('footer');
      const geometry = await footer.evaluate(el => ({
        height: el.getBoundingClientRect().height,
        overflowX: el.scrollWidth - el.clientWidth,
        rows: [...el.children].map(row => [...row.querySelectorAll('button, a')].map(control => control.getBoundingClientRect().top)),
      }));
      expect(geometry.height).toBeLessThanOrEqual(100);
      expect(geometry.overflowX).toBe(0);
      expect(geometry.rows).toHaveLength(2);
      for (const row of geometry.rows) expect(new Set(row).size).toBe(1);

      const trigger = footer.getByRole('button', { name: 'More tools...' });
      await trigger.focus();
      await page.keyboard.press('ArrowDown');
      const menu = page.getByRole('menu', { name: 'More tools...' });
      await menu.waitFor();
      expect(await menu.getByRole('menuitem', { name: 'Send to i2i' }).evaluate(el => el === document.activeElement)).toBe(true);
      const bounds = await menu.boundingBox();
      expect(bounds.y).toBeGreaterThanOrEqual(0);
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(height);
      await page.keyboard.press('End');
      expect(await menu.getByRole('menuitem', { name: 'Verify' }).evaluate(el => el === document.activeElement)).toBe(true);
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'detached' });
      expect(await trigger.evaluate(el => el === document.activeElement)).toBe(true);
      await page.keyboard.press('Escape');
      await viewer.waitFor({ state: 'detached' });
      expect(await opener.evaluate(el => el === document.activeElement)).toBe(true);
    } finally {
      await page.close();
    }
  }, 60000);

  it('keeps the collection picker interactive over the lightbox and dismisses it first', async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    try {
      await page.route('**/api/**', route => route.fulfill({ json: [] }));
      await page.goto(`${origin}lightbox-test`);
      const opener = page.getByRole('button', { name: 'Open image gallery' });
      await opener.click();
      const viewer = page.getByRole('dialog', { name: /^Media viewer/ });
      const trigger = viewer.getByRole('button', { name: 'Add to collection' });
      await trigger.click();
      const picker = page.getByRole('dialog', { name: 'Collections' });
      const field = picker.getByRole('textbox', { name: 'New collection name' });
      await field.click();
      await page.keyboard.type('Sample collection');
      expect(await field.inputValue()).toBe('Sample collection');
      expect(await picker.evaluate(el => el.closest('[inert]'))).toBeNull();
      await page.keyboard.press('Escape');
      await picker.waitFor({ state: 'detached' });
      expect(await trigger.evaluate(el => document.activeElement === el)).toBe(true);
      await page.keyboard.press('Escape');
      await viewer.waitFor({ state: 'detached' });
      expect(await opener.evaluate(el => document.activeElement === el)).toBe(true);
    } finally {
      await page.close();
    }
  }, 60000);

  it.each([[360, 568], [360, 640], [390, 667], [360, 800]])('keeps phone navigation inside media and settings Close clickable at %dx%d', async (width, height) => {
    const page = await browser.newPage({ viewport: { width, height } });
    try {
      await page.route('**/api/**', route => route.fulfill({ json: { providers: [], items: [] } }));
      await page.goto(`${origin}lightbox-test`);
      await page.locator('#gallery').click();
      const media = page.getByRole('dialog').locator(':scope > div > div').first();
      const assertInsideMedia = async locator => {
        const box = await locator.boundingBox();
        const surface = await media.boundingBox();
        expect(box.width).toBeGreaterThanOrEqual(44);
        expect(box.height).toBeGreaterThanOrEqual(44);
        expect(box.x).toBeGreaterThanOrEqual(surface.x - 1);
        expect(box.y).toBeGreaterThanOrEqual(surface.y - 1);
        expect(box.x + box.width).toBeLessThanOrEqual(surface.x + surface.width + 1);
        expect(box.y + box.height).toBeLessThanOrEqual(surface.y + surface.height + 1);
      };
      const clickAtCenter = async locator => {
        const box = await locator.boundingBox();
        const x = box.x + box.width / 2;
        const y = box.y + box.height / 2;
        expect(await page.evaluate(({ x, y, name }) => document.elementFromPoint(x, y)?.closest('button')?.getAttribute('aria-label') === name,
          { x, y, name: await locator.getAttribute('aria-label') })).toBe(true);
        await page.mouse.click(x, y);
      };

      const close = page.locator('aside header button[aria-label="Close"]');
      await clickAtCenter(close);
      await page.getByRole('dialog').waitFor({ state: 'detached' });

      await page.locator('#gallery').click();
      const next = page.getByRole('button', { name: 'Next media' });
      await assertInsideMedia(next);
      await clickAtCenter(next);
      await page.getByRole('dialog').getByRole('img', { name: 'Synthetic image 1', exact: true }).waitFor();
      const previous = page.getByRole('button', { name: 'Previous media' });
      await assertInsideMedia(previous);
      await clickAtCenter(previous);
      await page.getByRole('dialog').getByRole('img', { name: 'Synthetic image 0', exact: true }).waitFor();
    } finally {
      await page.close();
    }
  }, 60000);

  // Real card/menu primitives catch shrinking flex targets and neighboring hits.
  it.each([[360, 800], [768, 1024], [1440, 900]])('gives touch media actions independent 44px targets at %dx%d', async (width, height) => {
    const page = await browser.newPage({ viewport: { width, height }, hasTouch: true, isMobile: true });
    let writes = 0;
    try {
      await page.route('**/api/**', route => {
        if (route.request().method() !== 'GET') writes += 1;
        return route.fulfill({ json: [{ id: 'synthetic', name: 'Synthetic organization', items: [] }] });
      });
      await page.goto(`${origin}lightbox-test`);
      const card = page.locator('#cards > div').first();
      for (const control of await card.locator('button, a').all()) {
        await control.scrollIntoViewIfNeeded();
        const rect = await control.boundingBox();
        expect(rect.width).toBeGreaterThanOrEqual(44);
        expect(rect.height).toBeGreaterThanOrEqual(44);
        const cardRect = await card.boundingBox();
        expect(rect.x).toBeGreaterThanOrEqual(cardRect.x);
        expect(rect.x + rect.width).toBeLessThanOrEqual(cardRect.x + cardRect.width);
        expect(await control.evaluate(el => {
          const r = el.getBoundingClientRect();
          return [-16, 16].every(offset => el.contains(document.elementFromPoint(r.x + r.width / 2 + offset, r.y + r.height / 2)));
        })).toBe(true);
      }
      expect(await card.getByRole('button', { name: 'Remix' }).innerText()).toBe('Remix');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const moreTrigger = card.getByRole('button', { name: 'More actions', exact: true });
      for (const name of ['Add to collection', 'Pin to mood board']) {
        await moreTrigger.click();
        const menuItem = page.getByRole('menuitem', { name, exact: true });
        await menuItem.waitFor();
        expect((await menuItem.boundingBox()).height).toBeGreaterThanOrEqual(43.99);
        await menuItem.click();
        const row = page.getByRole('button', { name: 'Synthetic organization', exact: true });
        await row.waitFor();
        expect((await row.boundingBox()).height).toBeGreaterThanOrEqual(43.99);
        await row.focus();
        await page.keyboard.press('Escape');
        await row.waitFor({ state: 'detached' });
        expect(await moreTrigger.evaluate(el => document.activeElement === el)).toBe(true);
      }
      await moreTrigger.click();
      await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
      await card.getByText('Delete this image?').waitFor();
      expect(writes).toBe(0);
    } finally {
      await page.close();
    }
  }, 60000);

});
