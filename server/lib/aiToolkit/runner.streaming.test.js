import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { closeLoopbackServer, startLoopbackServer } from '../testHelper.js';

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

const stubStreamingFetch = () => {
    const encoder = new TextEncoder();
    const chunks = [
      encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hi' } }] })}\n`),
      encoder.encode('data: [DONE]\n')
    ];
    let i = 0;
    const body = {
      getReader: () => ({
        read: async () => (i < chunks.length
          ? { done: false, value: chunks[i++] }
          : { done: true, value: undefined })
      })
    };
    const fetch = vi.fn(async () => ({ ok: true, body }));
    providerRequest.mockImplementation(fetch);
    return fetch;
  };

const runReady = (overrides = {}) => ({
    id: 'ollama',
    name: 'Ollama',
    endpoint: 'http://localhost:11434/v1',
    defaultModel: 'llama3',
    ...overrides
  });

// Ollama's `/v1/chat/completions` ignores `num_ctx` in every position, so a
  // configured window silently never applied and every long prompt was cut to
  // its ~2K-token tail. A run that asks for a window must reach `/api/chat`.
  const stubNdjsonFetch = (frames) => {
    const encoder = new TextEncoder();
    let i = 0;
    const fetch = vi.fn(async () => ({ ok: true, body: { getReader: () => ({
      read: async () => (i < frames.length
        ? { done: false, value: encoder.encode(frames[i++]) }
        : { done: true, value: undefined }),
    }) } }));
    providerRequest.mockImplementation(fetch);
    return fetch;
  };

const nativeResponseSchema = { type: 'object', properties: { answer: { type: 'string' } } };

it.each([
    { responseFormat: { type: 'json_object' }, format: 'json' },
    { responseFormat: { type: 'json_schema', json_schema: { name: 'answer', schema: nativeResponseSchema } }, format: nativeResponseSchema },
  ])('forwards $responseFormat.type to native /api/chat', async ({ responseFormat, format }) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const fetch = stubNdjsonFetch(['{"message":{"content":"{}"},"done":true,"done_reason":"stop"}\n']);
    const runner = createRunnerService({ dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) } });
    const { promise, resolve } = Promise.withResolvers();

    await runner.executeApiRun({
      runId: 'run-native-structured', provider: runReady({ numCtx: 32768 }),
      model: null, prompt: 'hi', workspacePath: process.cwd(), screenshots: [], responseFormat, onComplete: resolve,
    });

    expect(await promise).toMatchObject({ success: true, finishReason: 'stop' });
    expect(fetch.mock.calls[0][0]).toBe('http://localhost:11434/api/chat');
    const body = JSON.parse(fetch.mock.calls[0][1].body);
    expect(body).toHaveProperty('format', format);
    expect(body).not.toHaveProperty('response_format');
  });

it('sends a supported effort as the Ollama thinking level over the provider boolean', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const fetch = stubNdjsonFetch([`${JSON.stringify({ message: { role: 'assistant', content: 'ok' }, done: true, done_reason: 'stop' })}\n`]);
    const runner = createRunnerService({ dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) } });
    let complete;
    const completed = new Promise((resolve) => { complete = resolve; });

    await runner.executeApiRun({
      runId: 'run-think-level', provider: runReady({ numCtx: 16384, thinking: true }), model: 'inkling-2-mini:26b-a5b-nvfp4', effort: 'low',
      prompt: 'hi', workspacePath: process.cwd(), screenshots: [], onData: undefined, onComplete: complete,
    });

    expect(await completed).toMatchObject({ success: true });
    expect(JSON.parse(fetch.mock.calls[0][1].body).think).toBe('low');
  });

it('sends an MTPLX Inkling effort as a chat-template kwarg beside the output-token cap', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const fetch = stubStreamingFetch();
    const runner = createRunnerService({ dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) } });
    let complete;
    const completed = new Promise((resolve) => { complete = resolve; });

    await runner.executeApiRun({
      runId: 'run-mtplx-effort',
      provider: runReady({ id: 'mtplx', endpoint: 'http://localhost:8000/v1', mtplxBacked: true, thinking: true }),
      model: 'Youssofal/Inkling-2-Mini-MTPLX-Optimized-Speed', effort: 'low', maxTokens: 512,
      prompt: 'hi', workspacePath: process.cwd(), screenshots: [], onData: undefined, onComplete: complete,
    });

    expect(await completed).toMatchObject({ success: true });
    const body = JSON.parse(fetch.mock.calls[0][1].body);
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: true, reasoning_effort: 'low' });
    expect(body.max_tokens).toBe(512);
    expect(body).not.toHaveProperty('think');
  });

it('fails an Ollama native run whose stream reports an error frame', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    stubNdjsonFetch([`${JSON.stringify({ error: 'model runner has unexpectedly stopped' })}\n`]);
    const runner = createRunnerService({ dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) } });
    let complete;
    const completed = new Promise((resolve) => { complete = resolve; });

    await runner.executeApiRun({
      runId: 'run-numctx-error', provider: runReady({ numCtx: 16384 }), model: null, prompt: 'hi',
      workspacePath: process.cwd(), screenshots: [], onData: undefined, onComplete: complete,
    });

    const result = await completed;
    expect(result.success).toBe(false);
    expect(result.error).toContain('model runner has unexpectedly stopped');
  });

// Inkling 2 opened a native tool frame headed by the prompt's own JSON key
  // (`toolCalls`) mid-reply; Ollama's parser rejected it. That is one malformed
  // response, so the run must carry a schema/type category rather than UNKNOWN,
  // which benched the whole Ollama provider and escalated to an investigation.
  it('classifies an Ollama native stream rejection of model tool markup as parse-error', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    stubNdjsonFetch([
      `${JSON.stringify({ message: { role: 'assistant', content: 'I will check local chat.' }, done: false })}\n`,
      `${JSON.stringify({ error: 'invalid Inkling2 tool name "eidoverse.chat" for header "toolCalls"' })}\n`,
    ]);
    const runner = createRunnerService({ dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) } });
    let complete;
    const completed = new Promise((resolve) => { complete = resolve; });

    await runner.executeApiRun({
      runId: 'run-numctx-tool-markup', provider: runReady({ numCtx: 16384 }), model: null, prompt: 'hi',
      workspacePath: process.cwd(), screenshots: [], onData: undefined, onComplete: complete,
    });

    const result = await completed;
    expect(result).toMatchObject({ success: false, errorCategory: 'parse-error' });
    expect(result.errorAnalysis).toMatchObject({ hasError: true, category: 'parse-error' });
  });

it('keeps a non-Ollama endpoint with numCtx on /chat/completions and sends it no num_ctx', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const fetch = stubStreamingFetch();
    const runner = createRunnerService({ dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) } });
    let done;
    const completed = new Promise((resolve) => { done = resolve; });
    await runner.executeApiRun({
      runId: 'run-llama-numctx',
      provider: runReady({ id: 'llama', endpoint: 'http://127.0.0.1:5568/v1', llamaBacked: true, numCtx: 16384 }),
      model: null, prompt: 'hi', workspacePath: process.cwd(), screenshots: [], onData: undefined, onComplete: () => done(),
    });
    await completed;

    expect(fetch.mock.calls[0][0]).toBe('http://127.0.0.1:5568/v1/chat/completions');
    const body = JSON.parse(fetch.mock.calls[0][1].body);
    expect(body.num_ctx).toBeUndefined();
    expect(body.options).toBeUndefined();
  });

it('sends configured Ollama temperature and thinking mode', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const fetch = stubStreamingFetch();
    const runner = createRunnerService({ dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) } });
    let done;
    const completed = new Promise((resolve) => { done = resolve; });
    await runner.executeApiRun({ runId: 'run-ollama-options', provider: runReady({ temperature: 0.6, thinking: false }), model: null, prompt: 'hi', workspacePath: process.cwd(), screenshots: [], onData: undefined, onComplete: () => done() });
    await completed;

    expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ temperature: 0.6, think: false });
  });

it('sends llama.cpp its temperature/top_p and routes thinking through the chat template', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const fetch = stubStreamingFetch();
    const runner = createRunnerService({ dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) } });
    let done;
    const completed = new Promise((resolve) => { done = resolve; });
    await runner.executeApiRun({
      runId: 'run-llama-options',
      // A llama.cpp endpoint, so the ollama-shaped `think` flag would be dropped.
      provider: runReady({ id: 'llama', endpoint: 'http://127.0.0.1:5568/v1', llamaBacked: true, temperature: 0.2, topP: 0.9, thinking: true }),
      model: null, prompt: 'hi', workspacePath: process.cwd(), screenshots: [], onData: undefined, onComplete: () => done(),
    });
    await completed;

    const body = JSON.parse(fetch.mock.calls[0][1].body);
    expect(body).toMatchObject({ temperature: 0.2, top_p: 0.9, chat_template_kwargs: { enable_thinking: true } });
    expect(body.think).toBeUndefined();
  });

it('sends a vLLM endpoint its temperature/top_p and routes thinking through the chat template', async () => {
    // No vLLM `api` preset ships (the container is reached through the OpenCode
    // wrappers), but the guard here mirrors `generationControlsFor` on the
    // client — which now offers the controls — so a hand-built endpoint record
    // must not be the one place they are silently dropped again (#4765).
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const fetch = stubStreamingFetch();
    const runner = createRunnerService({ dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) } });
    let done;
    const completed = new Promise((resolve) => { done = resolve; });
    await runner.executeApiRun({
      runId: 'run-vllm-options',
      provider: runReady({ id: 'vllm', endpoint: 'http://127.0.0.1:18020/v1', vllmBacked: true, temperature: 0.7, topP: 0.9, thinking: false }),
      model: null, prompt: 'hi', workspacePath: process.cwd(), screenshots: [], onData: undefined, onComplete: () => done(),
    });
    await completed;

    const body = JSON.parse(fetch.mock.calls[0][1].body);
    expect(body).toMatchObject({ temperature: 0.7, top_p: 0.9, chat_template_kwargs: { enable_thinking: false } });
    expect(body.think).toBeUndefined();
  });

it('sends a cloud provider no sampling fields at all', async () => {
    // Widening the editor must not start re-shaping hosted models' output.
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const fetch = stubStreamingFetch();
    const runner = createRunnerService({ dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) } });
    let done;
    const completed = new Promise((resolve) => { done = resolve; });
    await runner.executeApiRun({
      runId: 'run-cloud-options',
      provider: runReady({ id: 'openai', endpoint: 'https://api.example.com/v1', temperature: 0.6, topP: 0.9, thinking: true }),
      model: null, prompt: 'hi', workspacePath: process.cwd(), screenshots: [], onData: undefined, onComplete: () => done(),
    });
    await completed;

    const body = JSON.parse(fetch.mock.calls[0][1].body);
    expect(body.temperature).toBeUndefined();
    expect(body.top_p).toBeUndefined();
    expect(body.think).toBeUndefined();
  });

it('omits num_ctx when the provider does not set it', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const fetch = stubStreamingFetch();

    const runner = createRunnerService({
      dataDir,
      hooks: { ensureProviderReady: async () => ({ success: true }) }
    });
    let done;
    const completed = new Promise((resolve) => { done = resolve; });
    await runner.executeApiRun({ runId: 'run-no-numctx', provider: runReady(), model: null, prompt: 'hi', workspacePath: process.cwd(), screenshots: [], onData: undefined, onComplete: () => done() });
    await completed;

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe('http://localhost:11434/v1/chat/completions');
    expect('num_ctx' in JSON.parse(fetch.mock.calls[0][1].body)).toBe(false);
  });

it('retries a transient gateway response before the API stream starts', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const cancel = vi.fn(async () => {});
    const encoder = new TextEncoder();
    const chunks = [encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n')];
    let index = 0;
    const fetch = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 503, body: { cancel } })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: { getReader: () => ({ read: async () => index < chunks.length
          ? { done: false, value: chunks[index++] }
          : { done: true } }) },
      });
    providerRequest.mockImplementation(fetch);

    const runner = createRunnerService({
      dataDir,
      hooks: { ensureProviderReady: async () => ({ success: true }) },
    });
    let done;
    const completed = new Promise((resolve) => { done = resolve; });
    await runner.executeApiRun({
      runId: 'run-pre-header-retry', provider: runReady(), model: null,
      prompt: 'hi', workspacePath: process.cwd(), screenshots: [],
      onData: undefined, onComplete: (metadata) => done(metadata),
    });

    await expect(completed).resolves.toMatchObject({ success: true });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledOnce();
  });

it('anchors relative screenshot refs under screenshotsDir so `../` traversal cannot escape it', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    const screenshotsDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-shots-'));
    const secretsDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-secret-'));
    tempDirs.push(dataDir, screenshotsDir, secretsDir);

    // A legitimate in-dir screenshot, plus a secret sitting one level up that a
    // relative `../`-traversal would try to read off disk.
    await writeFile(join(screenshotsDir, 'valid.png'), 'PNGDATA');
    await writeFile(join(secretsDir, 'secret.png'), 'TOPSECRET');

    const fetch = stubStreamingFetch();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const runner = createRunnerService({
      dataDir,
      screenshotsDir,
      hooks: { ensureProviderReady: async () => ({ success: true }) }
    });

    let done;
    const completed = new Promise((resolve) => { done = resolve; });
    await runner.executeApiRun({
      runId: 'run-screenshot-guard',
      provider: runReady(),
      model: null,
      prompt: 'describe these',
      workspacePath: process.cwd(),
      // The loader applies basename() to relative refs, so this `../`-traversal
      // collapses to `secret.png` under screenshotsDir (absent there) instead of
      // reading the real sibling file it points at.
      screenshots: ['valid.png', `../${basename(secretsDir)}/secret.png`],
      onData: undefined,
      onComplete: () => done()
    });
    await completed;

    expect(fetch).toHaveBeenCalledTimes(1);
    const sentContent = JSON.parse(fetch.mock.calls[0][1].body).messages[0].content;
    const imageParts = sentContent.filter((p) => p.type === 'image_url');
    // Only the valid in-dir screenshot is forwarded; the traversal entry
    // collapses to a basename that isn't present in screenshotsDir and is
    // skipped.
    expect(imageParts).toHaveLength(1);
    expect(imageParts[0].image_url.url.startsWith('data:image/png;base64,')).toBe(true);
    // The secret file's contents are never base64-encoded into the payload.
    const secretB64 = Buffer.from('TOPSECRET').toString('base64');
    expect(JSON.stringify(sentContent)).not.toContain(secretB64);

    errSpy.mockRestore();
  });

it('times out a hung API run: aborts the fetch and releases activeRuns', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);

    // Simulate a provider that opens the stream then stalls forever — the
    // reader only settles when the run's AbortController fires. Without the
    // wall-clock timeout this would hold `activeRuns` open indefinitely.
    const fetch = vi.fn(async (_url, opts) => {
      const { signal } = opts;
      const body = {
        getReader: () => ({
          read: () => new Promise((_resolve, reject) => {
            const fail = () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
            if (signal.aborted) return fail();
            signal.addEventListener('abort', fail, { once: true });
          }),
          cancel: async () => {}
        })
      };
      return { ok: true, body };
    });
    providerRequest.mockImplementation(fetch);

    const runner = createRunnerService({
      dataDir,
      hooks: { ensureProviderReady: async () => ({ success: true }) }
    });

    let done;
    const completed = new Promise((resolve) => { done = resolve; });
    await runner.executeApiRun({
      runId: 'run-timeout',
      absoluteTimeoutMs: 1000, // a true stall still outranks a later caller cap
      provider: runReady(),
      model: null,
      prompt: 'hi',
      workspacePath: process.cwd(),
      screenshots: [],
      timeout: 20,
      onData: undefined,
      onComplete: (m) => done(m)
    });

    // The stream is still hanging, so the run is active until the timer fires.
    expect(await runner.isRunActive('run-timeout')).toBe(true);

    const metadata = await completed;
    // Timeout aborted the run, and the slot is released — not leaked.
    expect(await runner.isRunActive('run-timeout')).toBe(false);
    // The failure is classified as a timeout, not the AbortError's UNKNOWN/HTTP 0.
    expect(metadata).toMatchObject({ success: false, errorCategory: 'timeout' });
    expect(metadata.error).toMatch(/timed out/i);
    // Hosts read `errorAnalysis`, not `errorCategory` — with only the latter set,
    // every API timeout reached the host's failure hook as an uncategorized
    // failure and was escalated for investigation instead of read as a timeout.
    expect(metadata.errorAnalysis).toMatchObject({ hasError: true, category: 'timeout' });
    // Which of the two ceilings ended it. A provider that went quiet is a
    // bench candidate; one that outran the absolute cap while producing is not,
    // so the host's classifier must be able to tell them apart without prose.
    expect(metadata.timeoutBound).toBe('stall');
    expect(metadata.timeoutOrigin).toBeUndefined();
    expect(metadata.error).toMatch(/no stream progress/i);
  });

it('runs a provider completion through the native streaming transport', async () => {
    const { requestProviderStream } = await vi.importActual('./internal/streamTransport.js');
    providerRequest.mockImplementation(requestProviderStream);
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const received = vi.fn();
    const server = await startLoopbackServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      received(req.method, req.url, JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: {"choices":[{"delta":{"content":"streamed reply"}}]}\n\ndata: [DONE]\n\n');
    });
    try {
      const endpoint = `http://127.0.0.1:${server.address().port}/v1`;
      const provider = runReady({ id: 'example', name: 'Example', endpoint });
      const runner = createRunnerService({ dataDir, providerService: {} });
      const prompt = 'Test the transport';
      const { runId } = await runner.createRun({ providerId: provider.id, provider, prompt });
      const settled = Promise.withResolvers();
      await runner.executeApiRun({ runId, provider, prompt, onSettled: settled.resolve });
      await settled.promise;
      expect(received).toHaveBeenCalledExactlyOnceWith('POST', '/v1/chat/completions', expect.objectContaining({
        stream: true,
        messages: [{ role: 'user', content: prompt }],
      }));
      await expect(runner.getRunOutput(runId)).resolves.toBe('streamed reply');
    } finally {
      server.closeAllConnections();
      await closeLoopbackServer(server);
    }
  });

// #21579: after the run's abort destroys the socket, the reader's cancel()
  // rejects with that stored abort. That is the teardown the run asked for,
  // not a failed save, so the host's maintenance reservation must still clear.
  it.each([
    ['a stall timeout', { timeout: 50 }, null, { success: false, errorCategory: 'timeout', timeoutBound: 'stall' }],
    ['an explicit stop', { timeout: 60_000 }, runner => runner.stopRun('loopback-stall'), { success: false }],
  ])('releases the host reservation after %s aborts a stalled loopback stream', async (_label, options, stop, verdict) => {
    const { requestProviderStream } = await vi.importActual('./internal/streamTransport.js');
    providerRequest.mockImplementation(requestProviderStream);
    const { createMaintenanceAdmission } = await import('../maintenanceAdmission.js');
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const socketClosed = Promise.withResolvers();
    const headersSent = Promise.withResolvers();
    const server = await startLoopbackServer((req, res) => {
      req.resume();
      res.on('close', socketClosed.resolve);
      // Headers flushed, then nothing: the stream never yields a byte.
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.flushHeaders();
      headersSent.resolve();
    });
    const errSpy = vi.spyOn(console, 'error');
    try {
      const endpoint = `http://127.0.0.1:${server.address().port}/v1`;
      const provider = runReady({ id: 'example', name: 'Example', endpoint });
      const runner = createRunnerService({ dataDir, providerService: {} });
      await mkdir(join(dataDir, 'runs', 'loopback-stall'), { recursive: true });
      await writeFile(join(dataDir, 'runs', 'loopback-stall', 'metadata.json'), '{}');
      // The PortOS host wrapper (server/services/bootstrap/servicesPhase.js).
      const admission = createMaintenanceAdmission(join(dataDir, 'maintenance'), { lockRetryDelayMs: 0 });
      const permit = admission.admit('api-run', 'loopback-stall', { continuation: true });
      const persistenceFailure = vi.fn(() => permit.markUnsettled());
      const settled = Promise.withResolvers();
      const completed = Promise.withResolvers();
      // Let the real HTTP exchange reach the stalled reader before advancing the deadline.
      if (!stop) vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await permit.run(() => runner.executeApiRun({ runId: 'loopback-stall', provider, prompt: 'hi', ...options,
        onComplete: completed.resolve, onPersistenceFailure: persistenceFailure,
        onSettled: () => permit.finish().then(settled.resolve, settled.reject) }));
      expect(admission.status().blockers).toEqual([expect.objectContaining({ kind: 'api-run', resource: 'loopback-stall' })]);
      await headersSent.promise;
      if (stop) await stop(runner);
      else await vi.advanceTimersByTimeAsync(options.timeout);

      expect(await completed.promise).toMatchObject(verdict);
      await settled.promise;
      await socketClosed.promise;
      expect(JSON.parse(await readFile(join(dataDir, 'runs', 'loopback-stall', 'metadata.json'), 'utf8'))).toMatchObject(verdict);
      expect(persistenceFailure).not.toHaveBeenCalled();
      expect(admission.status().blockers).toEqual([]);
      expect(errSpy.mock.calls.flat().join('\n')).not.toMatch(/reader cleanup failed/);
    } finally {
      if (!stop) vi.useRealTimers();
      server.closeAllConnections();
      await closeLoopbackServer(server);
    }
  });

it('bounds a run whose provider-readiness hook never resolves (fetch never reached)', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);

    // ensureProviderReady hangs forever — the run never reaches the abortable
    // fetch, so aborting the controller alone can't release the slot. The
    // wall-clock timer must finalize the run independently.
    const fetch = vi.fn();
    providerRequest.mockImplementation(fetch);
    const runner = createRunnerService({
      dataDir,
      hooks: { ensureProviderReady: () => new Promise(() => {}) }
    });

    let done;
    const completed = new Promise((resolve) => { done = resolve; });
    // Do NOT await the run promise — with a readiness hook that never resolves,
    // `executeApiRun` never returns. `activeRuns.set` runs synchronously before
    // the first await, so the slot is already occupied; completion comes only
    // from the wall-clock timer via onComplete.
    runner.executeApiRun({
      runId: 'run-hung-setup',
      provider: runReady(),
      model: null,
      prompt: 'hi',
      workspacePath: process.cwd(),
      screenshots: [],
      timeout: 20,
      onData: undefined,
      onComplete: (m) => done(m)
    }).catch(() => {});

    expect(await runner.isRunActive('run-hung-setup')).toBe(true);
    const metadata = await completed;
    expect(fetch).not.toHaveBeenCalled();
    expect(await runner.isRunActive('run-hung-setup')).toBe(false);
    expect(metadata).toMatchObject({ success: false, errorCategory: 'timeout' });
  });

// A Stop of an API run reaches the finalizer as Node's bare
  // `AbortError: This operation was aborted` — a string no error pattern
  // matches. Classified as UNKNOWN it fired the host's failure hook, which
  // escalates to a tier-4 investigation task: a post-mortem over a human
  // pressing Stop. CLI/TUI runs already finalize a Stop as `canceled`.
  it('finalizes a mid-stream Stop as canceled, without firing the failure hook', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);

    const fetch = vi.fn(async (_url, opts) => {
      const { signal } = opts;
      return {
        ok: true,
        body: {
          getReader: () => ({
            read: () => new Promise((_resolve, reject) => {
              // Check that a bare abort without a reason still counts as a
              // user cancel when Stop initiated it.
              const fail = () => reject(signal.reason);
              if (signal.aborted) return fail();
              signal.addEventListener('abort', fail, { once: true });
            }),
            cancel: async () => {}
          })
        }
      };
    });
    providerRequest.mockImplementation(fetch);

    const onRunFailed = vi.fn();
    const onRunCanceled = vi.fn();
    const runner = createRunnerService({
      dataDir,
      hooks: { ensureProviderReady: async () => ({ success: true }), onRunFailed, onRunCanceled }
    });

    let done;
    const completed = new Promise((resolve) => { done = resolve; });
    await runner.executeApiRun({
      runId: 'run-stopped',
      provider: runReady(),
      model: null,
      prompt: 'hi',
      workspacePath: process.cwd(),
      screenshots: [],
      // Far beyond the test's lifetime, so a timeout can't be what finalizes it.
      timeout: 600_000,
      onData: undefined,
      onComplete: (m) => done(m)
    });

    expect(await runner.stopRun('run-stopped')).toBe(true);

    const metadata = await completed;
    expect(metadata).toMatchObject({
      success: false,
      canceled: true,
      completionReason: 'canceled',
      errorCategory: 'canceled',
    });
    // A cancellation is evidence about the operator, not the provider: no
    // failure hook, so nothing benches the provider or escalates a task.
    expect(onRunFailed).not.toHaveBeenCalled();
    expect(onRunCanceled).toHaveBeenCalledWith({ runId: 'run-stopped' });
    expect(await runner.isRunActive('run-stopped')).toBe(false);
    // Persisted too — /runs replays the record, not the in-memory result.
    const persisted = JSON.parse(await readFile(join(dataDir, 'runs', 'run-stopped', 'metadata.json'), 'utf-8'));
    expect(persisted).toMatchObject({ canceled: true, errorCategory: 'canceled' });
  });

// A reasoning model sends nearly its whole budget as `reasoning_content`
  // before the first content token, so a Stop mid-generation had `output` empty
  // and minutes of real generation sitting in `reasoning`. The cancel path
  // persisted `output` alone and stamped `outputSize: 0`, discarding all of it
  // and making a productive run read downstream as "the provider sent nothing".
  // That is how 16 NVIDIA NIM nemotron runs killed by promptRunner's mis-armed
  // backstop looked like dead-provider records instead of healthy streams
  // (#7665). The success/timeout/mid-stream-throw paths already salvage it.
  it('salvages reasoning as the output when a reasoning-only stream is stopped', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);

    const frame = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
    let sentReasoning = false;
    const fetch = vi.fn(async (_url, opts) => {
      const { signal } = opts;
      return {
        ok: true,
        body: {
          getReader: () => ({
            read: () => {
              // One reasoning frame, then park until the Stop aborts us.
              if (!sentReasoning) {
                sentReasoning = true;
                return Promise.resolve({
                  done: false,
                  value: new TextEncoder().encode(
                    frame({ choices: [{ delta: { reasoning_content: 'deliberating at length' } }] })
                  ),
                });
              }
              return new Promise((_resolve, reject) => {
                const fail = () => reject(signal.reason);
                if (signal.aborted) return fail();
                signal.addEventListener('abort', fail, { once: true });
              });
            },
            cancel: async () => {}
          })
        }
      };
    });
    providerRequest.mockImplementation(fetch);

    const onRunFailed = vi.fn();
    const runner = createRunnerService({
      dataDir,
      hooks: { ensureProviderReady: async () => ({ success: true }), onRunFailed }
    });

    let done;
    const completed = new Promise((resolve) => { done = resolve; });
    await runner.executeApiRun({
      runId: 'run-stopped-reasoning',
      provider: runReady(),
      model: null,
      prompt: 'hi',
      workspacePath: process.cwd(),
      screenshots: [],
      timeout: 600_000,
      onData: undefined,
      onComplete: (m) => done(m)
    });

    expect(await runner.stopRun('run-stopped-reasoning')).toBe(true);

    const metadata = await completed;
    expect(metadata).toMatchObject({
      canceled: true,
      errorCategory: 'canceled',
      hadReasoning: true,
      usedReasoningAsFallback: true,
    });
    expect(metadata.outputSize).toBeGreaterThan(0);
    // A cancel is still not a provider failure, salvage or no salvage.
    expect(onRunFailed).not.toHaveBeenCalled();
    const persisted = await readFile(join(dataDir, 'runs', 'run-stopped-reasoning', 'output.txt'), 'utf-8');
    expect(persisted).toBe('deliberating at length');
  });

  it('blocks a keyless api provider pointed at a cloud-metadata endpoint before opening a stream', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const fetch = stubStreamingFetch();
    const ensureProviderReady = vi.fn(async () => ({ success: true }));
    const runner = createRunnerService({ dataDir, hooks: { ensureProviderReady } });
    const { promise, resolve } = Promise.withResolvers();

    await runner.executeApiRun({
      runId: 'run-keyless-imds',
      provider: runReady({ id: 'keyless-imds', endpoint: 'http://169.254.169.254/latest/meta-data', apiKey: '' }),
      model: 'test-model',
      prompt: 'hi',
      workspacePath: process.cwd(),
      screenshots: [],
      onComplete: resolve,
    });

    const result = await promise;
    expect(result.success).toBe(false);
    expect(result.error).toContain('Endpoint blocked');
    expect(result.error).toContain('cloud-metadata endpoint blocked');
    expect(ensureProviderReady).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('allows a keyless api provider pointed at a custom https endpoint without allowCustomEndpoint', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const fetch = stubStreamingFetch();
    const runner = createRunnerService({ dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) } });
    const { promise, resolve } = Promise.withResolvers();

    await runner.executeApiRun({
      runId: 'run-keyless-custom',
      provider: runReady({ id: 'keyless-custom', endpoint: 'https://custom-llm.example.com/v1', apiKey: '' }),
      model: 'test-model',
      prompt: 'hi',
      workspacePath: process.cwd(),
      screenshots: [],
      onComplete: resolve,
    });

    const result = await promise;
    expect(result.success).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe('https://custom-llm.example.com/v1/chat/completions');
  });
it('sends a tagged photo upright and without its tags, and fails the run over one it cannot clean', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const photo = await sharp({ create: { width: 40, height: 20, channels: 3, background: '#804020' } })
      .withExif({ IFD0: { Make: 'SyntheticCamera' } }).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    // Named .png on purpose: the data URL is labelled by the bytes.
    const good = join(dataDir, 'photo.png');
    const corrupt = join(dataDir, 'corrupt.jpg');
    await writeFile(good, photo);
    await writeFile(corrupt, photo.subarray(0, 20));
    const fetch = stubStreamingFetch();
    const runner = createRunnerService({ dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) } });
    const run = async (runId, screenshot) => {
      const { promise, resolve } = Promise.withResolvers();
      await runner.executeApiRun({
        runId, provider: runReady(), model: null, prompt: 'hi', workspacePath: process.cwd(), screenshots: [screenshot], onComplete: resolve,
      });
      return promise;
    };

    expect(await run('run-tagged-photo', good)).toMatchObject({ success: true });
    const { url } = JSON.parse(fetch.mock.calls[0][1].body).messages[0].content[0].image_url;
    expect(url.startsWith('data:image/jpeg;base64,')).toBe(true);
    const sent = Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
    expect(sent.includes('SyntheticCamera')).toBe(false);
    expect(await sharp(sent).metadata()).toMatchObject({ width: 20, height: 40 });

    const refused = await run('run-corrupt-photo', corrupt);
    expect(refused.success).toBe(false);
    expect(refused.error).not.toContain(dataDir);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
