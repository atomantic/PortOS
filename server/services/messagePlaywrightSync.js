import { emitToOperatorsOn } from './socketIo.js';
import { readOutlookMessageRow, browserSummaryId, browserDetailIdentities, messageIngestionIdentity } from '../lib/messageBrowserIdentity.js';
import { join } from 'node:path';
import { v4 as uuidv4 } from '../lib/uuid.js';
import { ensureDir, PATHS, readJSONFileStrict, unreadableStoreError, atomicWrite, sleep } from '../lib/fileUtils.js';
import { isPlainObject } from '../lib/objects.js';
import { createMutex } from '../lib/asyncMutex.js';
import { messageLogError } from '../lib/messageLogError.js';
import { isCdpTab } from '../lib/cdpOriginMatch.js';
import { isProviderUrl } from '../lib/messageProviderHosts.js';
import { liveTabPath } from '../lib/browser/liveTabPath.js';
import { MESSAGE_COMPOSE_PATTERN_DEFAULTS, MESSAGE_SELECTOR_DEFAULTS } from '../lib/messageSelectorDefaults.js';
import {
  COMPOSE_PROVIDER_LABEL, SUBMIT_EVALUATE_TIMEOUT_MS, SUBMIT_OBSERVE_MS, buildComposePhaseScript, checkAccountIdentity, classifySendOutcome,
  describeComposeFailure, planDelivery, recipientsMatch, resolveComposeConfig
} from '../lib/messageBrowserCompose.js';
import { findOrOpenPage, listCdpPages, isAuthPage, evaluateOnPage } from './browserService.js';

// Compat re-exports — older consumers and test mocks import these from here
export { findOrOpenPage, isAuthPage, evaluateOnPage };
export const getPages = listCdpPages;

const SELECTORS_FILE = join(PATHS.messages, 'selectors.json');

const OUTLOOK_URL = 'https://outlook.office.com/mail/';
const TEAMS_URL = 'https://teams.microsoft.com/';
const providerUrl = type => (type === 'teams' ? TEAMS_URL : OUTLOOK_URL);
/** Where the user can sign in to the provider on this tab. */
const signInPath = (page, type) => liveTabPath(page.id, { site: providerUrl(type), control: true });

const outlookRowSelector = sels => sels.messageRow ?? MESSAGE_SELECTOR_DEFAULTS.outlook.list.messageRow;
const teamsMessageSelector = sels => sels.messageItem || MESSAGE_SELECTOR_DEFAULTS.teams.list.messageItem;
const withSelectorsLock = createMutex();

// Serialized into the provider page for Test, summary extraction and detail lookup.
// Selectors always address the document, including on subsequent virtualized paints.
function outlookRowContext(selector, requireScroll = true) {
  const rows = () => Array.from(document.querySelectorAll(selector));
  let initialRows;
  try {
    if (typeof selector !== 'string' || !selector.trim()) throw new Error('Empty selector');
    initialRows = rows();
  } catch {
    return { error: 'invalid-selector', message: 'Invalid Outlook messageRow selector. Edit it in Comms → Sync and test again.' };
  }
  if (!requireScroll || initialRows.length === 0) return { rows };

  // ARIA regions can wrap a separate scrolling element. Walk from the rows
  // outward instead of assuming the region or list parent can actually scroll.
  let scrollContainer;
  let stationaryContainer;
  for (let parent = initialRows[0].parentElement; parent; parent = parent.parentElement) {
    const overflow = getComputedStyle(parent).overflowY;
    const scrollable = /auto|scroll|overlay|hidden/.test(overflow) || parent === document.scrollingElement;
    if (scrollable && parent.scrollHeight > parent.clientHeight) {
      scrollContainer = parent;
      break;
    }
    // An inbox that fits entirely still has a usable scrolling surface. Prefer
    // any ancestor with actual overflow before accepting that stationary case.
    if (!stationaryContainer && /auto|scroll|overlay/.test(overflow)) stationaryContainer = parent;
  }
  scrollContainer ||= stationaryContainer;
  if (!scrollContainer || typeof scrollContainer.scrollBy !== 'function'
      || typeof scrollContainer.scrollTo !== 'function'
      || initialRows.some(row => !scrollContainer.contains(row))) {
    return { error: 'invalid-container', message: 'Outlook messageRow must match rows in one scrollable list or region. Edit it in Comms → Sync and test again.' };
  }
  return { rows, scrollContainer };
}

export async function getSelectors({ strict = false } = {}) {
  const { ok, value } = await readJSONFileStrict(SELECTORS_FILE, {}, { allowArray: false });
  if (strict && (!ok || !isPlainObject(value))) throw unreadableStoreError(SELECTORS_FILE);
  return isPlainObject(value) ? value : {};
}

export async function updateSelectors(provider, selectors) {
  return withSelectorsLock(async () => {
    const all = await getSelectors({ strict: true });
    all[provider] = selectors;
    await ensureDir(PATHS.messages);
    await atomicWrite(SELECTORS_FILE, all);
    return selectors;
  });
}

const PAGE_WAIT_MS = 15_000;
const PAGE_POLL_MS = 500;
const PAGE_PROBE_TIMEOUT_MS = 3_000;
// A valid session passes through the sign-in site on its way to the mailbox.
// Only a sign-in page that stays means the person is signed out.
const SIGN_IN_HOLD_MS = 2_000;

// The tab PortOS opened for each provider: { id, awayOrigin, listSeen }. A signed-out tab
// leaves the provider's site, and Outlook and Teams share a sign-in site, so only
// the id can find it again. `awayOrigin` is the site it settled on instead:
// the tab is reused while it stays there and no script runs on it. Memory only: a
// restart costs one extra tab.
const openedPages = new Map();
const pageLocks = { outlook: createMutex(), teams: createMutex(), gmail: createMutex() };

const LIST_SELECTORS = { outlook: outlookRowSelector, teams: teamsMessageSelector };

// A tab that never reached the site shows Chrome's error page, or stays blank. Its address is not http(s).
const PAGE_NOT_LOADED_ERROR = 'The page did not load in the browser. Check the connection and sync again.';
const isLoadedPage = page => /^https?:/.test(page?.url || '');
const originOf = url => (URL.canParse(url) ? new URL(url).origin : null);
const OFF_SITE_ERROR = 'The browser tab is on another site. Open Outlook or Teams in it and sync again.';

async function listSelectorFor(type) {
  const { [type]: selectors } = await getSelectors();
  return LIST_SELECTORS[type]?.(selectors || {}) ?? null;
}

/**
 * Read a tab again by id until it has loaded on the provider's site or stays on a sign-in
 * page, for at most PAGE_WAIT_MS. A script runs only while the tab is on that site.
 * With `listSelector`, loaded also means that the list is on the page:
 * Teams finishes loading before its script decides to redirect to sign-in.
 * Returns the fresh entry, or null when the tab was closed.
 */
async function waitForProviderPage(page, type, listSelector) {
  const probe = `(function() {
    let listed = true;
    const selector = ${JSON.stringify(listSelector)};
    // Test reports an invalid saved selector. It must not hold up every sync here.
    if (selector) try { listed = !!document.querySelector(selector); } catch {}
    return { url: location.href, ready: listed && document.readyState === 'complete' };
  })()`;
  const deadline = Date.now() + PAGE_WAIT_MS;
  let current = page;
  let signInSince = null;
  while (true) {
    const tabs = await listCdpPages({ strict: true }).catch(() => null);
    const entry = tabs?.find(tab => tab.id === page.id);
    if (tabs && !entry) return null;
    current = entry ?? current;
    const state = isProviderUrl(type, current.url)
      ? await evaluateOnPage(current, probe, { timeout: PAGE_PROBE_TIMEOUT_MS }).catch(() => null)
      : null;
    if (state?.url) current = { ...current, url: state.url };
    const now = Date.now();
    if (isAuthPage(current)) {
      signInSince ??= now;
      if (now - signInSince >= SIGN_IN_HOLD_MS) return current;
    } else {
      signInSince = null;
      if (state?.ready && isProviderUrl(type, current.url)) return current;
    }
    if (now >= deadline) return current;
    await sleep(PAGE_POLL_MS);
  }
}

/**
 * Find or open the provider's tab and return its entry once it has settled, so
 * `isAuthPage` sees where the tab ended up. Order: a tab on the provider's site,
 * the tab this function opened earlier, a new tab. The returned tab can be on another
 * site, so check `isProviderUrl` before running a script on it. Returns null when the
 * browser could not open one. `waitForList: false` skips the wait for the message list.
 */
export async function openProviderPage(type, url, { waitForList = true } = {}) {
  return pageLocks[type](async () => {
    const tabs = (await listCdpPages({ strict: true })).filter(isCdpTab);
    // `findOrOpenPage` knows only the start URL's origin, so take a redirected tab here.
    const siteTab = tabs.find(tab => isProviderUrl(type, tab.url));
    const opened = openedPages.get(type);
    // Leave the tab alone once the person has taken it to an unrelated site.
    const reusable = !siteTab && opened
      && tabs.find(tab => tab.id === opened.id && (isAuthPage(tab) || tab.url?.startsWith('chrome-error:') || (opened.awayOrigin && originOf(tab.url) === opened.awayOrigin)));
    const page = siteTab || reusable || await findOrOpenPage(url);
    if (!page?.id) return page;

    const isOpened = page.id === opened?.id;
    const listSeen = isOpened ? opened.listSeen : !!siteTab;
    const needsList = waitForList && !listSeen;
    const settled = await waitForProviderPage(page, type, needsList ? await listSelectorFor(type) : null);
    if (settled && (isOpened || !siteTab)) {
      // An empty mailbox never shows the list, so a full wait counts as seen. A tab that did not load did not show it.
      const arrived = isProviderUrl(type, settled.url);
      const awayOrigin = !arrived && isLoadedPage(settled) ? originOf(settled.url) : null;
      openedPages.set(type, { id: page.id, awayOrigin, listSeen: listSeen || (needsList && arrived && !isAuthPage(settled)) });
    }
    return settled;
  });
}

/**
 * Open the provider's web app in the CDP browser for login
 */
export async function launchProvider(accountType) {
  const page = await openProviderPage(accountType, providerUrl(accountType), { waitForList: false }).catch(() => null);
  if (!page) return { success: false, error: 'Failed to open browser tab — is portos-browser running?' };
  console.log(`📧 Launched ${accountType} in CDP browser`);
  return { success: true, url: page.url, pageId: page.id, title: page.title };
}

/**
 * Sync messages via CDP browser automation
 * Connects to the portos-browser CDP instance, finds the provider page,
 * and scrapes messages using DOM evaluation.
 * @param {object} account
 * @param {object} cache
 * @param {object} io - Socket.IO instance
 * @param {object} options - { mode: 'unread' | 'full' }
 */
export async function syncPlaywright(account, cache, io, options = {}) {
  const mode = options.mode || 'unread';
  console.log(`📧 Playwright sync (${mode}) for account ${account.id} (${account.type})`);

  // Find the provider page in CDP browser
  const page = await openProviderPage(account.type, providerUrl(account.type)).catch(() => null);
  if (!page) {
    emitToOperatorsOn(io, 'messages:sync:progress', { accountId: account.id, current: 0, total: 0 });
    console.log(`📧 No CDP browser available — launch browser first`);
    return { messages: [], status: 'no-browser' };
  }

  // Check for auth/login page
  if (isAuthPage(page)) {
    console.log(`📧 Auth required for ${account.type} — login page detected`);
    const livePath = signInPath(page, account.type);
    emitToOperatorsOn(io, 'messages:sync:auth-required', { accountId: account.id, livePath });
    return { messages: [], status: 'auth-required', livePath };
  }

  if (!isLoadedPage(page)) {
    console.log(`📧 ${account.type} page did not load — reading it would show an empty list`);
    return { messages: [], status: 'extraction-failed', error: PAGE_NOT_LOADED_ERROR };
  }

  if (!isProviderUrl(account.type, page.url)) {
    console.log(`📧 ${account.type} tab is on another site — not reading it`);
    return { messages: [], status: 'extraction-failed', error: OFF_SITE_ERROR };
  }

  // Load selectors for this provider
  const allSelectors = await getSelectors();
  const sels = allSelectors[account.type] || {};

  // Use CDP Runtime.evaluate to extract messages from the page DOM
  // Phase 1: Scrape list view to get message summaries
  const extractScript = buildExtractionScript(account.type, sels, mode);
  const extracted = await evaluateOnPage(page, extractScript);

  if (extracted?.error) {
    return { messages: [], status: 'extraction-failed', error: extracted.message };
  }
  if (!extracted || !Array.isArray(extracted)) {
    console.log(`📧 No messages extracted from ${account.type} page`);
    emitToOperatorsOn(io, 'messages:sync:progress', { accountId: account.id, current: 0, total: 0 });
    return { messages: [], status: 'extraction-failed' };
  }

  console.log(`📧 Found ${extracted.length} conversations in list view`);

  // Phase 2: Click into each conversation to get full body + thread messages
  // Only fetch detail for messages we haven't already cached with full body.
  // Pre-index cached full-body messages in one pass (preserving cache order) and
  // precompute extracted summary hashes/counts so matching stays O(M + E).
  const byProviderKey = new Map();
  const byLegacyExtId = new Map();
  // A row that shows no date keeps the time it was first seen, so it is not new activity on every sync.
  const firstSeen = new Map();
  const providerCacheKey = (providerRowId, summaryExtId) => JSON.stringify([providerRowId, summaryExtId]);
  const pushToBucket = (map, key, item) => {
    let bucket = map.get(key);
    if (!bucket) {
      bucket = [];
      map.set(key, bucket);
    }
    bucket.push(item);
  };
  for (const m of cache.messages) {
    firstSeen.set(m.externalId, m.date);
    if (!m.externalId || !m.bodyFull) continue;
    if (m.providerRowId) {
      if (m.browserSummaryExternalId) {
        pushToBucket(byProviderKey, providerCacheKey(m.providerRowId, m.browserSummaryExternalId), m);
      }
    } else {
      pushToBucket(byLegacyExtId, m.externalId, m);
    }
  }
  const extIds = new Array(extracted.length);
  const extIdCounts = new Map();
  for (let i = 0; i < extracted.length; i++) {
    const row = extracted[i];
    const extId = browserSummaryId(row.date || '', row.from || '', row.subject || '');
    extIds[i] = extId;
    extIdCounts.set(extId, (extIdCounts.get(extId) || 0) + 1);
  }
  const messages = [];
  let detailsFetched = 0;

  // Helper: build a message object from extracted data
  const buildMessage = (msg, extId, overrides = {}) => ({
    id: uuidv4(),
    externalId: extId,
    providerRowId: msg.providerRowId || null,
    browserMessageKind: 'row',
    threadId: null,
    from: { name: msg.from || '', email: msg.fromEmail || '' },
    to: [], cc: [],
    subject: msg.subject || '',
    bodyText: msg.preview || '',
    bodyFull: false,
    date: msg.date || firstSeen.get(extId) || new Date().toISOString(),
    // `isUnread: null` = the provider cannot measure read state (Teams): record it as
    // unknown rather than manufacturing a read message.
    isRead: msg.isUnread === null ? null : !(msg.isUnread ?? false),
    isUnread: msg.isUnread === null ? null : (msg.isUnread ?? false),
    isPinned: msg.isPinned ?? false,
    isFlagged: msg.isFlagged ?? false,
    isReplied: msg.isReplied ?? false,
    hasMeetingInvite: msg.hasMeetingInvite ?? false,
    labels: [], source: account.type,
    syncedAt: new Date().toISOString(),
    ...overrides
  });

  for (let i = 0; i < extracted.length; i++) {
    const msg = extracted[i];
    const extId = extIds[i];
    emitToOperatorsOn(io, 'messages:sync:progress', { accountId: account.id, current: i + 1, total: extracted.length });

    // Skip detail fetch if we already have full body cached
    const cached = msg.providerRowId
      ? byProviderKey.get(providerCacheKey(msg.providerRowId, extId))
      : byLegacyExtId.get(extId);
    if (cached?.length && (msg.providerRowId || (cached.length === 1 && extIdCounts.get(extId) === 1))) {
      const batch = cached.map(m => ({ ...m,
        isRead: msg.isUnread === null ? null : !(msg.isUnread ?? false),
        isUnread: msg.isUnread === null ? null : (msg.isUnread ?? false),
        isPinned: msg.isPinned, isFlagged: msg.isFlagged, isReplied: msg.isReplied }));
      messages.push(...batch);
      continue;
    }

    // Click into conversation to get full body + thread
    if (account.type === 'outlook') {
      const detail = await fetchOutlookConversationDetail(page, msg.subject, msg.from, msg.date, msg.providerRowId, outlookRowSelector(sels));
      if (detail?.error) return { messages, inboxComplete: false, status: 'extraction-failed', error: detail.message };
      if (detail && detail.length > 0) {
        detailsFetched++;
        const summary = buildMessage(msg, extId);
        const threadKey = `thread-${messageIngestionIdentity(summary)}`;
        const identities = browserDetailIdentities(summary, detail);
        const batch = detail.map((threadMsg, index) => buildMessage(msg, identities[index].externalId, {
          threadId: threadKey,
          from: { name: threadMsg.from || msg.from || '', email: threadMsg.fromEmail || msg.fromEmail || '' },
          to: threadMsg.to || [],
          cc: threadMsg.cc || [],
          bodyText: threadMsg.body || msg.preview || '',
          bodyFull: true,
          date: threadMsg.date || msg.date || new Date().toISOString(),
          ...identities[index],
          browserSummaryExternalId: extId
        }));
        messages.push(...batch);
      } else {
        const m = buildMessage(msg, extId);
        messages.push(m);
      }
    } else {
      const m = buildMessage(msg, extId);
      messages.push(m);
    }
  }

  console.log(`📧 Fetched detail for ${detailsFetched}/${extracted.length} conversations`);
  // A bounded DOM scrape cannot prove complete inbox membership.
  return { messages, inboxComplete: false, status: 'success' };
}

/**
 * Click into an Outlook conversation row and extract the full body + all thread messages.
 * Uses Outlook's DOM structure:
 *   main[aria-label="Reading Pane"]
 *     > [aria-label="Email message"]   (one per thread message)
 *       > [role="document"]            ("Message body" — the actual email content)
 *       > h3[aria-label^="From:"]      (sender)
 *       > h3 with date text            (date)
 *       > h3[aria-label^="To:"]        (recipients)
 *       > h3[aria-label^="Cc:"]        (cc)
 * Returns an array of { from, fromEmail, to, cc, date, body } for each message in the thread.
 */
async function fetchOutlookConversationDetail(page, subject, sender, date, providerRowId, rowSelector) {
  // Preserve the same provider row identity when loading detail from a virtualized list.
  const safeSubject = JSON.stringify(subject || '');
  const safeSender = JSON.stringify(sender || '');
  const clickResult = await evaluateOnPage(page, `
    (async function() {
      const context = (${outlookRowContext.toString()})(${JSON.stringify(rowSelector)});
      if (context.error) return context;
      if (!context.scrollContainer) return { found: false };
      const targetSubject = ${safeSubject};
      const targetSender = ${safeSender};
      const targetDate = ${JSON.stringify(date || '')};
      const targetId = ${JSON.stringify(providerRowId || null)};
      const readRow = ${readOutlookMessageRow.toString()};
      const { scrollContainer } = context;

      function findMatches() {
        return context.rows().filter(row => {
          const data = readRow(row);
          if (targetId) return data.providerRowId === targetId;
          return targetSubject && targetSender && targetDate
            && data.subject === targetSubject && data.from === targetSender && data.date === targetDate;
        });
      }

      // Refuse ambiguity immediately; scrolling must not turn it into a unique click.
      let matches = findMatches();
      if (matches.length > 1) return { found: false };
      let matched = matches[0];
      if (!matched && scrollContainer) {
        const maxScroll = 30;
        for (let i = 0; i < maxScroll; i++) {
          scrollContainer.scrollBy(0, 600);
          await new Promise(r => setTimeout(r, 300));
          matches = findMatches();
          if (matches.length > 1) return { found: false };
          matched = matches[0];
          if (matched) break;
        }
      }
      if (!matched) return { found: false };
      matched.scrollIntoView({ block: 'center' });
      await new Promise(r => setTimeout(r, 200));
      var urlBefore = location.href;
      matched.click();
      // Wait for navigation or reading pane content to change
      for (var w = 0; w < 20; w++) {
        await new Promise(r => setTimeout(r, 300));
        if (location.href !== urlBefore) break;
        var rp = document.querySelector('main[aria-label="Reading Pane"]');
        if (rp && rp.querySelector('[role="document"]')) break;
      }
      // Extra settle time for DOM to finish rendering
      await new Promise(r => setTimeout(r, 1000));
      return true;
    })()
  `);

  if (clickResult?.error) return clickResult;
  if (clickResult && typeof clickResult === 'object' && !clickResult.found) {
    console.log('📧 Detail click: message not uniquely found');
    return null;
  }
  if (!clickResult) {
    console.log(`📧 Detail click: evaluation failed`);
    return null;
  }

  // Extract all messages from the reading pane or full-page conversation view.
  // Verify the loaded content matches the expected subject to prevent mismatch
  // from stale DOM content during full-page navigation.
  const threadMessages = await evaluateOnPage(page, `
    (function() {
      const readingPane = document.querySelector('main[aria-label="Reading Pane"]');
      const convContainer = document.querySelector('[data-app-section="ConversationContainer"]');
      const root = readingPane || convContainer;
      if (!root) return [];

      const emailContainers = root.querySelectorAll('[aria-label="Email message"]');
      const results = [];

      for (const container of emailContainers) {
        // Body: role="document" is the "Message body"
        const bodyDoc = container.querySelector('[role="document"]');
        const body = bodyDoc?.innerText?.trim() || '';
        if (!body) continue;

        // Sender: [aria-label^="From:"] (h3 in split view, span in full-page)
        let from = '', fromEmail = '';
        const fromEl = container.querySelector('[aria-label^="From:"]');
        if (fromEl) {
          const fromBtn = fromEl.querySelector('button');
          const fromText = fromBtn?.textContent?.trim() || fromEl.textContent?.replace(/^From:\\s*/, '').trim() || '';
          const emailMatch = fromText.match(/[\\w.+-]+@[\\w.-]+/);
          fromEmail = emailMatch?.[0] || '';
          from = fromText.replace(/<[^>]+>/, '').replace(emailMatch?.[0] || '', '').trim() || fromText;
        }

        // Date: look for h3/span/div with a date pattern
        let date = '';
        const candidates = container.querySelectorAll('h3, span, div');
        for (const el of candidates) {
          if (el.querySelector('*:not(br)') && el.children.length > 0) continue;
          const text = el.textContent?.trim() || '';
          if (/\\d{1,2}\\/\\d{1,2}\\/\\d{2,4}/.test(text) && !text.startsWith('From') && !text.startsWith('To') && !text.startsWith('Cc')) {
            date = text;
            break;
          }
        }

        // To: [aria-label^="To:"] (h3 in split view, div in full-page)
        const to = [];
        const toEl = container.querySelector('[aria-label^="To:"]');
        if (toEl) {
          const btns = toEl.querySelectorAll('button');
          if (btns.length > 0) {
            btns.forEach(btn => { const t = btn.textContent?.trim(); if (t) to.push(t); });
          } else {
            const spans = toEl.querySelectorAll('span[aria-label]');
            spans.forEach(s => { const t = s.textContent?.trim(); if (t) to.push(t); });
          }
        }

        // Cc: [aria-label^="Cc:"] (h3 in split view, div in full-page)
        const cc = [];
        const ccEl = container.querySelector('[aria-label^="Cc:"]');
        if (ccEl) {
          const btns = ccEl.querySelectorAll('button');
          if (btns.length > 0) {
            btns.forEach(btn => { const t = btn.textContent?.trim(); if (t) cc.push(t); });
          } else {
            const spans = ccEl.querySelectorAll('span[aria-label]');
            spans.forEach(s => { const t = s.textContent?.trim(); if (t) cc.push(t); });
          }
        }

        const providerMessageId = container.getAttribute('data-message-id') || container.getAttribute('data-itemid') || null;
        results.push({ providerMessageId, from, fromEmail, to, cc, date, body });
      }

      // Fallback: no Email message containers found — try grabbing role="document" directly
      if (results.length === 0) {
        const docs = root.querySelectorAll('[role="document"]');
        for (const doc of docs) {
          const body = doc.innerText?.trim() || '';
          if (body) results.push({ from: '', fromEmail: '', to: [], cc: [], date: '', body });
        }
      }

      // Verify content matches expected subject to prevent stale-DOM mismatches
      const expectedSubject = ${safeSubject}.toLowerCase();
      if (expectedSubject && results.length > 0) {
        const pageText = (root.innerText || '').toLowerCase();
        if (!pageText.includes(expectedSubject)) return [];
      }

      return results;
    })()
  `);

  return threadMessages;
}

function buildExtractionScript(type, sels, mode = 'unread') {
  if (type === 'outlook') {
    const maxMessages = mode === 'full' ? 200 : 100;
    const maxScrolls = mode === 'full' ? 20 : 10;
    // Scrolling extraction: scrapes visible rows, scrolls, repeats
    return `
      (async function() {
        const context = (${outlookRowContext.toString()})(${JSON.stringify(outlookRowSelector(sels))});
        if (context.error) return context;
        if (!context.scrollContainer) return [];
        const seen = new Map();
        let scrollAttempts = 0;
        const maxMsg = ${maxMessages};
        const maxScroll = ${maxScrolls};
        const unreadOnly = ${mode === 'unread'};

        const extractRow = ${readOutlookMessageRow.toString()};

        function scrapeVisible() {
          const rows = context.rows();
          let added = 0;
          for (const row of rows) {
            if (seen.size >= maxMsg) break;
            const data = extractRow(row);
            if (!data.from && !data.subject) continue;
            const key = data.providerRowId || data.from + '|' + data.subject + '|' + data.date;
            if (seen.has(key)) continue;
            if (unreadOnly && !data.isUnread) continue;
            seen.set(key, data);
            added++;
          }
          return added;
        }

        scrapeVisible();
        const { scrollContainer } = context;
        while (scrollAttempts < maxScroll && seen.size < maxMsg) {
          scrollContainer.scrollBy(0, 600);
          await new Promise(r => setTimeout(r, 500));
          const added = scrapeVisible();
          if (added === 0) scrollAttempts++;
          else scrollAttempts = 0;
        }
        // Scroll back to top
        scrollContainer.scrollTo(0, 0);
        return Array.from(seen.values());
      })()
    `;
  }
  if (type === 'teams') {
    const msgSel = teamsMessageSelector(sels);
    return `
      (function() {
        const items = document.querySelectorAll(${JSON.stringify(msgSel)});
        return Array.from(items).slice(0, 50).map(item => {
          const text = item.innerText || '';
          const lines = text.split('\\n').map(l => l.trim()).filter(Boolean);
          return {
            from: lines[0] || '',
            subject: '',
            preview: lines[1] || '',
            date: lines[2] || '',
            // The Teams list view exposes no read-state marker we can trust, so the
            // state is unknown — never "read" (#9968). null survives normalization.
            isUnread: null,
            isPinned: false,
            isFlagged: false,
            isReplied: false,
            hasMeetingInvite: false
          };
        });
      })()
    `;
  }
  return '[]';
}

/**
 * Re-fetch detail for a single message via CDP browser automation.
 * Returns updated thread messages array or null.
 */
export async function refreshMessageDetail(account, message) {
  if (account.type !== 'outlook') return null;

  // Find existing Outlook tab — don't open a new one (it would need to load/auth)
  const pages = await getPages().catch(() => []);
  const page = pages.find(p => isCdpTab(p) && isProviderUrl('outlook', p.url, { pathPrefix: '/mail' }));
  if (!page) {
    console.log(`📧 Refresh: no Outlook tab open — launch Outlook first`);
    return { error: 'no-browser', message: 'No Outlook tab open. Open Outlook in the browser first.' };
  }
  if (!page.webSocketDebuggerUrl) {
    console.log(`📧 Refresh: Outlook tab found but no WebSocket URL`);
    return { error: 'no-ws', message: 'Cannot connect to Outlook tab' };
  }
  if (isAuthPage(page)) {
    console.log(`📧 Refresh: auth page detected — login required`);
    return { error: 'auth-required', message: 'Login required — sign into Outlook first', livePath: signInPath(page, 'outlook') };
  }

  console.log(`📧 Refresh: clicking into ${message.id}`);
  const detail = await fetchOutlookConversationDetail(page, message.subject, message.from?.name, message.date, message.providerRowId, outlookRowSelector((await getSelectors()).outlook || {}));
  if (detail?.error) return detail;
  if (!detail) {
    console.log(`📧 Refresh: click/extraction failed for ${message.id}`);
  } else {
    console.log(`📧 Refresh: extracted ${detail.length} thread messages`);
  }
  return detail;
}

// Other Outlook apps on the same host (calendar, people) have no compose surface.
const SEND_PATH_PREFIX = { outlook: '/mail' };

// One browser tab per provider, so two sends to the same provider must not
// interleave their compose steps. Claimed drafts of different providers still run in parallel.
const sendLocks = { outlook: createMutex(), teams: createMutex() };

// A send never types in a tab it had to open: the sign-in state the user already
// established is exactly what authorizes the send. Without a tab it opens one only to link it.
async function findExistingProviderPage(provider) {
  const pages = await getPages().catch(() => []);
  return pages.find(page => isCdpTab(page) && isProviderUrl(provider, page.url, { pathPrefix: SEND_PATH_PREFIX[provider] })) ?? null;
}

const notSent = (status, code, error, livePath) => ({ success: false, status, code, error, ...(livePath && { livePath }) });

const deliveryUnknown = label => ({
  success: false,
  deliveryUnknown: true,
  status: 502,
  code: 'DELIVERY_UNKNOWN',
  error: `${label} did not confirm delivery and it may already have been sent. Check ${label === 'Teams' ? 'the conversation' : 'Sent Items'}, then record the outcome. PortOS will not resend it.`
});

/**
 * Deliver an approved draft through the provider's web UI. Every phase before the
 * single submit click is side-effect free and fails as a definite "not sent"; after
 * the click, only a positive provider acknowledgement is success and anything else
 * is `deliveryUnknown` — never retried here (see `lib/messageBrowserCompose.js`).
 */
async function deliverViaBrowser(account, draft, { replyTarget, requireIdentity }, markSubmitting) {
  const provider = account.type;
  const label = COMPOSE_PROVIDER_LABEL[provider];
  const planned = planDelivery(provider, draft, replyTarget);
  if (!planned.ok) return notSent(planned.status, planned.code, planned.error);
  const { plan } = planned;

  const page = await findExistingProviderPage(provider);
  if (!page) {
    const opened = await openProviderPage(provider, providerUrl(provider), { waitForList: false }).catch(() => null);
    return notSent(409, 'PROVIDER_TAB_UNAVAILABLE', `No ${label} tab is open in the PortOS browser — open ${label}, sign in, and retry`, opened?.id && signInPath(opened, provider));
  }
  if (!page.webSocketDebuggerUrl) return notSent(502, 'PROVIDER_TAB_UNAVAILABLE', `Cannot connect to the ${label} tab`);
  if (isAuthPage(page)) return notSent(409, 'PROVIDER_LOGIN_REQUIRED', `Login required — sign into ${label} and retry`, signInPath(page, provider));

  const config = resolveComposeConfig(provider, (await getSelectors())[provider]);
  const token = draft.sendAttemptId || uuidv4();
  const run = (phase, extra = {}, options) =>
    evaluateOnPage(page, buildComposePhaseScript(phase, { provider, sels: config.sels, token, ...extra }), options);
  // Only used before the click: removes our own compose surface, best effort.
  const abort = async failure => {
    await run('discard').catch(() => null);
    return { success: false, ...describeComposeFailure(provider, failure) };
  };

  const identity = await run('probe');
  if (!identity) return notSent(502, 'PROVIDER_TAB_UNAVAILABLE', `The ${label} tab did not respond`);
  const who = checkAccountIdentity({ expected: account.email, observed: identity, required: requireIdentity });
  if (!who.ok) {
    return notSent(409, who.code, who.code === 'ACCOUNT_IDENTITY_MISMATCH'
      ? `The ${label} tab is signed in as a different account — sign into this account and retry`
      : `Several ${label} accounts exist and the browser tab does not show which one is signed in, so sending is blocked to keep it from going out of the wrong mailbox`);
  }

  const opened = await run('open', { to: plan.to, reply: plan.reply });
  if (opened?.ok !== true) return abort(opened);
  if (provider === 'teams' && !recipientsMatch(plan, { to: opened.resolved, cc: [] })) return abort({ code: 'RECIPIENT_MISMATCH' });

  const filled = await run('fill', { to: plan.to, cc: plan.cc, subject: plan.subject, body: plan.body, reply: plan.reply });
  if (filled?.ok !== true) return abort(filled);
  if (provider === 'outlook' && !recipientsMatch(plan, filled)) return abort({ code: 'RECIPIENT_MISMATCH' });
  if (filled.bodyOk !== true || filled.subjectOk === false) return abort({ code: 'CONTENT_MISMATCH' });

  markSubmitting(); // from here a throw can no longer prove nothing was sent
  const observed = await run('submit', {
    body: plan.body, ackPattern: config.ackPattern, refusalPattern: config.refusalPattern, timeoutMs: SUBMIT_OBSERVE_MS
  }, { timeout: SUBMIT_EVALUATE_TIMEOUT_MS });
  const verdict = classifySendOutcome(observed);
  if (verdict.outcome === 'confirmed') {
    console.log(`📧 ${label} send confirmed: draft ${draft.id}`);
    return { success: true, confirmed: true };
  }
  if (verdict.outcome === 'not_sent') return abort(verdict);
  if (verdict.outcome === 'refused') {
    return notSent(502, 'PROVIDER_REFUSED', `${label} refused the message. Close its compose window, fix the problem, and approve the draft again`);
  }
  console.warn(`⚠️ message sync: ${label} delivery unconfirmed: draft ${draft.id}`);
  return deliveryUnknown(label);
}

/**
 * Send an approved draft via the provider's web UI (Outlook / Teams).
 * `replyTarget` is the cached message the draft answers, resolved within the
 * draft's own account by the sender; `requireIdentity` is set when more than one
 * enabled account shares this provider's single browser sign-in.
 */
export async function sendPlaywright(account, draft, options) {
  const { replyTarget = null, requireIdentity = false } = options ?? {};
  const label = COMPOSE_PROVIDER_LABEL[account.type];
  if (!label) return notSent(501, 'SEND_NOT_SUPPORTED', "Sending from this account isn't supported yet — copy the draft");
  return sendLocks[account.type](async () => {
    let submitting = false;
    return deliverViaBrowser(account, draft, { replyTarget, requireIdentity }, () => { submitting = true; }).catch(error => {
      // A throw before the click is a definite failure; once Send may have been
      // clicked the same throw cannot prove the message stayed in the mailbox.
      if (submitting) {
        console.warn(`⚠️ message sync: ${label} delivery unconfirmed after error: draft ${draft.id}: ${messageLogError(error)}`);
        return deliveryUnknown(label);
      }
      console.error(`❌ message sync: ${label} send failed before submit: draft ${draft.id}: ${messageLogError(error)}`);
      return notSent(502, 'SEND_FAILED', `${label} send failed before anything was submitted — nothing was sent`);
    });
  });
}

/**
 * Test selectors against the live provider page.
 * Reuses the same page as a real sync (`openProviderPage`, so a not-yet-open tab
 * is opened rather than failing outright — a tab already open for this
 * provider is reused, never re-navigated) and the same auth check
 * (`isAuthPage`), so a stale login redirect is reported as `auth-required`
 * instead of silently evaluating to zero matches and reading as a broken
 * selector.
 */
export async function testSelectors(provider) {
  const page = await openProviderPage(provider, providerUrl(provider)).catch(() => null);
  if (!page) {
    return { provider, results: {}, status: 'no-browser', error: 'Failed to open a browser tab — is portos-browser running?' };
  }

  if (isAuthPage(page)) {
    return { provider, results: {}, status: 'auth-required', error: 'Login required — sign into the provider first', livePath: signInPath(page, provider) };
  }

  if (!isLoadedPage(page)) {
    return { provider, results: {}, status: 'page-not-loaded', error: PAGE_NOT_LOADED_ERROR };
  }

  if (!isProviderUrl(provider, page.url)) {
    console.log(`📧 ${provider} tab is on another site — not testing selectors on it`);
    return { provider, results: {}, status: 'page-not-loaded', error: OFF_SITE_ERROR };
  }

  const allSelectors = await getSelectors({ strict: true });
  const stored = allSelectors[provider] || {};
  const { compose } = MESSAGE_SELECTOR_DEFAULTS[provider];
  const sels = {
    ...stored,
    ...(provider === 'outlook' ? { messageRow: outlookRowSelector(stored) } : { messageItem: teamsMessageSelector(stored) })
  };
  const results = {};

  for (const [name, selector] of Object.entries(sels)) {
    // Compose controls need a compose view. Test checks the current list page.
    if (Object.hasOwn(compose, name) || Object.hasOwn(MESSAGE_COMPOSE_PATTERN_DEFAULTS, name)) continue;
    const script = provider === 'outlook' && name === 'messageRow'
      ? `(function() {
          const context = (${outlookRowContext.toString()})(${JSON.stringify(selector)}, false);
          return context.error ? context : context.rows().length;
        })()`
      : `document.querySelectorAll(${JSON.stringify(selector)}).length`;
    const count = await evaluateOnPage(page, script);
    results[name] = { selector, matches: typeof count === 'number' ? count : 0,
      ...(count?.error ? { error: count.message } : {}) };
  }

  const entries = Object.values(results);
  const status = entries.every(r => r.matches > 0) ? 'ok' : 'partial';
  console.log(`📧 Selector test for ${provider}: ${status}`);
  return { provider, results, status };
}
