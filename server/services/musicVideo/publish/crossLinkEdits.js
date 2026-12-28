/**
 * Backfill cross-links: open a post that is already up and add the links to
 * the release's posts made after it.
 *
 * Each prepare() fills a form in its own tab and stops there: the director reviews it and presses
 * Save (YouTube, Suno), Reply (X, Stacker News) or Enter (a Facebook comment). PortOS never saves,
 * posts or deletes.
 *
 * `row` is one `crossLinkBackfill()` entry: `{ target, url, missing, text }`,
 * `text` being the `Label: url` lines to add.
 */
import { PUBLISH_STEP_TIMEOUT_MS as T, loginRequired, pasteText, step, waitForPageReady } from './browser.js';
import { SUNO_SONG_MENU_SELECTOR, waitForSunoSongPage, markSunoSongMenu, openMarkedSunoSongMenu } from '../../../lib/sunoPage.js';
import { typeXText } from './xTyping.js';
import { FACEBOOK_COMMENT_BOX, facebookSignedOut, typeFacebookComment } from './facebook.js';

// Suno's caption limit; the new-draft builder enforces the same one.
const SUNO_CAPTION_MAX = 500;

const youtubeIdOf = (url) => String(url).match(/(?:youtu\.be\/|[?&]v=|\/shorts\/)([\w-]{6,})/)?.[1] || null;
const tweetIdOf = (url) => String(url).match(/\/status\/(\d+)/)?.[1] || null;
const sunoSongIdOf = (url) => String(url).match(/\/song\/([0-9a-f-]{36})/i)?.[1] || null;

/** The lines of `text` whose link `existing` does not already show. */
const linesNotIn = (text, existing) => text.split('\n').filter((line) => line && !existing.includes(line.slice(line.indexOf(': ') + 2)));

const youtube = {
  label: 'YouTube',
  async prepare(page, row) {
    const id = youtubeIdOf(row.url);
    if (!id) throw new Error(`no video id in ${row.url}`);
    const url = `https://studio.youtube.com/video/${id}/edit`;
    await step(this.label, 'open the video details', () => page.goto(url, { waitUntil: 'domcontentloaded', timeout: T }));
    const readiness = await step(this.label, 'wait for the video details', () => waitForPageReady(page, {
      signedOutUrl: /accounts\.google\.com/,
      readySelector: '#description-textarea #textbox',
      timeoutMs: T,
    }));
    if (readiness === 'signed-out') throw loginRequired(this.label, url);
    const box = page.locator('#description-textarea #textbox').first();
    await step(this.label, 'wait for the description', () => box.waitFor({ timeout: T }));
    const lines = linesNotIn(row.text, await box.innerText());
    if (lines.length) {
      await step(this.label, 'add the links to the description', async () => {
        await box.click();
        await page.keyboard.press('ControlOrMeta+End');
        await page.keyboard.insertText(`\n\n${lines.join('\n')}`);
      });
    }
    return { added: lines.length ? lines : ['Nothing: the description already has every link'], leftForYou: ['Save (top right)'] };
  },
};

const suno = {
  label: 'Suno',
  async prepare(page, row) {
    await step(this.label, 'open the song', () => page.goto(row.url, { waitUntil: 'domcontentloaded', timeout: T }));
    const manualCaption = () => ({ added: [], leftForYou: [`Open the song's details and add to its caption:\n${row.text}`, 'Save'] });
    const readiness = await step(this.label, 'wait for the song menu or sign-in page', () => waitForSunoSongPage(page, { timeoutMs: T }).catch(err => {
      if (err?.name === 'TimeoutError') return null; // Suno UI changes retain the manual-paste fallback.
      throw err;
    }));
    if (readiness === 'signed-out') throw loginRequired(this.label, row.url);
    if (!readiness) return manualCaption();
    // Suno moves its menus around: a miss leaves the lines for the director to paste, never fails the card.
    const caption = await (async () => {
      const songId = sunoSongIdOf(page.url()) || sunoSongIdOf(row.url);
      if (!songId || !(await page.evaluate(markSunoSongMenu, { songId, menuSelector: SUNO_SONG_MENU_SELECTOR }))) return null;
      if (!(await openMarkedSunoSongMenu(page, { timeoutMs: 15_000 }))) return null;
      await page.locator('[role=menuitem]').first().waitFor({ state: 'visible', timeout: 15_000 });
      const item = (re) => page.locator('[role=menuitem]').filter({ hasText: re }).first();
      if (await item(/^Edit$/).isVisible().catch(() => false)) {
        await item(/^Edit$/).hover();
        await item(/Song Details|Edit Details|Details/).waitFor({ state: 'visible', timeout: 15_000 });
      }
      const details = item(/Song Details|Edit Details|Details/);
      if (!(await details.isVisible().catch(() => false))) return null;
      await details.click({ timeout: 15_000 });
      const field = page.locator("[role=dialog] textarea[placeholder='Add a caption'], [role=dialog] textarea[aria-label*='caption' i]").first();
      await field.waitFor({ timeout: 15_000 });
      return field;
    })().catch(() => null);
    if (!caption) return manualCaption();
    const current = await caption.inputValue();
    const pending = linesNotIn(row.text, current);
    // Whole lines only, while the caption fits: an overflow link stays for the director.
    let next = current.trimEnd();
    const lines = [];
    const overflow = [];
    for (const line of pending) {
      const joined = next ? `${next}\n${line}` : line;
      if (joined.length > SUNO_CAPTION_MAX) { overflow.push(line); continue; }
      next = joined;
      lines.push(line);
    }
    if (lines.length) await step(this.label, 'add the links to the caption', () => caption.fill(next));
    const leftForYou = ['Save'];
    if (overflow.length) leftForYou.unshift(`Too long for the ${SUNO_CAPTION_MAX}-character caption, add elsewhere:\n${overflow.join('\n')}`);
    return { added: lines.length ? lines : [overflow.length ? 'Nothing: the caption has no room' : 'Nothing: the caption already has every link'], leftForYou };
  },
};

const x = {
  label: 'X',
  async prepare(page, row) {
    const id = tweetIdOf(row.url);
    if (!id) throw new Error(`no post id in ${row.url}`);
    const url = `https://x.com/intent/post?in_reply_to=${id}`;
    await step(this.label, 'open a reply to the post', () => page.goto(url, { waitUntil: 'domcontentloaded', timeout: T }));
    const editor = '[data-testid=tweetTextarea_0]';
    const readiness = await step(this.label, 'wait for the reply composer', () => waitForPageReady(page, {
      signedOutUrl: /\/login|\/i\/flow/,
      readySelector: editor,
      timeoutMs: T,
    }));
    if (readiness === 'signed-out') throw loginRequired(this.label, url);
    await step(this.label, 'wait for the reply composer', () => page.locator(editor).first().waitFor({ timeout: T }));
    await step(this.label, 'write the reply', () => typeXText(page, editor, row.text));
    return { added: row.text.split('\n'), leftForYou: ['Reply'] };
  },
};

const stackerNews = {
  label: 'Stacker News',
  async prepare(page, row) {
    await step(this.label, 'open the post', () => page.goto(row.url, { waitUntil: 'domcontentloaded', timeout: T }));
    const editor = 'div[contenteditable=true]';
    const readiness = await step(this.label, 'wait for the comment editor', () => waitForPageReady(page, {
      signedOutUrl: /\/login/,
      signedOutSelector: 'a[href^="/login"], a[href*="stacker.news/login"]',
      readySelector: editor,
      timeoutMs: T,
    }));
    if (readiness === 'signed-out') throw loginRequired(this.label, 'https://stacker.news/login');
    await step(this.label, 'write the comment', async () => {
      await page.locator(editor).first().click();
      await pasteText(page, editor, row.text);
    });
    return { added: row.text.split('\n'), leftForYou: ['reply'] };
  },
};

const facebook = {
  label: 'Facebook',
  async prepare(page, row) {
    await step(this.label, 'open the post', () => page.goto(row.url, { waitUntil: 'domcontentloaded', timeout: T }));
    const readiness = await step(this.label, 'wait for the post', () => waitForPageReady(page, {
      signedOut: facebookSignedOut,
      readySelector: FACEBOOK_COMMENT_BOX,
      timeoutMs: T,
    }));
    if (readiness === 'signed-out') throw loginRequired(this.label, 'https://www.facebook.com/login');
    await step(this.label, 'write the comment', () => typeFacebookComment(page, row.text));
    return { added: row.text.split('\n'), leftForYou: ['Enter (sends the comment)'] };
  },
};

export const CROSS_LINK_ADAPTERS = Object.freeze({ youtube, suno, x, stackerNews, facebook });
