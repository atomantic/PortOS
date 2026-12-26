import { EventEmitter } from 'node:events';
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../lib/bufferedSpawn.js', async (load) => {
  const actual = await load();
  return {
    ...actual,
    prepareCliSpawn: vi.fn(actual.prepareCliSpawn),
    bufferedSpawn: vi.fn(),
  };
});
vi.mock('../../lib/childProcess.js', async (load) => ({ ...await load(), spawn: vi.fn() }));
vi.mock('../../lib/fileUtils.js', async (load) => ({ ...await load(), rmGuarded: vi.fn(async () => {}) }));
vi.mock('../../lib/backupSnapshotBoundary.js', () => ({
  withBackupAssetPublication: async (work) => work(),
  runOutsideBackupAssetPublication: (work) => work(),
}));
vi.mock('../../lib/maintenanceAdmission.js', () => ({
  maintenance: { continueSettlement: (work) => work(), markCurrentUnsettled: vi.fn() },
}));

import { bufferedSpawn, prepareCliSpawn } from '../../lib/bufferedSpawn.js';
import { spawn } from '../../lib/childProcess.js';
import { rmGuarded } from '../../lib/fileUtils.js';
import { imageGenEvents } from '../imageGenEvents.js';
import { createCliImageJobRunner } from './cliJobRunner.js';
import { checkConnection as checkGrokConnection } from './grok.js';

const fakeProvider = { mode: 'example', provider: 'Example', defaultBin: 'example', timeoutMs: 5000 };
const register = (runner, jobId) => runner.registerJob({
  meta: { id: jobId, filename: `${jobId}.png` },
  renderStartedAtMs: Date.now(), scratchDir: 'scratch',
});

beforeEach(() => vi.clearAllMocks());

it('probes the Windows Grok shim using the prepared command with shell disabled', async () => {
  const bin = 'C:\\example\\grok.cmd';
  const prepare = await vi.importActual('../../lib/bufferedSpawn.js');
  prepareCliSpawn.mockImplementationOnce((command, args) => prepare.prepareCliSpawn(command, args, {}, true));
  bufferedSpawn.mockResolvedValueOnce({ code: 0, stdout: 'grok 0.2.7', stderr: '' });

  await expect(checkGrokConnection({ grokPath: bin })).resolves.toEqual({ connected: true, mode: 'grok', model: 'grok-cli 0.2.7' });
  expect(prepareCliSpawn).toHaveBeenCalledWith(bin, ['--version']);
  expect(bufferedSpawn).toHaveBeenCalledWith('cmd.exe', ['/c', bin, '--version'], {
    timeoutMs: 15_000, shell: false,
  });
});

it('formats ENOENT spawn errors into plain language and moves raw output to technicalDetail', async () => {
  const err = Object.assign(new Error('spawn grok ENOENT'), { code: 'ENOENT' });
  bufferedSpawn.mockResolvedValueOnce({ error: err });
  const res = await checkGrokConnection();
  expect(res).toEqual({
    connected: false,
    mode: 'grok',
    reason: 'Grok is not installed on this machine. Install it under Models → Harnesses, or choose another provider.',
    technicalDetail: 'spawn grok ENOENT',
    action: { label: 'Open Models → Harnesses', path: '/ai/harnesses' },
  });
  expect(res.reason).not.toMatch(/spawn|ENOENT/i);
});

it('formats EACCES spawn errors into plain language with technicalDetail', async () => {
  const err = Object.assign(new Error('spawn grok EACCES'), { code: 'EACCES' });
  bufferedSpawn.mockResolvedValueOnce({ error: err });
  const res = await checkGrokConnection();
  expect(res).toEqual({
    connected: false,
    mode: 'grok',
    reason: 'Grok could not be run because permission was denied. Check its permissions or path in Media Gen Settings.',
    technicalDetail: 'spawn grok EACCES',
    action: { label: 'Open Media Gen Settings', target: 'settings' },
  });
});

it('formats generic spawn errors into plain language with technicalDetail', async () => {
  bufferedSpawn.mockResolvedValueOnce({ error: new Error('unexpected failure') });
  const res = await checkGrokConnection();
  expect(res).toEqual({
    connected: false,
    mode: 'grok',
    reason: 'Grok could not be started on this machine. Check its path in Media Gen Settings.',
    technicalDetail: 'unexpected failure',
    action: { label: 'Open Media Gen Settings', target: 'settings' },
  });
});

it('formats probe timeouts into plain language with technicalDetail', async () => {
  bufferedSpawn.mockResolvedValueOnce({ timedOut: true, code: null, stdout: '', stderr: '' });
  const res = await checkGrokConnection();
  expect(res).toEqual({
    connected: false,
    mode: 'grok',
    reason: 'Grok took too long to respond. Try refreshing or check its configuration in Media Gen Settings.',
    technicalDetail: expect.stringContaining('--version timed out'),
    action: { label: 'Open Media Gen Settings', target: 'settings' },
  });
});

it('formats non-zero probe exits into plain language with technicalDetail', async () => {
  bufferedSpawn.mockResolvedValueOnce({ code: 2, stdout: '', stderr: 'invalid config flag\nstack trace' });
  const res = await checkGrokConnection();
  expect(res).toEqual({
    connected: false,
    mode: 'grok',
    reason: 'Grok reported an error during the readiness check. Check its configuration in Media Gen Settings.',
    technicalDetail: expect.stringContaining('exited with code 2: invalid config flag'),
    action: { label: 'Open Media Gen Settings', target: 'settings' },
  });
});

it('rolls back active and SSE state and removes scratch if registration throws', async () => {
  const runner = createCliImageJobRunner(fakeProvider);
  const fault = vi.spyOn(imageGenEvents, 'emit').mockImplementationOnce(() => { throw new Error('registration failed'); });
  try {
    await expect(register(runner, 'rejected-job')).rejects.toThrow('registration failed');
  } finally {
    fault.mockRestore();
  }
  expect(runner.getActiveJob()).toBeNull();
  expect(runner.attachSseClient('rejected-job', {})).toBe(false);
  expect(rmGuarded).toHaveBeenCalledExactlyOnceWith('scratch', { recursive: true, force: true });
  expect(spawn).not.toHaveBeenCalled();
});

it('settles an asynchronous spawn error and subsequent close only once, including extra cleanup', async () => {
  const runner = createCliImageJobRunner(fakeProvider);
  const job = await register(runner, 'spawn-error');
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
  const cleanup = vi.fn();
  const discover = vi.fn();
  spawn.mockReturnValueOnce(child);
  const published = new Promise(resolve => imageGenEvents.once('failed', resolve));

  runner.run(job, { args: [], scratchDir: 'scratch', prepareAttempt: () => ({ cleanup, discover }) });
  child.emit('error', new Error('ENOENT'));
  child.emit('close', -1, null);

  await expect(published).resolves.toMatchObject({ generationId: job.id, error: 'Failed to spawn example: ENOENT', inputProcessSettled: true });
  await vi.waitFor(() => expect(rmGuarded).toHaveBeenCalledTimes(1));
  expect(cleanup).toHaveBeenCalledTimes(1);
  expect(discover).not.toHaveBeenCalled();
  expect(runner.getActiveJobs()).toEqual([]);
});

it('forwards stdout and lets an invocation stop its child without canceling the job', async () => {
  const runner = createCliImageJobRunner(fakeProvider);
  const job = await register(runner, 'stop-job');
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(), stderr: new EventEmitter(),
    kill: vi.fn(), exitCode: null, signalCode: null,
  });
  spawn.mockReturnValueOnce(child);
  const discover = vi.fn();
  const published = new Promise(resolve => imageGenEvents.once('failed', resolve));
  const chunk = Buffer.from('terminal tool error');
  const onStdout = vi.fn((_data, { stop }) => stop());
  runner.run(job, { args: [], scratchDir: 'scratch', prepareAttempt: () => ({
    discover, onStdout, describeFailure: () => 'Native save refused',
  }) });
  child.stdout.emit('data', chunk);
  expect(onStdout).toHaveBeenCalledExactlyOnceWith(chunk, { stop: expect.any(Function) });
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  expect(job.canceled).toBeFalsy();
  child.signalCode = 'SIGTERM';
  child.emit('close', null, 'SIGTERM');

  await expect(published).resolves.toMatchObject({ generationId: job.id, error: 'Native save refused' });
  expect(discover).not.toHaveBeenCalled();
});
