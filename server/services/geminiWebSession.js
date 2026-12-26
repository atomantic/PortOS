/** Shared Gemini Web chat lifecycle for image, video, and music generation. */
import { ServerError } from '../lib/errorHandler.js';
import { sleep } from '../lib/fileCore.js';
import { isTransientProviderError, TRANSIENT_RETRY_DELAYS_MS } from '../lib/provider/providerTransientRetry.js';
import { connectPortosBrowser, loginRequired, serializeBrowserOperation, step } from './musicVideo/publish/browser.js';

export const LABEL = 'Gemini';
export const GEMINI_APP_URL = 'https://gemini.google.com/app';
export const STEP_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 120_000;
const CONSENT_TITLE = /Creating content from images and files/i;
const RETRY_BUTTON = /^(Retry|Try again|Redo|Regenerate)\b/i;
const STOP_BUTTON = /^(Stop response|Stop generating|Stop generation|Stop)\b/i;
export const RETRIED_MARK = 'data-portos-retried';
// Selectors cover both the legacy Angular chat DOM and the React island rollout (2026-12-08).
export const COMPOSER_TEXTBOX = /Enter a prompt|Ask Gemini|Describe your image/i;
export const TOOLS_MENU_BUTTON = /^(Upload & tools|Open input menu)/i;
export const UPLOAD_FILES_ITEM = /Upload files/i;
export const MODEL_RESPONSE_SELECTOR = 'model-response, [data-test-id="model-response"], [data-testid="model-response"]';
export const CHAT_TURN_SELECTOR = `${MODEL_RESPONSE_SELECTOR}, user-query, [data-testid="user-query"], [data-test-id="user-query"]`;
export const RESPONSE_ACTIONS_SELECTOR = 'message-actions button, [data-testid="chat-response-action-bar"] button, [data-test-id="chat-response-action-bar"] button';
// Page chrome inside an answer: its buttons, the action bar and icon-font glyphs, whose text is a
// ligature name ("thumb_up", "more_horiz"). An answer's reported text skips all of it.
export const RESPONSE_CHROME_SELECTOR = 'button, [role="button"], message-actions, [data-testid="chat-response-action-bar"], [data-test-id="chat-response-action-bar"], mat-icon, .material-icons, .material-symbols-outlined, .google-symbols, style, script';
export const fail = (code, message, status = 502, context = {}) => new ServerError(message, { status, code, context });

// Only an answer in the chat with no media is safe to resend: a timeout may still render and charge.
export const isGeminiBusyRefusal = (err) => err?.code === 'GEMINI_WEB_REFUSED' && isTransientProviderError(err);

/** Whether a timeout happened while Gemini had started responding but never finished or returned media. */
export const isGeminiStuckTimeout = (err) => err?.code === 'GEMINI_WEB_TIMEOUT' && err?.context?.stuck === true;

/** The job's error once Gemini stayed busy through every retry: what it said and that Retry is the next step. */
export function busyExhaustedMessage(err) {
  const retries = err?.transientRetriesExhausted;
  if (!retries || !isGeminiBusyRefusal(err)) return err?.message || String(err);
  const minutes = Math.round(TRANSIENT_RETRY_DELAYS_MS.slice(0, retries).reduce((sum, ms) => sum + ms, 0) / 60_000);
  return `${err.message} (still busy after ${retries} retries over ${minutes} min; tap Retry to try again)`;
}

/** Whether a retry wait has just begun, so a lane logs each wait once rather than on every tick. */
export const geminiRetryWaitBegan = (wait) => wait.remainingMs === TRANSIENT_RETRY_DELAYS_MS[wait.retry - 1];

/** The tab should stay open after this failure: the user has something to do or see there. */
export const geminiWebKeepsTab = (err) => ['GEMINI_WEB_CONSENT_REQUIRED', 'PUBLISH_LOGIN_REQUIRED', 'GEMINI_WEB_TIMEOUT', 'GEMINI_WEB_DOWNLOAD_FAILED'].includes(err?.code);

/**
 * Return the live tab's URL, or null if the tab is closed or unreadable.
 */
export function getGeminiPageUrl(page) {
  if (!page || page.isClosed?.()) return null;
  try {
    const raw = page.url?.();
    return typeof raw === 'string' && raw ? raw : null;
  } catch {
    return null;
  }
}

/**
 * Return the live Gemini conversation URL (e.g. `https://gemini.google.com/app/<id>`),
 * or null when the tab is closed, unreadable, or still on the bare `/app` composer.
 */
export function getGeminiChatUrl(page) {
  const raw = getGeminiPageUrl(page);
  if (!raw) return null;
  const parsed = URL.parse(raw);
  if (!parsed || parsed.hostname !== 'gemini.google.com') return null;
  if (!/^(\/u\/\d+)?\/app\/[^/]+\/?$/.test(parsed.pathname)) return null;
  return raw;
}

/** Describe whether the Gemini conversation tab is still open, for download failure messages. */
export function describeGeminiChatState(page) {
  const chatUrl = getGeminiChatUrl(page);
  if (chatUrl) return `The chat is still open in the PortOS Browser (${chatUrl}).`;
  const pageUrl = getGeminiPageUrl(page);
  if (pageUrl) return `No conversation URL was captured (tab is at ${pageUrl}).`;
  return 'The Gemini tab is no longer open.';
}

export async function hasSignInLink(page) {
  return Boolean(await page.getByRole('link', { name: /^Sign in$/i }).count().catch(() => 0));
}

async function openComposer(page) {
  await page.goto(GEMINI_APP_URL, { waitUntil: 'domcontentloaded', timeout: STEP_TIMEOUT_MS });
  if (/accounts\.google\./i.test(page.url()) || await hasSignInLink(page)) {
    throw loginRequired(LABEL, GEMINI_APP_URL);
  }
  const editor = page.getByRole('textbox', { name: COMPOSER_TEXTBOX }).first();
  await editor.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS }).catch(async (err) => {
    if (await hasSignInLink(page)) throw loginRequired(LABEL, GEMINI_APP_URL);
    throw err;
  });
  return editor;
}

// The composer and its upload menu can announce the reset before a chat turn
// exists. Use the browser's local clock, including tomorrow's DST offset.
const LIMIT_RESET = /^(?:limit reached\s*·\s*resets|limit resets at)\s+(0?[1-9]|1[0-2]):([0-5]\d)\s*([ap]m)$/i;

export async function checkGeminiComposerLimit(page) {
  const signal = await page.getByText(LIMIT_RESET).filter({ visible: true }).evaluateAll((elements, { pattern, ignore }) => {
    const regex = new RegExp(pattern, 'i');
    for (const el of elements) {
      if (el.closest(ignore)) continue;
      const match = regex.exec(el.textContent.trim());
      if (!match) continue;
      const [, hour, minute, period] = match;
      const now = new Date();
      const reset = new Date(now);
      reset.setHours(Number(hour) % 12 + (period.toUpperCase() === 'PM' ? 12 : 0), Number(minute), 0, 0);
      if (reset < now && now - reset >= 60_000) reset.setDate(reset.getDate() + 1);
      return { clock: `${hour}:${minute} ${period.toUpperCase()}`, seconds: Math.ceil((reset - now) / 1000) };
    }
    return null;
  }, {
    pattern: LIMIT_RESET.source,
    ignore: `${CHAT_TURN_SELECTOR}, [role="textbox"], [contenteditable="true"], nav`,
  });
  if (!signal) return;
  // The queue already defers this backend on a reset duration. Never turn a
  // banner still visible in the reset minute into a day-long cooldown.
  const { seconds } = signal;
  const duration = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((value, index) => value > 0 ? `${value}${'hms'[index]}` : '').join('');
  const wait = seconds > 0 ? ` (quota will reset in ${duration})` : '';
  throw fail('GEMINI_WEB_QUOTA_EXHAUSTED', `Gemini quota exhausted. Limit reached · Resets ${signal.clock}${wait}.`, 429);
}

export async function openGeminiTools(page) {
  await page.getByRole('button', { name: TOOLS_MENU_BUTTON }).first().click({ timeout: STEP_TIMEOUT_MS });
  await checkGeminiComposerLimit(page);
}

async function attachFiles(page, files, sourceClip) {
  await openGeminiTools(page);
  // Settled from the start: a failed click below closes the page, which rejects this waiter.
  const chooser = page.waitForEvent('filechooser', { timeout: STEP_TIMEOUT_MS }).then((value) => ({ chooser: value }), (error) => ({ error }));
  // Matched by role and name, not data-test-id: in the menu Gemini shows once Create video is on,
  // the visible item has no test id and only a hidden copy outside the menu keeps it (2026-11-22).
  // Hidden copies of the item also sit in the DOM, so only a visible one counts.
  await page.getByRole('menuitem', { name: UPLOAD_FILES_ITEM }).filter({ visible: true }).first().click({ timeout: STEP_TIMEOUT_MS });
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
    await checkGeminiComposerLimit(page);
    if (Date.now() > deadline) throw new Error('the attachments did not finish uploading');
    await sleep(500);
  }
  return send;
}

/**
 * Press Retry on the chat's latest answer. Returns that answer's text so the wait can skip it
 * until Gemini replaces it, or null when the answer offers no Retry.
 */
async function pressRetry(page, readLatestResponse) {
  const latest = page.locator(MODEL_RESPONSE_SELECTOR).last();
  if (!(await latest.count())) return null;
  const retry = latest.getByRole('button', { name: RETRY_BUTTON }).filter({ visible: true }).first();
  if (!(await retry.count())) return null;
  const { text } = await readLatestResponse(page);
  await latest.evaluate((node, mark) => node.setAttribute(mark, ''), RETRIED_MARK);
  await retry.click({ timeout: STEP_TIMEOUT_MS });
  return text ?? '';
}

/** Press Gemini's Stop button on a hung response when present. Returns true if clicked. */
export async function pressStopGeneration(page) {
  const stop = page.getByRole('button', { name: STOP_BUTTON }).filter({ visible: true }).first();
  if (!(await stop.count().catch(() => 0))) return false;
  return stop.click({ timeout: STEP_TIMEOUT_MS }).then(() => true, () => false);
}

export const visibleToolChip = (page, tool) => page.getByRole('button', { name: tool.chip }).filter({ visible: true }).first();

/** Whether the tool's visible composer chip is present and not explicitly inactive. */
export async function isToolChipActive(page, tool) {
  const chip = visibleToolChip(page, tool);
  if (!(await chip.count().catch(() => 0))) return false;
  const [pressed, checked] = await Promise.all([
    chip.getAttribute('aria-pressed').catch(() => null),
    chip.getAttribute('aria-checked').catch(() => null),
  ]);
  return pressed !== 'false' && checked !== 'false';
}

const toolNotActive = (tool) => fail(
  'GEMINI_WEB_TOOL_NOT_ACTIVE',
  `${tool.menuItem} is not selected in the Gemini composer; nothing was sent.`,
  502,
);

async function tryEnableTool(page, tool, enableTool) {
  await enableTool(page, tool).catch((err) => {
    if (err instanceof ServerError && err.code !== 'GEMINI_WEB_TOOL_NOT_ACTIVE') throw err;
  });
}

// Sending without the tool would spend the prompt on an ordinary chat answer.
async function ensureToolOn(page, tool, enableTool) {
  if (await isToolChipActive(page, tool)) return;
  await tryEnableTool(page, tool, enableTool);
  if (await isToolChipActive(page, tool)) return;
  await tryEnableTool(page, tool, enableTool);
  if (await isToolChipActive(page, tool)) return;
  throw toolNotActive(tool);
}

async function assertToolOn(page, tool, enableTool) {
  if (await isToolChipActive(page, tool)) return;
  await tryEnableTool(page, tool, enableTool);
  if (await isToolChipActive(page, tool)) return;
  throw toolNotActive(tool);
}

/** Run one Gemini composer submission or in-chat retry, with media-specific adapters. */
export async function runGeminiWebChat({
  tool, enableTool, chooseOptions = null, chooseOptionsAfterPrompt = null, readLatestResponse, waitForResult, download,
  prompt, files = [], sourceClip = false, deadline, signal, onPhase, session = null,
  keepTabOnSuccess = false, stopOnStuck = false, connect = connectPortosBrowser,
}) {
  const reuse = session?.page && !session.page.isClosed?.() ? session : null;
  if (session && !reuse) await closeGeminiWebSession(session);
  const { browser, context } = reuse || await connect();
  let page = reuse?.page || null;
  let keepTab = false;
  let keepSession = false;
  let retriedText = null;
  let promptSent = false;
  try {
    page ||= await context.newPage();
    const tab = page;
    // Typing and the file picker go to whichever tab has focus, so the composing steps
    // queue with the other PortOS Browser drivers. The long wait holds nothing.
    await serializeBrowserOperation(async () => {
      if (signal?.aborted) throw fail('GEMINI_WEB_CANCELED', 'Canceled', 499);
      if (reuse) {
        await checkGeminiComposerLimit(tab);
        retriedText = await step(LABEL, 'press Retry', () => pressRetry(tab, readLatestResponse));
        if (retriedText !== null) {
          promptSent = true;
          onPhase?.('send');
          return;
        }
        console.log(`🔁 ${LABEL}: the busy answer offers no Retry; opening a new chat`);
      }
      onPhase?.('open');
      const editor = await step(LABEL, 'open a new chat', () => openComposer(tab));
      await checkGeminiComposerLimit(tab);
      await step(LABEL, `turn on ${tool.menuItem}`, () => ensureToolOn(tab, tool, enableTool));
      await checkGeminiComposerLimit(tab);
      if (chooseOptions) await chooseOptions(tab);
      if (files.length) {
        onPhase?.('attach');
        await step(LABEL, sourceClip ? 'attach the source clip and references' : 'attach the images', () => attachFiles(tab, files, sourceClip));
      }
      await step(LABEL, 'enter the prompt', async () => {
        await editor.click({ timeout: STEP_TIMEOUT_MS });
        await tab.keyboard.insertText(prompt);
      });
      if (chooseOptionsAfterPrompt) await chooseOptionsAfterPrompt(tab);
      await checkGeminiComposerLimit(tab);
      const send = await step(LABEL, 'wait for the uploads', () => waitForSendReady(tab));
      await step(LABEL, `check ${tool.menuItem} is still on`, () => assertToolOn(tab, tool, enableTool));
      // A restored answer could supply a player before Gemini mounts the new turn.
      if (tool.media && await tab.locator(MODEL_RESPONSE_SELECTOR).count()) {
        throw fail('GEMINI_WEB_CHAT_NOT_EMPTY', 'Gemini restored an earlier answer in the new chat. Nothing was sent.');
      }
      if (signal?.aborted) throw fail('GEMINI_WEB_CANCELED', 'Canceled', 499);
      promptSent = true;
      onPhase?.('send');
      await step(LABEL, 'send the prompt', () => send.click({ timeout: STEP_TIMEOUT_MS }));
    }, { label: LABEL, status: tool.status, focus: () => tab.bringToFront() });

    onPhase?.('wait');
    const url = await waitForResult(page, { deadline, signal, retriedText, promptSent, onWait: () => onPhase?.('wait') });
    if (signal?.aborted) throw fail('GEMINI_WEB_CANCELED', 'Canceled', 499);
    onPhase?.('fetch');
    const result = await download(page, context, url);
    if (keepTabOnSuccess) keepTab = true;
    return { result, chatUrl: page.url() };
  } catch (err) {
    // A menu can mount after the initial probe but before a disabled action times out.
    if (!promptSent && !signal?.aborted && page && !page.isClosed?.() && ['PUBLISH_STEP_FAILED', 'GEMINI_WEB_TOOL_NOT_ACTIVE'].includes(err?.code)) {
      await checkGeminiComposerLimit(page).catch((probe) => {
        if (probe?.code === 'GEMINI_WEB_QUOTA_EXHAUSTED') throw probe;
      });
    }
    if (stopOnStuck && isGeminiStuckTimeout(err) && page && !page.isClosed?.()) {
      const stopped = await pressStopGeneration(page);
      err.context = { ...err.context, stopped };
      keepTab = false;
      keepSession = false;
    } else {
      keepTab = geminiWebKeepsTab(err);
      // A refusal is an answer in the chat with no media: the caller may resend, and Retry is there.
      keepSession = Boolean(session) && err?.code === 'GEMINI_WEB_REFUSED';
    }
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
