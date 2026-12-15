import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, rm, readFile, stat, writeFile } from 'fs/promises';
import { join, basename } from 'path';
import { tmpdir } from 'os';
import { ChildProcess } from 'child_process';
import { closeLoopbackServer, startLoopbackServer } from '../testHelper.js';

const { providerRequest } = vi.hoisted(() => ({ providerRequest: vi.fn() }));
vi.mock('./internal/streamTransport.js', () => ({ requestProviderStream: providerRequest }));

const IS_WIN32 = process.platform === 'win32';

/**
 * An external run's spawned handle. The prototype matters: killProcessTree
 * tells a spawned child from a node-pty session by `instanceof ChildProcess`,
 * and a plain object would silently exercise the pty branch.
 */
const externalChild = () =>
  Object.assign(Object.create(ChildProcess.prototype), { kill: vi.fn(), killed: false });

// Passthrough, so the run-list tests can count metadata.json reads.
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

const fsPromises = await import('fs/promises');
const { atomicWrite } = await import('../fileCore.js');
const { createRunnerService } = await import('./runner.js');
const { REDACTED_RUN_CONTENT } = await import('./internal/createRun.js');
const { createRunLifecycle } = await import('./internal/runLifecycle.js');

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

  it('stores a host-redacted prompt and preview while sending the original provider input', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const provider = { id: 'example', type: 'api', endpoint: 'https://api.example.com/v1', defaultModel: 'example-model' };
    const redactStoredPrompt = vi.fn(() => 'Public part plus redaction notice');
    const onRunCreated = vi.fn();
    const runner = createRunnerService({ dataDir, providerService: {}, redactStoredPrompt, hooks: { onRunCreated } });
    const prompt = 'Public part plus private fact';
    const reader = { read: async () => ({ done: true }), cancel: async () => {}, releaseLock() {} };
    const providerFetch = vi.fn(async () => ({ ok: true, body: { getReader: () => reader } }));
    providerRequest.mockImplementation(providerFetch);
    try {
      const { runId, runDir } = await runner.createRun({ providerId: provider.id, provider, prompt, source: 'digital-twin' });
      const settled = Promise.withResolvers();
      await runner.executeApiRun({ runId, provider, prompt, onSettled: settled.resolve });
      await settled.promise;

      expect(JSON.parse(providerFetch.mock.calls[0][1].body).messages[0].content).toBe(prompt);
      expect(await runner.getRunPrompt(runId)).toBe('Public part plus redaction notice');
      expect(JSON.parse(await readFile(join(runDir, 'metadata.json'), 'utf8'))).toMatchObject({
        prompt: 'Public part plus redaction notice', promptLength: prompt.length,
      });
      expect(onRunCreated).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'Public part plus redaction notice' }));
    } finally {
      providerRequest.mockReset();
    }
  });

  it('redacts prompt/output and enforces 0o600/0o700 permissions when persistContent is false', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const provider = { id: 'example', type: 'api', endpoint: 'https://api.example.com/v1', defaultModel: 'example-model' };
    const onRunCompleted = vi.fn();
    const runner = createRunnerService({ dataDir, providerService: {}, hooks: { onRunCompleted } });
    const sensitivePrompt = 'GENOME HEALTH MARKERS:\n- APOE (e3/e4, Carrier) | blood: LDL 142 mg/dL';
    const sensitiveOutput = 'Your APOE e3/e4 carrier status correlates with elevated LDL.';
    const encoder = new TextEncoder();
    const chunks = [encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: sensitiveOutput }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)];
    let index = 0;
    const reader = {
      read: async () => (index < chunks.length ? { done: false, value: chunks[index++] } : { done: true }),
      cancel: async () => {},
      releaseLock() {},
    };
    const providerFetch = vi.fn(async () => ({ ok: true, body: { getReader: () => reader } }));
    providerRequest.mockImplementation(providerFetch);
    try {
      const { runId, runDir } = await runner.createRun({
        providerId: provider.id,
        provider,
        prompt: sensitivePrompt,
        source: 'insights-narrative',
        persistContent: false,
      });
      const settled = Promise.withResolvers();
      await runner.executeApiRun({ runId, provider, prompt: sensitivePrompt, onSettled: settled.resolve });
      await settled.promise;

      expect(JSON.parse(providerFetch.mock.calls[0][1].body).messages[0].content).toBe(sensitivePrompt);
      expect(await runner.getRunPrompt(runId)).toBe(REDACTED_RUN_CONTENT);
      expect(await runner.getRunOutput(runId)).toBe(REDACTED_RUN_CONTENT);
      const metadata = JSON.parse(await readFile(join(runDir, 'metadata.json'), 'utf8'));
      expect(metadata).toMatchObject({
        persistContent: false,
        prompt: REDACTED_RUN_CONTENT,
        promptLength: sensitivePrompt.length,
        outputSize: Buffer.byteLength(sensitiveOutput),
        success: true,
      });
      expect(JSON.stringify(metadata)).not.toContain('APOE');
      expect(onRunCompleted).toHaveBeenCalledWith(expect.objectContaining({ id: runId, persistContent: false }), sensitiveOutput);
      if (!IS_WIN32) {
        expect((await stat(runDir)).mode & 0o777).toBe(0o700);
        expect((await stat(join(runDir, 'metadata.json'))).mode & 0o777).toBe(0o600);
        expect((await stat(join(runDir, 'prompt.txt'))).mode & 0o777).toBe(0o600);
        expect((await stat(join(runDir, 'output.txt'))).mode & 0o777).toBe(0o600);
      }
    } finally {
      providerRequest.mockReset();
    }
  });

  it('deleteRunsBySource removes matching runs and evicts cached history while keeping other sources', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const provider = { id: 'example', type: 'api', endpoint: 'https://api.example.com/v1', defaultModel: 'example-model' };
    const runner = createRunnerService({ dataDir, providerService: {} });
    const narrativeRun = await runner.createRun({ providerId: provider.id, provider, prompt: 'a', source: 'insights-narrative' });
    const autobioRun = await runner.createRun({ providerId: provider.id, provider, prompt: 'b', source: 'autobiography-weave' });
    const otherRun = await runner.createRun({ providerId: provider.id, provider, prompt: 'c', source: 'devtools' });

    expect((await runner.listRuns(50, 0, 'all')).total).toBe(3);

    expect(await runner.deleteRunsBySource('insights-narrative')).toBe(1);
    expect(await runner.getRun(narrativeRun.runId)).toBeNull();
    expect(await runner.getRun(autobioRun.runId)).not.toBeNull();
    expect(await runner.getRun(otherRun.runId)).not.toBeNull();

    expect(await runner.deleteRunsBySource(source => source.startsWith('autobiography-'))).toBe(1);
    const remaining = await runner.listRuns(50, 0, 'all');
    expect(remaining.total).toBe(1);
    expect(remaining.runs[0].id).toBe(otherRun.runId);
  });

  it('resends on the key a host credential session rotates to, and hands the last failure to the finalizer', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const provider = { id: 'pooled', type: 'api', endpoint: 'https://api.example.com/v1', apiKey: 'example-primary-key', allowCustomEndpoint: true, defaultModel: 'example-model' };
    // The toolkit's half of the contract only: a session names the key to send
    // and answers whether a failure should be resent (#17384).
    const keys = ['example-primary-key', 'example-backup-key'];
    const session = {
      get apiKey() { return keys[0]; },
      onFailure: vi.fn(async ({ status }) => { if (status !== 429 || keys.length < 2) return false; keys.shift(); return true; }),
      onSuccess: vi.fn(),
    };
    const openCredentialSession = vi.fn(async () => session);
    const runner = createRunnerService({ dataDir, providerService: {}, hooks: { openCredentialSession } });
    const reader = { read: async () => ({ done: true }), cancel: async () => {}, releaseLock() {} };
    const providerFetch = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 429, text: async () => 'slow down' })
      .mockResolvedValueOnce({ ok: true, body: { getReader: () => reader } });
    providerRequest.mockImplementation(providerFetch);
    try {
      const { runId } = await runner.createRun({ providerId: provider.id, provider, prompt: 'hello' });
      const settled = Promise.withResolvers();
      await runner.executeApiRun({ runId, provider, prompt: 'hello', onSettled: settled.resolve });
      await settled.promise;
      expect(openCredentialSession).toHaveBeenCalledWith(provider, 'example-model');
      expect(providerFetch.mock.calls.map(([, init]) => init.headers.Authorization)).toEqual(['Bearer example-primary-key', 'Bearer example-backup-key']);
      expect(session.onSuccess).toHaveBeenCalledTimes(1);

      // Exhausted: the run fails on the LAST response, as a lone failure would.
      providerFetch.mockReset().mockResolvedValue({ ok: false, status: 429, text: async () => 'still slow' });
      const second = await runner.createRun({ providerId: provider.id, provider, prompt: 'hello' });
      const done = Promise.withResolvers();
      await runner.executeApiRun({ runId: second.runId, provider, prompt: 'hello', onComplete: done.resolve });
      const metadata = await done.promise;
      expect(providerFetch).toHaveBeenCalledTimes(1);
      expect(metadata.success).toBe(false);
      expect(metadata.error).toContain('429');
    } finally {
      providerRequest.mockReset();
    }
  });

  it('persists an unreported API failure and still updates provider rate-limit health', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const provider = { id: 'example', type: 'api', endpoint: 'https://api.example.com/v1', defaultModel: 'example-model' };
    const onRunFailed = vi.fn();
    const onRunUnreported = vi.fn();
    const markRateLimited = vi.fn(async () => {});
    const runner = createRunnerService({
      dataDir, providerService: {}, providerStatusService: { markRateLimited }, hooks: { onRunFailed, onRunUnreported },
    });
    providerRequest.mockResolvedValue({ ok: false, status: 429, text: async () => 'Rate limit exceeded' });
    const { runId, runDir } = await runner.createRun({ providerId: provider.id, provider, prompt: 'hello' });
    const completed = Promise.withResolvers();
    const settled = Promise.withResolvers();
    await runner.executeApiRun({
      runId, provider, prompt: 'hello', reportFailure: false, onComplete: completed.resolve, onSettled: settled.resolve,
    });
    await settled.promise;

    const metadata = await completed.promise;
    expect(metadata).toMatchObject({ success: false, errorCategory: 'rate-limit' });
    expect(JSON.parse(await readFile(join(runDir, 'metadata.json'), 'utf8'))).toEqual(metadata);
    expect(onRunFailed).not.toHaveBeenCalled();
    expect(onRunUnreported).toHaveBeenCalledExactlyOnceWith({ runId });
    expect(markRateLimited).toHaveBeenCalledExactlyOnceWith(provider.id, expect.any(Object));
  });

  it('reports settled only after API stream cleanup and asynchronous output hooks', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    await mkdir(join(dataDir, 'runs', 'settlement'), { recursive: true });
    await writeFile(join(dataDir, 'runs', 'settlement', 'metadata.json'), '{}');
    let releaseHook; let releaseReader;
    const hook = new Promise(resolve => { releaseHook = resolve; });
    const cleanup = new Promise(resolve => { releaseReader = resolve; });
    const reader = { read: vi.fn(async () => ({ done: true })), cancel: vi.fn(() => cleanup), releaseLock: vi.fn() };
    providerRequest.mockImplementation(vi.fn(async () => ({ ok: true, body: { getReader: () => reader } })));
    const completed = vi.fn(); const settled = vi.fn(); const failed = vi.fn();
    const runner = createRunnerService({ dataDir, hooks: { onRunCompleted: () => hook } });
    await runner.executeApiRun({ runId: 'settlement', provider: { id: 'example', endpoint: 'https://api.example.com/v1' },
      prompt: 'Example', onComplete: completed, onSettled: settled, onPersistenceFailure: failed });
    await vi.waitFor(() => expect(completed).toHaveBeenCalledTimes(1));
    expect(settled).not.toHaveBeenCalled();
    releaseHook();
    await vi.waitFor(() => expect(reader.cancel).toHaveBeenCalled());
    expect(settled).not.toHaveBeenCalled();
    releaseReader();
    await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
    expect(reader.releaseLock).toHaveBeenCalledTimes(1);
    expect(failed).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(join(dataDir, 'runs', 'settlement', 'metadata.json'), 'utf8'))).toMatchObject({
      executionOwner: { pid: process.pid, id: expect.any(String), startedAt: expect.any(String) },
      executionKind: 'api', executionChild: null,
    });
  });

  it('still reports an unexpected reader cleanup error, after releasing the lock', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    await mkdir(join(dataDir, 'runs', 'cleanup-error'), { recursive: true });
    await writeFile(join(dataDir, 'runs', 'cleanup-error', 'metadata.json'), '{}');
    const reader = { read: vi.fn(async () => ({ done: true })),
      cancel: vi.fn(async () => { throw new Error('reader broke'); }), releaseLock: vi.fn() };
    providerRequest.mockImplementation(vi.fn(async () => ({ ok: true, body: { getReader: () => reader } })));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const settled = Promise.withResolvers(); const failed = vi.fn();
    const runner = createRunnerService({ dataDir });
    await runner.executeApiRun({ runId: 'cleanup-error', provider: { id: 'example', endpoint: 'https://api.example.com/v1' },
      prompt: 'Example', onSettled: settled.resolve, onPersistenceFailure: failed });
    await settled.promise;
    expect(reader.releaseLock).toHaveBeenCalledTimes(1);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('reader cleanup failed: reader broke'));
  });

  it('preserves malformed metadata during ownership recording before provider dispatch', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const metadataPath = join(dataDir, 'runs', 'malformed', 'metadata.json');
    await mkdir(join(dataDir, 'runs', 'malformed'), { recursive: true });
    await writeFile(metadataPath, 'unreadable legacy record');
    let beforeDispatch;
    const ensureProviderReady = vi.fn(async () => {
      beforeDispatch = await readFile(metadataPath, 'utf8');
      return { success: true };
    });
    providerRequest.mockImplementation(vi.fn(async () => ({ ok: true,
      body: { getReader: () => ({ read: async () => ({ done: true }) }) },
    })));
    const runner = createRunnerService({ dataDir, hooks: { ensureProviderReady } });
    let settle;
    const settled = new Promise(resolve => { settle = resolve; });
    await runner.executeApiRun({ runId: 'malformed', provider: runReady(), prompt: 'Example', onSettled: settle });
    await settled;
    expect(ensureProviderReady).toHaveBeenCalledOnce();
    expect(beforeDispatch).toBe('unreadable legacy record');
  });

  it.each(['low', null])('records proactive fallback effort %j and passes request capabilities', async (fallbackEffort) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const primary = { id: 'primary', name: 'Primary', type: 'api', enabled: true };
    const fallback = { id: 'fallback', name: 'Fallback', type: 'api', enabled: true, defaultModel: 'vision' };
    const providerService = {
      getAllProviders: vi.fn().mockResolvedValue({ providers: [primary, fallback] }),
      getProviderById: vi.fn(async (id) => (id === fallback.id ? fallback : primary)),
    };
    const providerStatusService = {
      isAvailable: vi.fn().mockReturnValue(false),
      getFallbackProvider: vi.fn().mockReturnValue({ provider: fallback, source: 'system', model: null, effort: fallbackEffort }),
      getStatus: vi.fn().mockReturnValue({ reason: 'rate-limit' }),
      getTimeUntilRecovery: vi.fn().mockReturnValue('1m'),
    };
    const runner = createRunnerService({ dataDir, providerService, providerStatusService });
    const requestCapabilities = { hasImages: true, requiredContextTokens: 12_000 };

    const result = await runner.createRun({
      providerId: primary.id,
      prompt: 'describe',
      effort: 'xhigh',
      requestCapabilities,
    });

    expect(result).toMatchObject({ provider: { id: fallback.id }, fallbackEffort });
    expect(JSON.parse(await readFile(join(result.runDir, 'metadata.json'), 'utf8'))).toMatchObject({ effort: fallbackEffort });
    expect(providerStatusService.getFallbackProvider).toHaveBeenCalledWith(
      primary.id, expect.any(Object), null, null, requestCapabilities,
    );
  });

  it('refuses proactive fallback when an exact provider is required', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const primary = { id: 'primary', name: 'Primary', type: 'api', enabled: true };
    const providerService = {
      getAllProviders: vi.fn().mockResolvedValue({ providers: [primary] }),
      getProviderById: vi.fn().mockResolvedValue(primary),
    };
    const providerStatusService = {
      isAvailable: vi.fn().mockReturnValue(false),
      getFallbackProvider: vi.fn(),
      getStatus: vi.fn().mockReturnValue({ reason: 'rate-limit' }),
    };
    const runner = createRunnerService({ dataDir, providerService, providerStatusService });

    await expect(runner.createRun({
      providerId: primary.id,
      prompt: 'stay pinned',
      allowFallback: false,
    })).rejects.toThrow('fallback is disabled');
    expect(providerStatusService.getFallbackProvider).not.toHaveBeenCalled();
    expect(providerService.getAllProviders).not.toHaveBeenCalled();
  });

  it('records a pinned provider as given: no lookup, no availability refusal, no enabled check', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    // The store holds a different record under the same id, the status service
    // calls the provider benched, and the pinned record is disabled: none of the
    // three may change which provider the run is recorded against.
    const stored = { id: 'primary', name: 'Stored', type: 'api', enabled: true, defaultModel: 'stored-model' };
    const pinned = { id: 'primary', name: 'Pinned', type: 'api', enabled: false, defaultModel: 'pinned-model' };
    const providerService = {
      getAllProviders: vi.fn().mockResolvedValue({ providers: [stored] }),
      getProviderById: vi.fn().mockResolvedValue(stored),
    };
    const providerStatusService = {
      isAvailable: vi.fn().mockReturnValue(false),
      getFallbackProvider: vi.fn(),
      getStatus: vi.fn().mockReturnValue({ reason: 'rate-limit' }),
    };
    const onRunCreated = vi.fn();
    const runner = createRunnerService({ dataDir, providerService, providerStatusService, hooks: { onRunCreated } });

    const result = await runner.createRun({ providerId: pinned.id, provider: pinned, prompt: 'stay pinned', allowFallback: false });

    expect(result.provider).toBe(pinned);
    expect(result.usedFallback).toBe(false);
    expect(result.metadata).toMatchObject({ providerId: 'primary', providerName: 'Pinned', model: 'pinned-model', usedFallback: false });
    expect(providerService.getProviderById).not.toHaveBeenCalled();
    expect(providerStatusService.isAvailable).not.toHaveBeenCalled();
    expect(onRunCreated).toHaveBeenCalledTimes(1);
  });

  it('derives request capabilities for direct and pre-created runs', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const primary = { id: 'primary', name: 'Primary', type: 'api', enabled: true };
    const fallback = { id: 'fallback', name: 'Fallback', type: 'api', enabled: true };
    const providerService = {
      getAllProviders: vi.fn().mockResolvedValue({ providers: [primary, fallback] }),
      getProviderById: vi.fn(async (id) => (id === fallback.id ? fallback : primary)),
    };
    const providerStatusService = {
      isAvailable: vi.fn().mockReturnValue(false),
      getFallbackProvider: vi.fn().mockReturnValue({ provider: fallback, source: 'system', model: null }),
      getStatus: vi.fn().mockReturnValue({ reason: 'rate-limit' }),
      getTimeUntilRecovery: vi.fn().mockReturnValue('1m'),
    };
    const runner = createRunnerService({ dataDir, providerService, providerStatusService });

    await runner.createRun({
      providerId: primary.id,
      prompt: '12345678',
      screenshots: ['image.png'],
    });

    expect(providerStatusService.getFallbackProvider).toHaveBeenCalledWith(
      primary.id,
      expect.any(Object),
      null,
      null,
      { hasImages: true, requiredContextTokens: 8002 },
    );
  });

  it('checks provider readiness through the injected hook before API fetches', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);

    const provider = {
      id: 'ollama',
      name: 'Ollama',
      endpoint: 'http://localhost:11434/v1',
      defaultModel: 'llama3'
    };
    const ensureProviderReady = vi.fn(async () => ({
      success: false,
      error: "Ollama CLI is not installed or is not on PortOS's PATH. Install Ollama from https://ollama.com/download, then restart PortOS."
    }));
    const onComplete = vi.fn();
    const onRunFailed = vi.fn();
    const fetch = vi.fn();
    providerRequest.mockImplementation(fetch);

    const runner = createRunnerService({
      dataDir,
      hooks: {
        ensureProviderReady,
        onRunFailed
      }
    });

    await runner.executeApiRun({
      runId: 'run-ready-hook',
      provider,
      model: null,
      prompt: 'hello',
      workspacePath: process.cwd(),
      screenshots: [],
      onData: undefined,
      onComplete
    });

    expect(ensureProviderReady).toHaveBeenCalledWith(provider);
    expect(fetch).not.toHaveBeenCalled();
    expect(onRunFailed).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ success: false }));

    const metadata = JSON.parse(
      await readFile(join(dataDir, 'runs', 'run-ready-hook', 'metadata.json'), 'utf8')
    );
    expect(metadata).toMatchObject({
      success: false,
      error: "Ollama CLI is not installed or is not on PortOS's PATH. Install Ollama from https://ollama.com/download, then restart PortOS.",
      errorCategory: 'spawn-error'
    });
  });

  it('refuses a stopped caller after API readiness without fetching and settles its run as canceled', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    let release;
    const waiting = new Promise((resolve) => { release = resolve; });
    let active = true;
    const ensureProviderReady = vi.fn(async () => { await waiting; return { success: true }; });
    const onRunFailed = vi.fn();
    const onRunCanceled = vi.fn();
    const onComplete = vi.fn();
    const fetch = vi.fn(); providerRequest.mockImplementation(fetch);
    const runner = createRunnerService({ dataDir, hooks: { ensureProviderReady, onRunFailed, onRunCanceled } });
    const execution = runner.executeApiRun({ runId: 'run-admission', provider: { id: 'local', endpoint: 'http://localhost:11434/v1' },
      prompt: 'hello', beforeExecute: () => { if (!active) throw new Error('Production stopped'); }, onComplete });
    await vi.waitFor(() => expect(ensureProviderReady).toHaveBeenCalled());
    active = false; release(); await execution;
    expect(fetch).not.toHaveBeenCalled();
    expect(await runner.isRunActive('run-admission')).toBe(false);
    expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ canceled: true, success: false }));
    expect(onRunCanceled).toHaveBeenCalledOnce(); expect(onRunFailed).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(join(dataDir, 'runs', 'run-admission', 'metadata.json'), 'utf8'))).toMatchObject({ canceled: true, errorCategory: 'canceled' });
  });

  it('classifies an injected missing-key prerequisite as an authentication failure', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const provider = {
      id: 'nvidia-nim',
      name: 'NVIDIA NIM',
      endpoint: 'https://integrate.api.nvidia.com/v1',
      defaultModel: 'poolside/laguna-xs-2.1',
    };
    const fetch = vi.fn();
    providerRequest.mockImplementation(fetch);
    const runner = createRunnerService({
      dataDir,
      hooks: {
        ensureProviderReady: async () => ({
          success: false,
          error: 'Authentication unavailable for NVIDIA NIM: API key is not set.',
        }),
      },
    });
    let done;
    const completed = new Promise((resolve) => { done = resolve; });

    await runner.executeApiRun({
      runId: 'run-missing-api-key',
      provider,
      model: null,
      prompt: 'hello',
      workspacePath: process.cwd(),
      screenshots: [],
      onData: undefined,
      onComplete: done,
    });

    await expect(completed).resolves.toMatchObject({
      success: false,
      errorCategory: 'auth-error',
      errorAnalysis: expect.objectContaining({
        actionable: true,
        requiresFallback: true,
      }),
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('records the nested cause of a pre-header transport failure', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const socketError = Object.assign(new TypeError('fetch failed'), {
      cause: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 192.0.2.10:8000' },
    });
    providerRequest.mockImplementation(vi.fn().mockRejectedValue(socketError));

    const runner = createRunnerService({
      dataDir,
      hooks: { ensureProviderReady: async () => ({ success: true }) }
    });
    let done;
    const completed = new Promise((resolve) => { done = resolve; });

    await runner.executeApiRun({
      runId: 'run-transport-failure',
      provider: runReady({ endpoint: 'https://api.example.com/v1' }),
      model: null,
      prompt: 'hello',
      workspacePath: process.cwd(),
      screenshots: [],
      onData: undefined,
      onComplete: (metadata) => done(metadata)
    });

    await expect(completed).resolves.toMatchObject({
      success: false,
      errorCategory: 'network-error',
      error: expect.stringContaining('ECONNREFUSED')
    });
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

  it('forwards normalized 429 headers to provider status', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    providerRequest.mockImplementation(vi.fn(async () => ({
      ok: false,
      status: 429,
      statusText: 'Too Many Requests',
      headers: new Headers({ 'Retry-After': '15', 'X-RateLimit-Remaining': '0' }),
      text: async () => 'rate limited',
    })));
    const markRateLimited = vi.fn(async () => {});
    const runner = createRunnerService({
      dataDir,
      providerStatusService: { markRateLimited },
      hooks: { ensureProviderReady: async () => ({ success: true }) },
    });

    await runner.executeApiRun({
      runId: 'run-rate-limit-headers', provider: runReady(), model: null, prompt: 'hi',
      workspacePath: process.cwd(), screenshots: [], onData: undefined, onComplete: vi.fn(),
    });

    expect(markRateLimited).toHaveBeenCalledWith('ollama', {
      rateLimitWindow: expect.objectContaining({ retryAfterMs: 15000, remaining: 0 }),
    });
    expect(JSON.stringify(markRateLimited.mock.calls)).not.toContain('Retry-After');
  });

  it('keeps a successful generation successful when telemetry clearing fails', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    stubStreamingFetch();
    const markApiSuccess = vi.fn(async () => { throw new Error('status disk unavailable'); });
    const runner = createRunnerService({
      dataDir,
      providerStatusService: { markApiSuccess },
      hooks: { ensureProviderReady: async () => ({ success: true }) },
    });
    let complete;
    const completed = new Promise(resolve => { complete = resolve; });

    await runner.executeApiRun({
      runId: 'run-telemetry-failure', provider: runReady(), model: null, prompt: 'hi',
      workspacePath: process.cwd(), screenshots: [], onData: undefined, onComplete: complete,
    });
    const metadata = await completed;

    expect(markApiSuccess).toHaveBeenCalledWith('ollama');
    expect(metadata.success).toBe(true);
  });

  it('keeps a successful generation successful with a partial provider status service', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    stubStreamingFetch();
    const runner = createRunnerService({
      dataDir,
      providerStatusService: { markRateLimited: vi.fn(async () => {}) },
      hooks: { ensureProviderReady: async () => ({ success: true }) },
    });
    let complete;
    const completed = new Promise(resolve => { complete = resolve; });

    await runner.executeApiRun({
      runId: 'run-partial-status-service', provider: runReady(), model: null, prompt: 'hi',
      workspacePath: process.cwd(), screenshots: [], onData: undefined, onComplete: complete,
    });

    expect(await completed).toMatchObject({ success: true });
  });

  it('keeps a rate-limit failure compatible with a partial provider status service', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    providerRequest.mockImplementation(vi.fn(async () => ({
      ok: false,
      status: 429,
      statusText: 'Too Many Requests',
      headers: new Headers({ 'Retry-After': '5' }),
      text: async () => 'rate limited',
    })));
    const runner = createRunnerService({
      dataDir,
      providerStatusService: { markApiSuccess: vi.fn() },
      hooks: { ensureProviderReady: async () => ({ success: true }) },
    });
    const onComplete = vi.fn();

    await runner.executeApiRun({
      runId: 'run-partial-status-error', provider: runReady(), model: null, prompt: 'hi',
      workspacePath: process.cwd(), screenshots: [], onData: undefined, onComplete,
    });

    expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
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

  it('adds the explicit JSON schema to a streaming chat completion without adding tools', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const fetch = stubNdjsonFetch(['data: {"choices":[{"delta":{"content":"{}"},"finish_reason":"stop"}]}\n']);
    const runner = createRunnerService({ dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) } });
    const { promise, resolve } = Promise.withResolvers();
    const responseFormat = { type: 'json_schema', json_schema: { name: 'turn', schema: { type: 'object' } } };
    await runner.executeApiRun({
      runId: 'run-structured', provider: runReady({ endpoint: 'http://127.0.0.1:8001/v1', numCtx: undefined }),
      model: 'inkling2-mini', prompt: 'hi', workspacePath: process.cwd(), screenshots: [], responseFormat, onComplete: resolve,
    });
    expect(await promise).toMatchObject({ success: true, finishReason: 'stop' });
    const payload = JSON.parse(fetch.mock.calls[0][1].body);
    expect(payload.response_format).toEqual(responseFormat);
    expect(payload.tools).toBeUndefined();
  });

  it('sends an Ollama run with numCtx to native /api/chat and reads its NDJSON stream', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const line = (frame) => `${JSON.stringify(frame)}\n`;
    // The first frame is split mid-JSON across two reads.
    const first = line({ message: { role: 'assistant', content: '', thinking: 'mull' }, done: false });
    const fetch = stubNdjsonFetch([
      first.slice(0, 20), first.slice(20),
      line({ message: { role: 'assistant', content: 'he' }, done: false }),
      line({ message: { role: 'assistant', content: 'llo' }, done: false }),
      line({ message: { role: 'assistant', content: '' }, done: true, done_reason: 'length', prompt_eval_count: 9000, eval_count: 3 }),
    ]);
    const runner = createRunnerService({ dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) } });
    let complete;
    const completed = new Promise((resolve) => { complete = resolve; });

    await runner.executeApiRun({
      runId: 'run-numctx',
      provider: runReady({ numCtx: 16384, temperature: 0.6, thinking: false }),
      model: null, prompt: 'hi', maxTokens: 256, workspacePath: process.cwd(), screenshots: [], onData: undefined, onComplete: complete,
    });

    expect(await completed).toMatchObject({ success: true, finishReason: 'length' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe('http://localhost:11434/api/chat');
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
      model: 'llama3',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      think: false,
      options: { num_ctx: 16384, temperature: 0.6, num_predict: 256 },
    });
    expect(await readFile(join(dataDir, 'runs', 'run-numctx', 'output.txt'), 'utf-8')).toBe('hello');
    // The native `done` frame carries Ollama's own counts unasked.
    const metadata = JSON.parse(await readFile(join(dataDir, 'runs', 'run-numctx', 'metadata.json'), 'utf8'));
    expect(metadata.reportedUsage).toMatchObject({ tokensIn: 9000, tokensOut: 3, source: 'measured' });
  });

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

  // The other half of the split: relaxing the no-progress bound must not let a
  // provider that trickles bytes forever hold its `activeRuns` slot for good.
  // The absolute cap never extends, and it says so — a run that outran its
  // total budget while producing is a different diagnosis from one that stalled.
  it('caps a run that never stops trickling, naming the absolute bound', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    vi.useFakeTimers();

    // 55s between frames keeps the 120s no-progress bound permanently re-armed
    // (and never lands on the same tick as the 30-minute cap).
    providerRequest.mockImplementation(vi.fn(async (_url, opts) => ({
      ok: true,
      body: { getReader: () => clockDrivenReader({ intervalMs: 55_000, signal: opts.signal }) },
    })));
    const runner = createRunnerService({
      dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) },
    });
    let complete;
    const completed = new Promise(resolve => { complete = resolve; });

    await runner.executeApiRun({
      runId: 'run-trickle', provider: runReady(), model: null, prompt: 'hi',
      workspacePath: process.cwd(), screenshots: [], timeout: 120_000,
      onData: undefined, onComplete: complete,
    });

    await vi.advanceTimersByTimeAsync(1_800_000);
    const metadata = await completed;

    expect(metadata).toMatchObject({ success: false, errorCategory: 'timeout', timeoutBound: 'absolute' });
    expect(metadata.error).toMatch(/absolute runtime cap/i);
    // The cap is a ceiling on total runtime, not on the no-progress bound: it
    // fired while the stream was still producing, so the partial output is
    // salvaged rather than reported as a zero-byte "provider said nothing".
    expect(metadata.outputSize).toBeGreaterThan(0);
    expect(await runner.isRunActive('run-trickle')).toBe(false);
  });

  it('enforces an explicit short absolute cap while forwarding the API output ceiling', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-budget-'));
    tempDirs.push(dataDir);
    vi.useFakeTimers();
    const request = vi.fn(async (_url, opts) => ({ ok: true,
      body: { getReader: () => clockDrivenReader({ intervalMs: 1000, signal: opts.signal, delta: { reasoning_content: 'thinking' } }) } }));
    providerRequest.mockImplementation(request);
    const failed = vi.fn();
    const completeSpy = vi.fn(value => complete(value));
    const runner = createRunnerService({ dataDir, hooks: { ensureProviderReady: async () => ({ success: true }), onRunFailed: failed } });
    let complete;
    const completed = new Promise(resolve => { complete = resolve; });
    await runner.executeApiRun({ runId: 'run-budget', provider: runReady(), model: null, prompt: 'hi',
      workspacePath: process.cwd(), screenshots: [], timeout: 120000, absoluteTimeoutMs: 5000, maxTokens: 8192,
      onComplete: completeSpy });
    expect(JSON.parse(request.mock.calls[0][1].body).max_tokens).toBe(8192);
    await vi.advanceTimersByTimeAsync(5000);
    const metadata = await completed;
    expect(metadata).toMatchObject({ success: false, timeoutBound: 'absolute', timeoutOrigin: 'caller-budget',
      runtimeBudgetMs: 5000, errorCategory: 'runtime-budget-exhausted',
      errorAnalysis: { category: 'runtime-budget-exhausted' }, hadReasoning: true, usedReasoningAsFallback: true });
    expect(metadata.canceled).not.toBe(true);
    expect(metadata.outputSize).toBeGreaterThan(0);
    expect(await readFile(join(dataDir, 'runs/run-budget/output.txt'), 'utf8')).toContain('thinking');
    expect(await runner.isRunActive('run-budget')).toBe(false);
    await vi.advanceTimersByTimeAsync(120000);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(completeSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['reasoning progress', 6 * 60_000, 'absolute', 120 * 60_000],
    ['no stream activity', 16 * 60_000, 'stall', 15 * 60_000],
  ])('keeps the two-hour caller budget separate from the stall bound with %s', async (_name, intervalMs, bound, endAt) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-extended-budget-'));
    tempDirs.push(dataDir);
    vi.useFakeTimers();
    providerRequest.mockImplementation(vi.fn(async (_url, opts) => ({
      ok: true,
      body: { getReader: () => clockDrivenReader({ intervalMs, signal: opts.signal, delta: { reasoning_content: 'thinking' } }) },
    })));
    const runner = createRunnerService({
      dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) },
    });
    let complete;
    const completed = new Promise(resolve => { complete = resolve; });
    const runId = 'run-extended-budget';
    await runner.executeApiRun({
      runId, provider: runReady(), model: null, prompt: 'hi', workspacePath: process.cwd(),
      timeout: 15 * 60_000, absoluteTimeoutMs: 120 * 60_000, allowExtendedAbsoluteTimeout: true, onComplete: complete,
    });

    await vi.advanceTimersByTimeAsync(endAt - 1);
    expect(await runner.isRunActive(runId)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    const metadata = await completed;
    expect(metadata).toMatchObject({ success: false, timeoutBound: bound });
    if (bound === 'absolute') {
      expect(metadata).toMatchObject({ errorCategory: 'runtime-budget-exhausted', runtimeBudgetMs: endAt });
    }
    expect(await runner.isRunActive(runId)).toBe(false);
  });

  // `Math.max` against the default cap: an install that deliberately raised
  // `provider.timeout` past 30 minutes keeps running exactly as long as it
  // asked to, rather than being silently clamped DOWN by the new ceiling.
  it('never caps a run below its configured no-progress bound', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    vi.useFakeTimers();

    providerRequest.mockImplementation(vi.fn(async (_url, opts) => ({
      ok: true,
      body: { getReader: () => clockDrivenReader({ intervalMs: 600_000, signal: opts.signal }) },
    })));
    const runner = createRunnerService({
      dataDir, hooks: { ensureProviderReady: async () => ({ success: true }) },
    });
    let complete;
    const completed = new Promise(resolve => { complete = resolve; });

    // A 45-minute bound, past the 30-minute default cap.
    await runner.executeApiRun({
      runId: 'run-long-bound', provider: runReady(), model: null, prompt: 'hi',
      workspacePath: process.cwd(), screenshots: [], timeout: 2_700_000,
      onData: undefined, onComplete: complete,
    });

    // Past the default cap, before the configured bound — still running.
    await vi.advanceTimersByTimeAsync(1_900_000);
    expect(await runner.isRunActive('run-long-bound')).toBe(true);

    await vi.advanceTimersByTimeAsync(1_000_000);
    const metadata = await completed;
    expect(metadata).toMatchObject({ success: false, errorCategory: 'timeout', timeoutBound: 'absolute' });
    expect(metadata.error).toMatch(/2700000ms/);
  });

  // A stream that ends without [DONE] still has a complete frame sitting in the
  // carry buffer; dropping it silently truncates the tail of the answer.
  it('flushes a trailing frame left unterminated by the final read', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const encoder = new TextEncoder();
    const chunks = [
      encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'head ' } }] })}\n`),
      encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'tail' } }] })}`),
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
      runId: 'run-tail-frame', provider: runReady(), model: null, prompt: 'hi',
      workspacePath: process.cwd(), screenshots: [], onData: undefined, onComplete: complete,
    });
    const metadata = await completed;

    expect(metadata.success).toBe(true);
    expect(await readFile(join(dataDir, 'runs', 'run-tail-frame', 'output.txt'), 'utf-8'))
      .toBe('head tail');
  });

});

describe('AI Toolkit runner — private lifecycle', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('rearms the stall bound, settles once, and clears the absolute bound', () => {
    vi.useFakeTimers();
    const controller = { abort: vi.fn() };
    const onTimeout = vi.fn();
    let lifecycle;
    lifecycle = createRunLifecycle({
      runId: 'lifecycle-stall',
      controller,
      stallTimeout: 100,
      absoluteTimeout: 200,
      onTimeout: (bound) => {
        lifecycle.markSettled();
        onTimeout(bound);
      },
    });

    lifecycle.start();
    vi.advanceTimersByTime(80);
    lifecycle.noteStreamProgress();
    vi.advanceTimersByTime(80);
    expect(onTimeout).not.toHaveBeenCalled();
    vi.advanceTimersByTime(20);

    expect(onTimeout).toHaveBeenCalledOnce();
    expect(onTimeout).toHaveBeenCalledWith('stall');
    expect(controller.abort).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1000);
    expect(onTimeout).toHaveBeenCalledOnce();
  });

  it('fires the absolute bound independently of stream progress', () => {
    vi.useFakeTimers();
    const controller = { abort: vi.fn() };
    const onTimeout = vi.fn();
    let lifecycle;
    lifecycle = createRunLifecycle({
      runId: 'lifecycle-absolute',
      controller,
      stallTimeout: 1000,
      absoluteTimeout: 200,
      onTimeout: (bound) => {
        lifecycle.markSettled();
        onTimeout(bound);
      },
    });

    lifecycle.start();
    vi.advanceTimersByTime(150);
    lifecycle.noteStreamProgress();
    vi.advanceTimersByTime(50);

    expect(onTimeout).toHaveBeenCalledWith('absolute');
    expect(controller.abort).toHaveBeenCalledOnce();
  });
});

describe('AI Toolkit runner — declared extension points', () => {
  it('setCliRunner delegates executeCliRun to the host runner and refuses CLI runs when unregistered', async () => {
    const runner = createRunnerService({ dataDir: './data' });
    const opts = { runId: 'r1', provider: { command: 'noop' } };
    await expect(runner.executeCliRun(opts)).rejects.toThrow('No CLI runner registered');

    const hostRunner = vi.fn(async (opts) => `host:${opts.runId}`);
    runner.setCliRunner(hostRunner);
    const result = await runner.executeCliRun(opts);
    expect(result).toBe('host:r1');
    expect(hostRunner).toHaveBeenCalledTimes(1);
    // The override receives the full opts object verbatim.
    expect(hostRunner).toHaveBeenCalledWith(opts);

    runner.setCliRunner(null);
    await expect(runner.executeCliRun(opts)).rejects.toThrow('No CLI runner registered');
    expect(hostRunner).toHaveBeenCalledTimes(1);
  });

  it('setCliRunner / setTuiRunner reject non-function, non-null values', () => {
    const runner = createRunnerService({ dataDir: './data' });
    expect(() => runner.setCliRunner(42)).toThrow(/expects a function/);
    expect(() => runner.setTuiRunner('nope')).toThrow(/expects a function/);
  });

  it('setTuiRunner attaches/detaches executeTuiRun so the runs-router gate stays honest', async () => {
    const runner = createRunnerService({ dataDir: './data' });
    // No built-in TUI executor — the runs router gates on typeof === 'function'.
    expect(typeof runner.executeTuiRun).toBe('undefined');

    const tui = vi.fn(async () => 'tui-run');
    runner.setTuiRunner(tui);
    expect(typeof runner.executeTuiRun).toBe('function');
    await runner.executeTuiRun({ runId: 'tui-1' });
    expect(tui).toHaveBeenCalledTimes(1);

    runner.setTuiRunner(null);
    expect(typeof runner.executeTuiRun).toBe('undefined');
  });

  it('external-run registry drives isRunActive / stopRun and reports unknown ids as inactive', async () => {
    const runner = createRunnerService({ dataDir: './data' });
    expect(await runner.isRunActive('x')).toBe(false);

    const child = externalChild();
    runner.registerExternalRun('x', child);
    expect(runner.hasExternalRun('x')).toBe(true);
    expect(await runner.isRunActive('x')).toBe(true);

    expect(await runner.stopRun('x')).toBe(true);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(runner.consumeExternalRunStop('x')).toBe(true);
    expect(runner.consumeExternalRunStop('x')).toBe(false);
    // stopRun drops the entry, so a follow-up reports inactive.
    expect(await runner.isRunActive('x')).toBe(false);
    expect(await runner.stopRun('x')).toBe(false);
  });

  // getActiveRunCount is the surface the host's system-idle gate reads — it
  // must count BOTH tracking maps (API runs and host-spawned CLI/TUI runs),
  // since a host runner never populates the other one for the same run.
  it('projects bounded live metadata without prompts, output or workspace content', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'runner-activity-'));
    try {
      const runner = createRunnerService({ dataDir: dir });
      await mkdir(join(dir, 'runs', 'external-1'), { recursive: true });
      await writeFile(join(dir, 'runs', 'external-1', 'metadata.json'), JSON.stringify({
        providerId: 'ollama', model: 'example:7b', source: 'music-video-document', startTime: '2026-01-01T00:00:00Z',
        prompt: 'private prompt', output: 'private output', workspacePath: '/private', error: 'private error',
      }));
      runner.registerExternalRun('external-1', externalChild());
      runner.registerExternalRun('missing-record', externalChild());
      expect(await runner.getActiveRunSummaries(1)).toEqual([{
        runId: 'external-1', providerId: 'ollama', model: 'example:7b', source: 'music-video-document', startedAt: '2026-01-01T00:00:00Z',
      }]);
      expect((await runner.getActiveRunSummaries())[1]).toEqual({ runId: 'missing-record', providerId: null, model: null, source: null, startedAt: null });
      runner.unregisterExternalRun('external-1');
      expect(await runner.getActiveRunSummaries()).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('getActiveRunCount sums external and internally-tracked runs', async () => {
    const runner = createRunnerService({ dataDir: './data' });
    expect(await runner.getActiveRunCount()).toBe(0);

    runner.registerExternalRun('external-1', externalChild());
    expect(await runner.getActiveRunCount()).toBe(1);

    await runner.stopRun('external-1');
    expect(await runner.getActiveRunCount()).toBe(0);
  });

  // registerExternalRun also holds node-pty sessions (the host's TUI runs). On
  // Windows node-pty throws "Signals not supported on windows." for any signal,
  // so a signalled kill there stopped nothing and threw past stopRun, leaving
  // the TUI running while the run reported itself stopped.
  it('stopRun kills a node-pty external run without a signal on Windows', async () => {
    const runner = createRunnerService({ dataDir: './data' });
    const pty = { pid: 4321, kill: vi.fn((signal) => { if (signal && IS_WIN32) throw new Error('Signals not supported on windows.'); }) };
    runner.registerExternalRun('tui-run', pty);

    expect(await runner.stopRun('tui-run')).toBe(true);
    expect(pty.kill).toHaveBeenCalledWith(...(IS_WIN32 ? [] : ['SIGTERM']));
  });

  it('stopRun aborts an AbortController-style external run', async () => {
    const runner = createRunnerService({ dataDir: './data' });
    const controller = { abort: vi.fn() };
    runner.registerExternalRun('api-run', controller);
    expect(await runner.stopRun('api-run')).toBe(true);
    expect(controller.abort).toHaveBeenCalledTimes(1);
    expect(runner.consumeExternalRunStop('api-run')).toBe(true);
  });

  it('unregisterExternalRun clears a stale explicit-stop marker', async () => {
    const runner = createRunnerService({ dataDir: './data' });
    const child = externalChild();
    runner.registerExternalRun('done', child);
    await runner.stopRun('done');
    runner.unregisterExternalRun('done');
    expect(runner.consumeExternalRunStop('done')).toBe(false);
  });

  it('deleteRun kills an in-flight external run before removing its dir', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-del-'));
    const runner = createRunnerService({ dataDir });
    const child = externalChild();
    runner.registerExternalRun('live', child);

    // No on-disk dir for this run, but the live process must still be killed.
    const deleted = await runner.deleteRun('live');
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(runner.hasExternalRun('live')).toBe(false);
    // deleteRun returns false when the run dir doesn't exist on disk.
    expect(deleted).toBe(false);

    await rm(dataDir, { recursive: true, force: true });
  });

  it('treats a run id that climbs out of the runs directory as an unknown run', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-trav-'));
    await mkdir(join(dataDir, 'runs', 'real'), { recursive: true });
    await writeFile(join(dataDir, 'runs', 'real', 'output.txt'), 'out');
    await mkdir(join(dataDir, 'brain'), { recursive: true });
    await writeFile(join(dataDir, 'brain', 'output.txt'), 'secret');
    const runner = createRunnerService({ dataDir });

    // Express decodes %2F in :id, so these are the literal strings a route hands over.
    for (const id of ['../brain', '..', 'real/../../brain', '..\\brain']) {
      expect(await runner.deleteRun(id)).toBe(false);
      expect(await runner.getRunOutput(id)).toBeNull();
      expect(await runner.getRunPrompt(id)).toBeNull();
      expect(await runner.getRun(id)).toBeNull();
    }
    expect(await readFile(join(dataDir, 'brain', 'output.txt'), 'utf-8')).toBe('secret');

    // A genuine run id still resolves and deletes.
    expect(await runner.getRunOutput('real')).toBe('out');
    expect(await runner.deleteRun('real')).toBe(true);

    await rm(dataDir, { recursive: true, force: true });
  });
});

describe('AI Toolkit run history listing (#16557)', () => {
  const tempDirs = [];
  afterEach(async () => {
    providerRequest.mockReset();
    for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  const setup = async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-run-list-'));
    tempDirs.push(dataDir);
    const runsDir = join(dataDir, 'runs');
    const seed = async (id, patch = {}) => {
      await mkdir(join(runsDir, id), { recursive: true });
      const record = { id, source: 'devtools', startTime: '2026-01-01T00:00:00.000Z', endTime: '2026-01-01T00:01:00.000Z', success: true, ...patch };
      await atomicWrite(join(runsDir, id, 'metadata.json'), record);
      return record;
    };
    const metadataReads = () => fsPromises.readFile.mock.calls.filter(([path]) => String(path).endsWith('metadata.json')).length;
    return { dataDir, runsDir, seed, metadataReads, runner: createRunnerService({ dataDir }) };
  };
  const minute = (n) => `2026-01-01T00:${String(n).padStart(2, '0')}:00.000Z`;

  it('serves an unchanged run store from memory with the same page, order and totals', async () => {
    const { seed, metadataReads, runner } = await setup();
    for (let i = 0; i < 12; i++) await seed(`run-${i}`, { startTime: minute(i), source: i % 3 ? 'devtools' : 'pipeline' });
    const first = await runner.listRuns(5, 2, 'all');
    expect(first.total).toBe(12);
    expect(first.runs.map(run => run.id)).toEqual(['run-9', 'run-8', 'run-7', 'run-6', 'run-5']);
    const before = metadataReads();
    expect(await runner.listRuns(5, 2, 'all')).toEqual(first);
    expect((await runner.listRuns(50, 0, 'pipeline')).runs.map(run => run.id)).toEqual(['run-9', 'run-6', 'run-3', 'run-0']);
    expect(metadataReads()).toBe(before);
  });

  it('filters source and status before counting and applying the offset', async () => {
    const { seed, runner } = await setup();
    await seed('failed-old', { source: undefined, success: false, startTime: minute(1) });
    await seed('failed-new', { success: false, startTime: minute(3) });
    await seed('failed-other-source', { source: 'cos-agent', success: false, startTime: minute(4) });
    await seed('success', { startTime: minute(5) });
    await seed('active', { success: null, startTime: minute(6) });

    expect(await runner.listRuns(1, 1, 'devtools', 'failed'))
      .toMatchObject({ total: 2, runs: [{ id: 'failed-old' }] });
    expect(await runner.listRuns(1, 0, 'all', 'running'))
      .toMatchObject({ total: 1, runs: [{ id: 'active' }] });
    expect(await runner.listRuns(1, 0, 'all', 'success'))
      .toMatchObject({ total: 1, runs: [{ id: 'success' }] });
  });

  it('reflects records finalized, patched, deleted or created since the last listing', async () => {
    const { runsDir, seed, runner } = await setup();
    await seed('finished', { startTime: minute(1) });
    await seed('open', { startTime: minute(2), endTime: null, success: null });
    await seed('failed', { startTime: minute(3), success: false });
    await seed('doomed', { startTime: minute(4) });
    await runner.listRuns();

    // In-process finalize through the toolkit's own API run path.
    const reader = { read: vi.fn(async () => ({ done: true })), cancel: vi.fn(), releaseLock: vi.fn() };
    providerRequest.mockImplementation(vi.fn(async () => ({ ok: true, body: { getReader: () => reader } })));
    const settled = new Promise(resolve => runner.executeApiRun({ runId: 'open',
      provider: { id: 'example', endpoint: 'https://api.example.com/v1' }, prompt: 'Example', onSettled: resolve }));
    await settled;
    // A host service outside the toolkit patching an already-finished record.
    const patched = JSON.parse(await readFile(join(runsDir, 'finished', 'metadata.json'), 'utf8'));
    await atomicWrite(join(runsDir, 'finished', 'metadata.json'), { ...patched, qualityOutcome: 'accepted' });
    await runner.deleteRun('doomed');
    // Another process creating a run directory.
    await seed('elsewhere', { startTime: minute(5) });

    const { runs, total } = await runner.listRuns();
    expect(total).toBe(4);
    const byId = Object.fromEntries(runs.map(run => [run.id, run]));
    expect(Object.keys(byId)).toEqual(['elsewhere', 'failed', 'open', 'finished']);
    expect(byId.open.success).toBe(true);
    expect(byId.open.endTime).toEqual(expect.any(String));
    expect(byId.finished.qualityOutcome).toBe('accepted');

    expect(await runner.deleteFailedRuns()).toBe(1);
    expect((await runner.listRuns()).runs.map(run => run.id)).toEqual(['elsewhere', 'open', 'finished']);
  });

  it('keeps a record that was unreadable once visible after it is written, and hands out copies', async () => {
    const { runsDir, seed, runner } = await setup();
    await mkdir(join(runsDir, 'late'), { recursive: true });
    await writeFile(join(runsDir, 'late', 'metadata.json'), '{"id": "la');
    expect((await runner.listRuns()).total).toBe(0);
    await seed('late');
    const { runs } = await runner.listRuns();
    expect(runs.map(run => run.id)).toEqual(['late']);
    runs[0].success = false;
    expect((await runner.listRuns()).runs[0].success).toBe(true);
  });
});
