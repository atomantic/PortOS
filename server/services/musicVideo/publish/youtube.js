/**
 * YouTube + YouTube Shorts adapter (#9282), driving YouTube Studio's upload dialog.
 *
 * A Short is the same upload of a vertical cut under 3 minutes. prepare() uploads and fills
 * everything up to the Visibility step with Public selected (Unlisted when `payload.visibility` is
 * 'unlisted', the link-only upload a festival variant uses); submit() presses Publish (Save).
 * Studio saves an upload as a private draft as soon as the file lands, so a discarded draft stays
 * in the channel's Content list as Private.
 */
import { ServerError } from '../../../lib/errorHandler.js';
import { PUBLISH_STEP_TIMEOUT_MS as T, loginRequired, step, waitForPageReady } from './browser.js';

const UPLOAD_URL = 'https://www.youtube.com/upload';
// The dialog shows the watch link with or without its scheme (Shorts omit it).
const LINK_RE = /(https?:\/\/)?(youtu\.be|(www\.)?youtube\.com\/shorts)\/[\w-]+/;
const normalizeLink = (link) => (link ? (link.startsWith('http') ? link : `https://${link}`) : null);

// How long Studio gets to render a menu or the next dialog panel before the step reopens it or gives up.
const PANEL_WAIT_MS = 5_000;

/** Open a Studio dropdown and pick `itemText`, reopening it once when the menu never shows the item. */
async function selectDropdownItem(page, triggerSelector, itemText) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt) await page.keyboard.press('Escape');
    await page.evaluate((sel) => {
      const t = document.querySelector(sel);
      t.scrollIntoView({ block: 'center' });
      t.click();
    }, triggerSelector);
    const shown = await page.waitForFunction(
      (want) => [...document.querySelectorAll('tp-yt-paper-item')].some((e) => e.offsetParent && e.innerText.trim() === want),
      itemText,
      { timeout: PANEL_WAIT_MS },
    ).then(() => true, () => false);
    if (!shown) continue;
    const picked = await page.evaluate((want) => {
      const item = [...document.querySelectorAll('tp-yt-paper-item')].find((e) => e.offsetParent && e.innerText.trim() === want);
      if (!item) return false;
      item.scrollIntoView({ block: 'center' });
      item.click();
      return true;
    }, itemText);
    if (picked) return;
  }
  throw new Error(`no "${itemText}" option`);
}

/**
 * Studio keeps the upload as a Private draft from the moment the file lands, so any failure
 * after that leaves a video in the channel. Say so, and leave the tab for the director to finish.
 */
export const PRIVATE_DRAFT_WARNING = 'The video was uploaded to YouTube as a Private draft. Finish it in the open tab, or delete it in Studio before filling again.';

function partialFill(label, err) {
  const closed = err?.code === 'PUBLISH_TAB_CLOSED';
  const warning = closed ? 'The video was uploaded to YouTube as a Private draft. Delete it in Studio before filling again.' : PRIVATE_DRAFT_WARNING;
  const reason = closed ? ' The tab was closed while it was being filled.' : ` The fill stopped: ${err?.message || 'unknown error'}`;
  return new ServerError(`${warning}${reason}`, {
    status: 409, code: 'PUBLISH_PARTIAL_FILL', context: { platform: label, uploaded: true, cause: err?.code || null },
  });
}

function adapter(label) {
  async function fillUploaded(page, payload) {
    const title = page.locator('#title-textarea #textbox');
    await step(label, 'wait for the details form', () => title.waitFor({ timeout: T }));
    await step(label, 'set the title', async () => {
      await title.click();
      await page.keyboard.press('ControlOrMeta+A');
      await page.keyboard.press('Backspace');
      await page.keyboard.insertText(payload.title);
    });
    if (payload.description) {
      await step(label, 'set the description', async () => {
        await page.locator('#description-textarea #textbox').click();
        await page.keyboard.insertText(payload.description);
      });
    }
    let thumbnail = false;
    if (payload.thumbnail) {
      // Custom thumbnails need a verified channel; without one the input is absent.
      const input = page.locator('input#file-loader[accept*=image]');
      if (await input.count()) {
        await step(label, 'upload the thumbnail', () => input.first().setInputFiles(payload.thumbnail.path, { timeout: T }));
        thumbnail = true;
      }
    }
    await step(label, 'mark it not made for kids', () => page.locator('tp-yt-paper-radio-button[name=VIDEO_MADE_FOR_KIDS_NOT_MFK]').click({ timeout: T }));
    await step(label, 'open the advanced details', () => page.locator('#toggle-button').filter({ hasText: 'Show more' }).first().click({ timeout: T }));
    await step(label, 'declare no paid promotion', () => page.locator('tp-yt-paper-radio-button[name=VIDEO_PAID_PRODUCT_PLACEMENT_NO]').click({ timeout: T }));
    const disclosure = payload.youtubeAiDisclosure;
    let aiDisclosureNeedsReview = false;
    if (disclosure === 'yes' || disclosure === 'no') {
      const radio = `tp-yt-paper-radio-button[name=VIDEO_HAS_ALTERED_CONTENT_${disclosure.toUpperCase()}]`;
      await step(label, `set AI disclosure to ${disclosure}`, async () => {
        const selected = selector => page.locator(selector).evaluate(el => {
          const value = el.getAttribute('aria-checked');
          return value === 'true' || el.hasAttribute('checked') || el.checked === true ? true
            : value === 'false' || el.checked === false ? false : null;
        }).catch(() => null);
        if (disclosure === 'no') {
          // A creator choice on a fresh upload may answer No, but never undo
          // an affirmative choice or an unknown (possibly platform-set) state.
          const yes = await selected('tp-yt-paper-radio-button[name=VIDEO_HAS_ALTERED_CONTENT_YES]');
          if (yes !== false) { aiDisclosureNeedsReview = true; return; }
        }
        await page.locator(radio).click({ timeout: T });
        if (await selected(radio) !== true) aiDisclosureNeedsReview = true;
      });
    }
    if (payload.tags?.length) {
      await step(label, 'add the tags', async () => {
        await page.locator("input[aria-label='Tags']").click();
        await page.keyboard.insertText(`${payload.tags.join(', ')},`);
      });
    }
    // A payload without a category (another timeline's release) leaves the channel's default.
    if (payload.category) await step(label, `set the ${payload.category} category`, () => selectDropdownItem(page, 'ytcp-form-select#category ytcp-dropdown-trigger', payload.category));
    await step(label, 'go to Video elements', () => page.locator('#next-button').click({ timeout: T }));
    let captions = false;
    const leftForYou = [];
    if (payload.captions) {
      // Studio's subtitles controls change often; a miss must not fail the draft.
      // The labels are matched loosely (button/ytcp-button, "Add"/"Upload file"/"Upload")
      // and the hidden file input is used whenever it is present.
      const SOFT_MS = 15_000;
      const clickIfVisible = async (loc) => {
        const target = loc.first();
        if (!(await target.isVisible().catch(() => false))) return false;
        await target.click({ timeout: SOFT_MS });
        return true;
      };
      captions = await (async () => {
        const input = page.locator('input[type=file]#captions-file-loader, input[type=file][id*=caption i], input[type=file][accept*=".srt"], input[type=file][accept*=".sbv"]');
        if (!(await input.count())) {
          const subtitles = page.locator('ytcp-video-metadata-subtitles, ytcp-video-metadata-editor-advanced, #subtitles-section').first();
          const scope = (await subtitles.count()) ? subtitles : page;
          const opened = await clickIfVisible(scope.locator('ytcp-button, button, [role=button]').filter({ hasText: /^\s*(Add|Add subtitles|Upload)\s*$/i }));
          if (!opened) return false;
          const uploadFile = page.locator('tp-yt-paper-item, button, [role=menuitem], [role=button]').filter({ hasText: /^\s*Upload file\s*$/i });
          await uploadFile.first().waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
          await clickIfVisible(uploadFile);
        }
        const loader = page.locator('input[type=file]#captions-file-loader, input[type=file][id*=caption i], input[type=file][accept*=".srt"], input[type=file][accept*=".sbv"]').first();
        if (!(await loader.count())) return false;
        await loader.setInputFiles(payload.captions.path, { timeout: SOFT_MS });
        const done = page.locator('button, ytcp-button').filter({ hasText: /^\s*(Done|Continue)\s*$/i }).last();
        await done.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
        await clickIfVisible(done);
        return true;
      })().catch(() => false);
      if (!captions) leftForYou.push('lyric captions (upload the subtitles file in Video elements)');
    }
    const unlisted = payload.visibility === 'unlisted';
    const radio = page.locator(`tp-yt-paper-radio-button[name=${unlisted ? 'UNLISTED' : 'PUBLIC'}]`);
    // Next moves through Video elements and Checks to Visibility. Wait for the Visibility
    // options to show instead of guessing how long Studio takes to render each panel.
    await step(label, 'go to Visibility', async () => {
      for (let clicks = 0; clicks < 3; clicks += 1) {
        await page.locator('#next-button').click({ timeout: T });
        if (await radio.first().waitFor({ state: 'visible', timeout: PANEL_WAIT_MS }).then(() => true, () => false)) return;
      }
      throw new Error('the Visibility options did not show');
    });
    await step(label, unlisted ? 'choose Unlisted' : 'choose Public', () => radio.click({ timeout: T }));
    // A link-only upload must never be saved Public: confirm the radio took before anything presses Save.
    if (unlisted) {
      await step(label, 'confirm Unlisted is selected', async () => {
        const checked = await radio.first().evaluate((el) => el.hasAttribute('checked') || el.getAttribute('aria-checked') === 'true');
        if (!checked) throw new Error('Unlisted did not stay selected');
      });
    }
    const link = normalizeLink(await page.evaluate((re) => (document.querySelector('ytcp-uploads-dialog')?.innerText.match(new RegExp(re)) || [])[0] || null, LINK_RE.source));
    return { title: payload.title, link, thumbnail, captions, ...(aiDisclosureNeedsReview ? { aiDisclosureNeedsReview: true, aiDisclosure: 'Disclosure not confirmed or existing affirmative choice left unchanged; review in Studio' } : { aiDisclosure: disclosure === 'yes' || disclosure === 'no' ? `Set to ${disclosure}; review in Studio` : 'Left unchanged; review disclosure in Studio' }), visibility: unlisted ? 'unlisted' : 'public', ...(leftForYou.length ? { leftForYou } : {}) };
  }

  return {
    label,
    async prepare(page, payload) {
      await step(label, 'open the upload dialog', () => page.goto(UPLOAD_URL, { waitUntil: 'domcontentloaded', timeout: T }));
      const readiness = await step(label, 'wait for the upload dialog', () => waitForPageReady(page, {
        signedOutUrl: /accounts\.google\.com/,
        readySelector: 'input[type=file][name=Filedata]',
        timeoutMs: T,
      }));
      if (readiness === 'signed-out') throw loginRequired(label, UPLOAD_URL);
      await step(label, 'upload the video', () => page.locator('input[type=file][name=Filedata]').first().setInputFiles(payload.video.path, { timeout: T }));
      try {
        return await fillUploaded(page, payload);
      } catch (err) {
        throw partialFill(label, err);
      }
    },
    async submit(page) {
      await step(label, 'publish', () => page.locator('#done-button').click({ timeout: T }));
      const url = await step(label, 'confirm it published', async () => {
        // An Unlisted upload's confirmation reads "Video published" or "Video saved".
        await page.waitForFunction(() => /Video published|Video saved|published/i.test(document.body.innerText), null, { timeout: 120_000 });
        return normalizeLink(await page.evaluate((re) => (document.body.innerText.match(new RegExp(re)) || [])[0] || null, LINK_RE.source));
      });
      return { url };
    },
  };
}

export const youtubeAdapter = adapter('YouTube');
export const shortsAdapter = adapter('YouTube Shorts');
