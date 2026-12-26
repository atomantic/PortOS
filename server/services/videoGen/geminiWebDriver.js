/**
 * Drives one of Gemini's create tools ("Create video", "Create music", "Create image") at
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
 *
 * The image lane (imageGen/geminiWebDriver.js) shares the wait for the answer and
 * supplies what differs: how it turns the tool on, which element it reads and how
 * it downloads the result.
 */
import { writeFile } from 'node:fs/promises';
import { sleep } from '../../lib/fileCore.js';
import { escapeRegExp } from '../../lib/textUtils.js';
import { step } from '../musicVideo/publish/browser.js';
import {
  describeGeminiChatState, fail, getGeminiChatUrl, getGeminiPageUrl, isToolChipActive, LABEL,
  CHAT_TURN_SELECTOR, MODEL_RESPONSE_SELECTOR, RESPONSE_ACTIONS_SELECTOR, RESPONSE_CHROME_SELECTOR, RETRIED_MARK, runGeminiWebChat, STEP_TIMEOUT_MS,
  openGeminiTools, visibleToolChip,
} from '../geminiWebSession.js';

export { closeGeminiWebSession, geminiRetryWaitBegan, isGeminiBusyRefusal, isGeminiStuckTimeout } from '../geminiWebSession.js';

const RENDER_POLL_MS = 5000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
// Gemini answers in the chat when it will not render. Only short answers count, so a longer reply quoting these words does not.
const REFUSAL = /\b(limit|can.?t|cannot|couldn.?t|could not|unable|not able|try again|something went wrong|encountering an error|try something else|upgrade)\b/i;
const IMAGE_REFUSAL = /\b(limit|can.?t|cannot|couldn.?t|could not|unable|not able|try again|something went wrong|encountering an error|try something else|upgrade|reached your|daily limit|policy)\b/i;
const REFUSAL_MAX_CHARS = 600;
// "Something went wrong" can sit there with Stop response still showing and no feedback row
// (seen 2026-11-05), so a refusal is whatever stays put for this many polls, finished or not.
const REFUSAL_STABLE_POLLS = 3;
// On the React island UI, action buttons (including Download full size) can mount slightly
// before the full-res <img> finishes decoding (img.complete); give it a short grace window.
const IMAGE_DECODE_GRACE_POLLS = 5;
// After Retry, the old answer can stay on screen until the new one starts. An unchanged answer
// still showing after this long is the new answer (Gemini can repeat itself word for word).
const RETRY_SETTLE_MS = 60_000;


/**
 * Each create tool as its composer shows it (2026-12-01, plus React island rollout 2026-12-08).
 * `media` is the selector for the answer's player; a music answer's cover art is an image beside
 * it, so only a video answer that comes back as a still is a failure.
 *
 * An image answer can swap in its full-size picture while the turn is still finishing, so
 * `awaitFinished` gives an unfinished one a poll to settle, and a finished answer without a
 * picture fails with `noResultCode`.
 */
export const GEMINI_WEB_TOOLS = Object.freeze({
  video: Object.freeze({
    menuItem: 'Create video', menuPattern: /Create videos?/i, chip: /^Deselect Videos\b/i, status: 'Starting a Gemini video',
    media: 'video', mediaType: /^video\//, noun: 'video', item: 'clip', stillFails: true,
  }),
  music: Object.freeze({
    menuItem: 'Create music', menuPattern: /Create music/i, chip: /^Deselect Music\b/i, status: 'Starting a Gemini track',
    media: 'audio, video', mediaType: /^(audio|video)\//, noun: 'track', item: 'track', stillFails: false,
    noResultCode: 'GEMINI_WEB_NO_TRACK',
  }),
  image: Object.freeze({
    menuItem: 'Create image', menuPattern: /Create images?/i, chip: /^Deselect (Images?|Create images?|Imagen)/i, status: 'Starting a Gemini image',
    noun: 'image', item: 'image', stillFails: false,
    pollMs: 3000, refusal: IMAGE_REFUSAL, awaitFinished: true, noResultCode: 'GEMINI_WEB_NO_IMAGE',
  }),
});

const withArticle = (noun) => `${/^[aeiou]/i.test(noun) ? 'an' : 'a'} ${noun}`;

async function enableTool(page, tool) {
  if (await isToolChipActive(page, tool)) return;
  await openGeminiTools(page);
  const matcher = tool.menuPattern ?? tool.menuItem;
  await page.getByRole('menuitemcheckbox', { name: matcher })
    .or(page.getByRole('menuitem', { name: matcher }))
    .first()
    .click({ timeout: STEP_TIMEOUT_MS });
  await visibleToolChip(page, tool).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
}

/**
 * Pick one of the composer's menu choices. The button's label names the current choice once
 * one is made ("Aspect ratio, Landscape (16:9)", "Length, Short"), and nothing before that.
 */
async function chooseOption(page, { button: name, choice }) {
  const button = page.getByRole('button', { name: new RegExp(escapeRegExp(name), 'i') }).first();
  const current = await button.getAttribute('aria-label', { timeout: STEP_TIMEOUT_MS }).catch(() => null);
  const currentText = await button.innerText?.({ timeout: STEP_TIMEOUT_MS }).catch(() => '') ?? '';
  if (current?.includes(choice) || currentText.includes(choice)) return;
  await button.click({ timeout: STEP_TIMEOUT_MS });
  const radio = page.getByRole('menuitemradio', { name: choice });
  await radio.click({ timeout: STEP_TIMEOUT_MS });
  const updated = await button.getAttribute('aria-label', { timeout: STEP_TIMEOUT_MS }).catch(() => null);
  const updatedText = await button.innerText?.({ timeout: STEP_TIMEOUT_MS }).catch(() => '') ?? '';
  if (updated?.includes(choice) || updatedText.includes(choice)) return;
  const checked = await radio.getAttribute('aria-checked').catch(() => null);
  if (checked === 'true') return;
  throw fail(
    'GEMINI_WEB_OPTION_NOT_SET',
    `Gemini composer did not apply ${name}: ${choice}${updated ? ` (still "${updated}")` : ''}; nothing was sent.`,
    502,
  );
}

export const readLatestResponse = (page, media = GEMINI_WEB_TOOLS.video.media) => page.evaluate(({ mark, selector, turnSelector, responseSelector, actionsSelector, chromeSelector }) => {
  const turns = document.querySelectorAll(turnSelector);
  const latest = turns[turns.length - 1];
  if (!latest?.matches(responseSelector)) return { responded: false };
  const player = latest.querySelector(selector);
  const content = latest.querySelector('model-response-content') || latest;
  // The answer's own words, without its buttons and icon glyphs (RESPONSE_CHROME_SELECTOR): they
  // are hidden only for this synchronous read, so the page never paints them hidden.
  // Kept in step with the other Gemini Web reader: page.evaluate cannot share a helper.
  const chrome = Array.from(content.querySelectorAll(chromeSelector), (el) => [el, el.style.getPropertyValue('display'), el.style.getPropertyPriority('display')]);
  let words;
  try {
    for (const [el] of chrome) el.style.setProperty('display', 'none', 'important');
    words = content.innerText || '';
  } finally {
    for (const [el, value, priority] of chrome) {
      if (value) el.style.setProperty('display', value, priority);
      else el.style.removeProperty('display');
    }
  }
  return {
    responded: true,
    // Set on the answer Retry was pressed on, so a later poll can tell it from its replacement.
    retried: latest.hasAttribute(mark),
    mediaUrl: player?.currentSrc || player?.src || player?.querySelector('source')?.src || null,
    text: words.replace(/\s+/g, ' ').trim(),
    image: Boolean(content.querySelector('img')),
    // Gemini shows the feedback row (or data-turn-status="settled" on the React island) only on a finished answer.
    finished: Boolean(latest.querySelector(actionsSelector)) || latest.getAttribute('data-turn-status') === 'settled',
  };
}, { mark: RETRIED_MARK, selector: media, turnSelector: CHAT_TURN_SELECTOR, responseSelector: MODEL_RESPONSE_SELECTOR, actionsSelector: RESPONSE_ACTIONS_SELECTOR, chromeSelector: RESPONSE_CHROME_SELECTOR });

/** Build a timeout error that reflects whether a Gemini conversation tab is actually open. */
function buildTimeoutError(page, tool, { responded = false, finished = false, hasMedia = false, promptSent = true } = {}) {
  const prefix = `Gemini did not deliver ${withArticle(tool.noun)} in time.`;
  const context = { stuck: responded && !finished && !hasMedia, responded, finished, hasMedia };
  const chatUrl = getGeminiChatUrl(page);
  if (chatUrl) {
    return fail('GEMINI_WEB_TIMEOUT', `${prefix} The chat is still open in the PortOS Browser (${chatUrl}), so it may yet finish there.`, 504, context);
  }
  const pageUrl = getGeminiPageUrl(page);
  if (responded) {
    const detail = pageUrl
      ? `Gemini began responding, but no conversation URL was captured (tab is at ${pageUrl}).`
      : 'Gemini began responding, but the tab is no longer open.';
    return fail('GEMINI_WEB_TIMEOUT', `${prefix} ${detail}`, 504, context);
  }
  if (!promptSent) {
    return fail('GEMINI_WEB_TIMEOUT', `${prefix} The prompt was not sent and no conversation was started.`, 504, context);
  }
  const detail = pageUrl
    ? `The prompt was sent, but no conversation started (tab is at ${pageUrl} with no response).`
    : 'The prompt was sent, but no conversation tab is open.';
  return fail('GEMINI_WEB_TIMEOUT', `${prefix} ${detail}`, 504, context);
}

/** Wait for the sent prompt's media. A short answer with none that reads as a refusal is reported in Gemini's own words. */
export async function waitForMedia(page, tool, read, { deadline, signal, onWait, retriedText = null, promptSent = true }) {
  let refusal = null;
  let refusalPolls = 0;
  let decodeGracePolls = 0;
  const settleAt = Date.now() + RETRY_SETTLE_MS;
  let replaced = retriedText === null;
  const pollMs = tool.pollMs ?? RENDER_POLL_MS;
  const timedOut = (state) => buildTimeoutError(page, tool, {
    responded: Boolean(state?.responded),
    finished: Boolean(state?.finished),
    hasMedia: Boolean(state?.mediaUrl),
    promptSent,
  });
  for (;;) {
    if (signal?.aborted) throw fail('GEMINI_WEB_CANCELED', 'Canceled', 499);
    const state = await read(page);
    // A gap between turns proves no replacement. Busy and settle checks let a refusal
    // repeat word for word, but cannot make the original answer's player fresh.
    replaced ||= state.responded && (!state.retried || state.text !== retriedText
      || (!state.mediaUrl && (!state.finished || Date.now() > settleAt)));
    if (!replaced) {
      if (Date.now() > deadline) throw timedOut(state);
      onWait?.();
      await sleep(pollMs);
      continue;
    }
    if (state.mediaUrl && (!tool.awaitFinished || state.finished)) return state.mediaUrl;
    if (state.mediaUrl) {
      onWait?.();
      await sleep(pollMs);
      const settled = await read(page);
      if (settled.mediaUrl) return settled.mediaUrl;
    }
    if (tool.stillFails && state.finished && state.image) {
      throw fail('GEMINI_WEB_NO_VIDEO', 'Gemini answered with a still image instead of a video. Render again to try once more.', 502);
    }
    const refused = state.responded && state.text.length <= REFUSAL_MAX_CHARS && (tool.refusal ?? REFUSAL).test(state.text) ? state.text : null;
    refusalPolls = refused && refused === refusal ? refusalPolls + 1 : 1;
    refusal = refused;
    if (refused && (state.finished || refusalPolls >= REFUSAL_STABLE_POLLS)) {
      throw fail('GEMINI_WEB_REFUSED', `Gemini did not render this ${tool.item}: ${refused.replace(/^Gemini said\s*/i, '')}`, 502);
    }
    if (tool.noResultCode && state.finished && state.responded && !state.mediaUrl) {
      if (tool.awaitFinished && state.hasDownloadBtn && decodeGracePolls < IMAGE_DECODE_GRACE_POLLS && Date.now() <= deadline) {
        decodeGracePolls += 1;
        onWait?.();
        await sleep(pollMs);
        continue;
      }
      const snippet = state.text.replace(/\s+/g, ' ').slice(0, 200);
      throw fail(tool.noResultCode, `Gemini finished without returning ${withArticle(tool.noun)}${snippet ? `: "${snippet}"` : ''}.`, 502);
    }
    if (Date.now() > deadline) throw timedOut(state);
    onWait?.();
    await sleep(pollMs);
  }
}

async function downloadMedia(page, context, tool, url, outputPath) {
  const failed = (detail) => fail('GEMINI_WEB_DOWNLOAD_FAILED', `Could not download the ${tool.item} from Gemini (${detail}). ${describeGeminiChatState(page)}`);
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
 * @param {string} [request.outputPath] where the media lands, for the default download
 * @param {number} request.deadline epoch ms for the whole render
 * @param {AbortSignal} [request.signal]
 * @param {(phase: 'open'|'attach'|'send'|'wait'|'fetch') => void} [request.onPhase]
 * @param {object} [request.session] the same object on every resend of one render: a refused
 *   chat stays open in it so the resend can press Retry there. Close it with closeGeminiWebSession.
 * @param {boolean} [request.keepTabOnSuccess] leave the Gemini conversation tab open after download
 *   so the user can iterate or refine in place in the PortOS Browser.
 * @param {Function} [request.enableTool] `(page, tool)`: turns the tool on, for a tool whose menu differs
 * @param {Function} [request.chooseOptions] `(page)`: sets the composer's menus, replacing the aspect and `choices` steps
 * @param {Function} [request.readLatestResponse] `(page)`: the latest answer's state, with `mediaUrl` for its result
 * @param {Function} [request.download] `(page, context, url)`: fetches the result; its return value is `result`
 * @returns {Promise<{ chatUrl: string, result: * }>}
 */
export async function renderOnGeminiWeb({
  tool = GEMINI_WEB_TOOLS.video, aspectChoice = null, choices = [], outputPath,
  enableTool: enable = enableTool, chooseOptions, chooseOptionsAfterPrompt = null, readLatestResponse: read = (page) => readLatestResponse(page, tool.media),
  download = (page, context, url) => downloadMedia(page, context, tool, url, outputPath),
  ...request
}) {
  const { chatUrl, result } = await runGeminiWebChat({
    ...request,
    tool,
    enableTool: enable,
    chooseOptions: chooseOptions ?? (async (page) => {
      if (aspectChoice) await step(LABEL, 'choose the aspect ratio', () => chooseOption(page, { button: 'Aspect ratio', choice: aspectChoice }));
      for (const option of choices) {
        await step(LABEL, 'choose ' + option.button + ': ' + option.choice, () => chooseOption(page, option));
      }
    }),
    chooseOptionsAfterPrompt,
    readLatestResponse: read,
    waitForResult: (page, options) => waitForMedia(page, tool, read, options),
    download,
  });
  return { chatUrl, result };
}
