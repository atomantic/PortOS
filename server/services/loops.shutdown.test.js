import { describe, it, expect, vi, afterEach } from 'vitest';

// Shutdown quiesces the shared event scheduler for the rest of the process, so
// this lives in its own file instead of poisoning the main loops suite.

vi.mock('../lib/loops/legacyOutput.js', () => ({
  removeLegacyLoopOutput: vi.fn().mockResolvedValue({ removed: 0 }),
}));

vi.mock('../lib/fileUtils.js', () => ({
  tryReadFile: vi.fn(),
  atomicWrite: vi.fn().mockResolvedValue(undefined),
  PATHS: { data: '/fake/data', root: '/fake/root' },
  readJSONFile: vi.fn(async (path, defaultValue) => {
    const raw = await tryReadFile(path);
    return raw === null || raw === undefined ? defaultValue : JSON.parse(raw);
  })
}));

vi.mock('./runner.js', () => ({ createRun: vi.fn(), stopRun: vi.fn().mockResolvedValue(undefined) }));

vi.mock('./promptRunner.js', () => ({
  runPromptThroughProvider: vi.fn().mockResolvedValue({ text: '', runId: 'r', model: 'm' }),
  resolveProviderAndModel: vi.fn().mockResolvedValue({ provider: { name: 'Example', defaultModel: 'm' } }),
}));

vi.mock('./provider/providers.js', () => ({
  listSelectableProviders: vi.fn(),
  getActiveProvider: vi.fn(),
}));

import { tryReadFile } from '../lib/fileUtils.js';
import { runPromptThroughProvider } from './promptRunner.js';
import { quiesce, getEvent } from './eventScheduler.js';
import { createLoop, restoreLoops, resumeLoop, stopLoop } from './loops.js';

const HOUR = 3_600_000;

describe('loops during shutdown', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts no iteration once the scheduler is quiesced', async () => {
    vi.useFakeTimers();
    const record = { id: 'q1', name: 'q1', prompt: 'p', intervalMs: HOUR, status: 'stopped', lastRun: Date.now() - 100 * HOUR, iterationCount: 1 };
    tryReadFile.mockImplementation(async () => JSON.stringify([{ ...record, status: 'running' }]));
    await restoreLoops();
    expect(getEvent('loop:q1')).toMatchObject({ active: true });

    quiesce();
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
    expect(getEvent('loop:q1')).toMatchObject({ active: false });

    // Operator actions during the drain cannot start work either.
    await stopLoop('q1');
    tryReadFile.mockImplementation(async () => JSON.stringify([record]));
    await resumeLoop('q1');
    await createLoop({ prompt: 'p', interval: '1m' });
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(runPromptThroughProvider).not.toHaveBeenCalled();
  });
});
