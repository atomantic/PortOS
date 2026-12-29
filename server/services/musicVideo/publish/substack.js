/**
 * Substack adapter: a newsletter post on the director's publication with the
 * full video embedded at the top, then the title, subtitle and body.
 *
 * Substack turns a YouTube link pasted on its own line into a video embed; when it does not, the
 * link stays in the post as plain text, and the summary says which.
 *
 * Substack saves a post as a draft in the publication the moment it is typed
 * into, so a filled draft also appears under the publication's Drafts. PortOS
 * never presses Continue or Publish: sending to subscribers stays with the director.
 */
import { ServerError } from '../../../lib/errorHandler.js';
import { escapeRegExp } from '../../../lib/textUtils.js';
import { PUBLISH_STEP_TIMEOUT_MS as T, landedOnPost, loginRequired, pasteText, step, waitForPageReady } from './browser.js';

const label = 'Substack';
const TITLE = '[data-testid="post-title"], textarea#post-title, textarea.post-title, textarea[placeholder="Title"], input[placeholder="Title"]';
const SUBTITLE = '[data-testid="post-subtitle"], textarea#post-subtitle, textarea.subtitle, textarea[placeholder^="Add a subtitle"], input[placeholder^="Add a subtitle"]';
const BODY = '.ProseMirror[contenteditable="true"]';

export const SUBSTACK_DRAFT_WARNING = 'Substack may have kept a draft with the video upload. Check its Drafts before retrying.';

function assertVideoComposer(page, publication) {
  const url = new URL(page.url());
  if (!/^[a-z0-9-]{1,63}\.substack\.com$/.test(publication)
      || url.origin !== `https://${publication}` || !/^\/publish(?:\/|$)/.test(url.pathname)) {
    throw new ServerError('Substack left the expected publication’s publisher. No video will be attached here.', { status: 409, code: 'PUBLISH_WRONG_ACCOUNT' });
  }
}

async function prepareVideo(page, payload) {
  const editorUrl = `https://${payload.publication}/publish`;
  const create = () => page.getByRole('button', { name: 'Create', exact: true }).first();
  await step(label, 'open the publication dashboard', () => page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: T }));
  const readiness = await step(label, 'wait for Create', () => waitForPageReady(page, {
    signedOutUrl: /\/sign-?in|\/account\/login/,
    ready: async () => { assertVideoComposer(page, payload.publication); return (await create().count()) > 0; },
    timeoutMs: T,
  }));
  if (readiness === 'signed-out') throw loginRequired(label, editorUrl);
  await step(label, 'choose native video', async () => {
    assertVideoComposer(page, payload.publication);
    await create().click({ timeout: T });
    const video = page.getByRole('menuitem', { name: 'Video', exact: true })
      .or(page.getByRole('button', { name: 'Video', exact: true }))
      .or(page.getByRole('link', { name: 'Video', exact: true })).first();
    await video.waitFor({ timeout: T });
    assertVideoComposer(page, payload.publication);
    await video.click({ timeout: T });
  });
  let uploadStarted = false;
  try {
    await step(label, 'select the full video', async () => {
      const select = page.getByRole('button', { name: 'Select file', exact: true }).or(page.getByText('Select file', { exact: true })).first();
      await select.waitFor({ timeout: T });
      assertVideoComposer(page, payload.publication);
      const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: T }), select.click({ timeout: T })]);
      assertVideoComposer(page, payload.publication);
      // The chooser must belong to this publication's main document, not an
      // embedded frame or a redirected tab. Check the actual input.
      const trusted = await chooser.element().evaluate((el, origin) =>
        el.type === 'file' && el.ownerDocument.defaultView === el.ownerDocument.defaultView.top && el.ownerDocument.location.origin === origin,
      `https://${payload.publication}`);
      if (!trusted) throw new ServerError('Substack file picker was not in the expected publication.', { status: 409, code: 'PUBLISH_WRONG_ACCOUNT' });
      uploadStarted = true; // A failed setFiles can still have begun the upload.
      await chooser.setFiles(payload.video.path);
    });
    await step(label, 'write the title', async () => {
      await page.locator(TITLE).first().waitFor({ timeout: T });
      assertVideoComposer(page, payload.publication);
      await page.locator(TITLE).first().fill(payload.title);
    });
    if (payload.subtitle) await step(label, 'write the subtitle', async () => {
      assertVideoComposer(page, payload.publication);
      await page.locator(SUBTITLE).first().fill(payload.subtitle, { timeout: T });
    });
    if (payload.body) await step(label, 'write the body', async () => {
      await page.locator(BODY).first().waitFor({ timeout: T });
      assertVideoComposer(page, payload.publication);
      await pasteText(page, BODY, payload.body);
    });
  } catch (err) {
    if (!uploadStarted) throw err;
    throw new ServerError(`${SUBSTACK_DRAFT_WARNING} ${err.message}`, { status: 409, code: 'PUBLISH_PARTIAL_FILL', context: { uploaded: true, target: 'substack' } });
  }
  return {
    publication: payload.publication, title: payload.title, subtitle: payload.subtitle || null,
    video: `Native video selected: ${payload.video.name}`,
    saved: 'Check upload processing and review the video draft in Substack; PortOS does not press Continue or Publish.',
  };
}

export const substackAdapter = {
  label,
  async prepare(page, payload) {
    if (payload.substackFormat === 'video') return prepareVideo(page, payload);
    const editorUrl = `https://${payload.publication}/publish/post?type=newsletter`;
    await step(label, 'open a new post', () => page.goto(editorUrl, { waitUntil: 'domcontentloaded', timeout: T }));
    const readiness = await step(label, 'wait for the editor', () => waitForPageReady(page, {
      signedOutUrl: /\/sign-?in|\/account\/login/,
      readySelector: TITLE,
      timeoutMs: T,
    }));
    if (readiness === 'signed-out') throw loginRequired(label, editorUrl);
    await step(label, 'write the title', async () => {
      await page.locator(TITLE).first().waitFor({ timeout: T });
      await page.locator(TITLE).first().fill(payload.title);
    });
    if (payload.subtitle) {
      await step(label, 'write the subtitle', () => page.locator(SUBTITLE).first().fill(payload.subtitle, { timeout: T }));
    }
    await step(label, 'embed the video', async () => {
      await page.locator(BODY).first().click({ timeout: T });
      await pasteText(page, BODY, payload.videoUrl);
      await page.waitForFunction(
        (sel) => Boolean(document.querySelector(sel)?.querySelector('iframe[src*="youtube"], [class*="youtube"]')),
        BODY,
        { timeout: 3000, polling: 250 },
      ).catch(() => {});
    });
    if (payload.body) {
      await step(label, 'write the body', async () => {
        // No click: once the URL became an embed, the editor's middle is the
        // embed, and a click there would send keys to the player or select the
        // embed for the paste to replace. Refocus the editor and go to its end.
        await page.evaluate((sel) => document.querySelector(sel)?.focus(), BODY);
        await page.keyboard.press('ControlOrMeta+End');
        await page.keyboard.press('Enter');
        await pasteText(page, BODY, payload.body);
      });
    }
    const embedded = await page.evaluate((sel) => !!document.querySelector(sel)?.querySelector('iframe[src*="youtube"], [class*="youtube"]'), BODY).catch(() => false);
    return {
      publication: payload.publication, title: payload.title, subtitle: payload.subtitle || null,
      video: embedded ? `Embedded: ${payload.videoUrl}` : `Link (not embedded): ${payload.videoUrl}`,
      saved: 'Substack keeps this under Drafts; each Fill again saves another draft there',
    };
  },
  // Published, the post lives at /p/<slug> on the publication.
  findPost: (page, payload) => landedOnPost(page, new RegExp(`^https://${escapeRegExp(payload.publication)}/p/[^/?#]+`), payload.title),
};
