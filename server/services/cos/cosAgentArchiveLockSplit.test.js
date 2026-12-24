/**
 * Verifies that `withStateLock` is split around unlocked disk archival and
 * `.cleared-*` staging in `completeAgent`, `archiveStaleAgents`, and
 * `clearCompletedAgents`, keeping concurrent CoS state operations responsive
 * while preserving crash-safety ordering, restore freshness, and backup cuts.
 */
import { afterAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import { SLOW_STATE_OPERATION_MS } from './cosState.js';

function joinTestWork(run) {
  return (...args) => {
    const work = Promise.resolve().then(() => run(...args));
    onTestFinished(() => work.then(() => {}, () => {}));
    return work;
  };
}

const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

const settle = () => new Promise(resolve => setImmediate(resolve));

const fixture = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks');
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createFileWriteQueue } = await import('../../lib/fileWriteQueue.js');
  const base = await mkdtemp(join(tmpdir(), 'cos-lock-split-'));
  return {
    base,
    root: join(base, 'agents'),
    state: null,
    restoreGeneration: 0,
    lockScope: new AsyncLocalStorage(),
    lockHolds: [],
    ioWhileLocked: [],
    beforeRename: null,
    beforeCp: null,
    onEnsureDir: null,
    onAtomicWrite: null,
    stateQueue: createFileWriteQueue(),
  };
});

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal();
  return {
    ...actual,
    rename: async (from, to, ...rest) => {
      const toRel = relative(fixture.root, String(to));
      const isArchiveMove = /^\d{4}-\d{2}-\d{2}[\\/]/.test(toRel);
      const isClearedStage = basename(String(to)).startsWith('.cleared-');
      const lockedOp = fixture.lockScope.getStore();
      if (lockedOp && (isArchiveMove || isClearedStage)) {
        fixture.ioWhileLocked.push({ op: 'rename', operation: lockedOp, from, to });
      }
      if (fixture.beforeRename) {
        await fixture.beforeRename(from, to);
      }
      return actual.rename(from, to, ...rest);
    },
    cp: async (from, to, ...rest) => {
      const lockedOp = fixture.lockScope.getStore();
      if (lockedOp) {
        fixture.ioWhileLocked.push({ op: 'cp', operation: lockedOp, from, to });
      }
      if (fixture.beforeCp) {
        await fixture.beforeCp(from, to);
      }
      return actual.cp(from, to, ...rest);
    },
  };
});

vi.mock('./cosState.js', () => ({
  AGENTS_DIR: fixture.root,
  SLOW_STATE_OPERATION_MS: 1000,
  getRestoreGeneration: () => fixture.restoreGeneration,
  loadState: async () => structuredClone(fixture.state),
  saveState: async state => {
    fixture.state = structuredClone(state);
    await writeFile(join(fixture.root, 'state.json'), JSON.stringify(state));
  },
  withStateLock: (fn, operation = 'unknown') => fixture.stateQueue(async () => {
    const start = performance.now();
    try {
      return await fixture.lockScope.run(operation, fn);
    } finally {
      const heldMs = performance.now() - start;
      fixture.lockHolds.push({ operation, heldMs });
    }
  }),
  readAgentsStateForSafetyCheck: async () => ({ trusted: true, agents: fixture.state.agents }),
}));

vi.mock('../../lib/fileUtils.js', async importOriginal => {
  const actual = await importOriginal();
  return {
    ...actual,
    PATHS: { ...actual.PATHS, cos: fixture.base },
    ensureDir: async (dirPath, ...rest) => {
      const lockedOp = fixture.lockScope.getStore();
      if (lockedOp && String(dirPath).startsWith(fixture.root) && String(dirPath) !== fixture.root) {
        fixture.ioWhileLocked.push({ op: 'ensureDir', operation: lockedOp, dirPath });
      }
      if (fixture.onEnsureDir) await fixture.onEnsureDir(dirPath);
      return actual.ensureDir(dirPath, ...rest);
    },
    atomicWrite: async (filePath, data, ...rest) => {
      const lockedOp = fixture.lockScope.getStore();
      if (lockedOp && basename(String(filePath)) === 'metadata.json' && lockedOp !== 'updateAgent') {
        fixture.ioWhileLocked.push({ op: 'atomicWrite:metadata', operation: lockedOp, filePath });
      }
      if (fixture.onAtomicWrite) await fixture.onAtomicWrite(filePath, data);
      return actual.atomicWrite(filePath, data, ...rest);
    },
  };
});

vi.mock('../domainUsage.js', () => ({ recordDomainUsage: async () => {} }));
vi.mock('../codexSummaryRepair.js', () => ({ repairCodexTaskSummary: async () => null }));
vi.mock('./cosTaskStore.js', () => ({
  getTaskView: async () => ({ user: { tasks: [] }, cos: { tasks: [] } }),
}));

let lifecycle;
let archive;
let index;
let acquireCut;

const OLD_DATE = '2020-05-10';

const readIndex = async () => JSON.parse(await readFile(join(fixture.root, 'index.json'), 'utf8'));

async function seedAgent(agentId, {
  status = 'running',
  indexed = false,
  resident = true,
  bucketDate = OLD_DATE,
  prompt = `Prompt for ${agentId}`,
  output = `Line 1 for ${agentId}\nLine 2 for ${agentId}\n`,
} = {}) {
  const record = {
    id: agentId,
    taskId: `task-${agentId}`,
    status,
    startedAt: `${bucketDate}T01:00:00.000Z`,
    ...(status === 'completed' ? { completedAt: `${bucketDate}T02:00:00.000Z`, result: { success: true } } : {}),
    metadata: { taskType: 'scheduled' },
    output: [],
  };
  if (resident) fixture.state.agents[agentId] = record;
  const dir = indexed ? join(fixture.root, bucketDate, agentId) : join(fixture.root, agentId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'output.txt'), output);
  await writeFile(join(dir, 'prompt.txt'), prompt);
  await writeFile(join(dir, 'metadata.json'), JSON.stringify(record));
  if (indexed) {
    (await index.loadAgentIndex()).set(agentId, bucketDate);
    await index.saveAgentIndex();
  }
  return record;
}

beforeEach(joinTestWork(async () => {
  vi.resetModules();
  fixture.restoreGeneration = 0;
  fixture.lockHolds = [];
  fixture.ioWhileLocked = [];
  fixture.beforeRename = null;
  fixture.beforeCp = null;
  fixture.onEnsureDir = null;
  fixture.onAtomicWrite = null;
  fixture.state = {
    agents: {},
    config: { completedAgentRetentionMs: 60_000 },
    stats: { tasksCompleted: 0, agentsSpawned: 0, errors: 0 },
  };
  await rm(fixture.root, { recursive: true, force: true });
  await mkdir(fixture.root, { recursive: true });
  await writeFile(join(fixture.root, 'index.json'), '{}');
  ({ acquireBackupSnapshotCut: acquireCut } = await import('../../lib/backupSnapshotBoundary.js'));
  index = await import('./cosAgentIndex.js');
  lifecycle = await import('./cosAgentLifecycle.js');
  archive = await import('./cosAgentArchive.js');
}));

afterAll(() => rm(fixture.base, { recursive: true, force: true }));

describe('unlocked disk archival and staging', () => {
  it('never holds withStateLock across ensureDir, metadata atomicWrite, moveAgentDir, or .cleared-* rename', joinTestWork(async () => {
    await seedAgent('agent-complete-1');
    await lifecycle.completeAgent('agent-complete-1', { success: true });

    await seedAgent('agent-stale-1', { status: 'completed', indexed: false });
    await seedAgent('agent-stale-2', { status: 'completed', indexed: false });
    expect(await archive.archiveStaleAgents()).toEqual({ archived: 2 });

    expect(await archive.clearCompletedAgents()).toEqual({ cleared: 3, retained: 0 });
    expect(fixture.ioWhileLocked).toEqual([]);
  }));

  it('allows registerAgent, updateAgent, and appendAgentOutputLines to complete during a slow moveAgentDir copy fallback in completeAgent', joinTestWork(async () => {
    await seedAgent('agent-finishing');
    await seedAgent('agent-live');

    const cpEntered = deferred();
    const cpRelease = deferred();
    fixture.beforeRename = async (from, to) => {
      if (basename(String(to)) === 'agent-finishing') {
        throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
      }
    };
    fixture.beforeCp = async (from, to) => {
      if (basename(String(to)) === 'agent-finishing') {
        cpEntered.resolve();
        await cpRelease.promise;
      }
    };

    const completing = lifecycle.completeAgent('agent-finishing', { success: true });
    try {
      await cpEntered.promise;
      // All three concurrent state mutations must finish while moveAgentDir is blocked.
      const registered = await lifecycle.registerAgent('agent-new', 'task-new', {});
      const updated = await lifecycle.updateAgent('agent-live', { metadata: { note: 'responsive' } });
      const appended = await lifecycle.appendAgentOutputLines('agent-live', ['line-a', 'line-b']);

      expect(registered.id).toBe('agent-new');
      expect(updated.metadata.note).toBe('responsive');
      expect(appended.output.map(entry => entry.line)).toEqual(['line-a', 'line-b']);
    } finally {
      cpRelease.resolve();
      await completing;
    }

    expect(fixture.ioWhileLocked).toEqual([]);
    const idx = await readIndex();
    expect(idx['agent-finishing']).toBeTruthy();
  }));

  it('allows concurrent updateAgent and registerAgent during slow archiveStaleAgents copy fallback', joinTestWork(async () => {
    await seedAgent('agent-stale-slow', { status: 'completed', indexed: false });
    await seedAgent('agent-active');

    const cpEntered = deferred();
    const cpRelease = deferred();
    fixture.beforeRename = async (from, to) => {
      if (basename(String(to)) === 'agent-stale-slow') {
        throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
      }
    };
    fixture.beforeCp = async (from, to) => {
      if (basename(String(to)) === 'agent-stale-slow') {
        cpEntered.resolve();
        await cpRelease.promise;
      }
    };

    const archiving = archive.archiveStaleAgents();
    try {
      await cpEntered.promise;
      const updated = await lifecycle.updateAgent('agent-active', { metadata: { ping: 1 } });
      const registered = await lifecycle.registerAgent('agent-spawned', 'task-spawned', {});
      expect(updated.metadata.ping).toBe(1);
      expect(registered.id).toBe('agent-spawned');
    } finally {
      cpRelease.resolve();
    }

    expect(await archiving).toEqual({ archived: 1 });
    expect(fixture.state.agents['agent-stale-slow']).toBeUndefined();
    expect((await readIndex())['agent-stale-slow']).toBe(OLD_DATE);
    expect(fixture.ioWhileLocked).toEqual([]);
  }));

  it('falls back to flatDir for getAgent, getAgentPrompt, and preserves post-completion updateAgent enrichment mid-archival', joinTestWork(async () => {
    await seedAgent('agent-mid-archive', {
      prompt: 'Mid-archival prompt text',
      output: 'Mid-archival output line\n',
    });

    const moveEntered = deferred();
    const moveRelease = deferred();
    fixture.beforeRename = async (from, to) => {
      if (basename(String(to)) === 'agent-mid-archive') {
        moveEntered.resolve();
        await moveRelease.promise;
      }
    };

    const completing = lifecycle.completeAgent('agent-mid-archive', { success: true });
    let completed;
    try {
      await moveEntered.promise;

      // Date bucket does not exist yet; reads must fall back to flatDir.
      const agent = await lifecycle.getAgent('agent-mid-archive');
      expect(agent.status).toBe('completed');
      expect(agent.output.map(entry => entry.line)).toEqual(['Mid-archival output line']);

      const prompt = await lifecycle.getAgentPrompt('agent-mid-archive');
      expect(prompt.prompt).toBe('Mid-archival prompt text');

      // Post-completion enrichment during unlocked move must not synthesize bucketDir
      // prematurely, and must be synced into the archived metadata once the move lands.
      const bucketDir = join(fixture.root, agent.completedAt.slice(0, 10), 'agent-mid-archive');
      await lifecycle.updateAgent('agent-mid-archive', { metadata: { taskSummary: 'Enriched mid-archival' } });
      expect(existsSync(bucketDir)).toBe(false);
    } finally {
      moveRelease.resolve();
      completed = await completing;
    }

    const bucketDir = join(fixture.root, completed.completedAt.slice(0, 10), 'agent-mid-archive');
    const archivedMeta = JSON.parse(await readFile(join(bucketDir, 'metadata.json'), 'utf8'));
    expect(archivedMeta.metadata.taskSummary).toBe('Enriched mid-archival');
    expect(await readFile(join(bucketDir, 'output.txt'), 'utf8')).toBe('Mid-archival output line\n');
  }));

  it('keeps archiveStaleAgents consistent and retryable when moveAgentDir fails for one agent', joinTestWork(async () => {
    await seedAgent('agent-ok', { status: 'completed', indexed: false });
    await seedAgent('agent-fail', { status: 'completed', indexed: false });

    let failAgent = true;
    fixture.beforeRename = async (from, to) => {
      if (failAgent && basename(String(to)) === 'agent-fail') {
        throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
      }
    };
    fixture.beforeCp = async (from, to) => {
      if (failAgent && basename(String(to)) === 'agent-fail') {
        throw new Error('simulated copy failure');
      }
    };

    expect(await archive.archiveStaleAgents()).toEqual({ archived: 1 });
    expect(fixture.state.agents['agent-ok']).toBeUndefined();
    expect(fixture.state.agents['agent-fail']).toBeDefined();
    expect(await readIndex()).toEqual({ 'agent-ok': OLD_DATE });

    // Next pass retries and archives the previously failed agent cleanly.
    failAgent = false;
    expect(await archive.archiveStaleAgents()).toEqual({ archived: 1 });
    expect(fixture.state.agents['agent-fail']).toBeUndefined();
    expect(await readIndex()).toEqual({ 'agent-ok': OLD_DATE, 'agent-fail': OLD_DATE });
  }));

  it('rolls back only failed index entries when .cleared-* rename fails and retries cleanly', joinTestWork(async () => {
    await seedAgent('agent-clear-ok', { status: 'completed', indexed: true, resident: false, bucketDate: '2020-05-10' });
    await seedAgent('agent-clear-fail', { status: 'completed', indexed: true, resident: false, bucketDate: '2020-05-11' });

    let failBucket = true;
    fixture.beforeRename = async (from) => {
      if (failBucket && String(from).endsWith('2020-05-11')) {
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      }
    };

    expect(await archive.clearCompletedAgents()).toEqual({ cleared: 1, retained: 1 });
    expect(await readIndex()).toEqual({ 'agent-clear-fail': '2020-05-11' });
    expect(existsSync(join(fixture.root, '2020-05-11', 'agent-clear-fail', 'metadata.json'))).toBe(true);
    expect(fixture.ioWhileLocked).toEqual([]);

    // Next pass clears the remaining bucket cleanly.
    failBucket = false;
    expect(await archive.clearCompletedAgents()).toEqual({ cleared: 1, retained: 0 });
    expect(await readIndex()).toEqual({});
    expect(await readdir(fixture.root)).not.toContain('2020-05-11');
  }));

  it('aborts stale Phase 3 commits if a database restore runs during unlocked Phase 2', joinTestWork(async () => {
    await seedAgent('agent-restored', { status: 'completed', indexed: false });

    const moveEntered = deferred();
    const moveRelease = deferred();
    fixture.beforeRename = async (from, to) => {
      if (basename(String(to)) === 'agent-restored') {
        moveEntered.resolve();
        await moveRelease.promise;
      }
    };

    const archiving = archive.archiveStaleAgents();
    try {
      await moveEntered.promise;
      // Simulate a database restore bumping restoreGeneration while Phase 2 is in flight.
      fixture.restoreGeneration += 1;
    } finally {
      moveRelease.resolve();
    }

    expect(await archiving).toEqual({ archived: 0 });
    // Live state and index.json must remain untouched by the superseded archival.
    expect(fixture.state.agents['agent-restored']).toBeDefined();
    expect(await readIndex()).toEqual({});
  }));

  it('keeps acquireBackupSnapshotCut blocked across unlocked Phase 2 disk moves until Phase 3 commits', joinTestWork(async () => {
    await seedAgent('agent-cut-drain', { status: 'completed', indexed: false });

    const moveEntered = deferred();
    const moveRelease = deferred();
    fixture.beforeRename = async (from, to) => {
      if (basename(String(to)) === 'agent-cut-drain') {
        moveEntered.resolve();
        await moveRelease.promise;
      }
    };

    const archiving = archive.archiveStaleAgents();
    await moveEntered.promise;

    let cutAcquired = false;
    const cutPromise = acquireCut().then(release => {
      cutAcquired = true;
      return release;
    });
    try {
      await settle();
      await settle();
      expect(cutAcquired).toBe(false);
    } finally {
      moveRelease.resolve();
    }

    await archiving;
    const release = await cutPromise;
    try {
      expect(cutAcquired).toBe(true);
      expect(await readIndex()).toEqual({ 'agent-cut-drain': OLD_DATE });
      expect(fixture.state.agents['agent-cut-drain']).toBeUndefined();
    } finally {
      release();
    }
  }));

  it('benchmark: keeps withStateLock holds far below SLOW_STATE_OPERATION_MS and sustains concurrent updates during a multi-agent archival burst', joinTestWork(async () => {
    const staleCount = 24;
    for (let i = 0; i < staleCount; i++) {
      await seedAgent(`agent-burst-${String(i).padStart(2, '0')}`, { status: 'completed', indexed: false });
    }
    await seedAgent('agent-concurrent-target');

    // Simulate realistic slow disk move latency (40ms per agent). Under the old
    // sequential locked design, 24 * 40ms = 960ms+ would hold withStateLock continuously.
    const perAgentDiskDelayMs = 40;
    fixture.beforeRename = async (from, to) => {
      if (basename(String(to)).startsWith('agent-burst-')) {
        await new Promise(resolve => setTimeout(resolve, perAgentDiskDelayMs));
      }
    };

    fixture.lockHolds = [];
    const burstStart = performance.now();
    const archiving = archive.archiveStaleAgents().then(result => ({
      result,
      wallMs: performance.now() - burstStart,
    }));

    // Issue concurrent state updates while archival is in flight; they must finish
    // long before the slow archival burst completes instead of queueing behind moveAgentDir.
    const updatesStart = performance.now();
    const concurrentUpdates = Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        lifecycle.updateAgent('agent-concurrent-target', { metadata: { tick: idx } })
      )
    ).then(results => ({
      results,
      wallMs: performance.now() - updatesStart,
    }));

    const [archiveRun, updateRun] = await Promise.all([archiving, concurrentUpdates]);

    expect(archiveRun.result).toEqual({ archived: staleCount });
    expect(updateRun.results).toHaveLength(10);
    expect(fixture.ioWhileLocked).toEqual([]);

    const archiveHolds = fixture.lockHolds.filter(entry => entry.operation.startsWith('archiveStaleAgents'));
    expect(archiveHolds.length).toBe(2);
    const maxHoldMs = Math.max(...archiveHolds.map(entry => entry.heldMs));
    // Lock hold must stay well below SLOW_STATE_OPERATION_MS (1000ms) and a small
    // fraction of total archival disk wall time (~24 * 40ms = 960ms+).
    expect(maxHoldMs).toBeLessThan(SLOW_STATE_OPERATION_MS);
    expect(maxHoldMs).toBeLessThan(250);
    expect(maxHoldMs).toBeLessThan(archiveRun.wallMs / 4);
    // Concurrent updates must not stall behind the archival burst.
    expect(updateRun.wallMs).toBeLessThan(archiveRun.wallMs / 2);
  }));
});
