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
