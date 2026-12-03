/**
 * Drives Gemini's "Create image" tool at gemini.google.com in the signed-in
 * PortOS Browser: open a new chat in its own tab, turn on Create image, attach
 * any init/reference images, paste the prompt, send once, wait for the image,
 * and read its bytes with the tab's own sign-in.
 *
 * Mirrors `services/videoGen/geminiWebDriver.js` so both browser-backed Gemini
 * lanes share the same consent, sign-in, retry, and serialization rules:
 *  - Never clicks through Google's upload-consent dialog; leaves the tab open.
 *  - Leaves the tab open on sign-in required, timeout, or download failure.
 *  - Keeps a busy chat open in `session` so transient resends press Retry there.
 */
import { mkdtemp, readdir, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { ServerError } from '../../lib/errorHandler.js';
import { sleep } from '../../lib/fileCore.js';
import { detectImageFormat } from '../../lib/mimeTypes.js';
import { PORTS } from '../../lib/ports.js';
import { connectPortosBrowser, loginRequired, serializeBrowserOperation, step } from '../musicVideo/publish/browser.js';

const LABEL = 'Gemini';
export const GEMINI_APP_URL = 'https://gemini.google.com/app';
const STEP_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 120_000;
const RENDER_POLL_MS = 3000;
const DOWNLOAD_TIMEOUT_MS = 2 * 60 * 1000;
const HEALTH_TIMEOUT_MS = 3000;
const CONSENT_TITLE = /Creating content from images and files/i;
// Gemini answers in the chat when it will not render. Only short answers count.
const REFUSAL = /\b(limit|can.?t|cannot|couldn.?t|could not|unable|not able|try again|something went wrong|upgrade|reached your|daily limit|policy)\b/i;
const REFUSAL_MAX_CHARS = 600;
const REFUSAL_STABLE_POLLS = 3;
const RETRY_BUTTON = /^(Retry|Try again|Redo|Regenerate)\b/i;
const RETRY_SETTLE_MS = 60_000;
const RETRIED_MARK = 'data-portos-retried';
const IMAGE_TOOL_CHIP = /^Deselect (Images?|Create image|Imagen)/i;
const MIN_GENERATED_IMAGE_EDGE = 256;

const fail = (code, message, status = 502, context = {}) => new ServerError(message, { status, code, context });

/** The tab should stay open after this failure: the user has something to do or see there. */
export const geminiWebImageKeepsTab = (err) => [
  'GEMINI_WEB_CONSENT_REQUIRED',
  'PUBLISH_LOGIN_REQUIRED',
  'GEMINI_WEB_TIMEOUT',
  'GEMINI_WEB_DOWNLOAD_FAILED',
].includes(err?.code);

/** Non-invasive probe of the PortOS Browser supervisor health endpoint. Never opens a tab. */
export async function checkPortosBrowserReady({
  healthUrl = `http://${process.env.CDP_HOST || '127.0.0.1'}:${PORTS.CDP_HEALTH}/health`,
  fetchImpl = fetch,
} = {}) {
  try {
    const res = await fetchImpl(healthUrl, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
    if (!res.ok) return { ok: false, reason: `PortOS Browser health returned HTTP ${res.status}. Start the PortOS Browser and sign into gemini.google.com.` };
    const body = await res.json().catch(() => null);
    if (body?.status && body.status !== 'healthy') {
      return { ok: false, reason: `PortOS Browser is ${body.status}${body.lastError ? `: ${body.lastError}` : ''}.` };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: 'PortOS Browser is not running. Start the PortOS Browser and sign into gemini.google.com.' };
  }
}

async function hasSignInLink(page) {
  return Boolean(await page.getByRole('link', { name: /^Sign in$/i }).count().catch(() => 0));
}

async function openComposer(page) {
  await page.goto(GEMINI_APP_URL, { waitUntil: 'domcontentloaded', timeout: STEP_TIMEOUT_MS });
  if (/accounts\.google\./i.test(page.url()) || await hasSignInLink(page)) {
    throw loginRequired(LABEL, GEMINI_APP_URL);
  }
  const editor = page.getByRole('textbox', { name: /Enter a prompt/i });
  await editor.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS }).catch(async (err) => {
    if (await hasSignInLink(page)) throw loginRequired(LABEL, GEMINI_APP_URL);
    throw err;
  });
  return editor;
}

async function enableImageTool(page) {
  const chip = page.getByRole('button', { name: IMAGE_TOOL_CHIP });
  if (await chip.count()) return;
  await page.getByRole('button', { name: 'Upload & tools' }).click({ timeout: STEP_TIMEOUT_MS });
  const item = page.getByRole('menuitemcheckbox', { name: /^Create image/i })
    .or(page.getByRole('menuitem', { name: /^Create image/i }))
    .first();
  await item.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  if (await item.getAttribute('aria-disabled') === 'true' || await item.isDisabled().catch(() => false)) {
    if (await hasSignInLink(page)) throw loginRequired(LABEL, GEMINI_APP_URL);
    throw fail('GEMINI_WEB_IMAGE_UNAVAILABLE', 'Create image is disabled in Gemini Web for this account. Sign into an eligible Google account in the PortOS Browser.', 409);
  }
  await item.click({ timeout: STEP_TIMEOUT_MS });
  await chip.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
}

// Sending without the tool would spend the prompt on an ordinary text answer.
const assertImageToolOn = (page) => page.getByRole('button', { name: IMAGE_TOOL_CHIP })
  .waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });

async function chooseAspectIfOffered(page, aspectChoice) {
  if (!aspectChoice) return;
  const button = page.getByRole('button', { name: /^Aspect ratio/i }).first();
  if (!(await button.count().catch(() => 0))) return;
  const current = await button.getAttribute('aria-label', { timeout: STEP_TIMEOUT_MS }).catch(() => null);
  if (current?.includes(aspectChoice)) return;
  await button.click({ timeout: STEP_TIMEOUT_MS });
  const option = page.getByRole('menuitemradio', { name: new RegExp(aspectChoice.replace(':', '\\s*:\\s*'), 'i') }).first();
  if (await option.count().catch(() => 0)) {
    await option.click({ timeout: STEP_TIMEOUT_MS });
  } else {
    await page.keyboard.press('Escape').catch(() => {});
  }
}

async function attachFiles(page, files) {
  await page.getByRole('button', { name: 'Upload & tools' }).click({ timeout: STEP_TIMEOUT_MS });
  const chooser = page.waitForEvent('filechooser', { timeout: STEP_TIMEOUT_MS }).then((value) => ({ chooser: value }), (error) => ({ error }));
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
  await picked.chooser.setFiles(files);
}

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

const readLatestResponse = (page) => page.evaluate(({ mark, minEdge }) => {
  const responses = document.querySelectorAll('model-response');
  const latest = responses[responses.length - 1];
  if (!latest) return { responded: false };
  const content = latest.querySelector('model-response-content') || latest;
  const preferred = Array.from(content.querySelectorAll('generated-image img, single-image img, response-element img, img'));
  let bestImg = null;
  let bestArea = 0;
  for (const img of preferred) {
    const src = img.currentSrc || img.src || '';
    if (!src || src.startsWith('data:image/svg')) continue;
    const w = img.naturalWidth || 0;
    const h = img.naturalHeight || 0;
    if (!img.complete || w < minEdge || h < minEdge) continue;
    const area = w * h;
    if (area > bestArea) {
      bestArea = area;
      bestImg = src;
    }
  }
  return {
    responded: true,
    retried: latest.hasAttribute(mark),
    imageUrl: bestImg,
    text: (content.innerText || '').trim(),
    finished: Boolean(latest.querySelector('message-actions button')),
  };
}, { mark: RETRIED_MARK, minEdge: MIN_GENERATED_IMAGE_EDGE });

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

async function waitForImage(page, { deadline, signal, onWait, retriedText = null }) {
  let refusal = null;
  let refusalPolls = 0;
  const settleAt = Date.now() + RETRY_SETTLE_MS;
  let replaced = retriedText === null;
  for (;;) {
    if (signal?.aborted) throw fail('GEMINI_WEB_CANCELED', 'Canceled', 499);
    const state = await readLatestResponse(page);
    // Until Gemini replaces a retried turn, ignore the previous turn's state.
    replaced ||= !state.retried || state.text !== retriedText || !state.finished || Date.now() > settleAt;
    if (!replaced) {
      if (Date.now() > deadline) {
        throw fail('GEMINI_WEB_TIMEOUT', 'Gemini did not deliver an image in time. The chat is still open in the PortOS Browser, so it may yet finish there.', 504);
      }
      onWait?.();
      await sleep(RENDER_POLL_MS);
      continue;
    }
    if (state.imageUrl && state.finished) return state.imageUrl;
    if (state.imageUrl && !state.finished) {
      // Let Gemini finish streaming full-res image swaps when the turn is still finalizing.
      onWait?.();
      await sleep(RENDER_POLL_MS);
      const settled = await readLatestResponse(page);
      if (settled.imageUrl) return settled.imageUrl;
    }
    const refused = state.responded && state.text.length <= REFUSAL_MAX_CHARS && REFUSAL.test(state.text) ? state.text : null;
    refusalPolls = refused && refused === refusal ? refusalPolls + 1 : 1;
    refusal = refused;
    if (refused && (state.finished || refusalPolls >= REFUSAL_STABLE_POLLS)) {
      throw fail('GEMINI_WEB_REFUSED', `Gemini did not render this image: ${refused.replace(/^Gemini said\s*/i, '')}`, 502);
    }
    if (state.finished && state.responded && !state.imageUrl) {
      const snippet = state.text.replace(/\s+/g, ' ').slice(0, 200);
      throw fail('GEMINI_WEB_NO_IMAGE', `Gemini finished without returning an image${snippet ? `: "${snippet}"` : ''}.`, 502);
    }
    if (Date.now() > deadline) {
      throw fail('GEMINI_WEB_TIMEOUT', 'Gemini did not deliver an image in time. The chat is still open in the PortOS Browser, so it may yet finish there.', 504);
    }
    onWait?.();
    await sleep(RENDER_POLL_MS);
  }
}

/**
 * Click Gemini's "Download full size image" button while routing Chrome's CDP
 * download into a private temp directory so we get the full-resolution original
 * (e.g. 2752×1536) without touching ~/Downloads. Returns null on any miss so
 * the caller falls back to reading the decoded <img> bitmap or URL directly.
 */
async function downloadFullSizeViaButton(page, context) {
  const dlBtn = page.locator('model-response').last().getByRole('button', { name: /Download full size image/i }).first();
  if (!(await dlBtn.count().catch(() => 0))) return null;
  if (typeof context?.newCDPSession !== 'function') return null;
  const dlDir = await mkdtemp(join(tmpdir(), 'portos-gemini-dl-'));
  let cdp = null;
  try {
    cdp = await context.newCDPSession(page);
    let guid = null;
    let completed = false;
    let canceled = false;
    cdp.on('Browser.downloadWillBegin', (e) => { guid = e.guid; });
    cdp.on('Browser.downloadProgress', (e) => {
      if (guid && e.guid !== guid) return;
      if (e.state === 'completed') completed = true;
      if (e.state === 'canceled') canceled = true;
    });
    await cdp.send('Browser.setDownloadBehavior', {
      behavior: 'allowAndName',
      downloadPath: dlDir,
      eventsEnabled: true,
    });
    await dlBtn.click({ force: true, timeout: STEP_TIMEOUT_MS });
    const deadline = Date.now() + 30_000;
    while (!completed && !canceled && Date.now() < deadline) {
      await sleep(250);
    }
    if (!completed) return null;
    const files = (await readdir(dlDir)).filter((f) => !f.endsWith('.crdownload') && !f.startsWith('.'));
    if (!files.length) return null;
    const bytes = await readFile(join(dlDir, files[0]));
    return detectImageFormat(bytes) ? bytes : null;
  } catch {
    return null;
  } finally {
    if (cdp) {
      await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' }).catch(() => {});
      await cdp.detach().catch(() => {});
    }
    await rm(dlDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Extract decoded pixels straight from the rendered <img> via an offscreen canvas.
 * Works even after Gemini revokes the same-origin `blob:` URL once decoded.
 */
async function readDecodedImageFromDom(page, minEdge = MIN_GENERATED_IMAGE_EDGE) {
  const dataUrl = await page.evaluate((edge) => {
    const responses = document.querySelectorAll('model-response');
    const latest = responses[responses.length - 1];
    if (!latest) return null;
    const imgs = Array.from(latest.querySelectorAll('generated-image img, single-image img, response-element img, img'));
    let best = null;
    let bestArea = 0;
    for (const img of imgs) {
      const w = img.naturalWidth || 0;
      const h = img.naturalHeight || 0;
      if (!img.complete || w < edge || h < edge) continue;
      if (w * h > bestArea) {
        bestArea = w * h;
        best = img;
      }
    }
    if (!best) return null;
    const canvas = document.createElement('canvas');
    canvas.width = best.naturalWidth;
    canvas.height = best.naturalHeight;
    canvas.getContext('2d').drawImage(best, 0, 0);
    return canvas.toDataURL('image/png');
  }, minEdge).catch(() => null);
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) return null;
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return null;
  const bytes = Buffer.from(dataUrl.slice(comma + 1), 'base64');
  return detectImageFormat(bytes) ? bytes : null;
}

async function downloadImageBytes(page, context, url) {
  const fullSize = await serializeBrowserOperation(
    () => downloadFullSizeViaButton(page, context),
    { label: LABEL, status: 'Downloading full-size Gemini image', focus: () => page.bringToFront() },
  ).catch(() => null);
  if (fullSize) return fullSize;

  if (url.startsWith('data:')) {
    const comma = url.indexOf(',');
    if (comma < 0) throw fail('GEMINI_WEB_DOWNLOAD_FAILED', 'Gemini returned a malformed data URL. The chat is still open in the PortOS Browser.');
    const bytes = Buffer.from(url.slice(comma + 1), 'base64');
    if (!detectImageFormat(bytes)) throw fail('GEMINI_WEB_DOWNLOAD_FAILED', 'Gemini returned non-image bytes. The chat is still open in the PortOS Browser.');
    return bytes;
  }
  if (url.startsWith('blob:')) {
    const domBytes = await readDecodedImageFromDom(page);
    if (domBytes) return domBytes;
    const b64 = await page.evaluate(async (blobUrl) => {
      const res = await fetch(blobUrl);
      const buf = await res.arrayBuffer();
      let binary = '';
      const view = new Uint8Array(buf);
      for (let i = 0; i < view.length; i++) binary += String.fromCharCode(view[i]);
      return btoa(binary);
    }, url).catch((err) => {
      throw fail('GEMINI_WEB_DOWNLOAD_FAILED', `Could not read image blob from Gemini (${err.message.split('\n')[0]}). It is still in the open chat.`);
    });
    const bytes = Buffer.from(b64, 'base64');
    if (!detectImageFormat(bytes)) throw fail('GEMINI_WEB_DOWNLOAD_FAILED', 'Gemini blob did not contain valid image bytes. It is still in the open chat.');
    return bytes;
  }
  const response = await context.request.get(url, { timeout: DOWNLOAD_TIMEOUT_MS }).catch((err) => {
    throw fail('GEMINI_WEB_DOWNLOAD_FAILED', `Could not download the image from Gemini (${err.message.split('\n')[0]}). It is still in the open chat.`);
  });
  const type = response.headers()['content-type'] || '';
  if (!response.ok()) {
    throw fail('GEMINI_WEB_DOWNLOAD_FAILED', `Could not download the image from Gemini (HTTP ${response.status()}, ${type || 'no type'}). It is still in the open chat.`);
  }
  const bytes = await response.body();
  if (!type.startsWith('image/') && !detectImageFormat(bytes)) {
    throw fail('GEMINI_WEB_DOWNLOAD_FAILED', `Could not download the image from Gemini (HTTP ${response.status()}, ${type || 'no type'}). It is still in the open chat.`);
  }
  return bytes;
}

/**
 * @param {object} request
 * @param {string} request.prompt sent as written
 * @param {string[]} [request.files] init image first, then reference images
 * @param {string|null} [request.aspectChoice] aspect ratio label if requested
 * @param {number} request.deadline epoch ms for the whole render
 * @param {AbortSignal} [request.signal]
 * @param {(phase: 'open'|'attach'|'send'|'wait'|'fetch') => void} [request.onPhase]
 * @param {object|null} [request.session] held across busy retries so resends press Retry in the same chat
 * @returns {Promise<{ bytes: Buffer, chatUrl: string }>}
 */
export async function renderOnGeminiWebImage({
  prompt, files = [], aspectChoice = null, deadline, signal, onPhase, session = null, connect = connectPortosBrowser,
}) {
  const reuse = session?.page && !session.page.isClosed?.() ? session : null;
  if (session && !reuse) await closeGeminiWebImageSession(session);
  const { browser, context } = reuse || await connect();
  let page = reuse?.page || null;
  let keepTab = false;
  let keepSession = false;
  let retriedText = null;
  try {
    page ||= await context.newPage();
    const tab = page;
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
      await step(LABEL, 'turn on Create image', () => enableImageTool(tab));
      await step(LABEL, 'choose aspect ratio if offered', () => chooseAspectIfOffered(tab, aspectChoice));
      if (files.length) {
        onPhase?.('attach');
        await step(LABEL, 'attach the input images', () => attachFiles(tab, files));
      }
      await step(LABEL, 'enter the prompt', async () => {
        await editor.click({ timeout: STEP_TIMEOUT_MS });
        await tab.keyboard.insertText(prompt);
      });
      const send = await step(LABEL, 'wait for the uploads', () => waitForSendReady(tab));
      await step(LABEL, 'check Create image is still on', () => assertImageToolOn(tab));
      if (signal?.aborted) throw fail('GEMINI_WEB_CANCELED', 'Canceled', 499);
      onPhase?.('send');
      await step(LABEL, 'send the prompt', () => send.click({ timeout: STEP_TIMEOUT_MS }));
    }, { label: LABEL, status: 'Starting a Gemini image', focus: () => tab.bringToFront() });

    onPhase?.('wait');
    const imageUrl = await waitForImage(page, { deadline, signal, retriedText, onWait: () => onPhase?.('wait') });
    if (signal?.aborted) throw fail('GEMINI_WEB_CANCELED', 'Canceled', 499);
    onPhase?.('fetch');
    const bytes = await downloadImageBytes(page, context, imageUrl);
    return { bytes, chatUrl: page.url() };
  } catch (err) {
    keepTab = geminiWebImageKeepsTab(err);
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
export async function closeGeminiWebImageSession(session) {
  const { browser, page } = session || {};
  if (!browser && !page) return;
  Object.assign(session, { browser: null, context: null, page: null });
  if (page) await page.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
}
