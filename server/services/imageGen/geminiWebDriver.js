/**
 * Image-specific Gemini Web steps: turning Create image on, the aspect menu, reading the answer's
 * picture and its full-size download. The chat and the wait for the answer are the shared driver's
 * (videoGen/geminiWebDriver.js, `GEMINI_WEB_TOOLS.image`).
 */
import { mkdtemp, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { sleep } from '../../lib/fileCore.js';
import { detectImageFormat } from '../../lib/mimeTypes.js';
import { ISOLATED_SIDECARS_REASON } from '../../lib/runtimeEnv.js';
import { getBrowserHealthProbe } from '../browserService.js';
import { loginRequired, serializeBrowserOperation, step } from '../musicVideo/publish/browser.js';
import {
  describeGeminiChatState, fail, GEMINI_APP_URL, hasSignInLink, isToolChipActive, LABEL,
  MODEL_RESPONSE_SELECTOR, RESPONSE_ACTIONS_SELECTOR, RETRIED_MARK, STEP_TIMEOUT_MS,
  TOOLS_MENU_BUTTON, visibleToolChip,
} from '../geminiWebSession.js';
import { GEMINI_WEB_TOOLS, renderOnGeminiWeb } from '../videoGen/geminiWebDriver.js';

export { closeGeminiWebSession as closeGeminiWebImageSession, geminiWebKeepsTab as geminiWebImageKeepsTab } from '../geminiWebSession.js';

const DOWNLOAD_TIMEOUT_MS = 2 * 60 * 1000;
const HEALTH_TIMEOUT_MS = 3000;
const MIN_GENERATED_IMAGE_EDGE = 256;
const CREATE_IMAGE_ITEM = /Create images?/i;
const ASPECT_RATIO_BUTTON = /Aspect ratio/i;
const DOWNLOAD_FULL_SIZE_BUTTON = /Download full size/i;


/** Non-invasive probe of the PortOS Browser supervisor health endpoint. Never opens a tab. */
export async function checkPortosBrowserReady({
  healthUrl,
  fetchImpl = fetch,
} = {}) {
  try {
    const probe = healthUrl ? { url: healthUrl, supervisor: true } : await getBrowserHealthProbe();
    if (!probe) return { ok: false, reason: ISOLATED_SIDECARS_REASON };
    const res = await fetchImpl(probe.url, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
    if (!res.ok) return { ok: false, reason: `PortOS Browser health returned HTTP ${res.status}. Start the PortOS Browser and sign into gemini.google.com.` };
    const body = await res.json().catch(() => null);
    if (!probe.supervisor && typeof body?.webSocketDebuggerUrl !== 'string') return { ok: false, reason: 'PortOS Browser CDP did not report a debugger endpoint.' };
    if (body?.status && body.status !== 'healthy') {
      return { ok: false, reason: `PortOS Browser is ${body.status}${body.lastError ? `: ${body.lastError}` : ''}.` };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: 'PortOS Browser is not running. Start the PortOS Browser and sign into gemini.google.com.' };
  }
}

async function enableImageTool(page, tool) {
  if (await isToolChipActive(page, tool)) return;
  await page.getByRole('button', { name: TOOLS_MENU_BUTTON }).first().click({ timeout: STEP_TIMEOUT_MS });
  const item = page.getByRole('menuitemcheckbox', { name: CREATE_IMAGE_ITEM })
    .or(page.getByRole('menuitem', { name: CREATE_IMAGE_ITEM }))
    .first();
  await item.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  if (await item.getAttribute('aria-disabled') === 'true' || await item.isDisabled().catch(() => false)) {
    if (await hasSignInLink(page)) throw loginRequired(LABEL, GEMINI_APP_URL);
    throw fail('GEMINI_WEB_IMAGE_UNAVAILABLE', 'Create image is disabled in Gemini Web for this account. Sign into an eligible Google account in the PortOS Browser.', 409);
  }
  await item.click({ timeout: STEP_TIMEOUT_MS });
  await visibleToolChip(page, tool).waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
}

async function chooseAspectIfOffered(page, aspectChoice) {
  if (!aspectChoice) return;
  const button = page.getByRole('button', { name: ASPECT_RATIO_BUTTON }).first();
  if (!(await button.count().catch(() => 0))) return;
  const current = await button.getAttribute('aria-label', { timeout: STEP_TIMEOUT_MS }).catch(() => null);
  const currentText = await button.innerText?.().catch(() => '') ?? '';
  if (current?.includes(aspectChoice) || currentText.includes(aspectChoice)) return;
  await button.click({ timeout: STEP_TIMEOUT_MS });
  const option = page.getByRole('menuitemradio', { name: new RegExp(aspectChoice.replace(':', '\\s*:\\s*'), 'i') }).first();
  if (await option.count().catch(() => 0)) {
    await option.click({ timeout: STEP_TIMEOUT_MS });
  } else {
    await page.keyboard.press('Escape').catch(() => {});
  }
}

const readLatestResponse = (page) => page.evaluate(({ mark, minEdge, responseSelector, actionsSelector }) => {
  const responses = document.querySelectorAll(responseSelector);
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
    mediaUrl: bestImg,
    hasDownloadBtn: Boolean(latest.querySelector('button[aria-label*="Download full size" i]')),
    text: (content.innerText || '').trim(),
    finished: Boolean(latest.querySelector(actionsSelector)) || latest.getAttribute('data-turn-status') === 'settled',
  };
}, {
  mark: RETRIED_MARK,
  minEdge: MIN_GENERATED_IMAGE_EDGE,
  responseSelector: MODEL_RESPONSE_SELECTOR,
  actionsSelector: RESPONSE_ACTIONS_SELECTOR,
});

/**
 * Click Gemini's "Download full size" / "Download full size image" button while routing Chrome's
 * CDP download into a private temp directory so we get the full-resolution original
 * (e.g. 2720×1530) without touching ~/Downloads. Returns null on any miss so
 * the caller falls back to reading the decoded <img> bitmap or URL directly.
 */
async function downloadFullSizeViaButton(page, context) {
  const dlBtn = page.locator(MODEL_RESPONSE_SELECTOR).last().getByRole('button', { name: DOWNLOAD_FULL_SIZE_BUTTON }).first();
  if (!(await dlBtn.count().catch(() => 0))) return null;
  if (typeof context?.newCDPSession !== 'function') return null;
  const dlDir = await mkdtemp(join(tmpdir(), 'portos-gemini-dl-'));
  let cdp = null;
  try {
    cdp = await context.newCDPSession(page);
    const { frameTree } = await cdp.send('Page.getFrameTree');
    const frameId = frameTree.frame.id;
    let guid = null;
    let completed = false;
    let canceled = false;
    cdp.on('Browser.downloadWillBegin', (e) => {
      if (!guid && e.frameId === frameId && /^[a-z0-9-]+$/i.test(e.guid)) guid = e.guid;
    });
    cdp.on('Browser.downloadProgress', (e) => {
      if (!guid || e.guid !== guid) return;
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
    const bytes = await readFile(join(dlDir, guid));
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
  const dataUrl = await page.evaluate(({ edge, responseSelector }) => {
    const responses = document.querySelectorAll(responseSelector);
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
  }, { edge: minEdge, responseSelector: MODEL_RESPONSE_SELECTOR }).catch(() => null);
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

  const chatTail = () => describeGeminiChatState(page);

  if (url.startsWith('data:')) {
    const comma = url.indexOf(',');
    if (comma < 0) throw fail('GEMINI_WEB_DOWNLOAD_FAILED', `Gemini returned a malformed data URL. ${chatTail()}`);
    const bytes = Buffer.from(url.slice(comma + 1), 'base64');
    if (!detectImageFormat(bytes)) throw fail('GEMINI_WEB_DOWNLOAD_FAILED', `Gemini returned non-image bytes. ${chatTail()}`);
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
      throw fail('GEMINI_WEB_DOWNLOAD_FAILED', `Could not read image blob from Gemini (${err.message.split('\n')[0]}). ${chatTail()}`);
    });
    const bytes = Buffer.from(b64, 'base64');
    if (!detectImageFormat(bytes)) throw fail('GEMINI_WEB_DOWNLOAD_FAILED', `Gemini blob did not contain valid image bytes. ${chatTail()}`);
    return bytes;
  }
  // Do not let a generated response turn the browser's HTTP client into an arbitrary fetcher.
  // The React island rollout (2026-12-08) also serves rendered images from lh3.google.com/gg-dl/...
  const source = URL.parse(url);
  if (source?.protocol !== 'https:' || source.username || source.password || source.port ||
      !(/(^|\.)(googleusercontent\.com|gstatic\.com)$/i.test(source.hostname) ||
        /^lh\d+\.google\.com$/i.test(source.hostname) ||
        source.hostname === 'gemini.google.com')) {
    throw fail('GEMINI_WEB_DOWNLOAD_FAILED', `Gemini returned an unexpected image source. ${chatTail()}`);
  }
  const response = await context.request.get(url, { timeout: DOWNLOAD_TIMEOUT_MS, maxRedirects: 0 }).catch((err) => {
    throw fail('GEMINI_WEB_DOWNLOAD_FAILED', `Could not download the image from Gemini (${err.message.split('\n')[0]}). ${chatTail()}`);
  });
  const type = response.headers()['content-type'] || '';
  if (!response.ok()) {
    throw fail('GEMINI_WEB_DOWNLOAD_FAILED', `Could not download the image from Gemini (HTTP ${response.status()}, ${type || 'no type'}). ${chatTail()}`);
  }
  const bytes = await response.body();
  if (!detectImageFormat(bytes)) {
    throw fail('GEMINI_WEB_DOWNLOAD_FAILED', `Could not download the image from Gemini (HTTP ${response.status()}, ${type || 'no type'}). ${chatTail()}`);
  }
  return bytes;
}

export async function renderOnGeminiWebImage({ aspectChoice = null, ...request }) {
  const { result: bytes, chatUrl } = await renderOnGeminiWeb({
    ...request,
    tool: GEMINI_WEB_TOOLS.image,
    enableTool: enableImageTool,
    chooseOptions: () => {},
    // On the React island composer, Aspect ratio only mounts after prompt text is entered.
    chooseOptionsAfterPrompt: (page) => step(LABEL, 'choose aspect ratio if offered', () => chooseAspectIfOffered(page, aspectChoice)),
    readLatestResponse,
    download: downloadImageBytes,
  });
  return { bytes, chatUrl };
}
