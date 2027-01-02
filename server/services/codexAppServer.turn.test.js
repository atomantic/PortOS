import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

// The inference half of the app-server client (#5590). Like its account-side
// sibling, a fake child speaks the protocol back — so this suite asserts the
// TRANSPORT contract (safety envelope, event projection, cancellation, quota
// and auth handling, catalog sentinels, process loss) without a real Codex, a
// real ChatGPT account, or a single provider call.
vi.mock('../lib/childProcess.js', async (importOriginal) => ({
  ...(await importOriginal()),
  spawn: vi.fn(),
}));
vi.mock('../lib/processEnv.js', async (importOriginal) => ({
  ...(await importOriginal()),
  findCommandOnPath: vi.fn(() => '/usr/local/bin/codex'),
}));

const { spawn } = await import('../lib/childProcess.js');
const { findCommandOnPath } = await import('../lib/processEnv.js');
const { ERROR_CATEGORIES } = await import('../lib/aiToolkit/errorDetection.js');
const { CODEX_ERROR_CODES } = await import('../lib/codexAccount.js');
const { CODEX_TURN_ERROR_CODES } = await import('../lib/codexTurn.js');
const {
  __codexActiveTurnCount,
  __resetCodexAppServer,
  benchCodexTextTransport,
  getCodexAccountReadiness,
  getCodexTextTransportBench,
  listCodexModels,
  codexLogout,
  peekCodexModels,
  peekCodexModelCatalog,
  runCodexTextTurn,
  startCodexChatGptLogin,
  stopCodexAppServer,
} = await import('./codexAppServer.js');
const { connect } = await import('./codexAppServer/transport.js');

const makeChild = () => {
  const child = new EventEmitter();
  child.written = [];
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = Object.assign(new EventEmitter(), {
    destroyed: false,
    write: (line, cb) => {
      child.written.push(JSON.parse(line));
      child.emit('request-written');
      cb?.();
      return true;
    },
  });
  child.kill = vi.fn(() => { child.emit('exit', null, 'SIGTERM'); });
  child.emitFrame = (frame) => child.stdout.emit('data', `${JSON.stringify(frame)}\n`);
  child.notify = (method, params) => child.emitFrame({ jsonrpc: '2.0', method, params });
  child.cursor = 0;
  child.take = (method) => {
    const index = child.written.findIndex((f, i) => i >= child.cursor && f.method === method);
    if (index === -1) return null;
    child.cursor = index + 1;
    return child.written[index];
  };
  child.lastRequest = (method) => [...child.written].reverse().find((f) => f.method === method);
  child.reply = (frame, result) => child.emitFrame({ jsonrpc: '2.0', id: frame.id, result });
  child.replyError = (frame, error) => child.emitFrame({ jsonrpc: '2.0', id: frame.id, error });
  return child;
};

/** Wait for PortOS to write `method`, then run `answer` against that frame. */
const awaitRequest = async (child, method, answer) => {
  // Scratch-directory creation is real async I/O, not a one-second protocol
  // deadline. Await the fake wire itself within the enclosing test's budget.
  const frame = await new Promise((resolve, reject) => {
    const cleanup = () => {
      child.off('request-written', check);
      child.off('exit', exited);
    };
    const check = () => {
      const request = child.take(method);
      if (!request) return;
      cleanup();
      resolve(request);
    };
    const exited = () => {
      cleanup();
      reject(new Error(`App-server exited before writing ${method}`));
    };
    child.on('request-written', check);
    child.once('exit', exited);
    check();
  });
  if (typeof answer === 'function') answer(frame);
  else child.reply(frame, answer);
  return frame;
};

/** Drive a text turn to a `turn/completed` with `status`, streaming `deltas`. */
const driveTurn = async (child, { deltas = [], status = 'completed', item = null, items = [], error = null, usage = null } = {}) => {
  await awaitRequest(child, 'thread/start', { thread: { id: 'thread-1' }, model: 'model-alpha' });
  await awaitRequest(child, 'turn/start', { turn: { id: 'turn-1', items: [], status: 'inProgress' } });
  for (const delta of deltas) {
    child.notify('item/agentMessage/delta', { threadId: 'thread-1', turnId: 'turn-1', itemId: 'i1', delta });
  }
  for (const done of item ? [item] : items) child.notify('item/completed', { threadId: 'thread-1', turnId: 'turn-1', completedAtMs: 1, item: done });
  if (usage) child.notify('thread/tokenUsage/updated', { threadId: 'thread-1', turnId: 'turn-1', tokenUsage: usage });
  child.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', items: [], status, error } });
};

let child = null;

beforeEach(() => {
  vi.clearAllMocks();
  __resetCodexAppServer();
  child = makeChild();
  spawn.mockReturnValue(child);
  findCommandOnPath.mockReturnValue('/usr/local/bin/codex');
});

afterEach(async () => {
  await stopCodexAppServer().catch(() => {});
  __resetCodexAppServer();
});

const handshake = async () => awaitRequest(child, 'initialize', {});

describe('running a text turn', () => {
  it('reuses and populates the shared model catalog cache across speed-tier turns', async () => {
    const answered = new Set();
    const answerMetadata = () => {
      for (const request of [...child.written]) {
        if (answered.has(request.id)) continue;
        const responses = {
          'account/read': { account: { type: 'chatgpt' } },
          'configRequirements/read': { requirements: null },
          'model/list': { data: [{ id: 'model-alpha', model: 'model-alpha', serviceTiers: [{ id: 'fast' }] }] },
          'config/read': { config: { model_provider: 'openai' } },
        };
        if (responses[request.method]) {
          answered.add(request.id);
          child.reply(request, responses[request.method]);
        }
      }
    };
    child.on('request-written', answerMetadata);

    expect(peekCodexModels()).toBeNull();
    const first = runCodexTextTurn({ prompt: 'one', model: 'model-alpha', executionOptions: { serviceTier: 'fast' } });
    await handshake();
    await driveTurn(child, { deltas: ['ok'] });
    await first;
    expect(peekCodexModels().models.map((m) => m.id)).toEqual(['model-alpha']);

    const second = runCodexTextTurn({ prompt: 'two', model: 'model-alpha', executionOptions: { serviceTier: 'fast' } });
    await driveTurn(child, { deltas: ['ok'] });
    await second;

    expect(child.written.filter((f) => f.method === 'model/list')).toHaveLength(1);
    const listed = await listCodexModels();
    expect(listed.error).toBeNull();
    expect(child.written.filter((f) => f.method === 'model/list')).toHaveLength(1);
  });

  it('fails a speed-tier turn when the catalog never finishes paginating', async () => {
    const promise = runCodexTextTurn({ prompt: 'hello', model: 'model-alpha', executionOptions: { serviceTier: 'fast' } });
    promise.catch(() => {});
    await handshake();
    let pages = 0;
    const answered = new Set();
    const answerMetadata = () => {
      for (const request of [...child.written]) {
        if (answered.has(request.id)) continue;
        const responses = {
          'account/read': { account: { type: 'chatgpt' } },
          'configRequirements/read': { requirements: null },
          'model/list': { data: [], nextCursor: `c${pages++}` },
          'config/read': { config: { model_provider: 'openai' } },
        };
        if (responses[request.method]) {
          answered.add(request.id);
          child.reply(request, responses[request.method]);
        }
      }
    };
    child.on('request-written', answerMetadata);
    answerMetadata();

    await expect(promise).rejects.toThrow(/did not finish paginating/);
    expect(peekCodexModels()).toBeNull();
  });

  it.each([
    ['fast', 'fast', 'fast_mode'],
    ['standard', 'default', null],
    ['ultrafast', 'ultrafast', 'ultrafast_mode'],
  ])('requests %s for this turn while keeping effective speed unconfirmed', async (speed, requestTier, feature) => {
    const promise = runCodexTextTurn({ prompt: 'hello', model: 'model-alpha', executionOptions: { serviceTier: speed } });
    await handshake();
    const answered = new Set();
    const answerMetadata = () => {
      for (const request of [...child.written]) {
        if (answered.has(request.id)) continue;
        const responses = {
          'account/read': { account: { type: 'chatgpt' } },
          'configRequirements/read': { requirements: speed === 'standard' ? { featureRequirements: { fast_mode: false } } : null },
          'model/list': { data: [{ id: 'model-alpha', model: 'model-alpha', serviceTiers: [{ id: 'fast' }, { id: 'ultrafast' }] }] },
          'config/read': { config: { model_provider: 'openai' } },
        };
        if (responses[request.method]) {
          answered.add(request.id);
          child.reply(request, responses[request.method]);
        }
      }
    };
    child.on('request-written', answerMetadata);
    answerMetadata();
    await driveTurn(child, { deltas: ['ok'] });
    expect((await promise).executionOptions).toMatchObject({ requested: { serviceTier: speed }, effective: {}, confirmation: 'requested/unconfirmed' });
    expect(child.lastRequest('turn/start').params.serviceTierForTurn).toBe(requestTier);
    expect(child.lastRequest('thread/start').params).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'never', config: { mcp_servers: {}, ...(feature ? { features: { [feature]: true } } : {}) } });
    expect(child.written.some(frame => frame.method?.startsWith('config/'))).toBe(true);
    expect(child.written.some(frame => frame.method?.includes('write'))).toBe(false);
  });

  it('confines the turn to an empty directory with no tools, no network, and no writes', async () => {
    // This is the boundary that lets a Brain/JIRA summary use the same record
    // as the coding harness without writes or network access. Local reads stay
    // possible and are gated by the provider acknowledgement in codexTurn.js.
    const promise = runCodexTextTurn({ prompt: 'Summarize this.' });
    await handshake();
    await driveTurn(child, { deltas: ['ok'] });
    await promise;

    const start = child.lastRequest('thread/start').params;
    expect(start.sandbox).toBe('read-only');
    expect(start.approvalPolicy).toBe('never');
    expect(start.ephemeral).toBe(true);
    expect(start.config).toEqual({
      mcp_servers: {}, tools: { web_search: false }, sandbox_permissions: [],
    });
    expect(start.cwd).toEqual(expect.stringContaining('portos-codex-text-'));
    expect(start.cwd.includes('PortOS')).toBe(false);

    const turn = child.lastRequest('turn/start').params;
    expect(turn.sandboxPolicy).toEqual({ type: 'readOnly', networkAccess: false });
    expect(turn.approvalPolicy).toBe('never');
    expect(turn.input).toEqual([{ type: 'text', text: 'Summarize this.' }]);
  });

  it('returns the assembled text plus subscription-attributed usage', async () => {
    const promise = runCodexTextTurn({ prompt: 'hi', model: 'model-alpha' });
    await handshake();
    await driveTurn(child, {
      deltas: ['Hello, ', 'world'],
      usage: { last: { inputTokens: 9, outputTokens: 3, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 12 } },
    });

    await expect(promise).resolves.toMatchObject({
      text: 'Hello, world',
      usage: { outputTokens: 3, totalTokens: 12, source: 'chatgpt-subscription' },
      model: 'model-alpha',
    });
  });

  it('passes a response schema through so structured output is constrained', async () => {
    const schema = { type: 'object', properties: { verdict: { type: 'string' } } };
    const promise = runCodexTextTurn({ prompt: 'classify', responseSchema: schema });
    await handshake();
    await driveTurn(child, { item: { type: 'agentMessage', id: 'i1', text: '{"verdict":"ok"}' } });

    await expect(promise).resolves.toMatchObject({ text: '{"verdict":"ok"}' });
    expect(child.lastRequest('turn/start').params.outputSchema).toEqual(schema);
  });

  it('returns only the final answer when the model narrates first (#9969)', async () => {
    // gpt-6-class models emit an interim `commentary` message before the
    // `final_answer`. Concatenating both made the code-review envelope
    // prose-then-JSON, which normalizeCodeReviewVerdict rejects as invalid_json.
    const promise = runCodexTextTurn({ prompt: 'review' });
    await handshake();
    await driveTurn(child, {
      deltas: ["I'll check the diff first."],
      items: [
        { type: 'agentMessage', id: 'i1', phase: 'commentary', text: "I'll check the diff first." },
        { type: 'agentMessage', id: 'i2', phase: 'final_answer', text: '{"verdict":"clean","findings":[]}' },
      ],
    });

    const { text } = await promise;
    expect(JSON.parse(text)).toEqual({ verdict: 'clean', findings: [] });
  });

  it('rejects rather than returning the partial text of an interrupted turn', async () => {
    const promise = runCodexTextTurn({ prompt: 'long one' });
    await handshake();
    await driveTurn(child, { deltas: ['{"answer":"hal'], status: 'interrupted' });

    await expect(promise).rejects.toMatchObject({ code: CODEX_TURN_ERROR_CODES.turnInterrupted });
  });

  it('interrupts the live turn when the caller aborts, instead of leaving it to burn quota', async () => {
    const controller = new AbortController();
    const promise = runCodexTextTurn({ prompt: 'long one', signal: controller.signal });
    await handshake();
    await awaitRequest(child, 'thread/start', { thread: { id: 'thread-1' } });
    await awaitRequest(child, 'turn/start', { turn: { id: 'turn-1', items: [], status: 'inProgress' } });

    controller.abort();

    await expect(promise).rejects.toMatchObject({ code: CODEX_TURN_ERROR_CODES.turnInterrupted });
    await vi.waitFor(() => expect(child.lastRequest('turn/interrupt')).toBeTruthy());
    expect(child.lastRequest('turn/interrupt').params).toEqual({ threadId: 'thread-1', turnId: 'turn-1' });
  });

  it('abandons the turn when the caller aborts during the app-server cold start', async () => {
    // `connect()` can spawn and handshake a whole child, so the up-front
    // `signal.aborted` check is many awaits stale by the time it resolves and
    // no listener is registered yet. Without a re-read, a Stop pressed here
    // dispatched a full turn against the subscription.
    const controller = new AbortController();
    const promise = runCodexTextTurn({ prompt: 'long one', signal: controller.signal });

    let frame = null;
    await vi.waitFor(() => { frame = child.take('initialize'); expect(frame).toBeTruthy(); });
    controller.abort();
    child.reply(frame, {});

    await expect(promise).rejects.toMatchObject({ code: CODEX_TURN_ERROR_CODES.turnInterrupted });
    expect(child.lastRequest('thread/start')).toBeUndefined();
    expect(child.lastRequest('turn/start')).toBeUndefined();
  });

  it('honours an abort that lands while the thread is starting, which fires no late event', async () => {
    // An AbortSignal emits 'abort' exactly once: aborting before the listener
    // is registered means the listener never runs, so the flag has to be
    // re-read at registration time.
    const controller = new AbortController();
    const promise = runCodexTextTurn({ prompt: 'long one', signal: controller.signal });
    await handshake();
    await awaitRequest(child, 'thread/start', (frame) => {
      controller.abort();
      child.reply(frame, { thread: { id: 'thread-1' } });
    });

    await expect(promise).rejects.toMatchObject({ code: CODEX_TURN_ERROR_CODES.turnInterrupted });
    // Cancellation is surfaced without dispatching the turn at all, so Stop
    // neither spends quota nor waits out a `turn/start` round trip.
    expect(child.lastRequest('turn/start')).toBeUndefined();
  });

  it('gives up on a thread/start the app-server never answers, instead of waiting out its deadline', async () => {
    // Before #5778 the abort listener was registered only AFTER `thread/start`
    // answered, so a Stop raised here was invisible for the full
    // REQUEST_TIMEOUT_MS against a stalled app-server. The reply is withheld for
    // the whole test and no clock is advanced, so the only way to pass is to
    // reject on the abort itself rather than on the RPC deadline.
    const controller = new AbortController();
    const promise = runCodexTextTurn({ prompt: 'long one', signal: controller.signal });
    await handshake();
    await awaitRequest(child, 'thread/start', () => {});

    controller.abort();

    await expect(promise).rejects.toMatchObject({ code: CODEX_TURN_ERROR_CODES.turnInterrupted });
    // No thread id was ever read, so no turn may be dispatched — and nothing is
    // left registered to strand an accumulator or misroute later events.
    expect(child.lastRequest('turn/start')).toBeUndefined();
    expect(__codexActiveTurnCount()).toBe(0);
  });

  it('interrupts a turn the app-server accepts after the caller has already stopped', async () => {
    // The compensating path, and the reason a plain race is not enough: bailing
    // out before the `turn/start` response is read means `acc.turnId` is never
    // set, so the `finally` cannot interrupt. Without this, a turn Codex DID
    // accept would keep generating — and burning subscription quota — with
    // nothing telling it to stop.
    const controller = new AbortController();
    const promise = runCodexTextTurn({ prompt: 'long one', signal: controller.signal });
    await handshake();
    await awaitRequest(child, 'thread/start', { thread: { id: 'thread-1' } });
    const pendingStart = await awaitRequest(child, 'turn/start', () => {});

    controller.abort();

    await expect(promise).rejects.toMatchObject({ code: CODEX_TURN_ERROR_CODES.turnInterrupted });
    expect(__codexActiveTurnCount()).toBe(0);
    // Nothing to interrupt yet: the turn has no id until its response lands.
    expect(child.lastRequest('turn/interrupt')).toBeUndefined();

    // The app-server answers only now — it did accept the turn.
    child.reply(pendingStart, { turn: { id: 'turn-late', items: [], status: 'inProgress' } });

    await vi.waitFor(() => expect(child.lastRequest('turn/interrupt')).toBeTruthy());
    expect(child.lastRequest('turn/interrupt').params).toEqual({ threadId: 'thread-1', turnId: 'turn-late' });
  });

  it('carries a quota failure out as a usage-limit category', async () => {
    const promise = runCodexTextTurn({ prompt: 'hi' });
    await handshake();
    await driveTurn(child, {
      status: 'failed',
      error: { message: 'You have hit your usage limit.', codexErrorInfo: 'usageLimitExceeded' },
    });

    await expect(promise).rejects.toMatchObject({
      code: CODEX_TURN_ERROR_CODES.turnFailed,
      context: { category: ERROR_CATEGORIES.USAGE_LIMIT },
    });
  });

  it('surfaces an expired sign-in as an auth failure from the RPC itself', async () => {
    const promise = runCodexTextTurn({ prompt: 'hi' });
    await handshake();
    await awaitRequest(child, 'thread/start', (frame) =>
      child.replyError(frame, { code: -32000, message: 'HTTP 401 unauthorized — please re-authenticate' }));

    await expect(promise).rejects.toMatchObject({ code: CODEX_ERROR_CODES.authRevoked });
  });

  it('ignores a malformed event rather than crashing the stdout handler', async () => {
    const promise = runCodexTextTurn({ prompt: 'hi' });
    await handshake();
    await awaitRequest(child, 'thread/start', { thread: { id: 'thread-1' } });
    await awaitRequest(child, 'turn/start', { turn: { id: 'turn-1', items: [], status: 'inProgress' } });

    child.stdout.emit('data', 'not json at all\n');
    child.notify('item/agentMessage/delta', { threadId: 'thread-1', turnId: 'turn-1' });
    child.notify('thread/tokenUsage/updated', { threadId: 'thread-1', turnId: 'turn-1', tokenUsage: 'nope' });
    child.notify('item/agentMessage/delta', { threadId: 'thread-1', turnId: 'turn-1', delta: 'still fine' });
    child.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', items: [], status: 'completed' } });

    await expect(promise).resolves.toMatchObject({ text: 'still fine', usage: null });
  });

  it('fails a turn whose app-server died mid-stream instead of hanging forever', async () => {
    // `turn/start` already answered, so there is no pending request to reject —
    // without the teardown hook this call would wait on a notification that can
    // never arrive.
    const promise = runCodexTextTurn({ prompt: 'hi' });
    await handshake();
    await awaitRequest(child, 'thread/start', { thread: { id: 'thread-1' } });
    await awaitRequest(child, 'turn/start', { turn: { id: 'turn-1', items: [], status: 'inProgress' } });

    child.emit('exit', 1, null);

    await expect(promise).rejects.toMatchObject({ code: CODEX_ERROR_CODES.exited });
  });

  it('refuses to run while the transport is benched, without touching the wire', async () => {
    benchCodexTextTransport({ waitMs: 60_000, category: ERROR_CATEGORIES.USAGE_LIMIT, message: 'plan spent' });

    await expect(runCodexTextTurn({ prompt: 'hi' })).rejects.toMatchObject({
      code: CODEX_TURN_ERROR_CODES.transportBenched,
    });
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe('the transport bench', () => {
  it('expires on its own and never shortens an existing bench', () => {
    benchCodexTextTransport({ waitMs: 60_000, category: ERROR_CATEGORIES.USAGE_LIMIT, message: 'long' });
    benchCodexTextTransport({ waitMs: 1_000, category: ERROR_CATEGORIES.RATE_LIMIT, message: 'short' });
    expect(getCodexTextTransportBench().message).toBe('long');

    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 61_000);
    expect(getCodexTextTransportBench()).toBeNull();
    vi.useRealTimers();
  });
});

describe('model discovery', () => {
  it('caches a genuinely empty catalog instead of re-listing on every call', async () => {
    const promise = listCodexModels();
    await handshake();
    await awaitRequest(child, 'model/list', { data: [] });

    await expect(promise).resolves.toMatchObject({ models: [], error: null });
    // [] is a real answer: a second read must be served from cache.
    await expect(listCodexModels()).resolves.toMatchObject({ models: [] });
    expect(child.written.filter((f) => f.method === 'model/list')).toHaveLength(1);
  });

  it('follows the catalog cursor so a later page still reaches the picker', async () => {
    // A truncated catalog is not just a short picker: a model on a later page is
    // absent from the effort-clamp lookup, so its effort is sent unvalidated.
    const promise = listCodexModels();
    await handshake();
    await awaitRequest(child, 'model/list', {
      data: [{ id: 'model-alpha', supportedReasoningEfforts: [] }], nextCursor: 'page-2',
    });
    await awaitRequest(child, 'model/list', {
      data: [{ id: 'model-beta', supportedReasoningEfforts: [] }], nextCursor: null,
    });

    const result = await promise;
    expect(result.models.map((m) => m.id)).toEqual(['model-alpha', 'model-beta']);
    expect(child.written.filter((f) => f.method === 'model/list')[1].params).toEqual({ cursor: 'page-2' });
  });

  it('keeps the last-known-good list when a refresh fails', async () => {
    const first = listCodexModels();
    await handshake();
    await awaitRequest(child, 'model/list', {
      data: [{ id: 'model-alpha', displayName: 'Alpha', supportedReasoningEfforts: [] }],
    });
    await first;

    const refresh = listCodexModels({ fresh: true });
    await awaitRequest(child, 'model/list', (frame) => child.replyError(frame, { message: 'upstream down' }));

    const result = await refresh;
    expect(result.models).toEqual([expect.objectContaining({ id: 'model-alpha' })]);
    expect(result.error.message).toMatch(/upstream down/);
  });

  it('peeks null before anything has ever asked', () => {
    expect(peekCodexModels()).toBeNull();
  });
});

describe('bench and readiness are independent', () => {
  it('does not clear a quota bench just because the account reads ready', async () => {
    // `ready` is weak evidence: a spent per-session budget, or a quota read that
    // merely FAILED, both land there. Clearing on it would unbench a still-spent
    // subscription on the Providers page's next 15s poll, forever.
    benchCodexTextTransport({ waitMs: 60_000, category: 'usage-limit', message: 'session budget spent' });

    const promise = getCodexAccountReadiness({ fresh: true });
    await handshake();
    await awaitRequest(child, 'account/read', { account: { type: 'chatgpt', planType: 'pro' } });
    await awaitRequest(child, 'account/rateLimits/read', { primary: { usedPercent: 60 } });

    await expect(promise).resolves.toMatchObject({ status: 'ready' });
    expect(getCodexTextTransportBench()).not.toBeNull();
  });

  it('clears the bench when the user signs out', async () => {
    benchCodexTextTransport({ waitMs: 60_000, category: 'auth-error', message: 'signed out' });

    const promise = codexLogout();
    await handshake();
    await awaitRequest(child, 'account/logout', {});
    await awaitRequest(child, 'account/read', null);
    await promise;

    expect(getCodexTextTransportBench()).toBeNull();
  });
});

describe('protocol errors that quote a credential', () => {
  it('scrubs the RPC message before it reaches a log or the HTTP response', async () => {
    const promise = listCodexModels();
    await handshake();
    await awaitRequest(child, 'model/list', (frame) =>
      child.replyError(frame, { code: -32000, message: 'refresh failed: access_token=sk-live-ABCDEFGH1234 expired' }));

    const result = await promise;
    expect(result.error.message).not.toMatch(/sk-live-ABCDEFGH1234/);
    expect(result.error.message).toContain('[redacted]');
  });
});

describe('progress hooks', () => {
  it('never streams a delta belonging to a different turn', async () => {
    const seen = [];
    const promise = runCodexTextTurn({ prompt: 'hi', onDelta: (d) => seen.push(d) });
    await handshake();
    await awaitRequest(child, 'thread/start', { thread: { id: 'thread-1' } });
    await awaitRequest(child, 'turn/start', { turn: { id: 'turn-1', items: [], status: 'inProgress' } });

    child.notify('item/agentMessage/delta', { threadId: 'thread-1', turnId: 'turn-1', delta: 'mine' });
    child.notify('item/agentMessage/delta', { threadId: 'thread-1', turnId: 'turn-2', delta: 'SOMEBODY ELSE' });
    child.notify('turn/completed', { threadId: 'thread-1', turn: { id: 'turn-1', items: [], status: 'completed' } });

    await expect(promise).resolves.toMatchObject({ text: 'mine' });
    expect(seen).toEqual(['mine']);
  });
});

describe('shutdown while a turn is live', () => {
  it('fails the turn instead of leaving it to time out, and never respawns the child', async () => {
    // `turn/start` already answered, so there is no pending RPC to reject — only
    // the teardown hook can settle this. If shutdown drops the live handle first,
    // the turn hangs for its full 5-minute deadline and its cleanup then spawns a
    // WHOLE NEW app-server just to interrupt a thread that no longer exists.
    const promise = runCodexTextTurn({ prompt: 'hi' });
    await handshake();
    await awaitRequest(child, 'thread/start', { thread: { id: 'thread-1' } });
    await awaitRequest(child, 'turn/start', { turn: { id: 'turn-1', items: [], status: 'inProgress' } });
    expect(spawn).toHaveBeenCalledTimes(1);

    // The expectation is attached BEFORE the shutdown, the way a real caller is
    // already awaiting its turn: shutdown now fails the turn synchronously, and
    // an unawaited rejection surfacing between here and the assertion would be
    // reported as unhandled.
    const rejected = expect(promise).rejects.toMatchObject({ code: CODEX_ERROR_CODES.exited });
    await stopCodexAppServer();
    await rejected;
    expect(spawn).toHaveBeenCalledTimes(1);
  });
});

describe('a catalog that will not stop paginating', () => {
  it('reports an error rather than caching a partial list as authoritative', async () => {
    // Caching a truncated catalog would replace a complete last-known-good list
    // with a partial one, and `error: null` would tell the client it is whole.
    const promise = listCodexModels();
    await handshake();
    for (let page = 0; page < 20; page += 1) {
      await awaitRequest(child, 'model/list', {
        data: [{ id: `model-${page}`, supportedReasoningEfforts: [] }], nextCursor: `page-${page + 1}`,
      });
    }

    const result = await promise;
    expect(result.models).toBeNull();
    expect(result.error.message).toMatch(/paginating/i);
    expect(peekCodexModels()).toBeNull();
  });
});

describe('peekCodexModelCatalog', () => {
  it('keeps never-fetched, fetched-empty, and failed apart for a picker', async () => {
    // A picker that cannot tell these three apart either offers an empty
    // dropdown to an offline user or claims a plan has no models (#6306).
    expect(peekCodexModelCatalog()).toEqual({ models: null, fetchedAt: null, error: null });

    const empty = listCodexModels();
    await handshake();
    await awaitRequest(child, 'model/list', { data: [] });
    await empty;
    expect(peekCodexModelCatalog()).toMatchObject({ models: [], error: null });
    expect(peekCodexModelCatalog().fetchedAt).toEqual(expect.any(Number));

    const failing = listCodexModels({ fresh: true });
    await awaitRequest(child, 'model/list', (frame) => child.replyError(frame, { code: -32603, message: 'catalog unavailable' }));
    await failing;
    // The last-known-good list survives, and the error says it is not authoritative.
    expect(peekCodexModelCatalog().models).toEqual([]);
    expect(peekCodexModelCatalog().error.message).toMatch(/catalog unavailable/);
    expect(peekCodexModelCatalog({ includeDiagnostics: false })).toMatchObject({
      models: [],
      error: { code: peekCodexModelCatalog().error.code, message: 'Codex model catalog check failed.' },
    });
  });
});

describe('shutdown racing a connect', () => {
  it('drops a handshake that lands mid-shutdown instead of leaving a dead handle', async () => {
    // The published handle would be a CLOSED one, and the next call would see
    // that and spawn a replacement — a fresh app-server started after the
    // graceful-shutdown hook already ran.
    const connecting = getCodexAccountReadiness({ fresh: true });
    let initialize = null;
    await vi.waitFor(() => { initialize = child.take('initialize'); expect(initialize).toBeTruthy(); });

    const stopping = stopCodexAppServer();
    child.reply(initialize, {});
    await stopping;

    await expect(connecting).resolves.toMatchObject({ status: 'unknown' });
    expect(spawn).toHaveBeenCalledTimes(1);
  });
});

describe('a new sign-in is a different account', () => {
  it('drops the cached model catalog when a login completes', async () => {
    // Otherwise account B is offered account A's models for up to the 10m TTL.
    const listing = listCodexModels();
    await handshake();
    await awaitRequest(child, 'model/list', { data: [{ id: 'model-alpha', supportedReasoningEfforts: [] }] });
    await listing;
    expect(peekCodexModels()).not.toBeNull();

    child.notify('account/login/completed', { loginId: 'other-client', success: true });

    expect(peekCodexModels()).toBeNull();
  });
});

describe('a thread start the app-server does not answer in time (#28559)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(console.log).mockRestore();
  });

  const replacementChild = () => {
    const next = makeChild();
    spawn.mockReturnValueOnce(child).mockReturnValueOnce(next);
    return next;
  };
  const sent = (method, ...children) => children.flatMap((c) => c.written).filter((f) => f.method === method);
  const complete = (target, id) => {
    target.notify('item/agentMessage/delta', { threadId: `thread-${id}`, turnId: `turn-${id}`, itemId: 'i1', delta: id });
    target.notify('turn/completed', { threadId: `thread-${id}`, turn: { id: `turn-${id}`, items: [], status: 'completed' } });
  };
  const startThread = async (target, id) => {
    await awaitRequest(target, 'thread/start', { thread: { id: `thread-${id}` } });
    await awaitRequest(target, 'turn/start', { turn: { id: `turn-${id}`, items: [], status: 'inProgress' } });
  };
  const ignore = async (target, method, ms) => {
    await awaitRequest(target, method, () => {});
    await vi.advanceTimersByTimeAsync(ms);
  };

  it.each([
    ['thread/start', 15_000],
    ['initialize', 20_000],
  ])('replaces the app-server after an unanswered %s and sends one turn', async (method, limit) => {
    const second = replacementChild();
    const promise = runCodexTextTurn({ prompt: 'review' });
    if (method !== 'initialize') await handshake();
    await ignore(child, method, limit);

    await awaitRequest(second, 'initialize', {});
    // The second try allows 60s, well past the first limit.
    await ignore(second, 'thread/start', 59_000);
    second.reply(second.lastRequest('thread/start'), { thread: { id: 'thread-b' } });
    await awaitRequest(second, 'turn/start', { turn: { id: 'turn-b', items: [], status: 'inProgress' } });
    complete(second, 'b');

    await expect(promise).resolves.toMatchObject({ text: 'b' });
    expect(child.kill).toHaveBeenCalled();
    expect(sent('turn/start', child, second)).toHaveLength(1);
  });

  it('reports the timeout after two unanswered tries, with no turn sent', async () => {
    const second = replacementChild();
    const promise = runCodexTextTurn({ prompt: 'review' });
    const outcome = expect(promise).rejects.toMatchObject({ code: CODEX_ERROR_CODES.timeout });
    await handshake();
    await ignore(child, 'thread/start', 15_000);
    await awaitRequest(second, 'initialize', {});
    await ignore(second, 'thread/start', 60_000);

    await outcome;
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(sent('turn/start', child, second)).toHaveLength(0);
  });

  it('never retries once turn/start has been sent', async () => {
    const promise = runCodexTextTurn({ prompt: 'review', timeoutMs: 1000 });
    const outcome = expect(promise).rejects.toMatchObject({ code: CODEX_ERROR_CODES.timeout });
    await handshake();
    await awaitRequest(child, 'thread/start', { thread: { id: 'thread-a' } });
    await ignore(child, 'turn/start', 1000);

    await outcome;
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(sent('thread/start', child)).toHaveLength(1);
    expect(sent('turn/start', child)).toHaveLength(1);
  });

  it('retries on a private child, leaving the connection that has an active turn alone', async () => {
    const second = replacementChild();
    const running = runCodexTextTurn({ prompt: 'first' });
    await handshake();
    await startThread(child, 'a');

    const retried = runCodexTextTurn({ prompt: 'second' });
    await ignore(child, 'thread/start', 15_000);
    await awaitRequest(second, 'initialize', {});
    await startThread(second, 'b');
    complete(second, 'b');

    await expect(retried).resolves.toMatchObject({ text: 'b' });
    expect(second.kill).toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
    complete(child, 'a');
    await expect(running).resolves.toMatchObject({ text: 'a' });
  });

  it('stops at once during the second try without interrupting the other turn', async () => {
    const second = replacementChild();
    const running = runCodexTextTurn({ prompt: 'first' });
    await handshake();
    await startThread(child, 'a');

    const controller = new AbortController();
    const stopped = runCodexTextTurn({ prompt: 'second', signal: controller.signal });
    await ignore(child, 'thread/start', 15_000);
    await awaitRequest(second, 'initialize', {});
    await awaitRequest(second, 'thread/start', () => {});
    controller.abort();

    await expect(stopped).rejects.toMatchObject({ code: CODEX_TURN_ERROR_CODES.turnInterrupted });
    expect(second.kill).toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
    expect(sent('turn/interrupt', child, second)).toHaveLength(0);
    expect(__codexActiveTurnCount()).toBe(1);
    complete(child, 'a');
    await expect(running).resolves.toMatchObject({ text: 'a' });
  });

  /** A turn live on `child`, and a second call whose retry has spawned `second`. */
  const retryBesideLiveTurn = async (options = {}) => {
    const second = replacementChild();
    const running = runCodexTextTurn({ prompt: 'first' });
    running.catch(() => {});
    await handshake();
    await startThread(child, 'a');
    const retried = runCodexTextTurn({ prompt: 'second', ...options });
    retried.catch(() => {});
    await ignore(child, 'thread/start', 15_000);
    return { second, running, retried };
  };

  it('kills a private child on a Stop before it has answered initialize', async () => {
    const controller = new AbortController();
    const { second, retried } = await retryBesideLiveTurn({ signal: controller.signal });
    await awaitRequest(second, 'initialize', () => {});
    controller.abort();

    await expect(retried).rejects.toMatchObject({ code: CODEX_TURN_ERROR_CODES.turnInterrupted });
    expect(second.kill).toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('closes a private child only after its interrupt is answered', async () => {
    const controller = new AbortController();
    const { second, retried } = await retryBesideLiveTurn({ signal: controller.signal });
    await awaitRequest(second, 'initialize', {});
    await startThread(second, 'b');
    controller.abort();
    await expect(retried).rejects.toMatchObject({ code: CODEX_TURN_ERROR_CODES.turnInterrupted });

    const interrupt = await awaitRequest(second, 'turn/interrupt', () => {});
    expect(second.kill).not.toHaveBeenCalled();
    second.reply(interrupt, {});
    await vi.advanceTimersByTimeAsync(0);
    expect(second.kill).toHaveBeenCalled();
  });

  it('reaps a private child at shutdown', async () => {
    const { second, running, retried } = await retryBesideLiveTurn();
    await awaitRequest(second, 'initialize', {});
    await startThread(second, 'b');

    await stopCodexAppServer();

    expect(second.kill).toHaveBeenCalled();
    await expect(retried).rejects.toMatchObject({ code: CODEX_ERROR_CODES.exited });
    await expect(running).rejects.toMatchObject({ code: CODEX_ERROR_CODES.exited });
  });

  it('gives the whole second try one 60s deadline', async () => {
    const second = replacementChild();
    const promise = runCodexTextTurn({ prompt: 'review' });
    let settled = false;
    const outcome = expect(promise.finally(() => { settled = true; })).rejects.toMatchObject({ code: CODEX_ERROR_CODES.timeout });
    await handshake();
    await ignore(child, 'thread/start', 15_000);
    const initialize = await awaitRequest(second, 'initialize', () => {});
    await vi.advanceTimersByTimeAsync(45_000);
    second.reply(initialize, {});
    await ignore(second, 'thread/start', 15_000);

    expect(settled).toBe(true);
    await outcome;
  });

  it('protects a connection another call is still opening its thread on', async () => {
    const second = replacementChild();
    const timedOut = runCodexTextTurn({ prompt: 'first' });
    await handshake();
    await ignore(child, 'thread/start', 10_000);
    const opening = runCodexTextTurn({ prompt: 'second' });
    const threadStart = await awaitRequest(child, 'thread/start', () => {});
    await vi.advanceTimersByTimeAsync(5_000);

    await awaitRequest(second, 'initialize', {});
    expect(child.kill).not.toHaveBeenCalled();
    await startThread(second, 'b');
    complete(second, 'b');
    await expect(timedOut).resolves.toMatchObject({ text: 'b' });
    child.reply(threadStart, { thread: { id: 'thread-a' } });
    await awaitRequest(child, 'turn/start', { turn: { id: 'turn-a', items: [], status: 'inProgress' } });
    complete(child, 'a');
    await expect(opening).resolves.toMatchObject({ text: 'a' });
  });

  it('releases the connection when a thread comes back with no id', async () => {
    const second = replacementChild();
    const broken = runCodexTextTurn({ prompt: 'first' });
    await handshake();
    await awaitRequest(child, 'thread/start', { thread: {} });
    await expect(broken).rejects.toMatchObject({ code: CODEX_ERROR_CODES.protocol });

    const promise = runCodexTextTurn({ prompt: 'second' });
    await ignore(child, 'thread/start', 15_000);
    await awaitRequest(second, 'initialize', {});
    // Nothing else holds the silent connection, so it is replaced.
    expect(child.kill).toHaveBeenCalled();
    await startThread(second, 'b');
    complete(second, 'b');
    await expect(promise).resolves.toMatchObject({ text: 'b' });
  });

  it('does not let a longer handshake limit inherit a shorter one in flight', async () => {
    const second = replacementChild();
    const short = connect();
    const shortOutcome = expect(short).rejects.toMatchObject({ code: CODEX_ERROR_CODES.timeout });
    const long = connect(60_000);
    long.catch(() => {});
    await ignore(child, 'initialize', 20_000);

    await shortOutcome;
    const initialize = await awaitRequest(second, 'initialize', () => {});
    // 40s remain of the longer caller's limit, twice the short handshake's.
    await vi.advanceTimersByTimeAsync(39_000);
    second.reply(initialize, {});
    await expect(long).resolves.toMatchObject({ closed: false });
  });

  it('logs no error for an interrupt that died with its app-server', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const controller = new AbortController();
    const promise = runCodexTextTurn({ prompt: 'review', signal: controller.signal });
    await handshake();
    await startThread(child, 'a');
    controller.abort();
    await expect(promise).rejects.toMatchObject({ code: CODEX_TURN_ERROR_CODES.turnInterrupted });
    await awaitRequest(child, 'turn/interrupt', () => {});

    child.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(0);

    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it('keeps the connection that a pending sign-in lives in', async () => {
    const second = replacementChild();
    const login = startCodexChatGptLogin();
    await handshake();
    await awaitRequest(child, 'account/login/start', { loginId: 'login-1', authUrl: 'https://auth.example.com/x' });
    await login;

    const promise = runCodexTextTurn({ prompt: 'review' });
    await ignore(child, 'thread/start', 15_000);
    await awaitRequest(second, 'initialize', {});
    await startThread(second, 'b');
    complete(second, 'b');

    await expect(promise).resolves.toMatchObject({ text: 'b' });
    expect(child.kill).not.toHaveBeenCalled();
  });
});
