import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const { providerRequest } = vi.hoisted(() => ({ providerRequest: vi.fn() }));

vi.mock('./internal/streamTransport.js', () => ({ requestProviderStream: providerRequest }));

// Passthrough, so the run-list tests can count metadata.json reads.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

const { createRunnerService } = await import('./runner.js');

describe('AI Toolkit runner service', () => {
const tempDirs = [];

afterEach(async () => {
    // Before restoreAllMocks: a spy restored while the clock is still faked is
    // reinstalled onto the faked globals, so the next test inherits a timer
    // that never fires. No-op when the test used real timers.
    vi.useRealTimers();
    vi.restoreAllMocks();
    providerRequest.mockReset();
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

const runReady = (overrides = {}) => ({
    id: 'ollama',
    name: 'Ollama',
    endpoint: 'http://localhost:11434/v1',
    defaultModel: 'llama3',
    ...overrides
  });

it('finalizes a Stop that lands before the response headers as canceled', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);

    // The provider never sends headers, so the abort rejects `fetch` itself and
    // the run finalizes through the non-OK branch rather than the stream reader.
    const fetch = vi.fn((_url, opts) => new Promise((_resolve, reject) => {
      const { signal } = opts;
      const fail = () => reject(signal.reason);
      if (signal.aborted) return fail();
      signal.addEventListener('abort', fail, { once: true });
    }));
    providerRequest.mockImplementation(fetch);

    const onRunFailed = vi.fn();
    const runner = createRunnerService({
      dataDir,
      hooks: { ensureProviderReady: async () => ({ success: true }), onRunFailed }
    });

    let done;
    const completed = new Promise((resolve) => { done = resolve; });
    // `fetch` never settles until the stop, so `executeApiRun` does not return
    // on its own — the run is registered synchronously before the first await.
    runner.executeApiRun({
      runId: 'run-stopped-early',
      provider: runReady(),
      model: null,
      prompt: 'hi',
      workspacePath: process.cwd(),
      screenshots: [],
      timeout: 600_000,
      onData: undefined,
      onComplete: (m) => done(m)
    }).catch(() => {});

    // Let the readiness hook resolve so the run is parked inside `fetch`.
    await Promise.resolve();
    expect(await runner.stopRun('run-stopped-early')).toBe(true);

    const metadata = await completed;
    expect(metadata).toMatchObject({
      success: false,
      canceled: true,
      errorCategory: 'canceled',
    });
    expect(onRunFailed).not.toHaveBeenCalled();
    expect(await runner.isRunActive('run-stopped-early')).toBe(false);
  });

// The stop marker is one-shot and describes only the run that was in flight
  // when Stop was pressed. A Stop that loses the race to the last chunk (it
  // lands while the final `read()` is still awaited, so the run is registered
  // but the success path has not released it yet) must neither retro-cancel
  // the answer that was delivered nor leak into a later run of the same id.
  it('drops a stop marker that lost the race to the final chunk', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);

    let runner;
    let stopDuringFinalRead = true;
    // Recorded, not asserted inline: a throw inside the reader would reject the
    // stream and be reported as a cancel/failure rather than a test failure.
    let stopAccepted = null;
    const frame = (text) => new TextEncoder()
      .encode(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n`);
    providerRequest.mockImplementation(vi.fn(async () => {
      let sent = false;
      return {
        ok: true,
        body: {
          getReader: () => ({
            read: async () => {
              if (sent) {
                // Stop lands inside the await boundary that precedes the
                // success finalizer, while `activeRuns` still holds the run.
                if (stopDuringFinalRead) {
                  stopDuringFinalRead = false;
                  stopAccepted = await runner.stopRun('run-reused');
                }
                return { done: true };
              }
              sent = true;
              return { done: false, value: frame('answer') };
            },
            cancel: async () => {}
          })
        }
      };
    }));

    const onRunFailed = vi.fn();
    runner = createRunnerService({
      dataDir,
      hooks: { ensureProviderReady: async () => ({ success: true }), onRunFailed }
    });

    const runOnce = async () => {
      let done;
      const completed = new Promise((resolve) => { done = resolve; });
      await runner.executeApiRun({
        runId: 'run-reused', provider: runReady(), model: null, prompt: 'hi',
        workspacePath: process.cwd(), screenshots: [], timeout: 600_000,
        onData: undefined, onComplete: (m) => done(m)
      });
      return completed;
    };

    // The chunk was already delivered, so the run is a success despite the Stop.
    const first = await runOnce();
    // The Stop really did land on a registered run — otherwise no marker was
    // ever set and the rest of this test would pass vacuously.
    expect(stopAccepted).toBe(true);
    expect(first).toMatchObject({ success: true });
    expect(first.canceled).toBeUndefined();

    // The stale marker must not make the next run of this id report canceled.
    const second = await runOnce();
    expect(second).toMatchObject({ success: true });
    expect(second.canceled).toBeUndefined();
    expect(onRunFailed).not.toHaveBeenCalled();
  });

// A `data:` frame is NOT guaranteed to arrive whole: the reader hands back
  // arbitrary byte-sized chunks, so a long frame — a
  // reasoning model's `delta.reasoning`, a big content burst — routinely
  // straddles two reads. Parsing per-chunk instead of per-LINE fed JSON.parse a
  // half frame and threw `Unterminated string in JSON at position 8064`,
  // failing a 220s NVIDIA NIM nemotron run with outputSize 0. Every other SSE
  // consumer in the tree already carries the remainder forward.
  it('reassembles a data frame split across two reads instead of failing the run', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const encoder = new TextEncoder();
    const frame = `data: ${JSON.stringify({ choices: [{ delta: { content: 'split-across-reads' } }] })}\n`;
    const cut = frame.indexOf('split') + 5;
    const chunks = [
      encoder.encode(frame.slice(0, cut)),
      encoder.encode(frame.slice(cut)),
      encoder.encode('data: [DONE]\n'),
    ];
    let i = 0;
    providerRequest.mockImplementation(vi.fn(async () => ({
      ok: true,
      body: { getReader: () => ({ read: async () => (i < chunks.length
        ? { done: false, value: chunks[i++] }
        : { done: true, value: undefined }) }) },
    })));
    const runner = createRunnerService({
      dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) },
    });
    let complete;
    const completed = new Promise(resolve => { complete = resolve; });

    await runner.executeApiRun({
      runId: 'run-split-frame', provider: runReady(), model: null, prompt: 'hi',
      workspacePath: process.cwd(), screenshots: [], onData: undefined, onComplete: complete,
    });
    const metadata = await completed;

    expect(metadata.success).toBe(true);
    expect(await readFile(join(dataDir, 'runs', 'run-split-frame', 'output.txt'), 'utf-8'))
      .toBe('split-across-reads');
  });

it('retains a streamed output-limit reason in completion and run metadata', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-finish-'));
    tempDirs.push(dataDir);
    const frames = ['data: {"choices":[{"delta":{"content":"{}"}}]}\n',
      'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n', 'data: [DONE]\n'];
    let index = 0;
    providerRequest.mockImplementation(vi.fn(async () => ({ ok: true, body: { getReader: () => ({
      read: async () => index < frames.length
        ? { done: false, value: new TextEncoder().encode(frames[index++]) } : { done: true },
    }) } })));
    const runner = createRunnerService({ dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) } });
    let complete;
    const completed = new Promise(resolve => { complete = resolve; });
    await runner.executeApiRun({ runId: 'run-finish', provider: runReady(), prompt: 'hi', onComplete: complete });
    expect(await completed).toMatchObject({ finishReason: 'length' });
    const metadata = JSON.parse(await readFile(join(dataDir, 'runs', 'run-finish', 'metadata.json'), 'utf8'));
    expect(metadata.finishReason).toBe('length');
  });

// Same boundary, one layer down: a multi-byte character cut in half by the
  // read boundary needs the decoder's own streaming carry, or it lands as U+FFFD.
  it('decodes a multi-byte character split across two reads', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const encoder = new TextEncoder();
    const frame = encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'café — 日本' } }] })}\n`);
    // Cut inside the 3-byte encoding of "—".
    const cut = frame.indexOf(0xe2) + 1;
    const chunks = [frame.slice(0, cut), frame.slice(cut), encoder.encode('data: [DONE]\n')];
    let i = 0;
    providerRequest.mockImplementation(vi.fn(async () => ({
      ok: true,
      body: { getReader: () => ({ read: async () => (i < chunks.length
        ? { done: false, value: chunks[i++] }
        : { done: true, value: undefined }) }) },
    })));
    const runner = createRunnerService({
      dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) },
    });
    let complete;
    const completed = new Promise(resolve => { complete = resolve; });

    await runner.executeApiRun({
      runId: 'run-split-utf8', provider: runReady(), model: null, prompt: 'hi',
      workspacePath: process.cwd(), screenshots: [], onData: undefined, onComplete: complete,
    });
    await completed;

    expect(await readFile(join(dataDir, 'runs', 'run-split-utf8', 'output.txt'), 'utf-8'))
      .toBe('café — 日本');
  });

// A CRLF transport leaves `\r` on every line; `[DONE]\r` missed the terminal
  // check and reached JSON.parse, and a trailing `\r` rode into the output text.
  it('tolerates CRLF frame separators', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const encoder = new TextEncoder();
    const chunks = [
      encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'crlf' } }] })}\r\n\r\n`),
      encoder.encode('data: [DONE]\r\n'),
    ];
    let i = 0;
    providerRequest.mockImplementation(vi.fn(async () => ({
      ok: true,
      body: { getReader: () => ({ read: async () => (i < chunks.length
        ? { done: false, value: chunks[i++] }
        : { done: true, value: undefined }) }) },
    })));
    const runner = createRunnerService({
      dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) },
    });
    let complete;
    const completed = new Promise(resolve => { complete = resolve; });

    await runner.executeApiRun({
      runId: 'run-crlf', provider: runReady(), model: null, prompt: 'hi',
      workspacePath: process.cwd(), screenshots: [], onData: undefined, onComplete: complete,
    });
    const metadata = await completed;

    expect(metadata.success).toBe(true);
    expect(await readFile(join(dataDir, 'runs', 'run-crlf', 'output.txt'), 'utf-8')).toBe('crlf');
  });

// A streamed reader over fixed frames, for the usage-negotiation tests below.
  const frameStream = (frames) => {
    let index = 0;
    return { getReader: () => ({ read: async () => (index < frames.length
      ? { done: false, value: new TextEncoder().encode(frames[index++]) }
      : { done: true, value: undefined }) }) };
  };

const runToCompletion = async (dataDir, runId, provider) => {
    const runner = createRunnerService({ dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) } });
    let complete;
    const completed = new Promise(resolve => { complete = resolve; });
    await runner.executeApiRun({ runId, provider, prompt: 'hi', onComplete: complete });
    await completed;
    return JSON.parse(await readFile(join(dataDir, 'runs', runId, 'metadata.json'), 'utf8'));
  };

// API runs have no CLI transcript, so without the provider's own terminal
  // usage frame every hub run was billed as a chars estimate (#21507).
  it('asks for include_usage and stamps the reported counts on the run', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-usage-'));
    tempDirs.push(dataDir);
    providerRequest.mockImplementation(vi.fn(async () => ({ ok: true, body: frameStream([
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'counted' } }] })}\n`,
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 9, prompt_tokens_details: { cached_tokens: 20 } } })}\n`,
      'data: [DONE]\n',
    ]) })));
    const metadata = await runToCompletion(dataDir, 'run-usage', runReady({ endpoint: 'http://localhost:11501/v1' }));
    expect(JSON.parse(providerRequest.mock.calls[0][1].body).stream_options).toEqual({ include_usage: true });
    expect(metadata).toMatchObject({
      success: true, selfContainedUsage: true,
      reportedUsage: { tokensIn: 100, tokensOut: 9, cacheReadTokens: 20, cacheWriteTokens: 0, source: 'measured' },
    });
  });

it('keeps the estimate when the stream reports no usage', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-usage-'));
    tempDirs.push(dataDir);
    providerRequest.mockImplementation(vi.fn(async () => ({ ok: true, body: frameStream([
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'uncounted' } }] })}\n`, 'data: [DONE]\n',
    ]) })));
    const metadata = await runToCompletion(dataDir, 'run-no-usage', runReady({ endpoint: 'http://localhost:11502/v1' }));
    expect(metadata.success).toBe(true);
    expect(metadata.reportedUsage).toBeUndefined();
  });

it('retries once without stream_options when the endpoint rejects it, and remembers', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-usage-'));
    tempDirs.push(dataDir);
    const provider = runReady({ endpoint: 'http://localhost:11503/v1' });
    providerRequest.mockImplementation(vi.fn(async (_url, { body }) => (JSON.parse(body).stream_options
      ? { ok: false, status: 400, text: async () => '{"error":"Unrecognized request argument supplied: stream_options"}' }
      : { ok: true, body: frameStream([`data: ${JSON.stringify({ choices: [{ delta: { content: 'plain' } }] })}\n`, 'data: [DONE]\n']) })));

    const first = await runToCompletion(dataDir, 'run-reject-1', provider);
    expect(first.success).toBe(true);
    expect(providerRequest.mock.calls.map(([, init]) => 'stream_options' in JSON.parse(init.body))).toEqual([true, false]);
    expect(await readFile(join(dataDir, 'runs', 'run-reject-1', 'output.txt'), 'utf-8')).toBe('plain');

    providerRequest.mockClear();
    const second = await runToCompletion(dataDir, 'run-reject-2', provider);
    expect(second.success).toBe(true);
    expect(providerRequest).toHaveBeenCalledTimes(1);
    expect('stream_options' in JSON.parse(providerRequest.mock.calls[0][1].body)).toBe(false);
  });

it('records a reported zero-token usage block as measured, not estimated', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-usage-'));
    tempDirs.push(dataDir);
    providerRequest.mockImplementation(vi.fn(async () => ({ ok: true, body: frameStream([
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'x' } }] })}\n`,
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 0, completion_tokens: 0 } })}\n`,
      'data: [DONE]\n',
    ]) })));
    const metadata = await runToCompletion(dataDir, 'run-zero-usage', runReady({ endpoint: 'http://localhost:11507/v1' }));
    expect(metadata.reportedUsage).toMatchObject({ tokensIn: 0, tokensOut: 0, source: 'measured' });
  });

it('keeps the last complete usage block over a later empty or partial one', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-usage-'));
    tempDirs.push(dataDir);
    providerRequest.mockImplementation(vi.fn(async () => ({ ok: true, body: frameStream([
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'x' } }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n`,
      `data: ${JSON.stringify({ choices: [], usage: {} })}\n`,
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 7 } })}\n`,
      'data: [DONE]\n',
    ]) })));
    const metadata = await runToCompletion(dataDir, 'run-partial-usage', runReady({ endpoint: 'http://localhost:11505/v1' }));
    expect(metadata.reportedUsage).toMatchObject({ tokensIn: 5, tokensOut: 2 });
  });

it('does not treat an unrelated 400 that echoes stream_options as a rejection of it', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-usage-'));
    tempDirs.push(dataDir);
    const provider = runReady({ endpoint: 'http://localhost:11506/v1' });
    providerRequest.mockImplementation(vi.fn(async () => ({ ok: false, status: 400,
      text: async () => '{"error":"model not found","request":{"stream_options":{"include_usage":true}}}' })));
    expect((await runToCompletion(dataDir, 'run-echo-1', provider)).success).toBe(false);
    expect(providerRequest).toHaveBeenCalledTimes(1);
    providerRequest.mockClear();
    await runToCompletion(dataDir, 'run-echo-2', provider);
    expect(JSON.parse(providerRequest.mock.calls[0][1].body).stream_options).toEqual({ include_usage: true });
  });

it('fails an unrelated 400 without a usage-free retry', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-usage-'));
    tempDirs.push(dataDir);
    providerRequest.mockImplementation(vi.fn(async () => ({ ok: false, status: 400, text: async () => 'model not found' })));
    const metadata = await runToCompletion(dataDir, 'run-bad-model', runReady({ endpoint: 'http://localhost:11504/v1' }));
    expect(metadata.success).toBe(false);
    expect(providerRequest).toHaveBeenCalledTimes(1);
    expect(metadata.error).toMatch(/model not found|400/);
  });

// One corrupt frame mid-stream must not throw away the tokens around it — the
  // old code let a single JSON.parse throw abort the whole run.
  it('skips an unparseable frame and keeps the surrounding output', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const encoder = new TextEncoder();
    const chunks = [
      encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'before ' } }] })}\n`),
      encoder.encode('data: {"choices":[{"delta":{"content":"oops\n'),
      encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'after' } }] })}\n`),
      encoder.encode('data: [DONE]\n'),
    ];
    let i = 0;
    providerRequest.mockImplementation(vi.fn(async () => ({
      ok: true,
      body: { getReader: () => ({ read: async () => (i < chunks.length
        ? { done: false, value: chunks[i++] }
        : { done: true, value: undefined }) }) },
    })));
    const runner = createRunnerService({
      dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) },
    });
    let complete;
    const completed = new Promise(resolve => { complete = resolve; });

    await runner.executeApiRun({
      runId: 'run-bad-frame', provider: runReady(), model: null, prompt: 'hi',
      workspacePath: process.cwd(), screenshots: [], onData: undefined, onComplete: complete,
    });
    const metadata = await completed;

    expect(metadata.success).toBe(true);
    expect(await readFile(join(dataDir, 'runs', 'run-bad-frame', 'output.txt'), 'utf-8'))
      .toBe('before after');
  });

// `data: ` with an empty payload is a keep-alive on some providers. It is not
  // a frame, so it must not reach the parse-failure log — which would otherwise
  // emit one line per heartbeat for the life of the stream.
  it('treats an empty data payload as a heartbeat, not an unparseable frame', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    const encoder = new TextEncoder();
    const chunks = [
      encoder.encode('data: \n\n'),
      encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'beat' } }] })}\n`),
      encoder.encode('data: [DONE]\n'),
    ];
    let i = 0;
    providerRequest.mockImplementation(vi.fn(async () => ({
      ok: true,
      body: { getReader: () => ({ read: async () => (i < chunks.length
        ? { done: false, value: chunks[i++] }
        : { done: true, value: undefined }) }) },
    })));
    const runner = createRunnerService({
      dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) },
    });
    let complete;
    const completed = new Promise(resolve => { complete = resolve; });

    await runner.executeApiRun({
      runId: 'run-heartbeat', provider: runReady(), model: null, prompt: 'hi',
      workspacePath: process.cwd(), screenshots: [], onData: undefined, onComplete: complete,
    });
    const metadata = await completed;

    expect(metadata.success).toBe(true);
    expect(await readFile(join(dataDir, 'runs', 'run-heartbeat', 'output.txt'), 'utf-8')).toBe('beat');
    expect(warn.mock.calls.flat().join(' ')).not.toContain('unparseable stream frame');
    warn.mockRestore();
  });

// A reasoning model streams `delta.reasoning` before any content, so a
  // mid-stream failure finds `output` empty and the real work sitting in
  // `reasoning`. The success path already falls back to it; the failure path
  // discarded it, which is how the NVIDIA NIM nemotron run lost 220s of
  // generation to `outputSize: 0`.
  it('salvages reasoning-only partial output when the stream fails mid-run', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const encoder = new TextEncoder();
    const chunks = [
      encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: 'thought so far' } }] })}\n`),
    ];
    let i = 0;
    providerRequest.mockImplementation(vi.fn(async () => ({
      ok: true,
      body: { getReader: () => ({ read: async () => (i < chunks.length
        ? { done: false, value: chunks[i++] }
        : Promise.reject(new Error('socket hang up'))) }) },
    })));
    const runner = createRunnerService({
      dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) },
    });
    let complete;
    const completed = new Promise(resolve => { complete = resolve; });

    await runner.executeApiRun({
      runId: 'run-reasoning-salvage', provider: runReady(), model: null, prompt: 'hi',
      workspacePath: process.cwd(), screenshots: [], onData: undefined, onComplete: complete,
    });
    const metadata = await completed;

    expect(metadata.success).toBe(false);
    expect(metadata.outputSize).toBeGreaterThan(0);
    expect(await readFile(join(dataDir, 'runs', 'run-reasoning-salvage', 'output.txt'), 'utf-8'))
      .toBe('thought so far');
  });

// A peer dropping the connection MID-BODY is the same transport family the
  // pre-header fetch already flattens, but the reader's rejection was
  // classified on `err.message` alone — `terminated`, with the code hidden on
  // `.cause`. It matched nothing, so the run persisted `errorCategory: null`,
  // which the host's cascade reads as UNKNOWN and escalates to a tier-4
  // investigation task instead of a bounded retry.
  it.each([
    ['a native socket error', Object.assign(new Error('aborted'), { code: 'ECONNRESET' })],
    ['a Fetch error with a nested cause', Object.assign(new TypeError('terminated'), {
      cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
    })],
  ])('classifies a mid-stream drop reported as %s as a network error', async (_kind, midStreamDrop) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const encoder = new TextEncoder();
    const chunks = [
      encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Here' } }] })}\n`),
    ];
    let i = 0;
    providerRequest.mockImplementation(vi.fn(async () => ({
      ok: true,
      body: { getReader: () => ({ read: async () => (i < chunks.length
        ? { done: false, value: chunks[i++] }
        : Promise.reject(midStreamDrop)) }) },
    })));
    const runner = createRunnerService({
      dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) },
    });
    let complete;
    const completed = new Promise(resolve => { complete = resolve; });

    await runner.executeApiRun({
      runId: 'run-midstream-drop', provider: runReady(), model: null, prompt: 'hi',
      workspacePath: process.cwd(), screenshots: [], onData: undefined, onComplete: complete,
    });
    const metadata = await completed;

    expect(metadata.success).toBe(false);
    expect(metadata.errorCategory).toBe('network-error');
    // The flattened chain, not the opaque outer message, is what the run record
    // and any investigation task quote.
    expect(metadata.error).toContain(midStreamDrop.cause?.code ?? midStreamDrop.code);
  });

// The hidden channel is named `reasoning_content` by NVIDIA NIM, vLLM and the
  // DeepSeek-R1-compatible servers — only OpenRouter-style endpoints say
  // `reasoning`. Reading the one name discarded every reasoning token from NIM
  // (`nvidia/nemotron-3.5-lightning-30b-a3b` sends 126 of 128 frames that way),
  // so the salvage below never fired and a cut-off run reported `outputSize: 0`
  // — indistinguishable from a provider that answered nothing.
  it.each([
    ['reasoning', 'openrouter-style'],
    ['reasoning_content', 'nvidia-nim/vllm-style'],
    ['thinking', 'llama.cpp-style'],
  ])('salvages a %s-named reasoning channel (%s)', async (field) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const encoder = new TextEncoder();
    const chunks = [
      encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { [field]: 'deliberating' } }] })}\n`),
      encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { [field]: ' some more' } }] })}\n`),
      encoder.encode('data: [DONE]\n'),
    ];
    let i = 0;
    providerRequest.mockImplementation(vi.fn(async () => ({
      ok: true,
      body: { getReader: () => ({ read: async () => (i < chunks.length
        ? { done: false, value: chunks[i++] }
        : { done: true }) }) },
    })));
    const runner = createRunnerService({
      dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) },
    });
    const onReasoningActivity = vi.fn();
    let complete;
    const completed = new Promise(resolve => { complete = resolve; });

    await runner.executeApiRun({
      runId: `run-reasoning-${field}`, provider: runReady(), model: null, prompt: 'hi',
      workspacePath: process.cwd(), screenshots: [], onReasoningActivity, onComplete: complete,
    });
    const metadata = await completed;

    expect(onReasoningActivity.mock.calls).toEqual([[]]);
    expect(metadata.usedReasoningAsFallback).toBe(true);
    expect(metadata.outputSize).toBeGreaterThan(0);
    expect(await readFile(join(dataDir, 'runs', `run-reasoning-${field}`, 'output.txt'), 'utf-8'))
      .toBe('deliberating some more');
  });

// The wall-clock ceiling is the THIRD terminal path, and the only one that
  // discarded the reasoning it cut off. A reasoning model spends its whole
  // budget in the hidden channel before the first content token, so a run the
  // timer ends has an empty `output` and minutes of generation in `reasoning`;
  // writing `output` alone stamped `outputSize: 0`, which reads downstream as
  // "the provider sent nothing" and escalates a healthy-but-slow model as dead.
  it('salvages streamed reasoning when the wall-clock timeout ends the run', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const encoder = new TextEncoder();
    // One reasoning frame, then a read that never settles — the timer wins.
    const frame = encoder.encode(
      `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'partial thinking' } }] })}\n`);
    let sent = false;
    providerRequest.mockImplementation(vi.fn(async () => ({
      ok: true,
      body: { getReader: () => ({ read: async () => {
        if (sent) return new Promise(() => {});
        sent = true;
        return { done: false, value: frame };
      } }) },
    })));
    const runner = createRunnerService({
      dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) },
    });
    let complete;
    const completed = new Promise(resolve => { complete = resolve; });

    await runner.executeApiRun({
      runId: 'run-timeout-reasoning', provider: runReady(), model: null, prompt: 'hi',
      workspacePath: process.cwd(), screenshots: [], timeout: 50,
      onData: undefined, onComplete: complete,
    });
    const metadata = await completed;

    expect(metadata).toMatchObject({ success: false, errorCategory: 'timeout' });
    // The salvage, not a zero-byte "provider said nothing" record.
    expect(metadata.outputSize).toBeGreaterThan(0);
    expect(metadata.hadReasoning).toBe(true);
    expect(metadata.usedReasoningAsFallback).toBe(true);
    expect(await readFile(join(dataDir, 'runs', 'run-timeout-reasoning', 'output.txt'), 'utf-8'))
      .toBe('partial thinking');
  });

// The timeout closure is built before the stream reader that fills
  // `reasoning`, so a timer that fires before the response arrives must not
  // read it through the temporal dead zone — a ReferenceError there would
  // abandon the finalizer and leak the very run slot the ceiling reclaims.
  it('finalizes a timeout that fires before any response, with no reasoning to salvage', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    providerRequest.mockImplementation(vi.fn(() => new Promise(() => {})));
    const runner = createRunnerService({
      dataDir, hooks: { ensureProviderReady: () => new Promise(() => {}) },
    });
    let complete;
    const completed = new Promise(resolve => { complete = resolve; });

    runner.executeApiRun({
      runId: 'run-timeout-pre-response', provider: runReady(), model: null, prompt: 'hi',
      workspacePath: process.cwd(), screenshots: [], timeout: 20,
      onData: undefined, onComplete: complete,
    });
    const metadata = await completed;

    expect(metadata).toMatchObject({ success: false, errorCategory: 'timeout' });
    expect(metadata.outputSize).toBe(0);
    expect(metadata.hadReasoning).toBe(false);
    expect(metadata.usedReasoningAsFallback).toBe(false);
    expect(await runner.isRunActive('run-timeout-pre-response')).toBe(false);
  });

// A SSE reader whose chunks arrive on the (fake) clock, so a test can hold a
  // stream open across the timeout bounds without sleeping. Rejects on abort
  // the way a real reader does, so a timer that wins the race still unwinds
  // `processStream` instead of leaving it parked on a read forever.
  const clockDrivenReader = ({ intervalMs, frames = Infinity, signal, delta = { content: 'tok' } }) => {
    const encoder = new TextEncoder();
    let sent = 0;
    return {
      read: () => new Promise((resolve, reject) => {
        const fail = () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
        if (signal?.aborted) return fail();
        signal?.addEventListener('abort', fail, { once: true });
        setTimeout(() => {
          if (signal?.aborted) return fail();
          if (sent >= frames) return resolve({ done: true, value: undefined });
          sent += 1;
          resolve({
            done: false,
            value: encoder.encode(`data: ${JSON.stringify({ choices: [{ delta }] })}\n`),
          });
        }, intervalMs);
      }),
      cancel: async () => {},
    };
  };

it('allows a silent unbounded inference to finish after a day and still supports Stop', async () => {
    vi.useFakeTimers();
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    let finishRead;
    providerRequest.mockImplementation(vi.fn(async (_url, { signal }) => ({ ok: true,
      body: { getReader: () => ({ read: () => new Promise((resolve, reject) => {
        finishRead = resolve;
        signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      }) }) },
    })));
    const runner = createRunnerService({ dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) } });
    let complete;
    const completed = new Promise(resolve => { complete = vi.fn(resolve); });
    const pending = runner.executeApiRun({ runId: 'unbounded', provider: runReady(), prompt: 'hi',
      workspacePath: process.cwd(), timeout: 0, absoluteTimeoutMs: 0, onComplete: complete });
    await vi.waitFor(() => expect(finishRead).toBeTypeOf('function'));
    await vi.advanceTimersByTimeAsync(86_400_000);
    expect(complete).not.toHaveBeenCalled();
    expect(await runner.isRunActive('unbounded')).toBe(true);
    finishRead({ done: true });
    await pending;
    await completed;
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ success: true }));

    let canceled;
    const canceledResult = new Promise(resolve => { canceled = vi.fn(resolve); });
    finishRead = undefined;
    const second = runner.executeApiRun({ runId: 'unbounded-stop', provider: runReady(), prompt: 'hi',
      workspacePath: process.cwd(), timeout: 0, absoluteTimeoutMs: 0, onComplete: canceled });
    await vi.waitFor(() => expect(finishRead).toBeTypeOf('function'));
    await vi.advanceTimersByTimeAsync(86_400_000);
    await runner.stopRun('unbounded-stop');
    finishRead({ done: true });
    await second;
    await canceledResult;
    expect(canceled).toHaveBeenCalledWith(expect.objectContaining({ canceled: true }));
    expect(await runner.isRunActive('unbounded-stop')).toBe(false);
  });

// The regression #7560 reports. A single wall-clock ceiling cannot tell a
  // provider that opened the stream and STALLED from one that is actively
  // streaming and simply needs longer, so both died at the same 300s — an
  // NVIDIA NIM nemotron run spending its whole budget in the hidden reasoning
  // channel was killed mid-generation while healthy and producing. Every chunk
  // must push the no-progress bound out, so a run that keeps producing outlives
  // that bound by any multiple.
  it('lets a steadily streaming run outlive the configured no-progress bound', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    vi.useFakeTimers();

    const FRAMES = 20;
    const INTERVAL_MS = 400;
    const STALL_MS = 1000;
    providerRequest.mockImplementation(vi.fn(async (_url, opts) => ({
      ok: true,
      body: { getReader: () => clockDrivenReader({ intervalMs: INTERVAL_MS, frames: FRAMES, signal: opts.signal }) },
    })));
    const runner = createRunnerService({
      dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) },
    });
    let complete;
    const completed = new Promise(resolve => { complete = resolve; });

    await runner.executeApiRun({
      runId: 'run-slow-stream', provider: runReady(), model: null, prompt: 'hi',
      workspacePath: process.cwd(), screenshots: [], timeout: STALL_MS,
      onData: undefined, onComplete: complete,
    });

    // 8000ms of streaming against a 1000ms no-progress bound: the old single
    // ceiling ended this run at 1000ms with `success: false`.
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * (FRAMES + 1));
    const metadata = await completed;

    expect(metadata).toMatchObject({ success: true, exitCode: 0 });
    expect(metadata.duration).toBeGreaterThan(STALL_MS);
    expect(await readFile(join(dataDir, 'runs', 'run-slow-stream', 'output.txt'), 'utf-8'))
      .toBe('tok'.repeat(FRAMES));
    expect(await runner.isRunActive('run-slow-stream')).toBe(false);
  });
});
