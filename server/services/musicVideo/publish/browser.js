/**
 * Music Video publishing (#9282) — the PortOS Browser session every platform
 * adapter drives, plus the editor/file helpers the platforms need.
 *
 * Lessons from driving these UIs by hand are encoded here once:
 *
 * - Connect with `isLocal: true`: Playwright otherwise refuses to hand a file
 *   over 50 MB to a browser it thinks is remote, and every video upload is.
 * - Draft.js / Lexical editors ignore `fill()` and may drop typed newlines;
 *   most adapters use a synthetic paste. X handles line breaks separately.
 * - Each draft gets its OWN new tab, so a fill can never land in another tab
 *   that happens to match the same URL (a YouTube Studio edit page of an
 *   already-published video matched `studio.youtube.com` once and was edited).
 */
import { setTimeout as delay } from 'node:timers/promises';
import { createFileWriteQueue } from '../../../lib/fileWriteQueue.js';
import { ServerError } from '../../../lib/errorHandler.js';
import { isVitestRunner } from '../../../lib/runtimeEnv.js';

export const PUBLISH_STEP_TIMEOUT_MS = 60_000;
export const DEFAULT_POLL_MS = 250;
const PASTE_SETTLE_MS = 500;
const PASTE_POLL_MS = 50;
const isTransientNavError = (err) => /execution context was destroyed|cannot find context/i.test(err?.message || '');

/**
 * Poll `check` on a fixed timer until it returns a truthy value or `timeoutMs`
 * elapses. Time-based polling avoids Playwright's default rAF wait, which
 * stalls in background tabs.
 */
export async function pollUntil(check, { timeoutMs = PUBLISH_STEP_TIMEOUT_MS, pollMs = DEFAULT_POLL_MS, timeoutMessage = 'condition was not met' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remaining = Math.max(1, deadline - Date.now());
    const value = await check(remaining);
    if (value) return value;
    const left = deadline - Date.now();
    if (left <= 0) throw new Error(`Timeout ${timeoutMs}ms exceeded: ${timeoutMessage}`);
    await delay(Math.min(pollMs, left));
  }
}

/**
 * Wait after navigation until either a signed-out condition (`signed-out`) or
 * a ready-state condition (`ready`) matches. A slow page load times out rather
 * than being misclassified as signed out.
 */
export async function waitForPageReady(page, {
  signedOutUrl = null,
  signedOutSelector = null,
  signedOut = null,
  readySelector = null,
  ready = null,
  timeoutMs = PUBLISH_STEP_TIMEOUT_MS,
  pollMs = DEFAULT_POLL_MS,
} = {}) {
  return pollUntil(async () => {
    try {
      if (signedOutUrl && signedOutUrl.test(page.url())) return 'signed-out';
      if (signedOutSelector && (await page.locator(signedOutSelector).count()) > 0) return 'signed-out';
      if (signedOut && (await signedOut(page))) return 'signed-out';
      if (readySelector && (await page.locator(readySelector).count()) > 0) return 'ready';
      if (ready && (await ready(page))) return 'ready';
      return false;
    } catch (err) {
      if (isTransientNavError(err)) return false;
      throw err;
    }
  }, { timeoutMs, pollMs, timeoutMessage: 'page did not become ready' });
}

/** The first non-empty line, which stays visible when the platform folds the post. */
export const opening = (text) => String(text || '').split('\n').map((line) => line.trim()).find(Boolean) || '';

/**
 * Paste into the matched rich editor; if ignored, type every newline boundary,
 * including empty lines, so blank paragraphs survive keyboard fallback.
 */
export async function pasteInto(page, locator, text) {
  await locator.click({ timeout: PUBLISH_STEP_TIMEOUT_MS });
  await locator.evaluate((el, txt) => {
    el.focus();
    const data = new DataTransfer();
    data.setData('text/plain', txt);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
  if (!String(text ?? '').trim()) return;
  const pasted = await pollUntil(async () => Boolean((await locator.innerText()).trim()), {
    timeoutMs: PASTE_SETTLE_MS,
    pollMs: PASTE_POLL_MS,
  }).then(() => true, () => false);
  if (pasted) return;
  for (const [i, line] of String(text).split('\n').entries()) {
    if (i > 0) await page.keyboard.press('Enter');
    if (line) await page.keyboard.insertText(line);
  }
}

const queueBrowserOperation = createFileWriteQueue();
// What holds the PortOS Browser now, so a queued fill can say what it waits on.
let activeOperation = null;
let pendingOperations = 0;

/**
 * Run `fn` after every earlier PortOS Browser operation settles. Typing goes to
 * whichever tab has focus, so every driver of the shared browser — a publish
 * draft or an autonomous Suno song — queues here, not on a private tail.
 */
export function serializeBrowserOperation(fn, operation = null) {
  pendingOperations += 1;
  const start = () => { activeOperation = operation ? { ...operation } : {}; return fn(); };
  return queueBrowserOperation(async () => {
    try { return await start(); }
    catch (err) { await linkSignInTab(err); throw err; }
    finally { pendingOperations -= 1; activeOperation = null; }
  });
}

const SIGN_IN_CODES = new Set(['PUBLISH_LOGIN_REQUIRED', 'SUNO_SIGN_IN_REQUIRED']);

/** Give a sign-in error the live view path of the tab to sign in on. A failed fill closed its own tab. */
async function linkSignInTab(err) {
  if (!SIGN_IN_CODES.has(err?.code) || !err.context?.url) return;
  const { signInTabPath } = await import('../../browser/signInTab.js');
  const livePath = await signInTabPath(err.context.url);
  if (livePath) err.context.livePath = livePath;
}

/** `null` when the PortOS Browser is free, else `{ label, status }` of the operation holding it (either may be null). */
export function browserOperationInProgress() {
  if (!pendingOperations) return null;
  return { label: activeOperation?.label || null, status: activeOperation?.status || null };
}

/** Connect to the running PortOS Browser (launching it when it is stopped, unless `launch: false`). */
export async function connectPortosBrowser({ launch = true } = {}) {
  // The PortOS Browser carries the operator's real sign-ins (Suno, socials): a test
  // that misses a double must fail, never spend credits or post as the operator.
  if (isVitestRunner()) {
    throw new ServerError('Tests must not drive the real PortOS Browser; stub this dependency.', { status: 503, code: 'PORTOS_BROWSER_UNAVAILABLE' });
  }
  const { getHealthStatus, launchBrowser } = await import('../../browserService.js');
  let health = await getHealthStatus();
  if (!health.connected && launch) health = await launchBrowser();
  if (!health.connected) {
    throw new ServerError('PortOS Browser is unavailable. Start it in Dev Tools → Browser, then retry.', { status: 503, code: 'PORTOS_BROWSER_UNAVAILABLE' });
  }
  const host = health.cdpHost === '0.0.0.0' || health.cdpHost === '::' ? '127.0.0.1' : health.cdpHost;
  const { chromium } = await import('playwright-core');
  const browser = await chromium.connectOverCDP(`http://${host}:${health.cdpPort}`, { isLocal: true, noDefaults: true, timeout: 30_000 });
  const context = browser.contexts()[0];
  if (!context) {
    await browser.close().catch(() => {});
    throw new ServerError('PortOS Browser has no usable profile context.', { status: 503, code: 'PORTOS_BROWSER_UNAVAILABLE' });
  }
  return { browser, context };
}

/** Read Chromium's page target ID without consulting the document or its URL. */
export async function pageTargetId(context, page) {
  // A tab may close while the session is being opened or queried.
  let session;
  try {
    session = await context.newCDPSession(page);
    const { targetInfo } = await session.send('Target.getTargetInfo');
    return targetInfo.targetId;
  } catch {
    return null;
  } finally {
    await session?.detach().catch(() => {});
  }
}

/** A platform needs the user to sign in, in the PortOS Browser, before a draft can be filled. */
export const loginRequired = (label, url) => new ServerError(`Sign in to ${label} in the PortOS Browser, then fill the draft again`, {
  status: 409, code: 'PUBLISH_LOGIN_REQUIRED', context: { platform: label, url },
});

const isTimeout = (err) => /timeout/i.test(err?.message || '');
// Playwright words a tab or browser that went away mid-step several ways.
const isTabClosed = (err) => /has been closed|target closed|browser closed|page closed/i.test(err?.message || '');
// A timeout usually means the tab was hidden mid-step (the director switched tabs in the PortOS Browser).
const timeoutHint = (err) => (isTimeout(err) ? '. Leave the PortOS Browser on the tab it opened while it fills, then Fill again' : '');

/** The director closed the tab (or the browser) while a fill was typing into it. */
const tabClosed = (label) => new ServerError('The tab was closed while it was being filled. Fill again and leave it open.', {
  status: 409, code: 'PUBLISH_TAB_CLOSED', context: { platform: label },
});

/**
 * An adapter declining to guess (the song picker's same-titled rows): a handled refusal
 * with the adapter's own reason, not a fault, so it is a 409 and stays off stderr.
 */
export const cannotChoose = (label, reason) => new ServerError(`${label}: ${reason}`, {
  status: 409, code: 'PUBLISH_CANNOT_CHOOSE', context: { platform: label },
});

/**
 * A step the page never reached, said by what went wrong. A closed tab and a timeout are
 * the director's to fix (409, logged as refusals); anything else (a selector the platform's
 * page no longer has) stays a 502 on stderr, the one that needs investigating.
 */
function stepFailed(label, step, err) {
  if (isTabClosed(err)) return tabClosed(label);
  const message = `${label}: ${step} (${err?.message?.split('\n')[0] || 'timed out'})${timeoutHint(err)}`;
  if (isTimeout(err)) return new ServerError(message, { status: 409, code: 'PUBLISH_STEP_TIMEOUT', context: { platform: label, step } });
  return new ServerError(message, { status: 502, code: 'PUBLISH_STEP_FAILED', context: { platform: label, step } });
}

/**
 * Run one named step of a platform fill, turning a Playwright timeout into a
 * `stepFailed` naming it. `status` is what the director reads while it runs
 * (default: the step's name); the operation holding the browser reports it
 * through its `onStep`. Its tab is brought to the front first: a background
 * tab stops painting, so a click waiting for the element to settle stalls
 * until it times out (LinkedIn and Facebook fills failed that way while the
 * director used other tabs).
 */
export async function step(label, name, fn, { status } = {}) {
  if (activeOperation) {
    activeOperation.status = status || name;
    try { activeOperation.onStep?.(activeOperation.status); } catch (err) { console.error(`❌ Publish step report failed: ${err.message}`); }
    await activeOperation.focus?.()?.catch?.(() => {});
  }
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ServerError) throw err;
    throw stepFailed(label, name, err);
  }
}

/** Paste `text` into the first element matching `selector`, as a user's paste would. */
export async function pasteText(page, selector, text) {
  const ok = await page.evaluate(([sel, txt]) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    el.focus();
    const data = new DataTransfer();
    data.setData('text/plain', txt);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    return true;
  }, [selector, text]);
  if (!ok) throw new Error(`no editor matched ${selector}`);
}

/** Replace a contenteditable's text: focus, select all, delete, then paste. */
export async function replaceEditorText(page, selector, text) {
  await page.locator(selector).first().click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Backspace');
  await pasteText(page, selector, text);
}

/** Click the last VISIBLE element whose trimmed text is exactly `text` (dialogs stack their buttons last). */
export async function clickVisibleText(page, text, { selector = 'button,[role=button]' } = {}) {
  const clicked = await page.evaluate(([sel, want]) => {
    const found = [...document.querySelectorAll(sel)].filter((e) => e.offsetParent && (e.innerText || '').trim() === want);
    const target = found[found.length - 1];
    if (!target) return false;
    target.click();
    return true;
  }, [selector, text]);
  if (!clicked) throw new Error(`no visible "${text}" control`);
}

/** Turn on the switch/checkbox that sits beside a label, when it is off. Returns its final state. */
export async function ensureToggleBeside(page, labelText, { requireKnownState = false } = {}) {
  return page.evaluate((input) => {
    const [want, knownOnly] = typeof input === 'string' ? [input, false] : input;
    const label = [...document.querySelectorAll('span,div,label')].find((e) => e.children.length === 0 && e.textContent.trim() === want);
    if (!label) return null;
    let node = label;
    for (let i = 0; i < 8 && node; i += 1) {
      node = node.parentElement;
      const sw = node?.querySelector('[role=switch],input[type=checkbox]');
      if (sw) {
        const aria = sw.getAttribute('aria-checked');
        const checked = typeof sw.checked === 'boolean' ? sw.checked : null;
        const on = aria === 'true' || checked === true;
        if (on) return true;
        if (knownOnly && aria !== 'false' && checked !== false) return null;
        sw.click();
        return knownOnly ? (sw.getAttribute('aria-checked') === 'true' || sw.checked === true) : true;
      }
    }
    return null;
  }, requireKnownState ? [labelText, true] : labelText);
}

/**
 * Whether the tab now shows the post the director made by hand: its URL is the
 * platform's page for a new post (`pattern`) and the page shows the post's
 * title, so browsing elsewhere in the filled tab never counts. Resolves the
 * post's link (`canonical` of the match) or null. Nothing is pressed.
 */
export async function landedOnPost(page, pattern, title, canonical = (match) => match[0]) {
  const match = page.url().match(pattern);
  const want = String(title || '').trim().slice(0, 40);
  if (!match || !want) return null;
  const shown = await page.waitForFunction((t) => (document.body?.innerText || '').includes(t), want, { timeout: 15_000 }).then(() => true, () => false);
  return shown ? canonical(match) : null;
}
