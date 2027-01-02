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
import { PUBLISH_STEP_TIMEOUT_MS as T, landedOnPost, loginRequired, pasteInto, pasteText, step, waitForPageReady } from './browser.js';

const label = 'Substack';
const NATIVE_DRAFT_PATH = /^\/publish\/post\/\d+\/?$/;
const TITLE = '[data-testid="post-title"], textarea#post-title, textarea.post-title, textarea[placeholder="Title"], input[placeholder="Title"]';
const SUBTITLE = '[data-testid="post-subtitle"], textarea#post-subtitle, textarea.subtitle, textarea[placeholder^="Add a subtitle"], input[placeholder^="Add a subtitle"]';
const BODY = '.ProseMirror[contenteditable="true"]';

export const SUBSTACK_DRAFT_WARNING = 'Substack may have kept a native video draft. Finish it in the open tab or check its Drafts before retrying.';

function assertVideoComposer(page, publication) {
  const url = new URL(page.url());
  if (!/^[a-z0-9-]{1,63}\.substack\.com$/.test(publication)
      || url.origin !== `https://${publication}` || !/^\/publish(?:\/|$)/.test(url.pathname)) {
    throw new ServerError('Substack left the expected publication’s publisher. No video will be attached here.', { status: 409, code: 'PUBLISH_WRONG_ACCOUNT' });
  }
}

// Unlike the dashboard, a native post has its own numeric draft ID. The
// legacy chooser used a bare post URL; do not attach on a newsletter editor
// or on the publisher dashboard itself.
function assertNativePost(page, publication, expectedPath = null) {
  assertVideoComposer(page, publication);
  const url = new URL(page.url());
  const mediaType = url.searchParams.get('mediaType');
  if ((expectedPath && expectedPath !== url.pathname) || !NATIVE_DRAFT_PATH.test(url.pathname) || (mediaType !== null && mediaType !== 'video')) {
    throw new ServerError('Substack did not stay on the expected native video draft.', { status: 409, code: 'PUBLISH_WRONG_ACCOUNT' });
  }
  return url.pathname;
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
  let draftStarted = false;
  let draftPath = null;
  let uploadStarted = false;
  try {
    await step(label, 'choose native video', async () => {
      assertVideoComposer(page, payload.publication);
      await create().click({ timeout: T });
      const video = page.getByRole('menuitem', { name: 'Video', exact: true })
        .or(page.getByRole('button', { name: 'Video', exact: true }))
        .or(page.getByRole('link', { name: 'Video', exact: true })).first();
      await video.waitFor({ timeout: T });
      assertVideoComposer(page, payload.publication);
      draftStarted = true; // Clicking Video can reserve a draft before any upload.
      await video.click({ timeout: T });
    });
    await step(label, 'select the full video', async () => {
      await waitForPageReady(page, { ready: async () => {
        assertVideoComposer(page, payload.publication);
        return NATIVE_DRAFT_PATH.test(new URL(page.url()).pathname);
      }, timeoutMs: T });
      draftPath = assertNativePost(page, payload.publication);
      const modern = page.getByRole('button', { name: 'Choose a video or audio file to upload', exact: true }).filter({ visible: true });
      const legacy = page.getByRole('button', { name: 'Select file', exact: true }).or(page.getByText('Select file', { exact: true })).filter({ visible: true });
      // New native drafts advertise mediaType=video. On that layout wait for
      // its specific uploader, not an earlier generic thumbnail picker.
      const modernDraft = new URL(page.url()).searchParams.get('mediaType') === 'video';
      await (modernDraft ? modern : modern.or(legacy)).first().waitFor({ timeout: T });
      const select = (modernDraft || await modern.count() ? modern : legacy).first();
      assertNativePost(page, payload.publication, draftPath);
      const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: T }), select.click({ timeout: T })]);
      assertNativePost(page, payload.publication, draftPath);
      // The chooser must belong to this publication's main document, not an
      // embedded frame or a redirected tab. Check the actual input.
      const trusted = await chooser.element().evaluate((el, origin) =>
        el.type === 'file' && (!el.accept || /video|audio|\.mp4/i.test(el.accept)) && el.ownerDocument.defaultView === el.ownerDocument.defaultView.top && el.ownerDocument.location.origin === origin,
      `https://${payload.publication}`);
      if (!trusted) throw new ServerError('Substack file picker was not in the expected publication.', { status: 409, code: 'PUBLISH_WRONG_ACCOUNT' });
      uploadStarted = true; // A failed setFiles can still have begun the upload.
      await chooser.setFiles(payload.video.path);
    });
    await step(label, 'write the title', async () => {
      const title = page.locator(TITLE).filter({ visible: true }).first();
      await title.waitFor({ timeout: T });
      assertNativePost(page, payload.publication, draftPath);
      await title.fill(payload.title);
      if (await title.inputValue() !== payload.title) throw new Error('the post title did not stay filled');
    });
    if (payload.subtitle) await step(label, 'write the subtitle', async () => {
      const subtitle = page.locator(SUBTITLE).filter({ visible: true }).first();
      await subtitle.waitFor({ timeout: T });
      assertNativePost(page, payload.publication, draftPath);
      await subtitle.fill(payload.subtitle, { timeout: T });
      if (await subtitle.inputValue() !== payload.subtitle) throw new Error('the subtitle did not stay filled');
    });
    if (payload.body) await step(label, 'write the body', async () => {
      const body = page.locator(BODY).filter({ visible: true }).first();
      await body.waitFor({ timeout: T });
      assertNativePost(page, payload.publication, draftPath);
      await pasteInto(page, body, payload.body);
      const normalize = text => text.trim().replace(/\s+/g, ' ');
      if (normalize(await body.innerText()) !== normalize(payload.body)) throw new Error('the complete post body did not stay filled');
    });
  } catch (err) {
    // Wrong-publication refusals must remain identifiable. A new native draft
    // may already exist even if selecting its media failed; keep that tab and
    // require deliberate retry instead of opening an unnoticed second draft.
    if (!uploadStarted && (!draftStarted || (!draftPath && err.code === 'PUBLISH_WRONG_ACCOUNT'))) throw err;
    throw new ServerError(`${SUBSTACK_DRAFT_WARNING} ${err.message}`, { status: 409, code: 'PUBLISH_PARTIAL_FILL', context: { uploaded: uploadStarted, target: 'substack', cause: err.code || null } });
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
