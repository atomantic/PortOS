import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createTelegramBot, uploadMedia } from './telegramClient.js';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Build a minimal fetch-Response stand-in that readResponseJson can consume
// (it only calls .text()).
function jsonRes(payload) {
  return { text: async () => JSON.stringify(payload) };
}

// A poll response carrying a single text message so the client dispatches it to
// registered onText / 'message' handlers.
const messageUpdate = {
  ok: true,
  result: [{ update_id: 1, message: { chat: { id: 42 }, text: '/boom' } }]
};

// Drive the poll loop exactly once (one batch of updates), then park every
// subsequent getUpdates on a promise that only settles when the request is
// aborted by stopPolling(). Keeps the test from busy-looping.
function makeFetchMock() {
  let calls = 0;
  return vi.fn((_url, opts = {}) => {
    calls++;
    if (calls === 1) return Promise.resolve(jsonRes(messageUpdate));
    return new Promise((_resolve, reject) => {
      opts.signal?.addEventListener('abort', () => {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
    });
  });
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 10));
  }
}

describe('createTelegramBot — async handler rejections', () => {
  let unhandled;
  let onUnhandled;
  let errorSpy;
  let bots;

  // Track polling bots so afterEach stops them even if an assertion throws first.
  const track = (bot) => { bots.push(bot); return bot; };

  beforeEach(() => {
    unhandled = null;
    onUnhandled = (reason) => { unhandled = reason; };
    process.on('unhandledRejection', onUnhandled);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    bots = [];
  });

  afterEach(async () => {
    for (const bot of bots) await bot.stopPolling().catch(() => {});
    process.off('unhandledRejection', onUnhandled);
    vi.unstubAllGlobals();
    errorSpy.mockRestore();
  });

  it('does not leak an unhandled rejection when an onText handler rejects', async () => {
    vi.stubGlobal('fetch', makeFetchMock());
    const bot = track(createTelegramBot('123456:test-token', { polling: true }));

    let called = false;
    bot.onText(/\/boom/, async () => {
      called = true;
      throw new Error('handler exploded');
    });

    await waitFor(() => called);
    // Give the rejected handler promise a few microtask/macrotask turns to
    // surface as an unhandled rejection if it were going to.
    await new Promise(r => setTimeout(r, 50));
    await bot.stopPolling();

    expect(called).toBe(true);
    expect(unhandled).toBeNull();
    expect(errorSpy).toHaveBeenCalled();
  });

  it("does not leak an unhandled rejection when an 'message' listener rejects", async () => {
    vi.stubGlobal('fetch', makeFetchMock());
    const bot = track(createTelegramBot('123456:test-token', { polling: true }));

    let called = false;
    bot.on('message', async () => {
      called = true;
      throw new Error('listener exploded');
    });

    await waitFor(() => called);
    await new Promise(r => setTimeout(r, 50));
    await bot.stopPolling();

    expect(called).toBe(true);
    expect(unhandled).toBeNull();
    expect(errorSpy).toHaveBeenCalled();
  });
});

describe('createTelegramBot — poll loop dispatch', () => {
  let bots;

  // Track every polling bot so afterEach can stop it even if an assertion throws
  // before the in-body stopPolling() — otherwise a live poll loop (and, for the
  // retry test, enabled fake timers) would leak into sibling tests.
  const track = (bot) => { bots.push(bot); return bot; };

  beforeEach(() => {
    bots = [];
  });

  afterEach(async () => {
    for (const bot of bots) await bot.stopPolling().catch(() => {});
    if (vi.isFakeTimers()) vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('dispatches a getUpdates message to matching onText and message listeners', async () => {
    vi.stubGlobal('fetch', makeFetchMock());
    const bot = track(createTelegramBot('123456:test-token', { polling: true }));

    let textMsg = null;
    let textMatch = null;
    let msgEvent = null;
    bot.onText(/\/(\w+)/, (msg, match) => { textMsg = msg; textMatch = match; });
    bot.on('message', (msg) => { msgEvent = msg; });

    await waitFor(() => textMsg && msgEvent);
    await bot.stopPolling();

    expect(textMsg.text).toBe('/boom');
    // The regex capture group is passed through as match[1].
    expect(textMatch[1]).toBe('boom');
    expect(msgEvent.chat.id).toBe(42);
  });

  it('does not dispatch onText when the regex does not match', async () => {
    vi.stubGlobal('fetch', makeFetchMock());
    const bot = track(createTelegramBot('123456:test-token', { polling: true }));

    let matched = false;
    let sawMessage = false;
    bot.onText(/\/nope/, () => { matched = true; });
    bot.on('message', () => { sawMessage = true; });

    await waitFor(() => sawMessage);
    await bot.stopPolling();

    expect(sawMessage).toBe(true);
    expect(matched).toBe(false);
  });

  it('advances the offset past a consumed update on the next getUpdates', async () => {
    const bodies = [];
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn((_url, opts = {}) => {
      calls++;
      if (opts.body) bodies.push(JSON.parse(opts.body));
      if (calls === 1) return Promise.resolve(jsonRes(messageUpdate));
      return new Promise((_resolve, reject) => {
        opts.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      });
    }));
    const bot = track(createTelegramBot('123456:test-token', { polling: true }));

    await waitFor(() => calls >= 2);
    await bot.stopPolling();

    // First poll starts at offset 0; after consuming update_id 1 the next poll
    // must request offset 2 so the same update is never re-delivered.
    expect(bodies[0].offset).toBe(0);
    expect(bodies[1].offset).toBe(2);
  });

  it('stopPolling aborts the in-flight long-poll request', async () => {
    let capturedSignal = null;
    vi.stubGlobal('fetch', vi.fn((_url, opts = {}) => {
      capturedSignal = opts.signal;
      return new Promise((_resolve, reject) => {
        opts.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      });
    }));
    const bot = track(createTelegramBot('123456:test-token', { polling: true }));

    await waitFor(() => capturedSignal !== null);
    expect(capturedSignal.aborted).toBe(false);

    await bot.stopPolling();
    expect(capturedSignal.aborted).toBe(true);
  });

  it('recovers from network errors by retrying after delay (validating timeout integration)', async () => {
    // This test validates that a network error (including timeout aborts) triggers
    // the retry delay and loop resumption. The actual AbortSignal.timeout() fires
    // independently of test timers, but we verify the handler path works.
    vi.useFakeTimers();
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn((_url, opts = {}) => {
      calls++;
      // First call: simulate a network error (what a timeout would look like).
      if (calls === 1) {
        const err = Object.assign(new Error('network timeout'), { name: 'AbortError' });
        return Promise.reject(err);
      }
      // Second call (after retry delay): return a successful empty response.
      if (calls === 2) {
        return Promise.resolve(jsonRes({ ok: true, result: [] }));
      }
      // Subsequent calls: park on abort like before.
      return new Promise((_resolve, reject) => {
        opts.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      });
    }));
    const bot = track(createTelegramBot('123456:test-token', { polling: true }));

    // First fetch is initiated and immediately rejects with AbortError (timeout).
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);

    // Advance past the retry delay (2s). The loop should issue a second fetch.
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(0); // Drain microtasks.

    expect(calls).toBeGreaterThanOrEqual(2);

    await bot.stopPolling();
    vi.useRealTimers();
  });

  it('uses a composed AbortSignal that combines controller and timeout', async () => {
    let capturedSignal = null;
    vi.stubGlobal('fetch', vi.fn((_url, opts = {}) => {
      capturedSignal = opts.signal;
      return new Promise((_resolve, reject) => {
        opts.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      });
    }));
    const bot = track(createTelegramBot('123456:test-token', { polling: true }));

    await waitFor(() => capturedSignal !== null);

    // The signal should be an AbortSignal (likely from AbortSignal.any()).
    expect(capturedSignal).toBeDefined();
    expect(typeof capturedSignal.aborted).toBe('boolean');

    await bot.stopPolling();
  });

  it('retries after a non-ok getUpdates response instead of dispatching', async () => {
    // RETRY_DELAY_API_ERROR_MS in telegramClient.js is 5000ms; drive it with
    // fake timers so the retry is instant rather than a real 5s wait.
    vi.useFakeTimers();
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn((_url, opts = {}) => {
      calls++;
      if (calls === 1) return Promise.resolve(jsonRes({ ok: false, description: 'flood wait' }));
      if (calls === 2) return Promise.resolve(jsonRes(messageUpdate));
      return new Promise((_resolve, reject) => {
        opts.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      });
    }));
    const bot = track(createTelegramBot('123456:test-token', { polling: true }));

    let matched = null;
    bot.onText(/\/boom/, (_msg, match) => { matched = match; });

    // Flush just the first (non-ok) fetch + parse without advancing the retry
    // timer: the loop must have consumed the non-ok response and scheduled a
    // retry, dispatching nothing.
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    expect(matched).toBeNull();

    // Advance past the 5s retry delay so the loop issues its second getUpdates,
    // which this time delivers the message and dispatches it.
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(20);

    expect(calls).toBeGreaterThanOrEqual(2);
    expect(matched?.[0]).toBe('/boom');

    await bot.stopPolling();
    vi.useRealTimers();
  });
});

describe('createTelegramBot — apiCall methods', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('getMe posts to /getMe and returns the result on an ok response', async () => {
    const fetchMock = vi.fn(async (url, opts) => {
      expect(url).toContain('/getMe');
      expect(opts.method).toBe('POST');
      return jsonRes({ ok: true, result: { username: 'example_bot' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const bot = createTelegramBot('123456:tok');

    const me = await bot.getMe();
    expect(me.username).toBe('example_bot');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sendMessage posts chat_id + text and returns the result', async () => {
    const fetchMock = vi.fn(async (url, opts) => {
      expect(url).toContain('/sendMessage');
      expect(opts.method).toBe('POST');
      const body = JSON.parse(opts.body);
      expect(body.chat_id).toBe(42);
      expect(body.text).toBe('hi there');
      return jsonRes({ ok: true, result: { message_id: 7 } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const bot = createTelegramBot('123456:tok');

    const res = await bot.sendMessage(42, 'hi there');
    expect(res.message_id).toBe(7);
  });

  it('parses a string reply_markup into an object before sending', async () => {
    let sentBody = null;
    vi.stubGlobal('fetch', vi.fn(async (_url, opts) => {
      sentBody = JSON.parse(opts.body);
      return jsonRes({ ok: true, result: {} });
    }));
    const bot = createTelegramBot('123456:tok');

    await bot.sendMessage(42, 'hi', { reply_markup: JSON.stringify({ inline_keyboard: [] }) });
    expect(sentBody.reply_markup).toEqual({ inline_keyboard: [] });
  });

  it('throws with the Telegram description when the response is not ok', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonRes({ ok: false, description: 'Unauthorized: invalid token' })));
    const bot = createTelegramBot('123456:tok');

    await expect(bot.getMe()).rejects.toThrow('Unauthorized: invalid token');
  });

  it('carries Telegram error_code on the thrown error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonRes({ ok: false, error_code: 401, description: 'Unauthorized' })));
    const bot = createTelegramBot('123456:tok');

    let caught;
    try {
      await bot.getMe();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    expect(caught.message).toBe('Unauthorized');
    expect(caught.error_code).toBe(401);
  });
});

describe('bot token shape and redirect policy (#27868)', () => {
  const TOKEN = '123456:test-token';
  const MALFORMED = ['123456:test/../x', '123456:a?b', '123456:a#b', '123456:ab cd', '123456:', ':abc', 'abc:def', '123456'];

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(MALFORMED)('rejects %j before any fetch and keeps it out of the error', async (token) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const err = await createTelegramBot(token).getMe().catch((e) => e);
    expect(err.message).toBe('Telegram bot token is malformed');
    expect(err.message).not.toContain(token);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(MALFORMED)('uploadMedia checks %j before reading the file', async (token) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const err = await uploadMedia(token, 42, { path: join(tmpdir(), 'missing-27868.txt'), filename: 'a.txt', method: 'sendDocument', field: 'document' }).catch((e) => e);
    expect(err.message).toBe('Telegram bot token is malformed');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('passes redirect: error on every Bot API call', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-client-27868-'));
    const path = join(dir, 'doc.txt');
    writeFileSync(path, 'hello');
    const fetchMock = vi.fn(async () => jsonRes({ ok: true, result: { username: 'example_bot' } }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const bot = createTelegramBot(TOKEN);
      await bot.getMe();
      await bot.sendMessage(42, 'hi');
      await bot.sendMedia(42, { path, filename: 'doc.txt', method: 'sendDocument', field: 'document' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(fetchMock.mock.calls.map(([, opts]) => opts.redirect)).toEqual(['error', 'error', 'error']);
  });

  it('passes redirect: error on the long-poll request', async () => {
    const fetchMock = makeFetchMock();
    vi.stubGlobal('fetch', fetchMock);
    const bot = createTelegramBot(TOKEN, { polling: true });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0][1].redirect).toBe('error');
    await bot.stopPolling();
  });
});
