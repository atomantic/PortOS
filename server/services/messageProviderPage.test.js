/**
 * Browser message sync against a stand-in Chrome whose tabs change address after they open (#26639).
 * Only the CDP transport is replaced: tab lookup, the sign-in check and the page scripts are the real ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { rm } from 'node:fs/promises';
import vm from 'node:vm';
import { recordingOperatorIo } from '../test/recordingOperatorIo.js';
import { createTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

const chrome = vi.hoisted(() => ({ tabs: [], opened: 0, load: null, evaluated: [], dataRoot: '' }));

const LOGIN = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize';
const ROWS = [{ innerText: 'Alice Example\nHello there\n10:00' }];

const viewOf = tab => chrome.load(tab, Date.now() - tab.openedAt);
const listed = tab => ({ id: tab.id, type: 'page', title: viewOf(tab).title ?? '', url: viewOf(tab).url, webSocketDebuggerUrl: `ws://chrome.test/${tab.id}` });
const openTab = url => {
  const tab = { id: `tab-${++chrome.opened}`, target: url, openedAt: Date.now() };
  chrome.tabs.push(tab);
  return tab;
};

vi.mock('../lib/fetchWithTimeout.js', () => ({
  fetchWithTimeout: async url => {
    const { pathname, search } = new URL(url);
    if (pathname === '/json/list') return new Response(JSON.stringify(chrome.tabs.map(listed)));
    if (pathname === '/json/new') {
      const tab = openTab(decodeURIComponent(search.slice(1)));
      // Chrome answers with the requested address, before any redirect.
      return new Response(JSON.stringify({ ...listed(tab), url: tab.target }));
    }
    throw new Error(`Unexpected browser request: ${pathname}`);
  }
}));
vi.mock('ws', () => ({
  default: class extends EventEmitter {
    constructor(url) {
      super();
      this.tab = chrome.tabs.find(tab => url.endsWith(`/${tab.id}`));
      queueMicrotask(() => this.emit(this.tab ? 'open' : 'close'));
    }
    send(raw) {
      const { id, params } = JSON.parse(raw);
      const { url, readyState = 'complete', rows = [] } = viewOf(this.tab);
      chrome.evaluated.push(url);
      const document = { readyState, querySelector: () => rows[0] ?? null, querySelectorAll: () => rows };
      const value = vm.runInNewContext(params.expression, { document, location: { href: url } });
      queueMicrotask(() => this.emit('message', JSON.stringify({ id, result: { result: { value } } })));
    }
    close() {}
  }
}));
vi.mock('../lib/fileUtils.js', async importOriginal =>
  makePathsProxy(await importOriginal(), { dataRoot: () => chrome.dataRoot }));
vi.mock('./messageApiSync.js', () => ({ syncOutlookApi: async () => null }));
vi.mock('./humanActivity.js', () => ({ recordEvents: async () => ({ recorded: 0 }), messageActivityCandidates: () => [], shortSummary: () => '' }));
vi.mock('./tribe.js', () => ({ autoLogTouchpoints: async () => ({ created: 0 }) }));

const signedOut = (tab, age) => (age < 800 ? { url: tab.target } : { url: LOGIN });
const cache = () => ({ messages: [] });
const teams = { id: 'example-teams', type: 'teams' };
const outlook = { id: 'example-outlook', type: 'outlook' };
const realImmediate = setImmediate;

/**
 * Run `work` to its end, moving the fake clock only to a timer that is already set.
 * File reads and imports take real time, so they must not use up the simulated wait.
 */
async function finish(work) {
  let settled = false;
  const tracked = Promise.resolve(work).finally(() => { settled = true; });
  tracked.catch(() => {});
  while (!settled) {
    await new Promise(resolve => { realImmediate(resolve); });
    if (!settled && vi.getTimerCount()) await vi.advanceTimersToNextTimerAsync();
  }
  return tracked;
}

let sync;

beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv('PORTOS_SHARED_SIDECARS', '1');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  Object.assign(chrome, { tabs: [], opened: 0, load: signedOut, evaluated: [], dataRoot: createTempDataRoot('portos-provider-page-') });
  sync = await import('./messagePlaywrightSync.js');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(chrome.dataRoot, { recursive: true, force: true });
});

describe('browser message sync, signed out', () => {
  it('saves auth-required on the account and keeps one sign-in tab across repeated syncs', async () => {
    const { createAccount, getAccount } = await import('./messageAccounts.js');
    const { syncAccount } = await import('./messageSync.js');
    const account = await finish(createAccount({ name: 'Example', email: 'user@example.com', type: 'teams' }));

    for (let round = 0; round < 3; round++) {
      expect(await finish(syncAccount(account.id))).toMatchObject({ status: 'auth-required', newMessages: 0 });
      expect((await finish(getAccount(account.id))).lastSyncStatus).toBe('auth-required');
    }
    expect(chrome.tabs).toHaveLength(1);
  });

  it('links the sign-in tab from a sync, and drops the link once a sync succeeds', async () => {
    const { createAccount, getAccount } = await import('./messageAccounts.js');
    const { syncAccount } = await import('./messageSync.js');
    const account = await finish(createAccount({ name: 'Example', email: 'user@example.com', type: 'teams' }));
    const io = recordingOperatorIo();
    const livePath = `/browser/live/tab-1?${new URLSearchParams({ site: 'https://teams.microsoft.com/', control: '1' })}`;

    expect(await finish(syncAccount(account.id, io))).toMatchObject({ status: 'auth-required', livePath });
    expect(io.emit).toHaveBeenCalledWith('messages:sync:auth-required', { accountId: account.id, livePath });
    expect(io.emit).toHaveBeenCalledWith('messages:sync:completed', expect.objectContaining({ status: 'auth-required', livePath }));
    expect((await finish(getAccount(account.id))).lastSyncLivePath).toBe(livePath);

    chrome.load = tab => ({ url: tab.target, rows: ROWS });
    expect(await finish(syncAccount(account.id, io))).toMatchObject({ status: 'success' });
    expect((await finish(getAccount(account.id))).lastSyncLivePath).toBeNull();
  });

  it('opens a tab to sign in on when a send finds none, and types nothing in it', async () => {
    chrome.load = () => ({ url: LOGIN });
    const draft = { id: 'draft-1', sendAttemptId: 'attempt-1', to: ['alice@example.com'], cc: [], subject: '', body: 'Example body' };
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await finish(sync.sendPlaywright({ ...teams, email: 'user@example.com' }, draft))).toMatchObject({
        success: false, code: 'PROVIDER_TAB_UNAVAILABLE',
        livePath: `/browser/live/tab-1?${new URLSearchParams({ site: 'https://teams.microsoft.com/', control: '1' })}`,
      });
    }
    expect(chrome.tabs).toHaveLength(1);
    expect(chrome.evaluated).toEqual([]);
  });

  it('keeps one tab per provider although both show the same sign-in site', async () => {
    for (const account of [outlook, teams, outlook, teams]) {
      expect(await finish(sync.syncPlaywright(account, cache()))).toMatchObject({ status: 'auth-required' });
    }
    expect(chrome.tabs.map(tab => new URL(tab.target).hostname)).toEqual(['outlook.office.com', 'teams.microsoft.com']);
  });

  it('shares the tab between Launch, Test and two syncs that run together', async () => {
    expect(await finish(sync.launchProvider('teams'))).toMatchObject({ success: true, pageId: 'tab-1' });
    expect(await finish(sync.testSelectors('teams'))).toMatchObject({ status: 'auth-required' });
    const both = await finish(Promise.all([sync.syncPlaywright(teams, cache()), sync.syncPlaywright(teams, cache())]));
    expect(both.map(result => result.status)).toEqual(['auth-required', 'auth-required']);
    expect(chrome.tabs).toHaveLength(1);
  });

  it('does not read a tab the person has taken to another site', async () => {
    await finish(sync.syncPlaywright(teams, cache()));
    chrome.load = (tab, age) => (tab.id === 'tab-1' ? { url: 'https://example.com/', rows: ROWS } : signedOut(tab, age));
    expect(await finish(sync.syncPlaywright(teams, cache()))).toMatchObject({ status: 'auth-required', messages: [] });
    expect(chrome.tabs).toHaveLength(2);
  });

  it('opens a new tab after the person closes the sign-in tab', async () => {
    await finish(sync.syncPlaywright(teams, cache()));
    chrome.tabs = [];
    expect(await finish(sync.syncPlaywright(teams, cache()))).toMatchObject({ status: 'auth-required' });
    expect(chrome.tabs.map(tab => tab.id)).toEqual(['tab-2']);
  });
});

describe('browser message sync, signed in', () => {
  const inbox = (tab, age) => ({ url: tab.target, readyState: age < 1500 ? 'loading' : 'complete', rows: age < 4000 ? [] : ROWS });

  it('waits for a tab it opened to show the list before it reads it', async () => {
    chrome.load = inbox;
    const result = await finish(sync.syncPlaywright(teams, cache()));
    expect(result).toMatchObject({ status: 'success', messages: [expect.objectContaining({ from: { name: 'Alice Example', email: '' } })] });
  });

  it('does not take a sign-in site the page only passes through for a signed-out account', async () => {
    chrome.load = (tab, age) => (age >= 500 && age < 1500 ? { url: LOGIN } : inbox(tab, age));
    expect((await finish(sync.syncPlaywright(teams, cache()))).messages).toHaveLength(1);
  });

  it('reads the list in the same tab after the person signs in there', async () => {
    await finish(sync.syncPlaywright(teams, cache()));
    const signedInAt = Date.now();
    chrome.load = tab => inbox(tab, Date.now() - signedInAt);
    expect((await finish(sync.syncPlaywright(teams, cache()))).messages).toHaveLength(1);
    expect(chrome.tabs).toHaveLength(1);
  });

  it('stops waiting for an empty list after 15 seconds, and only waits for it once', async () => {
    chrome.load = tab => ({ url: tab.target });
    const waits = [];
    for (let round = 0; round < 2; round++) {
      const start = Date.now();
      expect(await finish(sync.syncPlaywright(teams, cache()))).toMatchObject({ status: 'success', messages: [] });
      waits.push(Date.now() - start);
    }
    expect(waits[0]).toBeGreaterThanOrEqual(15_000);
    expect(waits[0]).toBeLessThan(20_000);
    expect(waits[1]).toBeLessThan(2_000);
    expect(chrome.tabs).toHaveLength(1);
  });
});

describe('browser message sync, page did not load', () => {
  const ERROR_PAGE = 'chrome-error://chromewebdata/';
  const failedLoad = () => ({ url: ERROR_PAGE });
  const reason = 'The page did not load in the browser. Check the connection and sync again.';

  it('reports extraction-failed for a tab that stays on the error page, then reads the list in the same tab', async () => {
    chrome.load = failedLoad;
    expect(await finish(sync.syncPlaywright(teams, cache()))).toMatchObject({ status: 'extraction-failed', messages: [], error: reason });

    chrome.load = tab => ({ url: tab.target, rows: ROWS });
    expect(await finish(sync.syncPlaywright(teams, cache()))).toMatchObject({ status: 'success', messages: [expect.any(Object)] });
    expect(chrome.tabs).toHaveLength(1);
  });

  it('waits for the list after a failed load, even when it appears 3 seconds late', async () => {
    chrome.load = failedLoad;
    await finish(sync.syncPlaywright(teams, cache()));

    const retryAt = Date.now();
    chrome.load = tab => ({ url: tab.target, rows: Date.now() - retryAt >= 3_000 ? ROWS : [] });
    const result = await finish(sync.syncPlaywright(teams, cache()));
    expect(result).toMatchObject({ status: 'success', messages: [expect.any(Object)] });
    expect(chrome.tabs).toHaveLength(1);
  });

  it('reports page-not-loaded from Test instead of blaming the selectors', async () => {
    chrome.load = failedLoad;
    expect(await finish(sync.testSelectors('outlook'))).toEqual({ provider: 'outlook', results: {}, status: 'page-not-loaded', error: reason });
    expect(chrome.tabs).toHaveLength(1);
  });
});

describe('browser message sync, provider moved to another of its hosts', () => {
  const movedTo = url => (tab, age) => (age < 800 ? { url: tab.target } : { url, rows: ROWS });

  it.each([
    ['teams', 'https://teams.cloud.microsoft/'],
    ['outlook', 'https://outlook.cloud.microsoft/mail/']
  ])('reads %s after the redirect and keeps using that tab', async (provider, url) => {
    chrome.load = movedTo(url);
    for (let round = 0; round < 2; round++) {
      expect((await finish(sync.testSelectors(provider))).status).toMatch(/^(ok|partial)$/);
    }
    expect(chrome.evaluated).toContain(url);
    expect(chrome.tabs).toHaveLength(1);
  });

  it('reads a tab the person already has on a redirected host without opening another', async () => {
    openTab('https://teams.cloud.microsoft/');
    chrome.load = tab => ({ url: tab.target, rows: ROWS });
    expect((await finish(sync.syncPlaywright(teams, cache()))).messages).toHaveLength(1);
    expect(chrome.tabs).toHaveLength(1);
  });

  it('reads the list after a redirect to sign-in and back', async () => {
    chrome.load = (tab, age) => (age >= 500 && age < 1500 ? { url: LOGIN } : movedTo('https://teams.cloud.microsoft/')(tab, age));
    expect((await finish(sync.syncPlaywright(teams, cache()))).messages).toHaveLength(1);
    expect(chrome.evaluated).not.toContain(LOGIN);
  });
});

describe('browser message sync, tab on another site', () => {
  const offSite = 'The browser tab is on another site. Open Outlook or Teams in it and sync again.';
  const elsewhere = (url, extra) => (tab, age) => (age < 800 ? { url: LOGIN } : { url, rows: ROWS, ...extra });

  it.each([
    'https://sso.example.com/company',
    'https://teams.microsoft.com.attacker.test/',
    'https://attacker.test/teams.microsoft.com/',
    'http://teams.microsoft.com/'
  ])('runs no script on %s reached after sign-in, and keeps one tab across syncs', async url => {
    chrome.load = elsewhere(url);
    for (let round = 0; round < 3; round++) {
      expect(await finish(sync.syncPlaywright(teams, cache()))).toMatchObject({ status: 'extraction-failed', messages: [], error: offSite });
    }
    expect(await finish(sync.testSelectors('teams'))).toEqual({ provider: 'teams', results: {}, status: 'page-not-loaded', error: offSite });
    expect(chrome.evaluated).toEqual([]);
    expect(chrome.tabs).toHaveLength(1);
  });

  it('runs no script on another site titled "Sign in"', async () => {
    chrome.load = elsewhere('https://example.com/', { title: 'Sign in' });
    expect(await finish(sync.syncPlaywright(teams, cache()))).toMatchObject({ status: 'auth-required', messages: [] });
    expect(chrome.evaluated).toEqual([]);
  });

  it('reads the list in the same tab once the unrecognized site returns it', async () => {
    chrome.load = elsewhere('https://sso.example.com/company');
    await finish(sync.syncPlaywright(teams, cache()));
    chrome.load = () => ({ url: 'https://teams.cloud.microsoft/', rows: ROWS });
    expect((await finish(sync.syncPlaywright(teams, cache()))).messages).toHaveLength(1);
    expect(chrome.tabs).toHaveLength(1);
  });
});
