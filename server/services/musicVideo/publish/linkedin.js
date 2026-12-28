/**
 * Share a note with the YouTube link, or upload the social video on request.
 *
 * LinkedIn stays on the feed after Post and offers "View post" in a toast.
 * Once the director opens it, findPost records the post's link and, when there
 * is a first comment, types it into the post's comment box: the director
 * presses Comment.
 *
 * Current composers use native dialogs and ProseMirror; older layouts use a
 * role dialog and Quill inside an open shadow root. Locators support both,
 * including the paste, without relying on document-only queries.
 */
import { PUBLISH_STEP_TIMEOUT_MS as T, loginRequired, opening, pasteInto, pollUntil, step, waitForPageReady } from './browser.js';

const label = 'LinkedIn';
const SHARE_URL = 'https://www.linkedin.com/feed/?shareActive=true';
const SIGN_IN = /linkedin\.com\/(?:login|authwall|checkpoint|uas\/login|signup)/;
const DIALOG = ':is(dialog[open], [role=dialog])';
const RICH_EDITOR = ':is(.ql-editor, .ProseMirror)[contenteditable=true]';
const EDITOR = `${DIALOG} ${RICH_EDITOR}`;
const COMMENT_EDITOR = `:is(.comments-comment-box, .comments-comment-texteditor) ${RICH_EDITOR}`;
// Drafts whose first comment was already typed: a reload of the post page must not type it twice.
const commented = new WeakSet();
const UPLOAD_WAIT_MS = 600_000;
const POST_URL = /^https:\/\/www\.linkedin\.com\/feed\/update\/urn:li:(?:activity|share|ugcPost):\d+/;

/** The last visible button reading exactly `name` (a dialog stacks its own buttons last). */
const button = (page, name) => page.locator('button:visible, [role=button]:visible', { hasText: new RegExp(`^\\s*${name}\\s*$`) }).last();

/** Whether the share box is done uploading: Post enabled, no progress bar or Uploading/Processing note. */
async function uploadSettled(page) {
  const post = button(page, 'Post');
  if (!(await post.count()) || !(await post.isEnabled())) return false;
  if (await page.locator(`${DIALOG} [role=progressbar], ${DIALOG} progress`).count()) return false;
  return !(await page.locator(DIALOG).filter({ hasText: /Uploading|Processing/i }).count());
}

async function openComposer(page) {
  await step(label, 'open the share box', () => page.goto(SHARE_URL, { waitUntil: 'domcontentloaded', timeout: T }));
  const readiness = await step(label, 'wait for LinkedIn', () => waitForPageReady(page, {
    signedOutUrl: SIGN_IN,
    ready: async (p) => (await p.locator(EDITOR).count()) > 0 || (await button(p, 'Start a post').count()) > 0,
    timeoutMs: T,
  }));
  if (readiness === 'signed-out') throw loginRequired(label, 'https://www.linkedin.com/login');
  // ?shareActive opens the share box itself; when it doesn't, press "Start a post".
  const open = await page.locator(EDITOR).first().waitFor({ timeout: 8000 }).then(() => true, () => false);
  if (!open) {
    await step(label, 'start a post', async () => {
      await button(page, 'Start a post').click({ timeout: T });
      await page.locator(EDITOR).first().waitFor({ timeout: T });
    });
  }
}

/**
 * Whether the composer's editor takes clicks: LinkedIn's media editor opens as a
 * second dialog over the composer, which stays visible underneath, so visibility
 * alone would stop before its Next is pressed.
 */
const editorReachable = (page) => page.locator(EDITOR).evaluateAll(([el]) => {
  if (!el) return false;
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height) return false;
  const hit = el.getRootNode().elementFromPoint(r.left + r.width / 2, r.top + Math.min(r.height / 2, 20));
  return Boolean(hit) && el.contains(hit);
}).catch(() => false);

async function attachVideo(page, video) {
  await step(label, 'attach the video', async () => {
    const button = page.locator(`${DIALOG} button:is([aria-label="Media"], [aria-label="Add media"], [aria-label="Add a video"])`).first();
    const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: T }), button.click({ timeout: T })]);
    await chooser.setFiles(video.path);
  });
  // The media editor opens over the composer with the clip; Next returns to the composer.
  await step(label, 'return to the post', async () => {
    await page.locator(`${DIALOG} video`).first().waitFor({ timeout: 120_000 }).catch(() => {});
    await pollUntil(async () => (await editorReachable(page))
      || (await button(page, 'Next').count()) > 0
      || (await button(page, 'Done').count()) > 0, { timeoutMs: 5000, pollMs: 250 }).catch(() => {});
    for (const name of ['Next', 'Done']) {
      if (await editorReachable(page)) break;
      await button(page, name).click({ timeout: 5000 }).catch(() => {});
      await pollUntil(async () => (await editorReachable(page))
        || (name === 'Next' && (await button(page, 'Done').count()) > 0), { timeoutMs: 1500, pollMs: 250 }).catch(() => {});
    }
    await pollUntil(() => editorReachable(page), {
      timeoutMs: T, pollMs: 1000, timeoutMessage: 'the media editor did not return to the post',
    });
  });
}

export const linkedinAdapter = {
  label,
  async prepare(page, payload) {
    await openComposer(page);
    if (payload.video) await attachVideo(page, payload.video);
    await step(label, 'write the post', () => pasteInto(page, page.locator(EDITOR).first(), payload.text));
    if (payload.video) await step(label, 'wait for the upload', () => pollUntil(
      () => uploadSettled(page),
      { timeoutMs: UPLOAD_WAIT_MS, pollMs: 2000, timeoutMessage: 'the upload did not finish' },
    ));
    const length = await page.locator(EDITOR).first().innerText().then((t) => t.trim().length, () => null);
    return {
      characters: length,
      firstComment: payload.firstComment ? 'Typed into the comment box once you press Post, then View post' : null,
    };
  },
  async findPost(page, payload) {
    const match = page.url().match(POST_URL);
    const want = opening(payload.text).slice(0, 40);
    if (!match || !want) return null;
    const shown = await page.getByText(want).first().waitFor({ timeout: 15_000 }).then(() => true, () => false);
    const url = shown ? `${match[0]}/` : null;
    if (url && payload.firstComment && !commented.has(payload)) {
      commented.add(payload);
      // Typed, never sent: the director presses Comment. A miss still records the post.
      await pasteInto(page, page.locator(COMMENT_EDITOR).first(), payload.firstComment)
        .catch((err) => console.warn(`⚠️ LinkedIn publish: ${label}: could not type the first comment (${err?.message?.split('\n')[0]})`));
    }
    return url;
  },
};
