import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { pinPlatform } from './testHelper.js';

vi.mock('./childProcess.js', async (load) => ({ ...await load(), spawn: vi.fn() }));

const { spawn, ChildProcess } = await import('./childProcess.js');
const { cliExitFailure, createCliMediaJobRunner, harvestStagedFile } = await import('./cliMediaJobRunner.js');

const fakeChild = ({ pid = 4242 } = {}) => {
  const child = new EventEmitter();
  Object.setPrototypeOf(child, ChildProcess.prototype);
  Object.assign(child, {
    pid, exitCode: null, signalCode: null, kill: vi.fn(),
    stdout: new EventEmitter(), stderr: new EventEmitter(),
    stdin: { on: vi.fn(), write: vi.fn(), end: vi.fn() },
  });
  return child;
};

const makeRunner = (overrides = {}) => {
  const events = new EventEmitter();
  const runner = createCliMediaJobRunner({ name: 'example', label: 'example generation', events, timeoutMs: 1000, ...overrides });
  const job = { id: 'job-0001', clients: [], status: 'running' };
  runner.jobs.set(job.id, job);
  return { runner, events, job };
};

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.useRealTimers());

describe('cliExitFailure', () => {
  const tails = { stdoutTail: '', stderrTail: 'one\ntwo\n' };
  it.each([
    [{ spawnError: new Error('ENOENT') }, 'Failed to spawn tool: ENOENT'],
    [{ setupError: new Error('stdin closed'), ...tails }, 'Example launch setup failed: stdin closed'],
    [{ code: 2, ...tails }, 'Example generation failed: Exit code 2\none\ntwo'],
    [{ code: null, signal: 'SIGTERM', ...tails }, 'Example generation failed: Killed by signal SIGTERM\none\ntwo'],
    [{ code: 0, processError: new Error('kill EPERM'), ...tails }, 'Example generation failed: kill EPERM\none\ntwo'],
    [{ code: 0, ...tails }, null],
  ])('classifies %o', (exit, expected) => {
    expect(cliExitFailure(exit, { bin: 'tool', provider: 'Example' })).toBe(expected);
  });
});

describe('harvestStagedFile', () => {
  let dir;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'portos-cli-harvest-')); });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('waits for a signature that arrives after the file appears', async () => {
    const path = join(dir, 'out.bin');
    await writeFile(path, 'partial');
    setTimeout(() => void writeFile(path, 'SIGNED payload'), 50);
    const identify = (head) => head.toString().startsWith('SIGNED') && { kind: 'signed' };
    await expect(harvestStagedFile(path, 2000, identify)).resolves.toEqual({ found: true, invalid: false, detected: { kind: 'signed' } });
  });

  it('reports a nonempty file that never matched as invalid, and a missing one as not found', async () => {
    const path = join(dir, 'out.bin');
    await expect(harvestStagedFile(path, 30, () => true)).resolves.toEqual({ found: false, invalid: false });
    await writeFile(path, 'not it');
    await expect(harvestStagedFile(path, 30, () => null)).resolves.toEqual({ found: false, invalid: true });
  });
});

describe('createCliMediaJobRunner', () => {
  it('spawns in the scratch cwd, feeds stdin, keeps bounded tails and resolves on close', async () => {
    const { runner, job } = makeRunner();
    const child = fakeChild();
    spawn.mockReturnValueOnce(child);
    const onStdout = vi.fn();
    const onStderr = vi.fn();
    const { proc, exited } = runner.launch(job, { bin: 'tool', args: ['--run'], cwd: '/scratch', stdin: 'prompt', onStdout, onStderr });
    expect(proc).toBe(child);
    expect(spawn).toHaveBeenCalledWith(expect.any(String), expect.any(Array), expect.objectContaining({
      cwd: '/scratch', shell: false, stdio: ['pipe', 'pipe', 'pipe'],
    }));
    expect(child.stdin.write).toHaveBeenCalledWith('prompt');
    child.stdout.emit('data', Buffer.from('x'.repeat(9000)));
    child.stderr.emit('data', Buffer.from('warning\n'));
    child.emit('close', 0, null);
    const exit = await exited;
    expect(exit).toMatchObject({ code: 0, signal: null, stderrTail: 'warning\n' });
    expect(exit.stdoutTail).toHaveLength(8192);
    expect(onStdout).toHaveBeenCalledTimes(1);
    expect(onStderr).toHaveBeenCalledWith('warning\n');
  });

  it('terminates a child that outlives its timeout, escalating to SIGKILL while it stays registered', async () => {
    vi.useFakeTimers();
    const restore = pinPlatform('darwin');
    try {
      const { runner, job } = makeRunner();
      const child = fakeChild();
      spawn.mockReturnValueOnce(child);
      runner.launch(job, { bin: 'tool', args: [], cwd: '/scratch' });
      await vi.advanceTimersByTimeAsync(1000);
      expect(child.kill).toHaveBeenCalledWith('SIGTERM');
      await vi.advanceTimersByTimeAsync(5000);
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    } finally {
      restore();
    }
  });

  it('cancels a preparing job as pending and a launched job until it is released', async () => {
    const restore = pinPlatform('darwin');
    onTestFinished(restore);
    const { runner, job } = makeRunner();
    expect(() => runner.cancel()).toThrow(/requires a jobId/);
    const preparing = runner.preparations.run({ jobId: 'job-pending' }, async () => {
      expect(runner.cancel('job-pending')).toBe('pending');
      return runner.preparations.take('job-pending');
    });
    await expect(preparing).resolves.toBe(true);

    const child = fakeChild();
    spawn.mockReturnValueOnce(child);
    const { proc } = runner.launch(job, { bin: 'tool', args: [], cwd: '/scratch' });
    expect(runner.cancel(job.id)).toBe(true);
    expect(job.canceled).toBe(true);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    runner.release(job.id, proc);
    expect(runner.cancel(job.id)).toBe(false);
    expect(runner.cancelAll()).toBe(false);
  });

  it('settles a failed spawn once even when close follows the error', async () => {
    const { runner, job } = makeRunner();
    const child = fakeChild({ pid: null });
    spawn.mockReturnValueOnce(child);
    const { exited } = runner.launch(job, { bin: 'tool', args: [], cwd: '/scratch' });
    child.emit('error', new Error('ENOENT'));
    child.emit('close', -2, null);
    await expect(exited).resolves.toEqual({ spawnError: expect.objectContaining({ message: 'ENOENT' }) });
  });

  it('passes the job to a custom failed payload', async () => {
    const failedPayload = vi.fn((jobId, reason, _proc, job) => ({ generationId: jobId, error: reason, kind: job.kind }));
    const { runner, events, job } = makeRunner({ failedPayload });
    job.kind = 'example';
    const failed = new Promise((resolve) => events.once('failed', resolve));
    runner.finalizeJobFailure(job, job.id, null, 'boom');
    await expect(failed).resolves.toEqual({ generationId: job.id, error: 'boom', kind: 'example' });
  });
});
