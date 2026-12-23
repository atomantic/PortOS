import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * Tests for loops.js
 *
 * Mocks: file utilities (file I/O), runner.js (AI execution), providers.js (provider lookup).
 * Tests: createLoop, stopLoop, triggerLoop, executeIteration error logging.
 */

vi.mock('../lib/loops/legacyOutput.js', () => ({
  removeLegacyLoopOutput: vi.fn().mockResolvedValue({ removed: 0 }),
}));

vi.mock('../lib/backupSnapshotBoundary.js', () => ({
  withBackupAssetPublication: (work) => work(),
}));

vi.mock('../lib/fileUtils.js', () => ({
  tryReadFile: vi.fn().mockResolvedValue(null),
  atomicWrite: vi.fn().mockResolvedValue(undefined),
  PATHS: { data: '/fake/data', root: '/fake/root' },
  // Mirrors the strict real reader over the tryReadFile fixture: null is a genuine
  // empty store, unparseable bytes throw instead of collapsing to the default.
  readJSONFile: vi.fn(async (path, defaultValue, { strict } = {}) => {
    const raw = await tryReadFile(path);
    if (raw === null) return defaultValue;
    try {
      return JSON.parse(raw);
    } catch {
      if (strict) throw Object.assign(new Error('Unreadable JSON file'), { code: 'UNREADABLE_STORE' });
      return defaultValue;
    }
  })
}));

vi.mock('./runner.js', () => ({
  createRun: vi.fn(),
  stopRun: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('./promptRunner.js', () => ({
assertProvider: (provider, { message, code, status = 503 } = {}) => {
    if (provider) return;
    const err = new Error(message || 'No AI provider available');
    if (code) { err.status = status; err.code = code; }
    throw err;
  },
  runPromptThroughProvider: vi.fn(),
  resolveProviderAndModel: vi.fn(),
}));

vi.mock('./provider/providers.js', () => ({
  listSelectableProviders: vi.fn(),
  getActiveProvider: vi.fn(),
}));

import { tryReadFile, atomicWrite } from '../lib/fileUtils.js';
import { createRun, stopRun } from './runner.js';
import { runPromptThroughProvider, resolveProviderAndModel } from './promptRunner.js';
import { getActiveProvider, listSelectableProviders } from './provider/providers.js';
import { BOOT_GRACE_MS, getEvent, drain } from './eventScheduler.js';
import {
  createLoop,
  getLoop,
  restoreLoops,
  resumeLoop,
  stopLoop,
  deleteLoop,
  triggerLoop,
  updateLoop,
  withLiveRestore,
  getAvailableProviders,
  loopEvents
} from './loops.js';

// Convenience aliases after import
const mockCreateRun = createRun;
const mockRunPrompt = runPromptThroughProvider;
const mockResolveProvider = resolveProviderAndModel;
const mockGetProviderById = { mockResolvedValue: (v) => mockResolveProvider.mockResolvedValue({ provider: v, selectedModel: null }) };
const mockGetActiveProvider = getActiveProvider;
const mockListSelectableProviders = listSelectableProviders;

const MOCK_PROVIDER = {
  id: 'claude',
  name: 'Claude',
  defaultModel: 'claude-3-sonnet',
  command: 'claude'
};

const MOCK_RUN_RESULT = {
  metadata: { id: 'run-123' },
  provider: MOCK_PROVIDER
};

// executeIteration re-reads the loop record from disk before dispatching, so the
// promise chain a fire-and-forget iteration walks is a few microtask turns deep.
// Flush generously rather than pinning an exact turn count.
async function flushAsync(turns = 20) {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

function setupProviderMocks() {
  mockGetProviderById.mockResolvedValue(MOCK_PROVIDER);
  mockGetActiveProvider.mockResolvedValue(MOCK_PROVIDER);
  mockListSelectableProviders.mockResolvedValue([]);
  mockCreateRun.mockResolvedValue(MOCK_RUN_RESULT);
  // runPromptThroughProvider is fire-and-forget in loops.js (started, then
  // .then chains onComplete). Resolve quickly so the iteration completes.
  mockRunPrompt.mockImplementation(async ({ onRunCreated }) => {
    onRunCreated?.('run-123', {});
    return { text: '', runId: 'run-123', model: 'test' };
  });
}

describe('loops.js', () => {
  // Track IDs of loops created in each test so afterEach can stop them reliably.
  // getLoops() reads from the mocked tryReadFile (which stays '[]'), so we cannot
  // rely on it to discover active loops; instead we intercept atomicWrite.
  let createdLoopIds = [];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    createdLoopIds = [];
    // Default: file has no saved loops
    tryReadFile.mockResolvedValue('[]');
    atomicWrite.mockImplementation((_path, data) => {
      try {
        // atomicWrite receives the data object directly (not JSON string)
        const loops = Array.isArray(data) ? data : JSON.parse(typeof data === 'string' ? data : JSON.stringify(data));
        if (Array.isArray(loops)) {
          for (const l of loops) {
            if (l.id && !createdLoopIds.includes(l.id)) createdLoopIds.push(l.id);
          }
        }
      } catch { /* ignore non-loop writes */ }
      return Promise.resolve(undefined);
    });
    setupProviderMocks();
  });

  afterEach(async () => {
    // Stop all loops created in this test to clear timers and prevent cross-test interference
    for (const id of createdLoopIds) {
      await stopLoop(id).catch(() => {});
    }
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  describe('getAvailableProviders', () => {
    it('returns selectable models and keeps only the active disabled provider', async () => {
      const activeDisabled = {
        id: 'active-disabled',
        name: 'Active Disabled',
        type: 'cli',
        command: 'codex',
        defaultModel: 'example-active-model',
        enabled: false,
        models: ['example-active-model'],
        apiKey: 'must-not-leak',
      };
      const enabled = {
        id: 'enabled-provider',
        name: 'Enabled Provider',
        type: 'api',
        defaultModel: 'example-enabled-model',
        enabled: true,
        models: ['example-enabled-model', 'example-second-model'],
        harnessId: 'direct',
      };
      const disabled = {
        id: 'disabled-provider',
        name: 'Disabled Provider',
        type: 'api',
        enabled: false,
        models: ['example-hidden-model'],
      };
      mockListSelectableProviders.mockResolvedValue([activeDisabled, enabled, disabled]);
      mockGetActiveProvider.mockResolvedValue(activeDisabled);

      const payload = await getAvailableProviders();
      expect(payload).toEqual({
        providers: [
          expect.objectContaining({
            id: 'active-disabled',
            enabled: false,
            models: ['example-active-model'],
            isActive: true,
          }),
          expect.objectContaining({
            id: 'enabled-provider',
            enabled: true,
            models: ['example-enabled-model', 'example-second-model'],
            isActive: false,
            harnessId: 'direct',
          }),
        ],
        activeProviderId: 'active-disabled',
      });

      expect(payload.providers.find(provider => provider.id === 'disabled-provider')).toBeUndefined();
      expect(payload.providers[0]).not.toHaveProperty('apiKey');
      expect(mockListSelectableProviders).toHaveBeenCalledOnce();
    });
  });

  // ===========================================================================
  // createLoop
  // ===========================================================================
  describe('createLoop', () => {
    it('creates a loop with the expected shape and status:running', async () => {
      const loop = await createLoop({
        prompt: 'check system health',
        interval: '1m',
        name: 'Health Check',
        runImmediately: false
      });

      expect(loop.prompt).toBe('check system health');
      expect(loop.name).toBe('Health Check');
      expect(loop.status).toBe('running');
      expect(loop.intervalMs).toBe(60_000);
      expect(typeof loop.id).toBe('string');
      expect(loop.id).toHaveLength(8);
    });

    it('rejects an interval above the 2^31-1 ms timer limit but accepts 24d', async () => {
      await expect(createLoop({ prompt: 'p', interval: '30d', runImmediately: false }))
        .rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
      const loop = await createLoop({ prompt: 'p', interval: '24d', runImmediately: false });
      expect(loop.intervalMs).toBe(24 * 86_400_000);
    });

    it('persists the loop to disk via atomicWrite', async () => {
      await createLoop({ prompt: 'test loop', interval: '30s', runImmediately: false });
      expect(atomicWrite).toHaveBeenCalled();
      // atomicWrite receives the data object directly (not a JSON string)
      const saved = atomicWrite.mock.calls[0][1];
      expect(Array.isArray(saved)).toBe(true);
      expect(saved[0].prompt).toBe('test loop');
    });

    it('emits a created event with the loop data', async () => {
      const emitted = [];
      loopEvents.on('created', (data) => emitted.push(data));

      await createLoop({ prompt: 'emit test', interval: '15s', runImmediately: false });

      expect(emitted).toHaveLength(1);
      expect(emitted[0].loop.prompt).toBe('emit test');
      loopEvents.removeAllListeners('created');
    });

    it('throws when interval is shorter than 10 seconds', async () => {
      await expect(
        createLoop({ prompt: 'fast loop', interval: '5s', runImmediately: false })
      ).rejects.toThrow('Interval must be between 10 seconds and 24 days');
    });

    it('rejects whitespace-only prompts before saving or dispatching', async () => {
      await expect(
        createLoop({ prompt: '  \t\n', interval: '1m' })
      ).rejects.toThrow('Prompt is required');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(atomicWrite).not.toHaveBeenCalled();
      expect(mockRunPrompt).not.toHaveBeenCalled();
    });

    it('dispatches the exact saved prompt on the first iteration', async () => {
      const prompt = '    example\n\n';
      // The first iteration starts immediately, so it must read back what createLoop saved.
      let disk = '[]';
      tryReadFile.mockImplementation(async () => disk);
      atomicWrite.mockImplementation(async (_path, data) => { disk = JSON.stringify(data); });
      const { id } = await createLoop({ prompt, interval: '1m' });
      createdLoopIds.push(id);
      expect(JSON.parse(disk)[0].prompt).toBe(prompt);

      await vi.advanceTimersByTimeAsync(100);
      expect(mockRunPrompt).toHaveBeenCalledTimes(1);
      expect(mockRunPrompt.mock.calls[0][0].prompt).toBe(prompt);
    });
  });

  // ===========================================================================
  // stopLoop
  // ===========================================================================
  describe('stopLoop', () => {
    it('removes loop from activeLoops and persists stopped status', async () => {
      const loop = await createLoop({
        prompt: 'stop me',
        interval: '30s',
        runImmediately: false
      });

      // Capture the loop data that was written to disk
      // atomicWrite receives the data object directly; stringify it for tryReadFile mock
      const savedBefore = atomicWrite.mock.calls[0][1];
      tryReadFile.mockResolvedValue(JSON.stringify(savedBefore));

      await stopLoop(loop.id);

      // atomicWrite called again with updated status
      const lastWriteCall = atomicWrite.mock.calls[atomicWrite.mock.calls.length - 1];
      // atomicWrite receives the data object directly (not a JSON string)
      const savedAfter = lastWriteCall[1];
      const stoppedEntry = savedAfter.find(l => l.id === loop.id);
      expect(stoppedEntry.status).toBe('stopped');
    });

    it('emits a stopped event with the loop id', async () => {
      const loop = await createLoop({
        prompt: 'emit stop',
        interval: '30s',
        runImmediately: false
      });

      // atomicWrite receives the data object directly; stringify it for tryReadFile mock
      const savedBefore = atomicWrite.mock.calls[0][1];
      tryReadFile.mockResolvedValue(JSON.stringify(savedBefore));

      const emitted = [];
      loopEvents.on('stopped', (data) => emitted.push(data));

      await stopLoop(loop.id);

      expect(emitted).toHaveLength(1);
      expect(emitted[0].id).toBe(loop.id);
      loopEvents.removeAllListeners('stopped');
    });

    it('throws when loop is not running', async () => {
      await expect(stopLoop('nonexistent-id')).rejects.toThrow('not running');
    });
  });

  // ===========================================================================
  // triggerLoop
  // ===========================================================================
  describe('triggerLoop', () => {
    it('returns { triggered: true } immediately', async () => {
      const loop = await createLoop({
        prompt: 'trigger test',
        interval: '30s',
        runImmediately: false
      });

      // atomicWrite receives the data object directly; stringify it for tryReadFile mock
      const savedBefore = atomicWrite.mock.calls[0][1];
      tryReadFile.mockResolvedValue(JSON.stringify(savedBefore));

      const result = await triggerLoop(loop.id);
      expect(result).toEqual({ triggered: true });
    });

    it('refuses a second trigger while an iteration is running', async () => {
      const loop = await createLoop({ prompt: 'trigger test', interval: '30s', runImmediately: false });
      tryReadFile.mockResolvedValue(JSON.stringify(atomicWrite.mock.calls[0][1]));
      mockRunPrompt.mockImplementation(({ onRunCreated }) => {
        onRunCreated?.('run-123', {});
        return new Promise(() => {});
      });

      await triggerLoop(loop.id);
      await flushAsync();
      await expect(triggerLoop(loop.id)).rejects.toMatchObject({
        status: 409,
        code: 'INVALID_STATE',
        message: 'An iteration is already running',
      });
      expect(mockRunPrompt).toHaveBeenCalledOnce();
    });

    it('throws when loop id does not exist in saved file', async () => {
      tryReadFile.mockResolvedValue('[]');
      await expect(triggerLoop('ghost-id')).rejects.toThrow('not found');
    });

    it('throws when loop is not in activeLoops (not running)', async () => {
      // Write a loop to disk but don't start it in activeLoops
      const loopRecord = [{
        id: 'test-stopped',
        prompt: 'stopped loop',
        intervalMs: 30_000,
        status: 'stopped'
      }];
      tryReadFile.mockResolvedValue(JSON.stringify(loopRecord));
      await expect(triggerLoop('test-stopped')).rejects.toThrow('not running');
    });
  });

  // ===========================================================================
  // executeIteration error logging via triggerLoop
  // ===========================================================================
  describe('cancelling an in-flight iteration', () => {
    async function startPendingIteration() {
      const loop = await createLoop({ prompt: 'cancel test', interval: '30s', runImmediately: false });
      tryReadFile.mockResolvedValue(JSON.stringify(atomicWrite.mock.calls[0][1]));
      mockRunPrompt.mockImplementation(({ onRunCreated }) => {
        onRunCreated?.('run-123', {});
        return new Promise(() => {});
      });
      await triggerLoop(loop.id);
      await flushAsync();
      return loop;
    }

    it('stopLoop stops the in-flight run', async () => {
      const loop = await startPendingIteration();
      await stopLoop(loop.id);
      expect(stopRun).toHaveBeenCalledWith('run-123');
    });

    it('deleteLoop stops the in-flight run', async () => {
      const loop = await startPendingIteration();
      await deleteLoop(loop.id);
      expect(stopRun).toHaveBeenCalledWith('run-123');
    });

    it('stopLoop on an idle loop does not call stopRun', async () => {
      const loop = await createLoop({ prompt: 'idle', interval: '30s', runImmediately: false });
      await stopLoop(loop.id);
      expect(stopRun).not.toHaveBeenCalled();
    });
  });

  describe('error handling in executeIteration', () => {
    it('logs console.error when the central prompt runner rejects', async () => {
      const loop = await createLoop({
        prompt: 'error test',
        interval: '30s',
        runImmediately: false
      });

      // atomicWrite receives the data object directly; stringify it for tryReadFile mock
      const savedBefore = atomicWrite.mock.calls[0][1];
      tryReadFile.mockResolvedValue(JSON.stringify(savedBefore));

      // Make runPromptThroughProvider reject (replaces the old executeCliRun
      // rejection path — same failure surface, new dispatcher).
      mockRunPrompt.mockRejectedValue(new Error('CLI execution failed'));

      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await triggerLoop(loop.id);

      await flushAsync();

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('CLI execution failed')
      );
      consoleSpy.mockRestore();
    });

    it('emits iteration:error event when no provider is available', async () => {
      mockGetProviderById.mockResolvedValue(null);
      mockGetActiveProvider.mockResolvedValue(null);

      const loop = await createLoop({
        prompt: 'no-provider test',
        interval: '30s',
        runImmediately: false
      });

      // atomicWrite receives the data object directly; stringify it for tryReadFile mock
      const savedBefore = atomicWrite.mock.calls[0][1];
      tryReadFile.mockResolvedValue(JSON.stringify(savedBefore));

      const errors = [];
      loopEvents.on('iteration:error', (data) => errors.push(data));

      await triggerLoop(loop.id);
      await flushAsync();

      expect(errors.length).toBeGreaterThan(0);
      expect(errors[0].error).toBe('No AI provider available');
      loopEvents.removeAllListeners('iteration:error');
    });

    it('forwards a typed provider refusal but keeps unexpected resolution failures generic', async () => {
      const loop = await createLoop({ prompt: 'refusal test', interval: '30s', runImmediately: false });
      tryReadFile.mockResolvedValue(JSON.stringify(atomicWrite.mock.calls.at(-1)[1]));
      const errors = [];
      loopEvents.on('iteration:error', (data) => errors.push(data));
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      mockResolveProvider.mockRejectedValueOnce(Object.assign(new Error('AI provider "Example" is disabled.'), { code: 'PROVIDER_DISABLED' }));
      await triggerLoop(loop.id);
      await flushAsync();
      mockResolveProvider.mockRejectedValueOnce(new Error('registry unreadable at /example/path'));
      await triggerLoop(loop.id);
      await flushAsync();

      expect(errors.map((e) => e.error)).toEqual(['AI provider "Example" is disabled.', 'No AI provider available']);
      consoleSpy.mockRestore();
      loopEvents.removeAllListeners('iteration:error');
    });
  });

  // ===========================================================================
  // successful-completion persistence (regression: onComplete called a bare
  // `writeFile` that was no longer imported — a ReferenceError thrown inside
  // the success branch was swallowed by the wrapper but skipped the
  // updatePersistedLoop call after it, so lastRun/iterationCount never landed)
  // ===========================================================================
  describe('successful iteration persistence', () => {
    it('emits completion once the iteration history is saved', async () => {
      const loop = await createLoop({
        prompt: 'success test',
        interval: '30s',
        runImmediately: false,
      });
      const savedBefore = atomicWrite.mock.calls[0][1];
      tryReadFile.mockResolvedValue(JSON.stringify(savedBefore));

      const completes = [];
      loopEvents.on('iteration:complete', (data) => completes.push(data));
      let finishSave;
      atomicWrite.mockImplementation((_path, data) => {
        if (data.some(record => record.iterationCount === 1)) {
          return new Promise(resolve => { finishSave = resolve; });
        }
        return Promise.resolve();
      });
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      atomicWrite.mockClear();

      await triggerLoop(loop.id);
      await flushAsync();

      expect(finishSave).toBeTypeOf('function');
      expect(completes).toHaveLength(0);
      finishSave();
      await flushAsync();

      // The success branch must NOT log its swallowed-throw message — that only
      // fires if onComplete threw (the bare-writeFile ReferenceError regression).
      expect(consoleSpy).not.toHaveBeenCalledWith(
        expect.stringContaining('onComplete (success branch) threw')
      );
      expect(completes.length).toBeGreaterThan(0);
      expect(atomicWrite.mock.calls).toEqual([[expect.stringMatching(/loops\.json$/), [
        expect.objectContaining({
          lastRun: expect.any(Number),
          iterationCount: 1,
          lastExitCode: 0,
          history: [expect.objectContaining({ iteration: 1, success: true })],
        }),
      ]]]);

      loopEvents.removeAllListeners('iteration:complete');
      consoleSpy.mockRestore();
    });
  });

  // ===========================================================================
  // provider-fallback branch (#1155 regression)
  // ===========================================================================
  describe('provider fallback rebind', () => {
    it('passes timeout and effort through the hub and adopts the provider that ran', async () => {
      const FALLBACK_PROVIDER = { id: 'fallback-provider', name: 'Fallback', defaultModel: 'fb', command: 'fb' };
      mockRunPrompt.mockImplementation(async ({ onRunCreated }) => {
        onRunCreated?.('run-fallback', {});
        return { text: 'done', runId: 'run-fallback', model: 'fb', provider: FALLBACK_PROVIDER };
      });
      const loop = await createLoop({ prompt: 'fallback test', interval: '30s', timeout: 4321, runImmediately: false });
      tryReadFile.mockResolvedValue(JSON.stringify(atomicWrite.mock.calls[0][1]));
      const done = [];
      loopEvents.on('iteration:complete', (e) => done.push(e));
      await triggerLoop(loop.id);
      await flushAsync(200);
      loopEvents.removeAllListeners('iteration:complete');
      expect(mockCreateRun).not.toHaveBeenCalled();
      expect(mockRunPrompt.mock.calls[0][0]).toMatchObject({ timeout: 4321, source: 'loop', sourceId: loop.id });
      expect(done[0]).toMatchObject({ provider: 'Fallback', model: 'fb' });
    });

    it('stops the run when the loop was stopped before onRunCreated fired', async () => {
      let fire;
      mockRunPrompt.mockImplementation(({ onRunCreated }) => { fire = onRunCreated; return new Promise(() => {}); });
      const loop = await createLoop({ prompt: 'admission stop', interval: '30s', runImmediately: false });
      tryReadFile.mockResolvedValue(JSON.stringify(atomicWrite.mock.calls[0][1]));
      await triggerLoop(loop.id);
      await flushAsync();
      await stopLoop(loop.id);
      expect(stopRun).not.toHaveBeenCalled();
      fire('run-late', {});
      await flushAsync();
      expect(stopRun).toHaveBeenCalledWith('run-late');
    });
  });

  // ===========================================================================
  // live edits reach the running interval (#5648) — the timer used to close
  // over the record it was armed with, so an edit persisted to disk but the
  // interval kept running the OLD prompt/provider/cwd/timeout until restart.
  // Driven through the TIMER (not triggerLoop, which always re-read) because
  // the timer is the only seam that exposed the stale closure.
  // ===========================================================================
  describe('edits reach the running interval', () => {
    let disk;

    beforeEach(() => {
      disk = [];
      tryReadFile.mockImplementation(async (path) =>
        String(path).endsWith('loops.json') ? JSON.stringify(disk) : null
      );
      atomicWrite.mockImplementation(async (path, data) => {
        if (String(path).endsWith('loops.json') && Array.isArray(data)) {
          disk = JSON.parse(JSON.stringify(data));
          for (const l of disk) {
            if (l.id && !createdLoopIds.includes(l.id)) createdLoopIds.push(l.id);
          }
        }
      });
    });

    it('keeps prior results and runs the next scheduled iteration with the edited settings', async () => {
      const loop = await createLoop({
        prompt: 'old prompt',
        interval: '30s',
        cwd: '/old/cwd',
        providerId: 'old-provider',
        timeout: 600_000,
        runImmediately: false,
      });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(mockRunPrompt.mock.calls[0][0].timeout).toBe(600_000);

      const updated = await updateLoop(loop.id, {
        name: 'New name',
        prompt: 'new prompt',
        providerId: 'new-provider',
        cwd: '/new/cwd',
        timeout: 750_000,
      });
      expect(updated).toMatchObject({ isRunning: true, currentIteration: 1, history: [{ iteration: 1 }] });

      await vi.advanceTimersByTimeAsync(30_000);

      expect(mockResolveProvider).toHaveBeenLastCalledWith({ providerId: 'new-provider' });
      expect(mockRunPrompt).toHaveBeenCalledTimes(2);
      expect(mockRunPrompt.mock.calls[1][0]).toMatchObject({
        label: 'Loop: New name #2',
        prompt: 'new prompt',
        cwd: '/new/cwd',
        timeout: 750_000,
      });
    });

    it('re-arms on an interval change without leaking the old timer', async () => {
      const loop = await createLoop({
        prompt: 'interval test',
        interval: '30s',
        runImmediately: false,
      });

      await updateLoop(loop.id, { interval: '60s' });

      // The old 30s handle must have been cleared — nothing fires at 30s.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(mockRunPrompt).not.toHaveBeenCalled();

      // The new 60s handle fires on its own schedule.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(mockRunPrompt).toHaveBeenCalledTimes(1);
    });
  });

  describe('restoreLoops honors the persisted lastRun', () => {
    const HOUR = 3_600_000;
    const rec = (id, lastRun, intervalMs = 24 * HOUR) => ({
      id, name: id, prompt: 'p', intervalMs, status: 'running', lastRun, iterationCount: 1
    });
    const stubDisk = (loops) => {
      tryReadFile.mockImplementation(async (path) =>
        String(path).endsWith('loops.json') ? JSON.stringify(loops) : null
      );
      createdLoopIds.push(...loops.map(l => l.id));
    };

    it('restores saved history and keeps the newest 50 entries on the next run', async () => {
      const savedHistory = Array.from({ length: 50 }, (_, i) => ({
        iteration: i + 1, exitCode: 0, success: true, summary: 'saved', duration: 12, provider: 'Example', timestamp: Date.now(),
      }));
      const id = 'history';
      stubDisk([{ ...rec(id, Date.now(), HOUR), iterationCount: 50, history: savedHistory }]);

      await restoreLoops();
      expect((await getLoop(id)).history).toEqual(savedHistory);
      await vi.advanceTimersByTimeAsync(HOUR);

      const [stored] = atomicWrite.mock.lastCall[1];
      expect(stored.history).toEqual([
        ...savedHistory.slice(1),
        expect.objectContaining({ iteration: 51, success: true }),
      ]);
    });

    it('fires at lastRun + interval, then every interval', async () => {
      stubDisk([rec('l1', Date.now() - 23 * HOUR)]);
      await restoreLoops();

      await vi.advanceTimersByTimeAsync(HOUR - 1000);
      expect(mockRunPrompt).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(mockRunPrompt).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(24 * HOUR);
      expect(mockRunPrompt).toHaveBeenCalledTimes(2);
    });

    it('runs one staggered catch-up per overdue loop, then resumes the interval', async () => {
      stubDisk([rec('o1', Date.now() - 100 * HOUR, HOUR), rec('o2', Date.now() - 100 * HOUR, HOUR)]);
      await restoreLoops();

      await vi.advanceTimersByTimeAsync(BOOT_GRACE_MS - 1);
      expect(mockRunPrompt).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(mockRunPrompt).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(9_000);
      expect(mockRunPrompt).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(mockRunPrompt).toHaveBeenCalledTimes(2);

      // No further catch-ups for the missed intervals; next runs are an interval later.
      await vi.advanceTimersByTimeAsync(HOUR - 10_001);
      expect(mockRunPrompt).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(mockRunPrompt).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mockRunPrompt).toHaveBeenCalledTimes(4);
    });

    it('does not fire a stored oversized interval early', async () => {
      const intervalMs = 2_592_000_000; // 30 days, above the 2^31-1 ms timer limit
      stubDisk([rec('big', Date.now(), intervalMs)]);
      await restoreLoops();
      await vi.advanceTimersByTimeAsync(2 ** 31);
      expect(mockRunPrompt).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(intervalMs - 2 ** 31);
      expect(mockRunPrompt).toHaveBeenCalledTimes(1);
    });

    it('lists a running loop on the scheduler with readable metadata', async () => {
      const loop = await createLoop({ prompt: 'p', interval: '1m', name: 'Digest', runImmediately: false });
      expect(getEvent(`loop:${loop.id}`)).toMatchObject({ active: true, intervalMs: 60_000, metadata: { source: 'loops', description: 'Loop: Digest' } });
      await stopLoop(loop.id);
      expect(getEvent(`loop:${loop.id}`)).toBeNull();
    });

    it('stopLoop before the first fire cancels it', async () => {
      stubDisk([rec('s1', Date.now() - 100 * HOUR, HOUR)]);
      await restoreLoops();
      await stopLoop('s1');
      await vi.advanceTimersByTimeAsync(2 * HOUR);
      expect(mockRunPrompt).not.toHaveBeenCalled();
    });

    it('keeps the full interval for a loop that never completed an iteration', async () => {
      stubDisk([rec('n1', null, HOUR)]);
      await restoreLoops();
      await vi.advanceTimersByTimeAsync(HOUR - 1000);
      expect(mockRunPrompt).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(mockRunPrompt).toHaveBeenCalledTimes(1);
    });
  });

  describe('resumeLoop concurrency', () => {
    it('arms the edited interval when resume is queued during an update', async () => {
      let disk = [{ id: 'resume-edit', name: 'race', prompt: 'p', intervalMs: 30_000, status: 'stopped' }];
      const { promise: writeGate, resolve: releaseWrite } = Promise.withResolvers();
      const { promise: started, resolve: writeStarted } = Promise.withResolvers();
      tryReadFile.mockImplementation(async path => String(path).endsWith('loops.json') ? JSON.stringify(disk) : null);
      atomicWrite.mockImplementation(async (_path, data) => {
        writeStarted();
        await writeGate;
        disk = JSON.parse(JSON.stringify(data));
      });

      try {
        const update = updateLoop('resume-edit', { interval: '60s' });
        await started;
        const resume = resumeLoop('resume-edit');
        releaseWrite();
        await Promise.all([update, resume]);

        await vi.advanceTimersByTimeAsync(30_000);
        expect(mockRunPrompt).toHaveBeenCalledTimes(1); // the immediate run only
        await vi.advanceTimersByTimeAsync(30_000);
        expect(mockRunPrompt).toHaveBeenCalledTimes(2);
      } finally {
        await deleteLoop('resume-edit');
      }
    });

    it('clears the timer when deletion is queued during a resume write', async () => {
      let disk = [{ id: 'resume-delete', name: 'race', prompt: 'p', intervalMs: 30_000, status: 'stopped' }];
      let releaseWrite;
      let writeStarted;
      const writeGate = new Promise(resolve => { releaseWrite = resolve; });
      const started = new Promise(resolve => { writeStarted = resolve; });
      tryReadFile.mockImplementation(async path => String(path).endsWith('loops.json') ? JSON.stringify(disk) : null);
      atomicWrite.mockImplementation(async (_path, data) => {
        if (data[0]?.status === 'running') {
          writeStarted();
          await writeGate;
        }
        disk = JSON.parse(JSON.stringify(data));
      });

      const resume = resumeLoop('resume-delete');
      await started;
      const removal = deleteLoop('resume-delete');
      releaseWrite();
      await Promise.all([resume, removal]);

      expect(disk).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('arms one timer and rejects the overlapping resume during its write', async () => {
      let disk = [{ id: 'resume-race', name: 'race', prompt: 'p', intervalMs: 60_000, status: 'stopped', iterationCount: 0 }];
      const { promise: writeGate, resolve: releaseWrite } = Promise.withResolvers();
      const { promise: started, resolve: writeStarted } = Promise.withResolvers();
      tryReadFile.mockImplementation(async path => String(path).endsWith('loops.json') ? JSON.stringify(disk) : null);
      atomicWrite.mockImplementation(async (_path, data) => {
        writeStarted();
        await writeGate;
        disk = JSON.parse(JSON.stringify(data));
      });

      const first = resumeLoop('resume-race');
      await started;
      const second = resumeLoop('resume-race');
      releaseWrite();
      await expect(first).resolves.toMatchObject({ id: 'resume-race' });
      await expect(second).rejects.toMatchObject({ status: 409, code: 'INVALID_STATE' });
      // The scheduler re-arms once the immediate iteration (now tracked to completion) settles.
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1); // the scheduler's pending run

      await deleteLoop('resume-race');
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  // ===========================================================================
  // Early rejection recovery (#9649) — if loadLoops rejects or setup fails
  // before the main run, active.running must be reset so subsequent ticks
  // can proceed without permanent wedge.
  // ===========================================================================
  describe('early rejection recovery and active.running reset', () => {
    let disk;

    beforeEach(() => {
      disk = [];
      tryReadFile.mockImplementation(async (path) =>
        String(path).endsWith('loops.json') ? JSON.stringify(disk) : null
      );
      atomicWrite.mockImplementation(async (path, data) => {
        if (String(path).endsWith('loops.json') && Array.isArray(data)) {
          disk = JSON.parse(JSON.stringify(data));
          for (const l of disk) {
            if (l.id && !createdLoopIds.includes(l.id)) createdLoopIds.push(l.id);
          }
        }
      });
    });

    it('resets active.running when loadLoops rejects during iteration', async () => {
      const loop = await createLoop({
        prompt: 'loadLoops test',
        interval: '30s',
        runImmediately: false,
      });

      // First call succeeds (when loop was created), but subsequent calls fail
      let callCount = 0;
      tryReadFile.mockImplementation(async (path) => {
        if (String(path).endsWith('loops.json')) {
          callCount++;
          if (callCount === 1) return JSON.stringify(disk);
          throw new Error('Disk I/O failed');
        }
        return null;
      });

      const errors = [];
      loopEvents.on('iteration:error', (data) => errors.push(data));

      await triggerLoop(loop.id);
      await flushAsync();

      expect(errors.length).toBeGreaterThan(0);
      expect(errors[0].error).toContain('Disk I/O failed');

      // Try to trigger again — if active.running wasn't reset, this would
      // no-op silently. With the fix, it should attempt the iteration.
      mockResolveProvider.mockResolvedValue({ provider: MOCK_PROVIDER, selectedModel: null });
      mockCreateRun.mockResolvedValue(MOCK_RUN_RESULT);
      mockRunPrompt.mockResolvedValue({ text: '', runId: 'run-2', model: 'test' });

      // Reset the tryReadFile mock so the second attempt can succeed
      callCount = 0;
      tryReadFile.mockImplementation(async (path) =>
        String(path).endsWith('loops.json') ? JSON.stringify(disk) : null
      );

      errors.length = 0;
      await triggerLoop(loop.id);
      await flushAsync();

      // Second trigger should have succeeded (no error from loadLoops)
      // Either it succeeds silently or only hits the createRun rejection if we
      // configured it to fail. But crucially, it does NOT immediately return
      // without trying because active.running stayed true.
      expect(mockResolveProvider).toHaveBeenCalled();

      loopEvents.removeAllListeners('iteration:error');
    });

    it('emits iteration:error when setup fails with unhandled rejection', async () => {
      const loop = await createLoop({
        prompt: 'early error test',
        interval: '30s',
        runImmediately: false,
      });

      // Make loadLoops throw an unhandled error (no .catch on this call)
      let callCount = 0;
      tryReadFile.mockImplementation(async (path) => {
        if (String(path).endsWith('loops.json')) {
          callCount++;
          if (callCount > 1) {  // First call is from createLoop, next is from trigger
            throw new Error('Unhandled loadLoops rejection');
          }
          return JSON.stringify(disk);
        }
        return null;
      });

      const errors = [];
      loopEvents.on('iteration:error', (data) => errors.push(data));

      await triggerLoop(loop.id);
      await flushAsync();

      expect(errors.length).toBeGreaterThan(0);
      expect(errors[0].error).toContain('Unhandled loadLoops rejection');

      loopEvents.removeAllListeners('iteration:error');
    });

    it('allows subsequent iterations after an early rejection when using the timer', async () => {
      const _loop = await createLoop({
        prompt: 'timer recovery test',
        interval: '30s',
        runImmediately: false,
      });

      // First tick: make loadLoops fail to simulate transient error
      let failOnce = true;
      tryReadFile.mockImplementation(async (path) => {
        if (String(path).endsWith('loops.json')) {
          if (failOnce) {
            failOnce = false;
            throw new Error('Transient I/O error');
          }
          return JSON.stringify(disk);
        }
        return null;
      });

      const errors = [];
      const starts = [];
      loopEvents.on('iteration:error', (data) => errors.push(data));
      loopEvents.on('iteration:start', (data) => starts.push(data));

      // First interval tick hits the error
      await vi.advanceTimersByTimeAsync(30_000);
      await flushAsync();
      expect(errors.length).toBeGreaterThan(0);
      expect(starts).toHaveLength(0);

      // Second interval tick should proceed because active.running was reset
      mockResolveProvider.mockResolvedValue({ provider: MOCK_PROVIDER, selectedModel: null });
      mockCreateRun.mockResolvedValue(MOCK_RUN_RESULT);
      mockRunPrompt.mockResolvedValue({ text: '', runId: 'run-ok', model: 'test' });

      await vi.advanceTimersByTimeAsync(30_000);
      await flushAsync();

      // Iteration should have started successfully (iteration:start emitted)
      expect(starts.length).toBeGreaterThan(0);

      loopEvents.removeAllListeners('iteration:error');
      loopEvents.removeAllListeners('iteration:start');
    });

  });

  // ===========================================================================
  // Durable-store safety, stop/delete races, live-restore fencing (#23787)
  // ===========================================================================
  describe('store integrity and lifecycle fencing', () => {
    let disk;
    const record = (id, extra = {}) => ({ id, name: id, prompt: 'p', intervalMs: 60_000, status: 'running', iterationCount: 0, ...extra });
    const useDisk = (initial) => {
      disk = initial;
      tryReadFile.mockImplementation(async path => (String(path).endsWith('loops.json') && disk !== null ? disk : null));
      atomicWrite.mockImplementation(async (_path, data) => { disk = JSON.stringify(data); });
    };

    it('refuses every mutator on a corrupt store without overwriting it', async () => {
      useDisk('{ not json');
      await expect(createLoop({ prompt: 'x', interval: '1m', runImmediately: false })).rejects.toMatchObject({ code: 'UNREADABLE_STORE' });
      await expect(deleteLoop('a')).rejects.toMatchObject({ code: 'UNREADABLE_STORE' });
      await expect(resumeLoop('a')).rejects.toMatchObject({ code: 'UNREADABLE_STORE' });
      await expect(updateLoop('a', { name: 'n' })).rejects.toMatchObject({ code: 'UNREADABLE_STORE' });
      expect(atomicWrite).not.toHaveBeenCalled();
      expect(disk).toBe('{ not json');
    });

    it('treats a missing store as empty so the first loop can be created', async () => {
      useDisk(null);
      const loop = await createLoop({ prompt: 'first', interval: '1m', runImmediately: false });
      createdLoopIds.push(loop.id);
      expect(JSON.parse(disk)).toHaveLength(1);
    });

    it('never dispatches a run when the loop is stopped during provider setup', async () => {
      useDisk(JSON.stringify([record('setup-stop')]));
      await restoreLoops();
      const { promise: gate, resolve: release } = Promise.withResolvers();
      mockResolveProvider.mockImplementation(async () => { await gate; return { provider: MOCK_PROVIDER, selectedModel: null }; });

      await triggerLoop('setup-stop');
      await flushAsync();
      expect(mockResolveProvider).toHaveBeenCalled();
      await stopLoop('setup-stop');
      release();
      await flushAsync();

      expect(mockRunPrompt).not.toHaveBeenCalled();
    });

    it('does not start an iteration for a loop deleted while its record loads', async () => {
      useDisk(JSON.stringify([record('load-delete')]));
      await restoreLoops();
      const { promise: gate, resolve: release } = Promise.withResolvers();
      const starts = [];
      loopEvents.on('iteration:start', d => starts.push(d));
      const baseRead = tryReadFile.getMockImplementation();
      // triggerLoop's own existence check reads first; the iteration's record read is the second.
      let reads = 0;
      tryReadFile.mockImplementation(async (path) => { if (++reads === 2) await gate; return baseRead(path); });
      await triggerLoop('load-delete');
      await deleteLoop('load-delete').catch(() => {});
      release();
      await flushAsync();

      expect(starts).toHaveLength(0);
      expect(mockRunPrompt).not.toHaveBeenCalled();
      loopEvents.removeAllListeners('iteration:start');
    });

    it('lets the scheduler track an in-flight iteration until the run settles', async () => {
      useDisk(JSON.stringify([record('tracked')]));
      await restoreLoops();
      const { promise: run, resolve: finish } = Promise.withResolvers();
      mockRunPrompt.mockImplementation(async () => { await run; return { text: '', runId: 'r', model: 'm' }; });

      await vi.advanceTimersByTimeAsync(60_000 + BOOT_GRACE_MS);
      expect(mockRunPrompt).toHaveBeenCalledTimes(1);
      let drained = false;
      const draining = drain().then(() => { drained = true; });
      await flushAsync();
      expect(drained).toBe(false);

      finish();
      await draining;
      expect(drained).toBe(true);
      await stopLoop('tracked');
    });

    it('keeps the loop active and stoppable when persisting the stop fails', async () => {
      useDisk(JSON.stringify([record('stop-fails')]));
      await restoreLoops();
      atomicWrite.mockRejectedValueOnce(new Error('disk full'));

      await expect(stopLoop('stop-fails')).rejects.toThrow('disk full');
      expect(JSON.parse(disk)[0].status).toBe('running');
      expect((await getLoop('stop-fails')).isRunning).toBe(true);

      await stopLoop('stop-fails');
      expect(JSON.parse(disk)[0].status).toBe('stopped');
    });

    it('withLiveRestore disarms loops during the restore and re-arms from the restored file', async () => {
      useDisk(JSON.stringify([record('old-loop')]));
      await restoreLoops();
      expect(getEvent('loop:old-loop')).toBeTruthy();

      await withLiveRestore(async (reload) => {
        expect(getEvent('loop:old-loop')).toBeFalsy();
        expect((await getLoop('old-loop')).isRunning).toBe(false);
        disk = JSON.stringify([record('new-loop')]);
        await reload();
      });

      expect(getEvent('loop:old-loop')).toBeFalsy();
      expect(getEvent('loop:new-loop')).toBeTruthy();
      expect((await getLoop('new-loop')).isRunning).toBe(true);
      await stopLoop('new-loop');
    });

    it('withLiveRestore re-arms the prior loops when the restore fails before reloading', async () => {
      useDisk(JSON.stringify([record('kept')]));
      await restoreLoops();

      await expect(withLiveRestore(async () => { throw new Error('transfer refused'); })).rejects.toThrow('transfer refused');

      expect(getEvent('loop:kept')).toBeTruthy();
      await stopLoop('kept');
    });
  });

});
