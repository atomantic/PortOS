/**
 * Stacker News adapter (#9282): a link post in a territory (10 sats in ~art),
 * the body in the post's "context" editor, and the optional first comment
 * (for example the starter prompt) posted as a reply.
 *
 * The url field is read back after the body is written, because a stray keystroke once landed in
 * it.
 */
import { PUBLISH_STEP_TIMEOUT_MS as T, landedOnPost, loginRequired, opening, pasteText, step, waitForPageReady } from './browser.js';

const label = 'Stacker News';

export const stackerNewsAdapter = {
  label,
  async prepare(page, payload) {
    const url = `https://stacker.news/~${payload.territory}/post?type=link`;
    await step(label, 'open the link-post form', () => page.goto(url, { waitUntil: 'domcontentloaded', timeout: T }));
    const readiness = await step(label, 'wait for the link-post form', () => waitForPageReady(page, {
      signedOutUrl: /\/login/,
      signedOutSelector: 'a[href^="/login"], a[href*="stacker.news/login"]',
      readySelector: 'input[name=title]',
      timeoutMs: T,
    }));
    if (readiness === 'signed-out') throw loginRequired(label, 'https://stacker.news/login');
    await step(label, 'write the title and link', async () => {
      await page.locator('input[name=title]').fill(payload.title);
      await page.locator('input[name=url]').fill(payload.url);
    });
    if (payload.body) {
      await step(label, 'write the body', async () => {
        await page.locator('text=options').first().click({ timeout: T });
        await page.locator('div[contenteditable=true]').first().click();
        await pasteText(page, 'div[contenteditable=true]', payload.body);
      });
    }
    await step(label, 'check the link', async () => {
      if ((await page.locator('input[name=url]').inputValue()) !== payload.url) await page.locator('input[name=url]').fill(payload.url);
    });
    const cost = await page.evaluate(() => [...document.querySelectorAll('button[type=submit]')].map((b) => b.innerText.trim()).find((t) => /post/i.test(t)) || null);
    return { territory: payload.territory, title: payload.title, url: payload.url, cost };
  },
  findPost: (page, payload) => landedOnPost(page, /^https:\/\/stacker\.news\/items\/\d+/, payload.title),
  async submit(page, payload) {
    await step(label, 'post', () => page.locator('button[type=submit]').filter({ hasText: 'post' }).first().click({ timeout: T }));
    const url = await step(label, 'find the new post', async () => {
      await page.waitForURL((u) => !/\/post\?/.test(u.toString()), { timeout: 60_000 });
      await page.waitForFunction(
        (title) => [...document.querySelectorAll('a[href^="/items/"]')].some((a) => a.innerText.trim().startsWith(title.slice(0, 40))),
        payload.title,
        { timeout: 10_000, polling: 250 },
      ).catch(() => {});
      return page.evaluate((title) => {
        const link = [...document.querySelectorAll('a[href^="/items/"]')].find((a) => a.innerText.trim().startsWith(title.slice(0, 40)));
        return link ? `https://stacker.news${link.getAttribute('href').replace(/\/$/, '')}` : null;
      }, payload.title);
    });
    if (url && payload.firstComment) {
      await step(label, 'add the first comment', async () => {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: T });
        const editor = page.locator('div[contenteditable=true]').first();
        await editor.waitFor({ state: 'visible', timeout: T });
        await editor.click();
        await pasteText(page, 'div[contenteditable=true]', payload.firstComment);
        await page.locator('button[type=submit]').filter({ hasText: 'reply' }).first().click({ timeout: T });
        await page.waitForFunction(
          (start) => (document.body?.innerText || '').includes(start),
          opening(payload.firstComment).slice(0, 40),
          { timeout: 10_000, polling: 250 },
        ).catch(() => {});
      });
    }
    return { url };
  },
};
