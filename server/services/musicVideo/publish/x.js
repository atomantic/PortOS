/**
 * X thread adapter (#9282): composes the whole thread in one composer, and submit() presses Post all.
 *
 * X thread adapter (#9282). prepare() composes the whole thread in one
 * composer: text is entered at a paced cadence, media attaches through the
 * focused post's file input, and the thread waits until every upload reports Ready. X builds a post's
 * link card from its LAST link; the payload already orders links for that.
 * submit() presses "Post all" and finds the new thread on the profile.
 */
import { PUBLISH_STEP_TIMEOUT_MS as T, loginRequired, step, waitForPageReady } from './browser.js';
import { typeXText } from './xTyping.js';
import { isLongXPost, X_LONG_POST_SCHEDULE_MESSAGE } from '../../../lib/musicVideo/publishCopyLimits.js';
import { ServerError } from '../../../lib/errorHandler.js';

const COMPOSE_URL = 'https://x.com/compose/post';
const label = 'X';
const DIALOG_WAIT_MS = 8000;

/**
 * The CSS prefix that scopes selectors to the composer we opened. /compose/post opens as a modal over the
 * home timeline, whose own inline composer reuses the same data-testids (tweetTextarea_0, tweetButton,
 * fileInput), so an unscoped selector matches both. Without a modal (a full-page composer) it is empty.
 */
async function composerScope(page) {
  // Wait for a composer to exist at all, then give the modal's editor a moment to hydrate before deciding:
  // a snapshot taken too early would fall back to unscoped selectors and hit the inline composer.
  await page.locator('[data-testid=tweetTextarea_0]').first().waitFor({ timeout: T }).catch(() => {});
  const inDialog = await page.locator('[role=dialog] [data-testid=tweetTextarea_0]').first()
    .waitFor({ timeout: DIALOG_WAIT_MS }).then(() => true, () => false);
  return inDialog ? '[role=dialog] ' : '';
}

// X uses the managed browser's zone, which may differ from the editor's.
// Confirm only the picker. The final Schedule button stays with the operator.
async function stageSchedule(page, scope, iso) {
  const date = new Date(iso);
  if (!(date.getTime() > Date.now())) throw new Error('The requested time passed during upload.');
  const timeZone = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
  }).formatToParts(date);
  const { weekday, month, day, year, hour, minute, dayPeriod } = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const monthNumber = new Intl.DateTimeFormat('en-US', { timeZone, month: 'numeric' }).format(date);
  const expected = `Will send on ${weekday}, ${month} ${day}, ${year} at ${hour}:${minute} ${dayPeriod}`;
  const composer = scope ? page.getByRole('dialog').filter({ has: page.locator('[data-testid=tweetTextarea_0]') }) : page;
  const button = (host, name) => host.getByRole('button', { name, exact: true });
  await button(composer, 'Schedule post').click({ timeout: T });
  const picker = page.getByRole('dialog', { name: 'Schedule', exact: true });
  // Use day one while switching out of a longer month or leap year.
  for (const [name, value] of [['Day', '1'], ['Year', year], ['Month', monthNumber], ['Day', day],
    ['Hour', hour], ['Minute', String(Number(minute))], ['AM/PM', dayPeriod.toLowerCase()]]) {
    await picker.getByRole('combobox', { name, exact: true }).selectOption(value, { timeout: T });
  }
  if (!(await picker.innerText()).includes(expected)) throw new Error('The X schedule preview did not match the selected time.');
  await button(picker, 'Confirm').click({ timeout: T });
  await button(composer, expected).waitFor({ state: 'visible', timeout: T });
  await button(composer, 'Schedule').waitFor({ state: 'visible', timeout: T });
  return `${expected} (${timeZone}) · Confirm Schedule in X`;
}

export const xAdapter = {
  label,
  async prepare(page, payload) {
    const hasLongPost = payload.posts.some(post => isLongXPost(post.text));
    if (payload.xScheduleAt && hasLongPost) throw new ServerError(X_LONG_POST_SCHEDULE_MESSAGE, { status: 422, code: 'PUBLISH_ASSET_MISSING' });
    await step(label, 'open the composer', () => page.goto(COMPOSE_URL, { waitUntil: 'domcontentloaded', timeout: T }));
    const readiness = await step(label, 'wait for the composer', () => waitForPageReady(page, {
      signedOutUrl: /\/login|\/i\/flow/,
      readySelector: '[data-testid=tweetTextarea_0]',
      timeoutMs: T,
    }));
    if (readiness === 'signed-out') throw loginRequired(label, COMPOSE_URL);
    const account = await page.evaluate(() => (document.querySelector('[data-testid=AppTabBar_Profile_Link]')?.getAttribute('href') || '').replace(/^\//, '') || null).catch(() => null);
    const scope = await composerScope(page);
    for (const [i, post] of payload.posts.entries()) {
      const editor = `${scope}[data-testid=tweetTextarea_${i}]`;
      // Every post in the thread renders its own addButton, so from the third post on the selector matches
      // several; the newest post's button is the last in DOM order.
      if (i > 0) await step(label, `add post ${i + 1}`, () => page.locator(`${scope}[data-testid=addButton]`).last().click({ timeout: T }));
      await step(label, `write post ${i + 1}`, async () => {
        await page.locator(editor).waitFor({ timeout: T });
        await typeXText(page, editor, post.text);
      });
      const mediaPaths = Array.isArray(post.mediaFiles) && post.mediaFiles.length
        ? post.mediaFiles.map((entry) => entry?.path).filter(Boolean)
        : (post.media?.path ? [post.media.path] : []);
      if (mediaPaths.length) {
        await step(label, `attach media to post ${i + 1}`, async () => {
          await page.locator(editor).click();
          await page.locator(`${scope}input[data-testid=fileInput]`).first()
            .setInputFiles(mediaPaths.length === 1 ? mediaPaths[0] : mediaPaths, { timeout: T });
        });
      }
    }
    try {
      await step(label, 'wait for the uploads', () => page.waitForFunction((sc) => {
        const button = document.querySelector(`${sc}[data-testid=tweetButton]`);
        const uploading = [...document.querySelectorAll(`${sc}[data-testid=attachments]`)].some((a) => /Uploading|Processing/i.test(a.innerText));
        return button && !button.disabled && button.getAttribute('aria-disabled') !== 'true' && !uploading;
      }, scope, { timeout: 600_000 }), { status: 'uploading media to X (this can take a few minutes)' });
    } catch (err) {
      if (!hasLongPost) throw err;
      // We typed and verified the complete draft. The signed-in account or
      // media may still prevent posting; preserve this tab for manual review
      // rather than closing it or trying a shortened replacement.
      throw new ServerError('X did not make the long post ready to send. Review the complete text, account eligibility and media in the open composer. PortOS did not press Post.', {
        status: 409, code: 'PUBLISH_EDIT_INTERRUPTED',
      });
    }
    const lengths = await page.evaluate(([n, sc]) => Array.from({ length: n }, (_, i) => document.querySelector(`${sc}[data-testid=tweetTextarea_${i}]`)?.innerText.length ?? 0), [payload.posts.length, scope]);
    const schedule = payload.xScheduleAt
      ? await step(label, 'set the schedule for review', () => stageSchedule(page, scope, payload.xScheduleAt))
      : null;
    return { account, posts: payload.posts.length, lengths, ...(schedule ? { schedule } : {}) };
  },
  async submit(page, payload) {
    if (payload.xScheduleAt) throw new Error('Confirm Schedule in X after reviewing the time and video.');
    const scope = await composerScope(page);
    await step(label, 'post the thread', () => page.locator(`${scope}[data-testid=tweetButton]`).click({ timeout: T }));
    await step(label, 'wait for it to send', () => page.waitForURL((url) => !/compose/.test(url.toString()), { timeout: 180_000 }));
    const url = await step(label, 'find the new thread', async () => {
      const profile = await page.locator('[data-testid=AppTabBar_Profile_Link]').getAttribute('href', { timeout: T });
      await page.goto(`https://x.com${profile}`, { waitUntil: 'domcontentloaded', timeout: T });
      const opening = payload.posts[0].text.slice(0, 40);
      await page.waitForFunction(
        (start) => [...document.querySelectorAll('article')].some((a) => (a.querySelector('[data-testid=tweetText]')?.innerText || '').startsWith(start)),
        opening,
        { timeout: 10_000, polling: 250 },
      ).catch(() => {});
      return page.evaluate((start) => {
        const article = [...document.querySelectorAll('article')].find((a) => (a.querySelector('[data-testid=tweetText]')?.innerText || '').startsWith(start));
        const href = article && [...article.querySelectorAll('a[href*="/status/"]')].map((a) => a.getAttribute('href')).find((h) => /\/status\/\d+$/.test(h));
        return href ? `https://x.com${href}` : null;
      }, opening);
    });
    return { url };
  },
};
