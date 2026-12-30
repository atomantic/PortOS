import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const fsHooks = vi.hoisted(() => ({
  onStat: null,
  onReadJSONFile: null,
}));

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal();
  return {
    ...actual,
    stat: (...args) => (fsHooks.onStat ? fsHooks.onStat(actual.stat, ...args) : actual.stat(...args)),
  };
});
vi.mock('../../lib/fileUtils.js', async importOriginal => {
  const actual = await importOriginal();
  return makePathsProxy(actual, {
    dataRoot: () => lazyTempDataRoot('memory-lineage-'),
    overrides: {
      readJSONFile: (...args) => (
        fsHooks.onReadJSONFile
          ? fsHooks.onReadJSONFile(actual.readJSONFile, ...args)
          : actual.readJSONFile(...args)
      ),
    },
  });
});
vi.mock('./memoryBackend.js', () => ({
  DEFAULT_MEMORY_CONFIG: { maxContextTokens: 2000, minRelevanceThreshold: 0.5 },
  getMemories: vi.fn(),
  peekMemories: vi.fn(async ids => ids.map(id => ({ id, type: 'preference', content: `content of ${id}`, importance: 0.9 }))),
  recordMemoryAccess: vi.fn(async () => []),
  searchMemories: vi.fn(), hybridSearchMemories: vi.fn(),
}));
vi.mock('./memoryEmbeddings.js', () => ({
  estimateTokens: text => Math.ceil(text.length / 4),
  generateQueryEmbedding: vi.fn(),
}));
vi.mock('../usage/usage.js', () => ({ recordSession: async () => {} }));
vi.mock('../agent/agentRunEventLog.js', () => ({ appendRunEvent: async () => {} }));

const { PATHS } = await import('../../lib/fileUtils.js');
const { getMemories } = await import('./memoryBackend.js');
const { getMemorySection } = await import('./memoryRetriever.js');
const { createAgentRun } = await import('../agent/agentRunTracking.js');
const { findRecentRunsUsingMemory } = await import('./memoryRunUsage.js');

const provider = { id: 'example-provider', name: 'Example', defaultModel: 'example-model' };
const spawn = async (agentId, injectedMemories) => {
  const { runDir } = await createAgentRun({ agentId, task: { id: `task-${agentId}`, description: 'Example prompt' }, provider, injectedMemories });
  return JSON.parse(await readFile(join(runDir, 'metadata.json'), 'utf8'));
};

beforeEach(async () => {
  fsHooks.onStat = null;
  fsHooks.onReadJSONFile = null;
  await rm(PATHS.data, { recursive: true, force: true });
  await mkdir(PATHS.runs, { recursive: true });
});
afterAll(cleanupTempDataRoots);

async function writeSyntheticRun(runId, { mtimeSec, metadata }) {
  const dir = join(PATHS.runs, runId);
  await mkdir(dir, { recursive: true });
  if (metadata !== undefined) {
    await writeFile(join(dir, 'metadata.json'), typeof metadata === 'string' ? metadata : JSON.stringify(metadata), 'utf8');
  }
  const ts = new Date(mtimeSec * 1000);
  await utimes(dir, ts, ts);
}

function trackConcurrency(delayMs = 2) {
  let inFlight = 0;
  let maxInFlight = 0;
  let calls = 0;
  const wrap = async (fn, ...args) => {
    calls++;
    inFlight++;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    try {
      await new Promise(resolve => setTimeout(resolve, delayMs));
      return await fn(...args);
    } finally {
      inFlight--;
    }
  };
  return {
    wrap,
    get calls() { return calls; },
    get maxInFlight() { return maxInFlight; },
  };
}

describe('memory lineage: retrieval -> run record (#10495)', () => {
  it('stores the ids that went into the prompt section on the run, and finds the run from the memory', async () => {
    vi.mocked(getMemories).mockResolvedValue({ memories: [{ id: 'mem-a' }, { id: 'mem-b' }] });
    let injected = [];
    const section = await getMemorySection({}, { onInjected: list => { injected = list; } });
    expect(injected.map(m => m.id)).toEqual(['mem-a', 'mem-b']);
    expect(injected[0]).toEqual({ id: 'mem-a', version: null, relevance: 0.9, preview: 'content of mem-a' });
    for (const m of injected) expect(section).toContain(`content of ${m.id}`);

    const metadata = await spawn('agent-1', injected);
    expect(metadata.injectedMemories).toEqual(injected);

    const runs = await findRecentRunsUsingMemory('mem-b');
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ runId: metadata.id, agentId: 'agent-1' });
    expect(await findRecentRunsUsingMemory('mem-unused')).toEqual([]);
  });

  it('stores an empty list (not a missing field) when no memory was injected', async () => {
    vi.mocked(getMemories).mockResolvedValue({ memories: [] });
    let injected;
    expect(await getMemorySection({}, { onInjected: list => { injected = list; } })).toBeNull();
    expect(injected).toEqual([]);
    expect((await spawn('agent-2', injected)).injectedMemories).toEqual([]);
    expect((await spawn('agent-3', undefined)).injectedMemories).toEqual([]);
  });
});

describe('findRecentRunsUsingMemory concurrency and ordering', () => {
  it('bounds concurrent stat and readJSONFile calls to at most 16 and preserves sorted shape', async () => {
    const baseSec = 1_700_000_000;
    const totalRuns = 40;
    for (let i = 0; i < totalRuns; i++) {
      const id = `run-${String(i).padStart(2, '0')}`;
      const matches = i % 2 === 0;
      await writeSyntheticRun(id, {
        mtimeSec: baseSec + i * 10,
        metadata: {
          id,
          agentId: `agent-${i}`,
          taskId: `task-${i}`,
          startTime: new Date((baseSec + i * 10) * 1000).toISOString(),
          success: i % 4 === 0,
          injectedMemories: matches
            ? [{ id: 'mem-target', version: i + 1, relevance: 0.75 }]
            : [{ id: 'mem-other', version: 1, relevance: 0.5 }],
        },
      });
    }

    const statTracker = trackConcurrency();
    const readTracker = trackConcurrency();
    fsHooks.onStat = statTracker.wrap;
    fsHooks.onReadJSONFile = readTracker.wrap;

    const runs = await findRecentRunsUsingMemory('mem-target', { scanLimit: 40, limit: 25 });

    expect(statTracker.calls).toBe(totalRuns);
    expect(statTracker.maxInFlight).toBeGreaterThan(1);
    expect(statTracker.maxInFlight).toBeLessThanOrEqual(16);
    expect(readTracker.calls).toBe(totalRuns);
    expect(readTracker.maxInFlight).toBeGreaterThan(1);
    expect(readTracker.maxInFlight).toBeLessThanOrEqual(16);

    expect(runs).toHaveLength(20);
    expect(runs[0]).toEqual({
      runId: 'run-38',
      agentId: 'agent-38',
      taskId: 'task-38',
      startTime: new Date((baseSec + 380) * 1000).toISOString(),
      success: false,
      version: 39,
      relevance: 0.75,
    });
    expect(runs[runs.length - 1].runId).toBe('run-00');
    for (let i = 1; i < runs.length; i++) {
      expect(String(runs[i - 1].startTime).localeCompare(String(runs[i].startTime))).toBeGreaterThanOrEqual(0);
    }
  });

  it('scans the full scanLimit when directory mtime and metadata.startTime diverge', async () => {
    const baseSec = 1_700_000_000;
    // 16 older-started matching runs whose directories were touched more recently (newest mtimes)
    for (let i = 0; i < 16; i++) {
      const id = `run-older-started-${String(i).padStart(2, '0')}`;
      await writeSyntheticRun(id, {
        mtimeSec: baseSec + 10_000 + i * 10,
        metadata: {
          id,
          agentId: `agent-old-${i}`,
          taskId: `task-old-${i}`,
          startTime: new Date((baseSec + i * 10) * 1000).toISOString(),
          success: true,
          injectedMemories: [{ id: 'mem-divergent', version: 1, relevance: 0.8 }],
        },
      });
    }
    // 8 newer-started matching runs with older directory mtimes (indices 16..23 in mtime order)
    for (let i = 0; i < 8; i++) {
      const id = `run-newer-started-${String(i).padStart(2, '0')}`;
      await writeSyntheticRun(id, {
        mtimeSec: baseSec + 1_000 + i * 10,
        metadata: {
          id,
          agentId: `agent-new-${i}`,
          taskId: `task-new-${i}`,
          startTime: new Date((baseSec + 20_000 + i * 10) * 1000).toISOString(),
          success: true,
          injectedMemories: [{ id: 'mem-divergent', version: 2, relevance: 0.9 }],
        },
      });
    }
    // 1 directory outside scanLimit (oldest mtime) should not be read
    await writeSyntheticRun('run-outside-scan-limit', {
      mtimeSec: baseSec,
      metadata: {
        id: 'run-outside-scan-limit',
        agentId: 'agent-outside',
        taskId: 'task-outside',
        startTime: new Date((baseSec + 99_999) * 1000).toISOString(),
        success: true,
        injectedMemories: [{ id: 'mem-divergent', version: 3, relevance: 1.0 }],
      },
    });

    const statTracker = trackConcurrency();
    const readTracker = trackConcurrency();
    fsHooks.onStat = statTracker.wrap;
    fsHooks.onReadJSONFile = readTracker.wrap;

    const runs = await findRecentRunsUsingMemory('mem-divergent', { scanLimit: 24, limit: 5 });

    expect(statTracker.calls).toBe(25);
    expect(statTracker.maxInFlight).toBeLessThanOrEqual(16);
    expect(readTracker.calls).toBe(24);
    expect(readTracker.maxInFlight).toBeGreaterThan(1);
    expect(readTracker.maxInFlight).toBeLessThanOrEqual(16);
    expect(runs.map(r => r.runId)).toEqual([
      'run-newer-started-07',
      'run-newer-started-06',
      'run-newer-started-05',
      'run-newer-started-04',
      'run-newer-started-03',
    ]);
  });

  it('returns [] without touching disk when limit <= 0 or scanLimit <= 0', async () => {
    await writeSyntheticRun('run-valid', {
      mtimeSec: 1_700_000_000,
      metadata: {
        id: 'run-valid',
        startTime: '2026-01-01T00:00:00.000Z',
        injectedMemories: [{ id: 'mem-guard', version: 1, relevance: 0.8 }],
      },
    });

    const statTracker = trackConcurrency(0);
    const readTracker = trackConcurrency(0);
    fsHooks.onStat = statTracker.wrap;
    fsHooks.onReadJSONFile = readTracker.wrap;

    expect(await findRecentRunsUsingMemory('mem-guard', { limit: 0 })).toEqual([]);
    expect(await findRecentRunsUsingMemory('mem-guard', { limit: -3 })).toEqual([]);
    expect(await findRecentRunsUsingMemory('mem-guard', { scanLimit: 0 })).toEqual([]);
    expect(await findRecentRunsUsingMemory('mem-guard', { scanLimit: -1 })).toEqual([]);
    expect(statTracker.calls).toBe(0);
    expect(readTracker.calls).toBe(0);
  });

  it('ignores missing/unreadable metadata.json and pre-#10495 records without injectedMemories', async () => {
    const baseSec = 1_700_000_000;
    await writeSyntheticRun('run-missing-meta', { mtimeSec: baseSec + 40, metadata: undefined });
    await writeSyntheticRun('run-corrupt-meta', { mtimeSec: baseSec + 30, metadata: '{not-valid-json' });
    await writeSyntheticRun('run-legacy', {
      mtimeSec: baseSec + 20,
      metadata: { id: 'run-legacy', agentId: 'a-old', startTime: '2026-01-01T00:00:00.000Z' },
    });
    await writeSyntheticRun('run-good', {
      mtimeSec: baseSec + 10,
      metadata: {
        id: 'run-good',
        agentId: 'a-good',
        taskId: 't-good',
        startTime: '2026-01-02T00:00:00.000Z',
        success: true,
        injectedMemories: [{ id: 'mem-ok' }],
      },
    });

    const runs = await findRecentRunsUsingMemory('mem-ok', { scanLimit: 10, limit: 5 });
    expect(runs).toEqual([{
      runId: 'run-good',
      agentId: 'a-good',
      taskId: 't-good',
      startTime: '2026-01-02T00:00:00.000Z',
      success: true,
      version: null,
      relevance: null,
    }]);
  });
});
