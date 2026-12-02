/**
 * Drives one of Gemini's create tools ("Create video", "Create music") at
 * gemini.google.com in the signed-in PortOS Browser: open a new chat in its own
 * tab, turn on the tool, set the composer's choices (aspect, length, vocals),
 * attach the source clip or start frame then the references, paste the prompt,
 * send once, wait for the media, and read its bytes with the tab's own sign-in.
 *
 * The send is the one step that spends the account's quota, so nothing
 * here ever repeats it on its own. A prompt Gemini may have received fails the job
 * instead. When the caller resends after a busy answer and passes the same
 * `session`, the resend presses Gemini's own Retry in that chat rather than
 * opening a new one, and only opens a new chat when the answer offers no Retry.
 *
 * The composer's upload rights dialog is the user's to accept: a render stops
 * and leaves the tab open on it rather than clicking Agree.
 */
import { writeFile } from 'fs/promises';
import { ServerError } from '../../lib/errorHandler.js';
import { sleep } from '../../lib/fileCore.js';
import { escapeRegExp } from '../../lib/textUtils.js';
import { isTransientProviderError, TRANSIENT_RETRY_DELAYS_MS } from '../../lib/provider/providerTransientRetry.js';
import { connectPortosBrowser, loginRequired, serializeBrowserOperation, step } from '../musicVideo/publish/browser.js';

const LABEL = 'Gemini';
export const GEMINI_APP_URL = 'https://gemini.google.com/app';
const STEP_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 120_000;
const RENDER_POLL_MS = 5000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const CONSENT_TITLE = /Creating content from images and files/i;
// Gemini answers in the chat when it will not render. Only short answers count, so a longer reply quoting these words does not.
const REFUSAL = /\b(limit|can.?t|cannot|couldn.?t|could not|unable|not able|try again|something went wrong|upgrade)\b/i;
const REFUSAL_MAX_CHARS = 600;
// "Something went wrong" can sit there with Stop response still showing and no feedback row
// (seen 2026-11-05), so a refusal is whatever stays put for this many polls, finished or not.
const REFUSAL_STABLE_POLLS = 3;
// The controls Gemini puts on an answer to ask for it again; the name has moved between releases.
const RETRY_BUTTON = /^(Retry|Try again|Redo|Regenerate)\b/i;
// After Retry, the old answer can stay on screen until the new one starts. An unchanged answer
// still showing after this long is the new answer (Gemini can repeat itself word for word).
const RETRY_SETTLE_MS = 60_000;
const RETRIED_MARK = 'data-portos-retried';

const fail = (code, message, status = 502, context = {}) => new ServerError(message, { status, code, context });

/**
 * Each create tool as its composer shows it (2026-12-01). `media` is the selector for the
 * answer's player; a music answer's cover art is an image beside it, so only a video answer
 * that comes back as a still is a failure.
 */
export const GEMINI_WEB_TOOLS = Object.freeze({
  video: Object.freeze({
    menuItem: 'Create video', chip: 'Deselect Videos', status: 'Starting a Gemini video',
    media: 'video', mediaType: /^video\//, noun: 'video', item: 'clip', stillFails: true,
  }),
  music: Object.freeze({
    menuItem: 'Create music', chip: 'Deselect Music', status: 'Starting a Gemini track',
    media: 'audio, video', mediaType: /^(audio|video)\//, noun: 'track', item: 'track', stillFails: false,
  }),
});

// Only an answer in the chat with no media is safe to resend: a timeout may still render and charge.
export const isGeminiBusyRefusal = (err) => err?.code === 'GEMINI_WEB_REFUSED' && isTransientProviderError(err);

/** Whether a retry wait has just begun, so a lane logs each wait once rather than on every tick. */
export const geminiRetryWaitBegan = (wait) => wait.remainingMs === TRANSIENT_RETRY_DELAYS_MS[wait.retry - 1];

/** The tab should stay open after this failure: the user has something to do or see there. */
export const geminiWebKeepsTab = (err) => ['GEMINI_WEB_CONSENT_REQUIRED', 'PUBLISH_LOGIN_REQUIRED', 'GEMINI_WEB_TIMEOUT', 'GEMINI_WEB_DOWNLOAD_FAILED'].includes(err?.code);

async function openComposer(page) {
  await page.goto(GEMINI_APP_URL, { waitUntil: 'domcontentloaded', timeout: STEP_TIMEOUT_MS });
  if (/accounts\.google\./i.test(page.url())) throw loginRequired(LABEL, GEMINI_APP_URL);
  const editor = page.getByRole('textbox', { name: /Enter a prompt/i });
  await editor.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS }).catch(async (err) => {
    // A signed-out visitor still gets a composer on some pages, so this only explains a missing one.
    if (await page.getByRole('link', { name: /^Sign in$/i }).count().catch(() => 0)) throw loginRequired(LABEL, GEMINI_APP_URL);
    throw err;
  });
  return editor;
}

async function enableTool(page, tool) {
  const chip = page.getByRole('button', { name: tool.chip });
  if (await chip.count()) return;
  await page.getByRole('button', { name: 'Upload & tools' }).click({ timeout: STEP_TIMEOUT_MS });
  await page.getByRole('menuitemcheckbox', { name: tool.menuItem }).click({ timeout: STEP_TIMEOUT_MS });
  await chip.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
}

// Sending without the tool would spend the prompt on an ordinary chat answer.
const assertToolOn = (page, tool) => page.getByRole('button', { name: tool.chip })
  .waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

/**
 * Pick one of the composer's menu choices. The button's label names the current choice once
 * one is made ("Aspect ratio, Landscape (16:9)", "Length, Short"), and nothing before that.
 */
async function chooseOption(page, { button: name, choice }) {
  const button = page.getByRole('button', { name: new RegExp(`^${escapeRegExp(name)}\\b`) });
  const current = await button.getAttribute('aria-label', { timeout: STEP_TIMEOUT_MS });
  if (current?.includes(choice)) return;
  await button.click({ timeout: STEP_TIMEOUT_MS });
  await page.getByRole('menuitemradio', { name: choice }).click({ timeout: STEP_TIMEOUT_MS });
}

async function attachFiles(page, files, sourceClip) {
  await page.getByRole('button', { name: 'Upload & tools' }).click({ timeout: STEP_TIMEOUT_MS });
  // Settled from the start: a failed click below closes the page, which rejects this waiter.
  const chooser = page.waitForEvent('filechooser', { timeout: STEP_TIMEOUT_MS }).then((value) => ({ chooser: value }), (error) => ({ error }));
  // Matched by role and name, not data-test-id: in the menu Gemini shows once Create video is on,
  // the visible item has no test id and only a hidden copy outside the menu keeps it (2026-11-22).
  // Hidden copies of the item also sit in the DOM, so only a visible one counts.
  await page.getByRole('menuitem', { name: /^Upload files/ }).filter({ visible: true }).first().click({ timeout: STEP_TIMEOUT_MS });
  const consent = page.getByRole('dialog').filter({ hasText: CONSENT_TITLE });
  const picked = await Promise.race([
    chooser,
    consent.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS }).then(() => ({ consent: true })),
  ]);
  if (picked.consent) {
    throw fail('GEMINI_WEB_CONSENT_REQUIRED', 'Gemini asks you to agree to its upload terms first. Click Agree in the Gemini tab in the PortOS Browser, then render again.', 409);
  }
  if (picked.error) throw picked.error;
  if (sourceClip && files.length > 1 && !picked.chooser.isMultiple()) {
    throw fail('GEMINI_WEB_REFINEMENT_UNAVAILABLE', 'This Gemini composer cannot attach the source clip and references together. Check video editing availability in Gemini or choose another refinement model.', 409);
  }
  await picked.chooser.setFiles(files);
}

// Attachments are ready when the send control is live: Gemini holds it back while an upload runs.
async function waitForSendReady(page) {
  const send = page.getByRole('button', { name: 'Send message' });
  await send.waitFor({ state: 'visible', timeout: UPLOAD_TIMEOUT_MS });
  const deadline = Date.now() + UPLOAD_TIMEOUT_MS;
  while (await send.getAttribute('aria-disabled') === 'true') {
    if (Date.now() > deadline) throw new Error('the attachments did not finish uploading');
    await sleep(500);
  }
  return send;
}

const readLatestResponse = (page, media = GEMINI_WEB_TOOLS.video.media) => page.evaluate(({ mark, selector }) => {
  const responses = document.querySelectorAll('model-response');
  const latest = responses[responses.length - 1];
  if (!latest) return { responded: false };
  const player = latest.querySelector(selector);
  const content = latest.querySelector('model-response-content') || latest;
  return {
    responded: true,
    // Set on the answer Retry was pressed on, so a later poll can tell it from its replacement.
    retried: latest.hasAttribute(mark),
    mediaUrl: player?.currentSrc || player?.src || player?.querySelector('source')?.src || null,
    text: (content.innerText || '').trim(),
    image: Boolean(content.querySelector('img')),
    // Gemini shows the feedback row only on a finished answer.
    finished: Boolean(latest.querySelector('message-actions button')),
  };
}, { mark: RETRIED_MARK, selector: media });

/**
 * Press Retry on the chat's latest answer. Returns that answer's text so the wait can skip it
 * until Gemini replaces it, or null when the answer offers no Retry.
 */
async function pressRetry(page) {
  const latest = page.locator('model-response').last();
  if (!(await latest.count())) return null;
  const retry = latest.getByRole('button', { name: RETRY_BUTTON }).filter({ visible: true }).first();
  if (!(await retry.count())) return null;
  const { text } = await readLatestResponse(page);
  await latest.evaluate((node, mark) => node.setAttribute(mark, ''), RETRIED_MARK);
  await retry.click({ timeout: STEP_TIMEOUT_MS });
  return text ?? '';
}

/** Wait for the sent prompt's media. A short answer with none that reads as a refusal is reported in Gemini's own words. */
async function waitForMedia(page, tool, { deadline, signal, onWait, retriedText = null }) {
  let refusal = null;
  let refusalPolls = 0;
  const settleAt = Date.now() + RETRY_SETTLE_MS;
  let replaced = retriedText === null;
  const timedOut = () => fail('GEMINI_WEB_TIMEOUT', `Gemini did not deliver a ${tool.noun} in time. The chat is still open in the PortOS Browser, so it may yet finish there.`, 504);
  for (;;) {
    if (signal?.aborted) throw fail('GEMINI_WEB_CANCELED', 'Canceled', 499);
    const state = await readLatestResponse(page, tool.media);
    if (state.mediaUrl) return state.mediaUrl;
    // Until Gemini starts over (a new answer, new words, or the answer busy again), the
    // retried answer on screen is the old one and says nothing about the retry.
    replaced ||= !state.retried || state.text !== retriedText || !state.finished || Date.now() > settleAt;
    if (!replaced) {
      if (Date.now() > deadline) throw timedOut();
      onWait?.();
      await sleep(RENDER_POLL_MS);
      continue;
    }
    if (tool.stillFails && state.finished && state.image) {
      throw fail('GEMINI_WEB_NO_VIDEO', 'Gemini answered with a still image instead of a video. Render again to try once more.', 502);
    }
    const refused = state.responded && state.text.length <= REFUSAL_MAX_CHARS && REFUSAL.test(state.text) ? state.text : null;
    refusalPolls = refused && refused === refusal ? refusalPolls + 1 : 1;
    refusal = refused;
    if (refused && (state.finished || refusalPolls >= REFUSAL_STABLE_POLLS)) {
      throw fail('GEMINI_WEB_REFUSED', `Gemini did not render this ${tool.item}: ${refused.replace(/^Gemini said\s*/i, '')}`, 502);
    }
    if (Date.now() > deadline) throw timedOut();
    onWait?.();
    await sleep(RENDER_POLL_MS);
  }
}

async function downloadMedia(context, tool, url, outputPath) {
  const failed = (detail) => fail('GEMINI_WEB_DOWNLOAD_FAILED', `Could not download the ${tool.item} from Gemini (${detail}). It is still in the open chat.`);
  const response = await context.request.get(url, { timeout: DOWNLOAD_TIMEOUT_MS }).catch((err) => {
    throw failed(err.message.split('\n')[0]);
  });
  const type = response.headers()['content-type'] || '';
  if (!response.ok() || !tool.mediaType.test(type)) throw failed(`HTTP ${response.status()}, ${type || 'no type'}`);
  await writeFile(outputPath, await response.body());
}

/**
 * @param {object} request
 * @param {object} [request.tool] one of GEMINI_WEB_TOOLS; video when omitted
 * @param {string} request.prompt sent exactly as given
 * @param {string[]} request.files source clip or start frame first, then references
 * @param {boolean} [request.sourceClip] whether the first file is a video
 * @param {string|null} [request.aspectChoice] the composer's menu label; null lets a source clip supply its aspect
 * @param {{ button: string, choice: string }[]} [request.choices] further composer menus to set, e.g. Length
 * @param {string} request.outputPath where the media lands
 * @param {number} request.deadline epoch ms for the whole render
 * @param {AbortSignal} [request.signal]
 * @param {(phase: 'open'|'attach'|'send'|'wait'|'fetch') => void} [request.onPhase]
 * @param {object} [request.session] the same object on every resend of one render: a refused
 *   chat stays open in it so the resend can press Retry there. Close it with closeGeminiWebSession.
 * @param {boolean} [request.keepTabOnSuccess] leave the Gemini conversation tab open after download
 *   so the user can iterate or refine in place in the PortOS Browser.
 * @returns {Promise<{ chatUrl: string }>}
 */
export async function renderOnGeminiWeb({ tool = GEMINI_WEB_TOOLS.video, prompt, files = [], sourceClip = false, aspectChoice = null, choices = [], outputPath, deadline, signal, onPhase, session = null, keepTabOnSuccess = false, connect = connectPortosBrowser }) {
  const reuse = session?.page && !session.page.isClosed?.() ? session : null;
  if (session && !reuse) await closeGeminiWebSession(session);
  const { browser, context } = reuse || await connect();
  let page = reuse?.page || null;
  let keepTab = false;
  let keepSession = false;
  let retriedText = null;
  try {
    page ||= await context.newPage();
    const tab = page;
    // Typing and the file picker go to whichever tab has focus, so the composing steps
    // queue with the other PortOS Browser drivers. The long wait holds nothing.
    await serializeBrowserOperation(async () => {
      if (signal?.aborted) throw fail('GEMINI_WEB_CANCELED', 'Canceled', 499);
      if (reuse) {
        retriedText = await step(LABEL, 'press Retry', () => pressRetry(tab));
        if (retriedText !== null) {
          onPhase?.('send');
          return;
        }
        console.log(`🔁 ${LABEL}: the busy answer offers no Retry; opening a new chat`);
      }
      onPhase?.('open');
      const editor = await step(LABEL, 'open a new chat', () => openComposer(tab));
      await step(LABEL, `turn on ${tool.menuItem}`, () => enableTool(tab, tool));
      if (aspectChoice) await step(LABEL, 'choose the aspect ratio', () => chooseOption(tab, { button: 'Aspect ratio', choice: aspectChoice }));
      for (const option of choices) {
        await step(LABEL, `choose ${option.button}: ${option.choice}`, () => chooseOption(tab, option));
      }
      if (files.length) {
        onPhase?.('attach');
        await step(LABEL, sourceClip ? 'attach the source clip and references' : 'attach the images', () => attachFiles(tab, files, sourceClip));
      }
      await step(LABEL, 'enter the prompt', async () => {
        await editor.click({ timeout: STEP_TIMEOUT_MS });
        await tab.keyboard.insertText(prompt);
      });
      const send = await step(LABEL, 'wait for the uploads', () => waitForSendReady(tab));
      await step(LABEL, `check ${tool.menuItem} is still on`, () => assertToolOn(tab, tool));
      if (signal?.aborted) throw fail('GEMINI_WEB_CANCELED', 'Canceled', 499);
      onPhase?.('send');
      await step(LABEL, 'send the prompt', () => send.click({ timeout: STEP_TIMEOUT_MS }));
    }, { label: LABEL, status: tool.status, focus: () => tab.bringToFront() });

    onPhase?.('wait');
    const url = await waitForMedia(page, tool, { deadline, signal, retriedText, onWait: () => onPhase?.('wait') });
    if (signal?.aborted) throw fail('GEMINI_WEB_CANCELED', 'Canceled', 499);
    onPhase?.('fetch');
    await downloadMedia(context, tool, url, outputPath);
    if (keepTabOnSuccess) keepTab = true;
    return { chatUrl: page.url() };
  } catch (err) {
    keepTab = geminiWebKeepsTab(err);
    // A refusal is an answer in the chat with no media: the caller may resend, and Retry is there.
    keepSession = Boolean(session) && err?.code === 'GEMINI_WEB_REFUSED';
    throw err;
  } finally {
    if (keepSession) {
      Object.assign(session, { browser, context, page });
    } else {
      if (session) Object.assign(session, { browser: null, context: null, page: null });
      if (page && !keepTab) await page.close().catch(() => {});
      await browser.close().catch(() => {});
    }
  }
}

/** Close the chat a session kept open for Retry, once the render needs it no more. */
export async function closeGeminiWebSession(session) {
  const { browser, page } = session || {};
  if (!browser && !page) return;
  Object.assign(session, { browser: null, context: null, page: null });
  if (page) await page.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
}
