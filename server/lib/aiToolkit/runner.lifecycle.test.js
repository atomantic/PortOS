import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, rm, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { IS_WIN32 } from './runner.testFixtures.js';

const { providerRequest } = vi.hoisted(() => ({ providerRequest: vi.fn() }));

vi.mock('./internal/streamTransport.js', () => ({ requestProviderStream: providerRequest }));

// Passthrough, so the run-list tests can count metadata.json reads.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

const { createRunnerService } = await import('./runner.js');

const { REDACTED_RUN_CONTENT } = await import('./internal/createRun.js');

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

it('deleteRun aborts an active API run and its finalizer never recreates the run directory (#23966)', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const provider = { id: 'example', type: 'api', endpoint: 'https://api.example.com/v1', defaultModel: 'example-model' };
    const runner = createRunnerService({ dataDir, providerService: {} });
    const rejects = [];
    const reader = {
      read: () => new Promise((_, reject) => rejects.push(reject)),
      cancel: async () => { rejects.forEach(reject => reject(new Error('aborted'))); },
      releaseLock() {},
    };
    providerRequest.mockImplementation(async (_url, _init, signal) => {
      signal?.addEventListener?.('abort', () => rejects.forEach(reject => reject(new Error('aborted'))));
      return { ok: true, body: { getReader: () => reader } };
    });
    const { runId, runDir } = await runner.createRun({ providerId: provider.id, provider, prompt: 'hello', source: 'devtools' });
    const settled = Promise.withResolvers();
    runner.executeApiRun({ runId, provider, prompt: 'hello', onSettled: settled.resolve });
    await vi.waitFor(async () => expect(await runner.isRunActive(runId)).toBe(true));

    expect(await runner.deleteRun(runId)).toBe(true);
    expect(await runner.isRunActive(runId)).toBe(false);
    await settled.promise;
    await expect(stat(runDir)).rejects.toMatchObject({ code: 'ENOENT' });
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

it('records a subjectRef only when given one, and narrows deleteRunsBySource to exactly that subject', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const provider = { id: 'example', type: 'api', endpoint: 'https://api.example.com/v1', defaultModel: 'example-model' };
    const runner = createRunnerService({ dataDir, providerService: {} });
    const create = (extra) => runner.createRun({ providerId: provider.id, provider, prompt: 'a', source: 'example-report', ...extra });
    const owned = await create({ subjectRef: 'example:a' });
    await create({ subjectRef: 'example:ab' });
    const unowned = await create();

    expect(owned.metadata.subjectRef).toBe('example:a');
    expect(await runner.getRun(unowned.runId)).not.toHaveProperty('subjectRef');

    // A filter with no value narrows to nothing, never to the whole source.
    expect(await runner.deleteRunsBySource('example-report', { subjectRef: undefined })).toBe(0);
    expect(await runner.deleteRunsBySource('example-report', { subjectRef: '' })).toBe(0);
    expect(await runner.deleteRunsBySource('example-report', { subjectRef: 'example:a' })).toBe(1);
    expect(await runner.getRun(owned.runId)).toBeNull();
    expect((await runner.listRuns(50, 0, 'all')).total).toBe(2);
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

  const pinnedModelRecord = { noProviderFallback: true, models: ['listed'] };
  it.each([
    ['unavailable with fallback disabled', { available: false, allowFallback: false }, 503, 'PROVIDER_UNAVAILABLE',
      'Provider primary is unavailable (rate-limit) and fallback is disabled'],
    ['unavailable with no fallback', { available: false }, 503, 'PROVIDER_UNAVAILABLE',
      'Provider primary is unavailable (rate-limit) and no fallback is available. Recovery in: 5m'],
    ['pinned to an unlisted model', { record: pinnedModelRecord, model: 'other' }, 409, 'PROVIDER_PINNED_MODEL_UNAVAILABLE',
      'The pinned model is not listed; select and verify pricing before retrying.'],
    ['missing', { record: null }, 409, 'PROVIDER_NOT_FOUND', 'Provider not found'],
    ['disabled', { record: { enabled: false } }, 409, 'PROVIDER_DISABLED', 'Provider is disabled'],
  ])('types the refusal of a provider that is %s', async (_, { record = {}, available = true, allowFallback, model }, status, code, message) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'ai-toolkit-runner-'));
    tempDirs.push(dataDir);
    const primary = record && { id: 'primary', name: 'Primary', type: 'api', enabled: true, ...record };
    const providerService = {
      getAllProviders: vi.fn().mockResolvedValue({ providers: [primary] }),
      getProviderById: vi.fn().mockResolvedValue(primary),
    };
    const providerStatusService = {
      isAvailable: () => available,
      getFallbackProvider: () => null,
      getStatus: () => ({ reason: 'rate-limit' }),
      getTimeUntilRecovery: () => '5m',
    };
    const runner = createRunnerService({ dataDir, providerService, providerStatusService });

    await expect(runner.createRun({ providerId: 'primary', prompt: 'hi', model, allowFallback }))
      .rejects.toMatchObject({ status, code, message });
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
});
