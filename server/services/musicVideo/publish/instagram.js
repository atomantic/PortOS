/**
 * Instagram Reels adapter (#9282), driving instagram.com's create flow (a
 * video post is shared as a reel).
 *
 * Hard-won rules: keep the Original crop (the default square crop cuts a 9:16 cut in half), type
 * the caption into the focused box (it ignores synthetic paste) with no "@" (the mention picker
 * swallows the next word — payloads strip it), apply "Add AI label" under Advanced settings only when explicitly requested, and
 * NEVER press Escape: it opens "Discard post?".
 */
import { PUBLISH_STEP_TIMEOUT_MS as T, clickVisibleText, ensureToggleBeside, loginRequired, step, waitForPageReady } from './browser.js';

const HOME_URL = 'https://www.instagram.com/';
const label = 'Instagram';

export const instagramAdapter = {
  label,
  async prepare(page, payload) {
    await step(label, 'open Instagram', () => page.goto(HOME_URL, { waitUntil: 'domcontentloaded', timeout: T }));
    const readiness = await step(label, 'wait for Instagram', () => waitForPageReady(page, {
      signedOutUrl: /accounts\/login/,
      signedOutSelector: 'input[name=password]',
      readySelector: 'svg[aria-label="New post"], svg[aria-label="Post"]',
      timeoutMs: T,
    }));
    if (readiness === 'signed-out') throw loginRequired(label, HOME_URL);
    await step(label, 'start a new post', async () => {
      await page.evaluate(() => {
        // The nav's create icon was "New post"; it is now "Post" and opens the file picker directly.
        // Feed items carry no "Post" icon, but take the nav's (leftmost) one to be safe.
        const shown = (label) => [...document.querySelectorAll(`svg[aria-label="${label}"]`)].filter((s) => s.getBoundingClientRect().width > 0);
        const icon = shown('New post')[0] || shown('Post').sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)[0];
        (icon?.closest('a,[role=link],[role=button]') || icon?.parentElement)?.click();
      });
      await page.waitForFunction(() => Boolean(document.querySelector('input[type=file][accept*=video]'))
        || [...document.querySelectorAll('a,[role=link],[role=button]')].some((e) => e.offsetParent && e.innerText.trim() === 'Post'), null, { timeout: 3000, polling: 100 }).catch(() => {});
      await page.evaluate(() => [...document.querySelectorAll('a,[role=link],[role=button]')].find((e) => e.offsetParent && e.innerText.trim() === 'Post')?.click());
    });
    await step(label, 'upload the video', () => page.locator('input[type=file][accept*=video]').first().setInputFiles(payload.video.path, { timeout: T }));
    await page.waitForFunction(() => Boolean(document.querySelector('svg[aria-label="Select crop"]'))
      || [...document.querySelectorAll('button,[role=button]')].some((e) => e.offsetParent && (e.innerText || '').trim() === 'OK'), null, { timeout: T, polling: 250 }).catch(() => {});
    await clickVisibleText(page, 'OK').catch(() => {}); // "Video posts are now shared as reels"
    await step(label, 'keep the original 9:16 crop', async () => {
      await page.locator('svg[aria-label="Select crop"]').first().waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {});
      await page.evaluate(() => [...document.querySelectorAll('svg[aria-label="Select crop"]')][0]?.closest('button,[role=button],div')?.click());
      await page.waitForFunction(() => [...document.querySelectorAll('span,div')]
        .some((e) => e.offsetParent && e.children.length <= 1 && e.innerText.trim() === 'Original'), null, { timeout: 5000, polling: 100 }).catch(() => {});
      await page.evaluate(() => {
        const opts = [...document.querySelectorAll('span,div')].filter((e) => e.offsetParent && e.children.length <= 1 && e.innerText.trim() === 'Original');
        opts[opts.length - 1]?.click();
      });
    });
    for (const [i, where] of ['go to Edit', 'go to the caption'].entries()) {
      await step(label, where, async () => {
        await clickVisibleText(page, 'Next', { selector: '[role=dialog] [role=button],[role=dialog] button' });
        if (i === 0) {
          await page.locator('svg[aria-label="Select crop"]').first().waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {});
          await page.waitForFunction(() => [...document.querySelectorAll('[role=dialog] [role=button],[role=dialog] button')]
            .some((e) => e.offsetParent && (e.innerText || '').trim() === 'Next'), null, { timeout: 10_000, polling: 100 }).catch(() => {});
        } else {
          await page.locator('[aria-label="Add a caption..."]').first().waitFor({ state: 'visible', timeout: 10_000 }).catch(() => {});
        }
      });
    }
    if (payload.caption) {
      await step(label, 'write the caption', async () => {
        await page.evaluate(() => {
          const box = document.querySelector('[aria-label="Add a caption..."]');
          box.focus();
          const sel = window.getSelection();
          sel.selectAllChildren(box);
          sel.collapseToEnd();
        });
        await page.keyboard.type(payload.caption, { delay: 5 });
      });
    }
    const aiLabel = payload.aiLabel !== true ? 'Left unchanged; review disclosure before posting' : await step(label, 'turn on the AI label', async () => {
      await page.evaluate(() => [...document.querySelectorAll('[role=dialog] [role=button],[role=dialog] div')].find((e) => e.offsetParent && e.innerText.trim() === 'Advanced settings')?.click());
      await page.waitForFunction(() => [...document.querySelectorAll('span,div,label')]
        .some((e) => e.children.length === 0 && e.textContent.trim() === 'Add AI label'), null, { timeout: 5000, polling: 100 }).catch(() => {});
      return (await ensureToggleBeside(page, 'Add AI label', { requireKnownState: true })) === true ? 'On' : 'Not confirmed: review Add AI label yourself';
    });
    return { caption: payload.caption, aiLabel };
  },
  async submit(page) {
    await step(label, 'share', () => clickVisibleText(page, 'Share'));
    await step(label, 'wait for the reel to be shared', () => page.waitForFunction(() => /Your reel has been shared|Reel shared/i.test(document.body.innerText), null, { timeout: 180_000 }));
    return { url: null };
  },
};
