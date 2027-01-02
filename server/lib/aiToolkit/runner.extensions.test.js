import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ChildProcess } from 'node:child_process';
import { IS_WIN32 } from './runner.testFixtures.js';

const { providerRequest } = vi.hoisted(() => ({ providerRequest: vi.fn() }));

vi.mock('./internal/streamTransport.js', () => ({ requestProviderStream: providerRequest }));

/**
 * An external run's spawned handle. The prototype matters: killProcessTree
 * tells a spawned child from a node-pty session by `instanceof ChildProcess`,
 * and a plain object would silently exercise the pty branch.
 */
const externalChild = () =>
  Object.assign(Object.create(ChildProcess.prototype), { kill: vi.fn(), killed: false });

// Passthrough, so the run-list tests can count metadata.json reads.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

const fsPromises = await import('node:fs/promises');

const { atomicWrite } = await import('../fileCore.js');

const { createRunnerService } = await import('./runner.js');

const { createRunLifecycle } = await import('./internal/runLifecycle.js');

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

  it('neither lists nor deletes a run waiting on an external result as failed', async () => {
    const { seed, runner } = await setup();
    await seed('failed', { startTime: minute(1), success: false });
    await seed('waiting', { startTime: minute(2), success: false, outcome: 'waiting' });

    expect(await runner.deleteFailedRuns()).toBe(1);
    expect((await runner.listRuns()).runs.map(run => run.id)).toEqual(['waiting']);
    for (const status of ['failed', 'success', 'running']) {
      expect(await runner.listRuns(10, 0, 'all', status)).toEqual({ total: 0, runs: [] });
    }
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
