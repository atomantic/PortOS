import { describe, it, expect, vi, beforeEach } from 'vitest';

const runner = vi.hoisted(() => ({ isVitest: true }));
const svc = vi.hoisted(() => ({ getHealthStatus: vi.fn(), launchBrowser: vi.fn() }));
const pw = vi.hoisted(() => ({ connectOverCDP: vi.fn() }));

vi.mock('../../../lib/runtimeEnv.js', () => ({ isVitestRunner: () => runner.isVitest }));
vi.mock('../../browserService.js', () => svc);
vi.mock('playwright-core', () => ({ chromium: pw }));
const signInTabPath = vi.hoisted(() => vi.fn());
vi.mock('../../browser/signInTab.js', () => ({ signInTabPath }));

import {
  connectPortosBrowser, serializeBrowserOperation, browserOperationInProgress,
  loginRequired, step, pageTargetId, landedOnPost, cannotChoose,
  pollUntil, waitForPageReady, pasteInto, ensureToggleBeside,
} from './browser.js';
import { ServerError } from '../../../lib/errorHandler.js';

const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

describe('sign-in errors of a browser operation', () => {
  const SITE = 'https://studio.example.com/upload';
  beforeEach(() => signInTabPath.mockReset());

  it('carry the live view of a tab opened after the operation closed its own', async () => {
    const order = [];
    signInTabPath.mockImplementation(async () => { order.push('link'); return '/browser/live/TAB1'; });
    await expect(serializeBrowserOperation(async () => {
      try { throw loginRequired('Example', SITE); } finally { order.push('closed'); }
    })).rejects.toMatchObject({ code: 'PUBLISH_LOGIN_REQUIRED', context: { platform: 'Example', url: SITE, livePath: '/browser/live/TAB1' } });
    expect(order).toEqual(['closed', 'link']);
    expect(signInTabPath).toHaveBeenCalledExactlyOnceWith(SITE);
  });

  it('stand without a link when no tab opens, and other errors open none', async () => {
    signInTabPath.mockResolvedValue(null);
    const error = await serializeBrowserOperation(async () => { throw loginRequired('Example', SITE); }).catch((err) => err);
    expect(error.context).toEqual({ platform: 'Example', url: SITE });
    await expect(serializeBrowserOperation(async () => { throw new Error('Other'); })).rejects.toThrow('Other');
    expect(signInTabPath).toHaveBeenCalledOnce();
  });
});

describe('connectPortosBrowser', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runner.isVitest = true;
  });

  it('refuses under Vitest without touching browserService or playwright', async () => {
    await expect(connectPortosBrowser()).rejects.toMatchObject({ status: 503, code: 'PORTOS_BROWSER_UNAVAILABLE' });
    expect(svc.getHealthStatus).not.toHaveBeenCalled();
    expect(pw.connectOverCDP).not.toHaveBeenCalled();
  });

  it('rewrites wildcard CDP hosts to loopback and connects with isLocal', async () => {
    runner.isVitest = false;
    const context = {};
    pw.connectOverCDP.mockResolvedValue({ contexts: () => [context], close: vi.fn() });
    for (const cdpHost of ['0.0.0.0', '::']) {
      svc.getHealthStatus.mockResolvedValue({ connected: true, cdpHost, cdpPort: 9222 });
      const res = await connectPortosBrowser();
      expect(res.context).toBe(context);
    }
    expect(pw.connectOverCDP).toHaveBeenCalledTimes(2);
    for (const call of pw.connectOverCDP.mock.calls) {
      expect(call[0]).toBe('http://127.0.0.1:9222');
      expect(call[1]).toMatchObject({ isLocal: true });
    }
  });

  it('keeps a concrete host as given', async () => {
    runner.isVitest = false;
    svc.getHealthStatus.mockResolvedValue({ connected: true, cdpHost: 'localhost', cdpPort: 9333 });
    pw.connectOverCDP.mockResolvedValue({ contexts: () => [{}], close: vi.fn() });
    await connectPortosBrowser();
    expect(pw.connectOverCDP.mock.calls[0][0]).toBe('http://localhost:9333');
  });

  it('launches a stopped browser unless launch is false', async () => {
    runner.isVitest = false;
    svc.getHealthStatus.mockResolvedValue({ connected: false });
    svc.launchBrowser.mockResolvedValue({ connected: true, cdpHost: '127.0.0.1', cdpPort: 1 });
    pw.connectOverCDP.mockResolvedValue({ contexts: () => [{}], close: vi.fn() });
    await connectPortosBrowser();
    expect(svc.launchBrowser).toHaveBeenCalledTimes(1);

    svc.launchBrowser.mockClear();
    await expect(connectPortosBrowser({ launch: false })).rejects.toMatchObject({ status: 503, code: 'PORTOS_BROWSER_UNAVAILABLE' });
    expect(svc.launchBrowser).not.toHaveBeenCalled();
  });

  it('closes the browser when it has no context', async () => {
    runner.isVitest = false;
    const close = vi.fn().mockResolvedValue();
    svc.getHealthStatus.mockResolvedValue({ connected: true, cdpHost: '127.0.0.1', cdpPort: 1 });
    pw.connectOverCDP.mockResolvedValue({ contexts: () => [], close });
    await expect(connectPortosBrowser()).rejects.toMatchObject({ status: 503, code: 'PORTOS_BROWSER_UNAVAILABLE' });
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('serializeBrowserOperation', () => {
  it('runs operations FIFO, reports the active one, and recovers after a rejection', async () => {
    expect(browserOperationInProgress()).toBeNull();
    const order = [];
    const gate = deferred();
    const first = serializeBrowserOperation(async () => { order.push('a:start'); await gate.promise; order.push('a:end'); }, { label: 'A', status: 'working' });
    const second = serializeBrowserOperation(async () => { order.push('b'); throw new Error('boom'); }, { label: 'B' });
    const third = serializeBrowserOperation(async () => { order.push('c'); return 'ok'; });
    const secondSettled = second.catch((e) => e);

    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['a:start']);
    expect(browserOperationInProgress()).toEqual({ label: 'A', status: 'working' });

    gate.resolve();
    await first;
    expect((await secondSettled).message).toBe('boom');
    expect(await third).toBe('ok');
    expect(order).toEqual(['a:start', 'a:end', 'b', 'c']);
    expect(browserOperationInProgress()).toBeNull();
  });

  it('reports null label/status for an unlabeled operation', async () => {
    const gate = deferred();
    const run = serializeBrowserOperation(() => gate.promise);
    await Promise.resolve();
    expect(browserOperationInProgress()).toEqual({ label: null, status: null });
    gate.resolve();
    await run;
  });
});

describe('step', () => {
  it('runs bare when no operation holds the browser', async () => {
    expect(await step('X', 'go', async () => 7)).toBe(7);
  });

  it('passes ServerError through unchanged', async () => {
    const err = new ServerError('nope', { status: 409, code: 'PUBLISH_LOGIN_REQUIRED' });
    await expect(serializeBrowserOperation(() => step('X', 'go', async () => { throw err; }))).rejects.toBe(err);
  });

  it('wraps a timeout as a 409 PUBLISH_STEP_TIMEOUT with the tab-focus hint', async () => {
    const res = serializeBrowserOperation(() => step('X', 'click post', async () => { throw new Error('Timeout 30000ms exceeded\nwaiting for locator'); }));
    await expect(res).rejects.toMatchObject({ status: 409, code: 'PUBLISH_STEP_TIMEOUT' });
    await expect(res).rejects.toThrow(/X: click post \(Timeout 30000ms exceeded\)\. Leave the PortOS Browser/);
  });

  it('says a tab closed mid-fill in plain words as a 409', async () => {
    const res = serializeBrowserOperation(() => step('X', 'click post', async () => { throw new Error('page.click: Target page, context or browser has been closed'); }));
    await expect(res).rejects.toMatchObject({ status: 409, code: 'PUBLISH_TAB_CLOSED', message: 'The tab was closed while it was being filled. Fill again and leave it open.' });
  });

  it('keeps a selector the page no longer has as a 502 fault', async () => {
    const res = serializeBrowserOperation(() => step('X', 'click post', async () => { throw new Error('no editor matched #post'); }));
    await expect(res).rejects.toMatchObject({ status: 502, code: 'PUBLISH_STEP_FAILED' });
  });

  it('passes an adapter\'s own cannot-choose refusal through as a 409 with its reason', async () => {
    const res = serializeBrowserOperation(() => step('X', 'pick', async () => { throw cannotChoose('X', '2 rows share that title'); }));
    await expect(res).rejects.toMatchObject({ status: 409, code: 'PUBLISH_CANNOT_CHOOSE', message: 'X: 2 rows share that title' });
  });

  it('wraps a non-timeout failure without the hint', async () => {
    const res = serializeBrowserOperation(() => step('X', 'go', async () => { throw new Error('bad selector'); }));
    await expect(res).rejects.toThrow('X: go (bad selector)');
    await expect(res).rejects.not.toThrow(/Leave the PortOS Browser/);
  });

  it('records status, isolates onStep throws, and awaits focus', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let focused = false;
    const onStep = vi.fn(() => { throw new Error('listener broke'); });
    const focus = () => new Promise((r) => setTimeout(() => { focused = true; r(); }, 5));
    let during;
    const result = await serializeBrowserOperation(async () => {
      const out = await step('X', 'name', async () => { during = { focused, progress: browserOperationInProgress() }; return 'done'; }, { status: 'custom' });
      return out;
    }, { label: 'L', onStep, focus });
    expect(result).toBe('done');
    expect(onStep).toHaveBeenCalledWith('custom');
    expect(errSpy).toHaveBeenCalled();
    expect(during.focused).toBe(true);
    expect(during.progress).toEqual({ label: 'L', status: 'custom' });
    errSpy.mockRestore();
  });

  it('ignores a rejecting focus', async () => {
    const result = await serializeBrowserOperation(() => step('X', 'n', async () => 'ok'), { focus: () => Promise.reject(new Error('gone')) });
    expect(result).toBe('ok');
  });
});

describe('pageTargetId', () => {
  it('returns the target id and detaches', async () => {
    const detach = vi.fn().mockResolvedValue();
    const context = { newCDPSession: vi.fn().mockResolvedValue({ send: vi.fn().mockResolvedValue({ targetInfo: { targetId: 'T1' } }), detach }) };
    expect(await pageTargetId(context, {})).toBe('T1');
    expect(detach).toHaveBeenCalledTimes(1);
  });

  it('returns null and still detaches when send fails', async () => {
    const detach = vi.fn().mockRejectedValue(new Error('already detached'));
    const context = { newCDPSession: vi.fn().mockResolvedValue({ send: vi.fn().mockRejectedValue(new Error('closed')), detach }) };
    expect(await pageTargetId(context, {})).toBeNull();
    expect(detach).toHaveBeenCalledTimes(1);
  });

  it('returns null when the session cannot open', async () => {
    const context = { newCDPSession: vi.fn().mockRejectedValue(new Error('closed')) };
    expect(await pageTargetId(context, {})).toBeNull();
  });
});

describe('landedOnPost', () => {
  const pattern = /https:\/\/example\.com\/post\/(\d+)/;
  const page = (url, shown) => ({ url: () => url, waitForFunction: vi.fn(() => (shown ? Promise.resolve() : Promise.reject(new Error('timeout')))) });

  it('returns the canonical link when URL and title both match', async () => {
    const p = page('https://example.com/post/42?x=1', true);
    expect(await landedOnPost(p, pattern, '  My Song  ', (m) => `canon:${m[1]}`)).toBe('canon:42');
    expect(p.waitForFunction.mock.calls[0][1]).toBe('My Song');
  });

  it('defaults canonical to the full match', async () => {
    expect(await landedOnPost(page('https://example.com/post/42?x=1', true), pattern, 'T')).toBe('https://example.com/post/42');
  });

  it('returns null without waiting when the URL does not match or title is empty', async () => {
    const miss = page('https://example.com/home', true);
    expect(await landedOnPost(miss, pattern, 'T')).toBeNull();
    expect(miss.waitForFunction).not.toHaveBeenCalled();
    const blank = page('https://example.com/post/1', true);
    expect(await landedOnPost(blank, pattern, '   ')).toBeNull();
    expect(blank.waitForFunction).not.toHaveBeenCalled();
  });

  it('returns null when the title never shows', async () => {
    expect(await landedOnPost(page('https://example.com/post/1', false), pattern, 'T')).toBeNull();
  });
});

describe('pollUntil', () => {
  it('resolves as soon as the predicate returns a truthy value', async () => {
    let calls = 0;
    const result = await pollUntil(() => {
      calls += 1;
      return calls >= 3 ? 'done' : false;
    }, { timeoutMs: 500, pollMs: 5 });
    expect(result).toBe('done');
    expect(calls).toBe(3);
  });

  it('throws a timeout error matching step() timeout classification when the deadline expires', async () => {
    const run = serializeBrowserOperation(() => step('X', 'wait for upload', () => pollUntil(() => false, {
      timeoutMs: 25, pollMs: 5, timeoutMessage: 'the upload did not finish',
    })));
    await expect(run).rejects.toMatchObject({ status: 409, code: 'PUBLISH_STEP_TIMEOUT' });
    await expect(run).rejects.toThrow(/the upload did not finish/);
  });

  it('passes the remaining timeout budget to each check invocation', async () => {
    const budgets = [];
    let calls = 0;
    await pollUntil((remaining) => {
      budgets.push(remaining);
      calls += 1;
      return calls >= 3;
    }, { timeoutMs: 200, pollMs: 15 });
    expect(budgets).toHaveLength(3);
    expect(budgets[0]).toBeGreaterThan(0);
    expect(budgets[0]).toBeLessThanOrEqual(200);
    expect(budgets[2]).toBeLessThanOrEqual(budgets[0]);
  });
});

describe('waitForPageReady', () => {
  const makePage = ({ url = 'https://example.com/app', counts = {} } = {}) => ({
    url: () => url,
    locator: (sel) => ({ count: async () => (typeof counts[sel] === 'function' ? counts[sel]() : (counts[sel] ?? 0)) }),
  });

  it('returns signed-out when signedOutUrl, signedOutSelector, or signedOut predicate matches', async () => {
    expect(await waitForPageReady(makePage({ url: 'https://example.com/login' }), {
      signedOutUrl: /\/login/, readySelector: '#editor', timeoutMs: 100, pollMs: 5,
    })).toBe('signed-out');

    expect(await waitForPageReady(makePage({ counts: { 'input[type=password]': 1 } }), {
      signedOutSelector: 'input[type=password]', readySelector: '#editor', timeoutMs: 100, pollMs: 5,
    })).toBe('signed-out');

    expect(await waitForPageReady(makePage(), {
      signedOut: async () => true, readySelector: '#editor', timeoutMs: 100, pollMs: 5,
    })).toBe('signed-out');
  });

  it('waits until readySelector or ready predicate matches and retries past transient navigation errors', async () => {
    let polls = 0;
    const page = makePage({
      counts: {
        '#editor': () => {
          polls += 1;
          if (polls === 1) throw new Error('Execution context was destroyed, most likely because of a navigation');
          return polls >= 3 ? 1 : 0;
        },
      },
    });
    expect(await waitForPageReady(page, {
      signedOutUrl: /\/login/, readySelector: '#editor', timeoutMs: 500, pollMs: 5,
    })).toBe('ready');
    expect(polls).toBe(3);

    let readyCalls = 0;
    expect(await waitForPageReady(makePage(), {
      ready: async () => ++readyCalls >= 2, timeoutMs: 500, pollMs: 5,
    })).toBe('ready');
  });

  it('rethrows non-transient errors such as a closed tab immediately', async () => {
    const page = makePage({
      counts: { '#editor': () => { throw new Error('Target page, context or browser has been closed'); } },
    });
    await expect(waitForPageReady(page, { readySelector: '#editor', timeoutMs: 500, pollMs: 5 }))
      .rejects.toThrow(/has been closed/);
  });

  it('times out instead of reporting signed-out when a slow page never matches either state', async () => {
    await expect(waitForPageReady(makePage(), {
      signedOutUrl: /\/login/, readySelector: '#editor', timeoutMs: 25, pollMs: 5,
    })).rejects.toThrow(/Timeout 25ms exceeded/);
  });
});

describe('pasteInto', () => {
  it('returns immediately once pasted text appears in the editor without keyboard fallback', async () => {
    let text = '';
    const keyboard = { press: vi.fn(), insertText: vi.fn() };
    const locator = {
      click: vi.fn(async () => {}),
      evaluate: vi.fn(async (_fn, value) => { setTimeout(() => { text = value; }, 10); }),
      innerText: vi.fn(async () => text),
    };
    await pasteInto({ keyboard }, locator, 'Hello world');
    expect(keyboard.press).not.toHaveBeenCalled();
    expect(keyboard.insertText).not.toHaveBeenCalled();
  });

  it('falls back to keyboard typing with blank lines preserved when synthetic paste is ignored', async () => {
    const typed = [];
    const keyboard = {
      press: vi.fn(async (key) => { typed.push(['press', key]); }),
      insertText: vi.fn(async (line) => { typed.push(['insert', line]); }),
    };
    const locator = {
      click: vi.fn(async () => {}),
      evaluate: vi.fn(async () => {}),
      innerText: vi.fn(async () => ''),
    };
    await pasteInto({ keyboard }, locator, 'Line 1\n\nLine 2');
    expect(typed).toEqual([
      ['insert', 'Line 1'],
      ['press', 'Enter'],
      ['press', 'Enter'],
      ['insert', 'Line 2'],
    ]);
  });
});

describe('explicit creator label switch', () => {
  it.each([['true', true, 0], ['false', true, 1], [null, null, 0]])('only turns on a known-off switch (%s)', async (initial, result, clicks) => {
    let state = initial;
    const control = { getAttribute: () => state, click: vi.fn(() => { state = 'true'; }) };
    const label = { children: [], textContent: 'Add AI label', parentElement: { querySelector: () => control } };
    vi.stubGlobal('document', { querySelectorAll: () => [label] });
    try {
      const page = { evaluate: async (fn, input) => fn(input) };
      expect(await ensureToggleBeside(page, 'Add AI label', { requireKnownState: true })).toBe(result);
      expect(control.click).toHaveBeenCalledTimes(clicks);
    } finally { vi.unstubAllGlobals(); }
  });
});
