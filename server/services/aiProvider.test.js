import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { stripCodeFences, parseLLMJSON, callProviderAISimple } from './aiProvider.js';
import { CREATIVE_LATITUDE_HEADING } from '../lib/creative/creativeLatitude.js';

// `statusOp` is hoisted with the mock factories so the ai:status spy is in scope
// when vitest lifts vi.mock above the imports.
const { statusOp } = vi.hoisted(() => ({
  statusOp: { update: vi.fn(), complete: vi.fn(), error: vi.fn() },
}));

vi.mock('./provider/providers.js', () => ({ getAllProviders: vi.fn(), getProviderById: vi.fn() }));
const { recordRunUsage } = vi.hoisted(() => ({ recordRunUsage: vi.fn(async () => {}) }));
vi.mock('./usage/usage.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, recordRunUsage };
});
vi.mock('../services/aiStatusEvents.js', () => ({ startAIOp: vi.fn(() => statusOp) }));
vi.mock('../services/ollamaManager.js', () => ({
  ensureProviderReady: vi.fn(),
  isOllamaProvider: vi.fn(() => false),
}));

describe('aiProvider pure helpers', () => {
  describe('stripCodeFences', () => {
    it('strips a leading ```json fence and trailing fence', () => {
      const raw = '```json\n{"a":1}\n```';
      expect(stripCodeFences(raw)).toBe('{"a":1}');
    });

    it('strips a bare ``` fence (no language tag)', () => {
      const raw = '```\n{"a":1}\n```';
      expect(stripCodeFences(raw)).toBe('{"a":1}');
    });

    it('leaves un-fenced text untouched (modulo trim)', () => {
      expect(stripCodeFences('  {"a":1}  ')).toBe('{"a":1}');
      expect(stripCodeFences('{"a":1}')).toBe('{"a":1}');
    });

    it('strips a leading fence even without a trailing fence', () => {
      expect(stripCodeFences('```json\n{"a":1}')).toBe('{"a":1}');
    });

    it('strips a trailing fence even without a leading fence', () => {
      expect(stripCodeFences('{"a":1}\n```')).toBe('{"a":1}');
    });

    it('does not strip mid-string backticks', () => {
      const raw = '{"src":"```foo```"}';
      expect(stripCodeFences(raw)).toBe('{"src":"```foo```"}');
    });

    it('strips fences with surrounding whitespace (real LLM output shape)', () => {
      // LLMs commonly emit a trailing newline after the closing fence — the
      // strip helper must tolerate it so the closing ``` still goes away.
      expect(stripCodeFences('```json\n{"a":1}\n```\n')).toBe('{"a":1}');
      expect(stripCodeFences('```json\n{"a":1}\n```  ')).toBe('{"a":1}');
      expect(stripCodeFences('  ```json\n{"a":1}\n```  ')).toBe('{"a":1}');
      expect(stripCodeFences('\n\n```\n{"a":1}\n```\n\n')).toBe('{"a":1}');
    });
  });

  describe('parseLLMJSON', () => {
    it('parses fenced JSON', () => {
      expect(parseLLMJSON('```json\n{"a":1,"b":[2,3]}\n```')).toEqual({ a: 1, b: [2, 3] });
    });

    it('parses bare JSON', () => {
      expect(parseLLMJSON('{"a":1}')).toEqual({ a: 1 });
    });

    it('throws a descriptive error on malformed JSON', () => {
      expect(() => parseLLMJSON('not json at all')).toThrow(/Invalid JSON from AI/);
    });

    it('error message includes the underlying parser detail', () => {
      let err;
      try { parseLLMJSON('{"a":1,'); } catch (e) { err = e; }
      expect(err).toBeDefined();
      expect(err.message).toMatch(/Invalid JSON from AI:/);
    });

    it('handles arrays and primitives at the top level', () => {
      expect(parseLLMJSON('[1,2,3]')).toEqual([1, 2, 3]);
      expect(parseLLMJSON('```\nnull\n```')).toBeNull();
      expect(parseLLMJSON('"hello"')).toBe('hello');
    });
  });
});

describe('callProviderAISimple completion classification', () => {
  // Keyless so the endpoint guard (which only gates API-key calls) stays out of the way.
  const provider = { id: 'provider-1', name: 'Example Provider', type: 'api', endpoint: 'https://api.example.com/v1' };

  const respondWith = (body) => vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(body),
  })));

  const call = () => callProviderAISimple(provider, 'model-1', 'a prompt', { op: 'test-op', opLabel: 'Testing' });

  beforeEach(() => {
    statusOp.update.mockClear();
    statusOp.complete.mockClear();
    statusOp.error.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const sentPrompt = () => JSON.parse(globalThis.fetch.mock.calls[0][1].body).messages[0].content;

  it('stamps the IP-latitude clause when the call site has a creative source', async () => {
    // No toolkit in this suite, so the request goes out untracked and the
    // runner's own stamp never runs: the helper has to stamp from `source`.
    respondWith({ choices: [{ message: { content: 'prose' } }] });

    await callProviderAISimple(provider, 'model-1', 'Write the scene.', { source: 'taste-summary' });

    expect(sentPrompt().startsWith(CREATIVE_LATITUDE_HEADING)).toBe(true);
    expect(sentPrompt().endsWith('Write the scene.')).toBe(true);
    expect(sentPrompt().split(CREATIVE_LATITUDE_HEADING)).toHaveLength(2);
  });

  it('ignores the retired creative flag: classification is by source only', async () => {
    respondWith({ choices: [{ message: { content: 'ok' } }] });

    await callProviderAISimple(provider, 'model-1', 'Summarize CPU load.', { creative: true });

    expect(sentPrompt()).toBe('Summarize CPU load.');
  });

  it('leaves a non-creative prompt untouched', async () => {
    respondWith({ choices: [{ message: { content: 'ok' } }] });

    await callProviderAISimple(provider, 'model-1', 'Summarize CPU load.', {});

    expect(sentPrompt()).toBe('Summarize CPU load.');
  });

  it('classifies a whitespace-only completion as a provider error, not a successful call', async () => {
    respondWith({ choices: [{ message: { content: '   \n  ' } }] });

    const result = await call();

    expect(result.error).toMatch(/empty completion/i);
    expect(result.text).toBeUndefined();
    // `ai:status` phase error is the single voice for provider failures, so a call
    // that produced nothing usable must reach it rather than reporting "done" (#2733).
    expect(statusOp.error).toHaveBeenCalledTimes(1);
    expect(statusOp.complete).not.toHaveBeenCalled();
  });

  // #16614: the untracked leg applies the same refusal as the tracked run.
  it('refuses an over-window prompt to an Ollama provider with numCtx, sending nothing', async () => {
    respondWith({ message: { content: 'never' }, done: true });
    const ollama = { id: 'ollama-remote', name: 'Remote Ollama', type: 'api', endpoint: 'http://ollama.example.com:11434/v1', numCtx: 1000 };

    const result = await callProviderAISimple(ollama, 'model-1', 'word '.repeat(2000), {});

    expect(result.error).toMatch(/^Remote Ollama \(model-1\): known 1000-token context is below the \d+-token request budget$/);
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(statusOp.error).toHaveBeenCalledTimes(1);
  });

  it('reports a usable completion as success', async () => {
    respondWith({ choices: [{ message: { content: 'a real answer' } }] });

    const result = await call();

    expect(result).toMatchObject({ text: 'a real answer' });
    expect(result.error).toBeUndefined();
    expect(statusOp.complete).toHaveBeenCalledTimes(1);
    expect(statusOp.error).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Codex ChatGPT subscription as a text transport (#5590)
// ---------------------------------------------------------------------------

const { getAllProviders, getProviderById } = await import('./provider/providers.js');
const { startAIOp } = await import('./aiStatusEvents.js');
const { resolveTextProvider, resolveAPIProvider } = await import('./aiProvider.js');
const { ERROR_CATEGORIES } = await import('../lib/aiToolkit/errorDetection.js');
const codexAppServer = await import('./codexAppServer.js');

const CODEX_ENABLED = {
  id: 'codex',
  name: 'Codex CLI',
  type: 'cli',
  command: 'codex',
  textTransport: 'codex-app-server',
  textTransportEnabled: true,
  textTransportReadRiskAcknowledged: true,
  defaultModel: 'model-alpha',
};
const CODEX_ADVERTISED_ONLY = { ...CODEX_ENABLED, textTransportEnabled: undefined };
const OPENAI_API = {
  id: 'openai', name: 'OpenAI', type: 'api', endpoint: 'https://api.example.com/v1',
};

// `combinations` resolve by id only: the saved list never holds one.
const withProviders = (providers, activeProvider = null, combinations = []) => {
  getAllProviders.mockResolvedValue({ activeProvider, providers });
  getProviderById.mockImplementation(async (id) => [...providers, ...combinations].find((p) => p.id === id) || null);
};

describe('a picked provider is used or refused, never swapped', () => {
  const API_COMBINATION = { id: 'direct.api@example-service', name: 'Example', type: 'api', enabled: true };
  const CLI_COMBINATION = { id: 'claude.cli@example-service', name: 'Example CLI', type: 'cli', enabled: true };

  it.each([
    ['resolveAPIProvider', resolveAPIProvider],
    ['resolveTextProvider', resolveTextProvider],
  ])('%s returns a picked API combination and refuses every pick it cannot run', async (_name, resolve) => {
    withProviders([OPENAI_API, { ...OPENAI_API, id: 'switched-off', enabled: false }], 'openai', [API_COMBINATION, CLI_COMBINATION]);

    await expect(resolve('direct.api@example-service')).resolves.toBe(API_COMBINATION);
    await expect(resolve('claude.cli@example-service')).rejects.toThrow('"claude.cli@example-service"');
    await expect(resolve('direct.api@service-turned-off')).rejects.toThrow('"direct.api@service-turned-off"');
    await expect(resolve('switched-off')).rejects.toThrow('"switched-off"');
    await expect(resolve('removed')).rejects.toThrow('"removed"');
    await expect(resolve('')).resolves.toMatchObject({ id: 'openai' });
  });
});

describe('resolveAPIProvider stays API-only', () => {
  it('never returns a CLI record, even one whose text transport is enabled', async () => {
    // Most of its callers hand the result to promptRunner, which dispatches on
    // `provider.type` — a `codex` record reaching it runs `executeCliRun`: the
    // file-writing coding harness, in the PortOS checkout, with the network and
    // the user's MCP servers. Widening this resolver would silently turn a
    // universe-refine or mood-board call into exactly that.
    withProviders([CODEX_ENABLED, OPENAI_API], 'codex');

    await expect(resolveAPIProvider('codex')).rejects.toMatchObject({ code: 'NO_API_PROVIDER' });
    await expect(resolveAPIProvider(null)).resolves.toMatchObject({ id: 'openai' });
  });

  it('returns null when only the subscription is configured', async () => {
    withProviders([CODEX_ENABLED], 'codex');

    await expect(resolveAPIProvider()).resolves.toBeNull();
  });
});

describe('resolveTextProvider', () => {
  it('accepts the subscription when the caller or the user named it', async () => {
    withProviders([CODEX_ENABLED, OPENAI_API], 'codex');

    await expect(resolveTextProvider('codex')).resolves.toMatchObject({ id: 'codex' });
    await expect(resolveTextProvider(null)).resolves.toMatchObject({ id: 'codex' });
  });

  it('never lands on a subscription through the blind sweep', async () => {
    // Step 3 is "whatever happens to be configured". Letting it choose the
    // subscription would move a background feature's billing onto the user's
    // ChatGPT plan without them ever choosing it.
    withProviders([CODEX_ENABLED, OPENAI_API], null);

    await expect(resolveTextProvider()).resolves.toMatchObject({ id: 'openai' });
  });

  it('ignores a record that only advertises the transport', async () => {
    withProviders([CODEX_ADVERTISED_ONLY, OPENAI_API], 'codex');

    await expect(resolveTextProvider('codex')).rejects.toMatchObject({ code: 'NO_API_PROVIDER' });
    await expect(resolveTextProvider()).resolves.toMatchObject({ id: 'openai' });
  });

});

describe('callProviderAISimple through the ChatGPT subscription', () => {
  const runTurn = vi.spyOn(codexAppServer, 'runCodexTextTurn');
  const bench = vi.spyOn(codexAppServer, 'benchCodexTextTransport');
  const peekBench = vi.spyOn(codexAppServer, 'getCodexTextTransportBench');
  const peekAccount = vi.spyOn(codexAppServer, 'peekCodexAccountReadiness');

  beforeEach(() => {
    startAIOp.mockClear();
    statusOp.update.mockClear();
    statusOp.complete.mockClear();
    statusOp.error.mockClear();
    recordRunUsage.mockClear();
    runTurn.mockReset();
    bench.mockReset();
    peekBench.mockReset().mockReturnValue(null);
    peekAccount.mockReset().mockReturnValue(null);
    getAllProviders.mockResolvedValue({ activeProvider: 'codex', providers: [CODEX_ENABLED, OPENAI_API] });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('runs the prompt as a turn and returns its text and usage', async () => {
    runTurn.mockResolvedValue({
      text: 'a subscription answer',
      usage: { outputTokens: 12, source: 'chatgpt-subscription' },
    });

    const result = await callProviderAISimple(CODEX_ENABLED, 'model-alpha', 'Summarize this.', {});

    expect(result).toMatchObject({ text: 'a subscription answer' });
    expect(result.usage.source).toBe('chatgpt-subscription');
    expect(recordRunUsage).not.toHaveBeenCalled();
    expect(runTurn).toHaveBeenCalledWith(expect.objectContaining({
      prompt: 'Summarize this.', model: 'model-alpha',
    }));
    expect(statusOp.complete).toHaveBeenCalledTimes(1);
  });

  it('returns the effective model and effort after Codex clamps the requested effort', async () => {
    runTurn.mockResolvedValue({
      text: 'a benchmark answer',
      usage: { inputTokens: 18, outputTokens: 3, source: 'chatgpt-subscription' },
      model: 'gpt-6-sol',
      effort: 'max',
      effortClamped: true,
      clampReason: 'gpt-6-sol does not support "ultra" — using "max"',
    });

    const result = await callProviderAISimple(
      { ...CODEX_ENABLED, effort: 'ultra' }, 'gpt-6-sol', 'Answer one benchmark item.', {},
    );

    expect(result).toMatchObject({ model: 'gpt-6-sol', effort: 'max', effortClamped: true });
    expect(result.clampReason).toMatch(/using "max"/);
  });

  it('refuses a codex record whose transport the user has not enabled', async () => {
    const result = await callProviderAISimple(CODEX_ADVERTISED_ONLY, 'model-alpha', 'hi', {});

    expect(result.error).toMatch(/requires an API-based provider/i);
    expect(runTurn).not.toHaveBeenCalled();
  });

  it('benches only the transport on quota exhaustion, using the reset time Codex reported', async () => {
    const resetsAt = new Date(Date.now() + 90 * 60_000).toISOString();
    peekAccount.mockReturnValue({ rateLimits: { primary: { usedPercent: 100, resetsAt }, secondary: null } });
    runTurn.mockRejectedValue(Object.assign(new Error('You have hit your usage limit.'), {
      code: 'CODEX_TURN_FAILED',
      context: { category: ERROR_CATEGORIES.USAGE_LIMIT },
    }));

    await callProviderAISimple(CODEX_ENABLED, 'model-alpha', 'hi', {});

    expect(bench).toHaveBeenCalledWith(expect.objectContaining({
      category: ERROR_CATEGORIES.USAGE_LIMIT,
      // Codex's own reset window, not the category's estimate.
      waitMs: expect.any(Number),
    }));
    expect(bench.mock.calls[0][0].waitMs).toBeGreaterThan(80 * 60_000);
  });

  it('retries on the EXPLICIT fallback provider, and only that one', async () => {
    runTurn.mockRejectedValue(Object.assign(new Error('quota'), {
      context: { category: ERROR_CATEGORIES.USAGE_LIMIT },
    }));
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: 'fallback answer' } }] }),
    })));

    const result = await callProviderAISimple(
      { ...CODEX_ENABLED, fallbackProvider: 'openai', fallbackModel: 'fallback-model' },
      'model-alpha', 'hi', { max_tokens: 1500, temperature: 0.9 },
    );

    expect(result).toMatchObject({ text: 'fallback answer' });
    expect(globalThis.fetch.mock.calls[0][0]).toBe('https://api.example.com/v1/chat/completions');
    const sent = JSON.parse(globalThis.fetch.mock.calls[0][1].body);
    expect(sent.model).toBe('fallback-model');
    // The caller's generation options survive the handoff. A fallback that
    // silently capped at the defaults would truncate the very summaries a caller
    // raised `max_tokens` for — and only ever on the failure path, where nobody
    // is watching.
    expect(sent).toMatchObject({ max_tokens: 1500, temperature: 0.9 });
    // ONE op across both legs. `startAIOp` mints a fresh id per call and the
    // client tracks ops by id, so a fallback that opened its own would leave the
    // first leg's loading toast spinning forever with nothing to terminate it.
    expect(startAIOp).toHaveBeenCalledTimes(1);
    expect(statusOp.complete).toHaveBeenCalledTimes(1);
  });

  it('fails closed when the provider named no fallback — never picks an API key on its own', async () => {
    runTurn.mockRejectedValue(Object.assign(new Error('quota'), {
      context: { category: ERROR_CATEGORIES.USAGE_LIMIT },
    }));
    vi.stubGlobal('fetch', vi.fn());

    const result = await callProviderAISimple(CODEX_ENABLED, 'model-alpha', 'hi', {});

    expect(result.error).toMatch(/quota/);
    expect(result.text).toBeUndefined();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('does not bench or fall back when the CALLER cancelled', async () => {
    runTurn.mockRejectedValue(Object.assign(new Error('The Codex turn was cancelled.'), {
      code: 'CODEX_TURN_INTERRUPTED',
    }));
    vi.stubGlobal('fetch', vi.fn());

    const result = await callProviderAISimple(
      { ...CODEX_ENABLED, fallbackProvider: 'openai' }, 'model-alpha', 'hi', {},
    );

    expect(result).toMatchObject({ canceled: true });
    expect(bench).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('skips the turn entirely while the transport is benched and goes straight to the fallback', async () => {
    peekBench.mockReturnValue({ until: Date.now() + 60_000, category: ERROR_CATEGORIES.USAGE_LIMIT, message: 'plan spent' });
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: 'fallback answer' } }] }),
    })));

    const result = await callProviderAISimple(
      { ...CODEX_ENABLED, fallbackProvider: 'openai' }, 'model-alpha', 'hi', {},
    );

    expect(runTurn).not.toHaveBeenCalled();
    expect(result).toMatchObject({ text: 'fallback answer' });
  });
});

// The regression these two guard: a non-JSON/blank 200 body used to return
// { text: '' } from the (now-deleted) insightsService copy of this transport,
// which refreshCrossDomainNarrative then persisted over narrative.json —
// overwriting the cached result with nothing.
// The shared transport must surface an error instead, so the `if (result.error)
// return` guard at the call site bails before any write.
describe('callProviderAISimple — malformed / non-2xx responses', () => {
  const provider = { id: 'provider-1', name: 'Example Provider', type: 'api', endpoint: 'https://api.example.com/v1' };

  const respondWithText = (text, { ok = true, status = 200 } = {}) =>
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok, status, text: async () => text })));

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('does not load or substitute another local model when model recovery is disabled', async () => {
    respondWithText('No models loaded', { ok: false, status: 400 });
    const result = await callProviderAISimple(provider, 'pinned-model', 'review this diff', { allowModelRecovery: false });
    expect(result.error).toContain('No models loaded');
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(globalThis.fetch.mock.calls[0][1].body).model).toBe('pinned-model');
  });

  it('returns an error, not an empty success, on a non-JSON 200 body', async () => {
    respondWithText('<html><body>502 Bad Gateway</body></html>');

    const result = await callProviderAISimple(provider, 'model-1', 'prompt');

    expect(result.text).toBeUndefined();
    expect(result.error).toMatch(/malformed/i);
  });

  it('returns an error on a blank 200 body', async () => {
    respondWithText('');

    const result = await callProviderAISimple(provider, 'model-1', 'prompt');

    expect(result.error).toMatch(/malformed/i);
  });

  it('returns an error with the status and body on a non-2xx response', async () => {
    respondWithText('boom', { ok: false, status: 500 });

    const result = await callProviderAISimple(provider, 'model-1', 'prompt');

    expect(result.error).toMatch(/Provider returned 500: boom/);
  });

  it('surfaces the cause chain when fetch rejects with undici\'s generic "fetch failed" wrapper', async () => {
    const cause = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('fetch failed', { cause });
    }));

    const result = await callProviderAISimple(provider, 'model-1', 'prompt');

    expect(result.error).toBe('Provider request failed: fetch failed (cause: UND_ERR_SOCKET other side closed)');
  });
});

describe('callProviderAISimple — endpoint guard (SSRF / key-exfiltration)', () => {
  const provider = { id: 'provider-1', name: 'Example Provider', type: 'api', endpoint: 'https://api.example.com/v1' };

  const respondWithHello = () => vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ choices: [{ message: { content: 'hello' } }] }),
  })));

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('blocks a keyed provider pointed at a non-allowlisted endpoint and never calls fetch', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const result = await callProviderAISimple(
      { ...provider, apiKey: 'secret-key', endpoint: 'https://not-an-allowlisted-host.example' },
      'model-1', 'prompt',
    );

    expect(result.error).toContain('Provider endpoint blocked');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('allows a keyed provider on a non-allowlisted host through when allowCustomEndpoint is true', async () => {
    respondWithHello();

    const result = await callProviderAISimple(
      { ...provider, apiKey: 'secret-key', endpoint: 'https://not-an-allowlisted-host.example', allowCustomEndpoint: true },
      'model-1', 'prompt',
    );

    expect(result).toMatchObject({ text: 'hello' });
  });

  it('allows a keyless provider on a non-allowlisted host through (guard only applies when apiKey is set)', async () => {
    respondWithHello();

    const result = await callProviderAISimple(
      { ...provider, endpoint: 'https://not-an-allowlisted-host.example' },
      'model-1', 'prompt',
    );

    expect(result).toMatchObject({ text: 'hello' });
  });
});


describe('HTTP provider body cancellation', () => {
  const provider = { id: 'body-test', type: 'api', endpoint: 'https://api.example.com/v1', timeout: 1000 };

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(['deadline', 'caller'])('keeps %s cancellation active after completion headers', async (cancel) => {
    vi.useFakeTimers();
    const caller = new AbortController();
    let requestSignal;
    let started;
    const bodyStarted = new Promise(resolve => { started = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (_url, { signal }) => {
      requestSignal = signal;
      return { ok: true, text: () => {
        started();
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('body aborted')), { once: true }));
      } };
    }));
    const pending = callProviderAISimple(provider, 'model', 'prompt', { signal: caller.signal, allowModelRecovery: false });
    await bodyStarted;
    expect(requestSignal.aborted).toBe(false);
    if (cancel === 'caller') caller.abort();
    else await vi.advanceTimersByTimeAsync(1000);
    expect((await pending).error).toContain('body aborted');
    expect(requestSignal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports a deadline hit before response headers as a connect/first-byte stall', async () => {
    vi.useFakeTimers();
    const fetchStarted = Promise.withResolvers();
    vi.stubGlobal('fetch', vi.fn((_url, { signal }) => {
      fetchStarted.resolve();
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('This operation was aborted')), { once: true });
      });
    }));
    const pending = callProviderAISimple(provider, 'model', 'prompt', { allowModelRecovery: false });
    await fetchStarted.promise;
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toMatchObject({ stallPhase: 'no-response', error: expect.stringMatching(/timed out after 1000ms before the provider sent response headers/) });
  });

  it('reports a deadline hit after response headers as a body stall', async () => {
    vi.useFakeTimers();
    const bodyStarted = Promise.withResolvers();
    vi.stubGlobal('fetch', vi.fn(async (_url, { signal }) => ({ ok: true, text: () => {
      bodyStarted.resolve();
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('body aborted')), { once: true });
      });
    } })));
    const pending = callProviderAISimple(provider, 'model', 'prompt', { allowModelRecovery: false });
    await bodyStarted.promise;
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toMatchObject({ stallPhase: 'response-body', error: expect.stringMatching(/timed out after 1000ms after response headers/) });
  });

  it('does not label a caller cancel as a stall', async () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    vi.stubGlobal('fetch', vi.fn((_url, { signal }) => new Promise((_, reject) => {
      if (signal.aborted) reject(new Error('This operation was aborted'));
      else signal.addEventListener('abort', () => reject(new Error('This operation was aborted')), { once: true });
    })));
    const pending = callProviderAISimple(provider, 'model', 'prompt', { signal: caller.signal, allowModelRecovery: false });
    caller.abort();
    const result = await pending;
    expect(result.stallPhase).toBeUndefined();
    expect(result.error).not.toContain('timed out');
  });

  it.each(['list', 'load-error'])('bounds the LM Studio %s body after headers', async (stage) => {
    vi.useFakeTimers();
    let started;
    const bodyStarted = new Promise(resolve => { started = resolve; });
    let requestSignal;
    vi.stubGlobal('fetch', vi.fn(async (url, { signal }) => {
      if (url.endsWith('/chat/completions')) return { ok: false, status: 400, text: async () => 'No models loaded' };
      if (url.endsWith('/api/v0/models') && stage !== 'list') {
        return { ok: true, json: async () => ({ data: [{ type: 'llm', id: 'model', state: 'not-loaded' }] }) };
      }
      requestSignal = signal;
      const stalled = () => {
        started();
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('body aborted')), { once: true }));
      };
      return { ok: stage === 'list', json: stalled, text: stalled };
    }));
    const pending = callProviderAISimple(provider, 'model', 'prompt');
    await bodyStarted;
    await vi.advanceTimersByTimeAsync(stage === 'list' ? 5000 : 120000);
    expect((await pending).error).toContain('No models loaded');
    expect(requestSignal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});


describe('provider review preparation deadline', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('cancels readiness waiting and never dispatches inference when shared startup finishes later', async () => {
    const { ensureProviderReady, isOllamaProvider } = await import('./ollamaManager.js');
    vi.mocked(isOllamaProvider).mockReturnValue(true);
    let finishReady;
    let entered;
    const started = new Promise(resolve => { entered = resolve; });
    vi.mocked(ensureProviderReady).mockImplementationOnce(() => { entered(); return new Promise(resolve => { finishReady = resolve; }); });
    const controller = new AbortController();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const pending = callProviderAISimple({ id: 'deadline-local', type: 'api', endpoint: 'http://localhost:11434/v1' }, 'm', 'prompt', { signal: controller.signal, deadlineMs: Date.now() + 1000, allowModelRecovery: false });
    await started;
    controller.abort();
    expect(await pending).toMatchObject({ error: 'Provider readiness cancelled.' });
    finishReady({ success: true });
    await Promise.resolve();
    expect(fetch).not.toHaveBeenCalled();
    vi.mocked(isOllamaProvider).mockReturnValue(false);
  });

  it('rechecks the absolute deadline after readiness before sending the completion', async () => {
    const { ensureProviderReady, isOllamaProvider } = await import('./ollamaManager.js');
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.mocked(isOllamaProvider).mockReturnValue(true);
    vi.mocked(ensureProviderReady).mockImplementationOnce(async () => { now = 200; return { success: true }; });
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect(await callProviderAISimple({ id: 'deadline-after-ready', type: 'api', endpoint: 'http://localhost:11434/v1' }, 'm', 'prompt', { deadlineMs: 100, allowModelRecovery: false })).toMatchObject({ error: 'Provider request deadline expired.' });
    expect(fetch).not.toHaveBeenCalled();
    vi.mocked(isOllamaProvider).mockReturnValue(false);
  });
});

describe('callProviderAISimple toolkit-less usage', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('returns measured cached and reasoning counts without writing the server ledger', async () => {
    recordRunUsage.mockClear();
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        choices: [{ message: { content: 'done' } }],
        usage: {
          prompt_tokens: 32,
          completion_tokens: 9,
          prompt_tokens_details: { cached_tokens: 6 },
          completion_tokens_details: { reasoning_tokens: 94 },
        },
      }),
    })));
    const result = await callProviderAISimple(
      { id: 'grok', type: 'api', endpoint: 'https://api.x.ai/v1' },
      'grok-4.7',
      'prompt',
    );
    expect(result.usage).toMatchObject({ inputTokens: 26, outputTokens: 103, cacheReadTokens: 6 });
    expect(recordRunUsage).not.toHaveBeenCalled();
  });
});

describe('callProviderAISimple ai:status visibility flags', () => {
  const provider = { id: 'provider-1', name: 'Example Provider', type: 'api', endpoint: 'https://api.example.com/v1' };

  beforeEach(async () => {
    const { startAIOp } = await import('../services/aiStatusEvents.js');
    vi.mocked(startAIOp).mockClear();
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: 'ok' } }] }),
    })));
  });

  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['omits both op and opLabel', {}],
    ['omits opLabel', { op: 'background-task' }],
    ['omits op', { opLabel: 'Running task' }],
    ['passes whitespace-only opLabel', { op: 'background-task', opLabel: '   ' }],
  ])('marks unnamed calls silent: true when caller %s', async (_label, opts) => {
    const { startAIOp } = await import('../services/aiStatusEvents.js');

    await callProviderAISimple(provider, 'model-1', 'prompt', opts);

    expect(startAIOp).toHaveBeenCalledWith(expect.objectContaining({
      silent: true,
      localOnly: false,
    }));
  });

  it('marks explicit foreground calls silent: false when both op and opLabel are provided', async () => {
    const { startAIOp } = await import('../services/aiStatusEvents.js');

    await callProviderAISimple(provider, 'model-1', 'prompt', {
      op: 'taste-summary:music',
      opLabel: 'Generating Music taste summary',
    });

    expect(startAIOp).toHaveBeenCalledWith(expect.objectContaining({
      op: 'taste-summary:music',
      label: 'Generating Music taste summary',
      silent: false,
      localOnly: false,
    }));
  });

  it('forwards localOnly: true to startAIOp', async () => {
    const { startAIOp } = await import('../services/aiStatusEvents.js');

    await callProviderAISimple(provider, 'model-1', 'prompt', {
      op: 'inline-op',
      opLabel: 'Inline work',
      localOnly: true,
    });

    expect(startAIOp).toHaveBeenCalledWith(expect.objectContaining({
      op: 'inline-op',
      label: 'Inline work',
      silent: false,
      localOnly: true,
    }));
  });
});
