import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { renameSync } from 'node:fs';
import { access, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

vi.mock('./childProcess.js', () => ({ spawn: vi.fn() }));
vi.mock('./processEnv.js', () => ({ windowsPowerShell51Path: () => 'fixture-compiler', findCommandOnPath: vi.fn() }));
import { spawn } from './childProcess.js';
import { findCommandOnPath } from './processEnv.js';
import { assertGitWorkSettled, execGit, withGitMutationLifetime } from './execGit.js';
import { releaseWindowsGitSupervisorForTests, WINDOWS_GIT_COMPILER_BUDGET_MS } from './windowsGitProcess.js';

const key = Symbol.for('portos.windowsGitSupervisor');
let broker, compiler, requests, startupFailure, platform;
const privateError = code => Object.assign(new Error('synthetic-private-credentials-and-argv'), {
  code, path: '/synthetic-private-path', stderr: 'synthetic-private-compiler-output',
  startupPhase: 'synthetic-private-phase', compilerExitCode: 'synthetic-private-code',
});
describe('Windows Git broker failure containment', () => {
  beforeEach(() => {
    platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    expect(process[key]).toBeUndefined();
    requests = []; broker = null; compiler = null; startupFailure = null;
    findCommandOnPath.mockReset().mockReturnValue('fixture-git');
    spawn.mockImplementation((command, _args, { cwd }) => {
      if (startupFailure === `${command === 'fixture-compiler' ? 'compiler' : 'broker'}-spawn-sync`) throw privateError('EACCES');
      const child = new EventEmitter();
      child.kill = vi.fn(() => { queueMicrotask(() => child.emit('close', 1)); return true; });
      if (command === 'fixture-compiler') {
        compiler = child;
        queueMicrotask(() => {
          if (startupFailure === 'compiler-timeout') return;
          if (startupFailure === 'compiler-active-timeout') {
            // Simulate the atomic move before Add-Type, independent of receipt publication.
            renameSync(join(cwd, 'pending-supervisor.cs'), join(cwd, 'supervisor.cs'));
            return;
          }
          if (startupFailure === 'compiler-spawn') child.emit('error', privateError('ENOENT'));
          else if (startupFailure === 'compiler-spawn-private') child.emit('error', privateError('synthetic-private-code'));
          else child.emit('close', startupFailure === 'compiler-exit' ? 23 : 0);
        });
      }
      else {
        broker = child;
        child.stdout = new PassThrough(); child.stdin = new PassThrough();
        child.stdin.on('data', bytes => { requests.push(JSON.parse(bytes.toString())); });
        child.stdin.on('finish', () => { child.emit('close', 0); });
        queueMicrotask(() => {
          if (startupFailure === 'broker-readiness') return;
          if (startupFailure === 'broker-spawn') child.emit('error', privateError('EPERM'));
          else if (startupFailure === 'broker-exit') child.emit('close', 17);
          else if (startupFailure === 'broker-protocol') child.stdout.write('synthetic-private-invalid-frame\n');
          else if (startupFailure === 'broker-transport') child.stdin.emit('error', privateError('EPIPE'));
          else child.stdout.write('{"kind":"ready"}\n');
        });
      }
      return child;
    });
  });
  afterEach(async () => {
    platform.mockRestore();
    vi.useRealTimers();
    const state = process[key];
    // Every process in this suite is an EventEmitter double. Remove only its
    // private compiler directory after asserting that production teardown held.
    if (state) {
      clearTimeout(state.idle);
      if (state.directory) await rm(state.directory, { recursive: true, force: true });
      delete process[key];
      delete globalThis.__portosGitSupervisorCleanup;
    }
  });

  // These reach the public command boundary: its terminal catch used to erase
  // every startup discriminator, including compiler exit and spawn results.
  it.each([
    ['compiler-exit', { startupPhase: 'compiler-exit', compilerExitCode: 23 }],
    ['compiler-spawn', { startupPhase: 'compiler-spawn', spawnErrorCode: 'ENOENT' }],
    ['compiler-spawn-sync', { startupPhase: 'compiler-spawn', spawnErrorCode: 'EACCES' }],
    ['compiler-spawn-private', { startupPhase: 'compiler-spawn' }],
    ['git-lookup', { startupPhase: 'git-lookup' }],
    ['broker-spawn', { startupPhase: 'broker-spawn', spawnErrorCode: 'EPERM' }],
    ['broker-spawn-sync', { startupPhase: 'broker-spawn', spawnErrorCode: 'EACCES' }],
    ['broker-exit', { startupPhase: 'broker-exit' }],
    ['broker-protocol', { startupPhase: 'broker-protocol' }],
    ['broker-transport', { startupPhase: 'broker-transport' }],
  ])('reports bounded %s evidence without launching Git or leaking raw errors', async (mode, metadata) => {
    startupFailure = mode;
    if (mode === 'git-lookup') findCommandOnPath.mockReturnValue(null);
    const cwd = '/synthetic-startup';
    const failure = await execGit(['status', 'synthetic-private-argument'], cwd).catch(error => error);
    const progress = mode.startsWith('compiler-')
      ? { compilerStage: 'unobserved', compilerElapsedMs: expect.any(Number) } : {};
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({ code: 'GIT_CONTAINMENT_UNAVAILABLE', ...metadata, ...progress });
    expect(Object.keys(failure).sort()).toEqual(['code', ...Object.keys(metadata), ...Object.keys(progress)].sort());
    expect(`${failure.message} ${JSON.stringify(failure)}`).not.toMatch(/synthetic|private|credentials|argv/);
    expect(requests).toEqual([]);
    expect(() => assertGitWorkSettled(cwd)).not.toThrow();
    await expect(globalThis.__portosGitSupervisorCleanup()).resolves.toBeUndefined();
  });

  it.each(['compiler-timeout', 'broker-readiness'])('identifies the existing %s deadline using injected time', async phase => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    startupFailure = phase;
    const failure = execGit(['status'], '/synthetic-startup-timeout').catch(error => error);
    await vi.waitFor(() => expect(phase === 'compiler-timeout' ? compiler : broker).not.toBeNull());
    // One advance of the real deadline. A budget-minus-one probe is not stable:
    // waitFor can move the faked clock before this line runs.
    await vi.advanceTimersByTimeAsync(phase === 'compiler-timeout' ? WINDOWS_GIT_COMPILER_BUDGET_MS : 15000);
    expect(await failure).toMatchObject({ code: 'GIT_CONTAINMENT_UNAVAILABLE', startupPhase: phase });
    expect(requests).toEqual([]);
    expect((phase === 'compiler-timeout' ? compiler : broker).kill).toHaveBeenCalledOnce();
    if (phase === 'compiler-timeout') {
      expect(await failure).toMatchObject({ compilerStage: 'unobserved', compilerElapsedMs: expect.any(Number) });
    }
    const { directory } = process[key];
    await globalThis.__portosGitSupervisorCleanup();
    await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('holds a revoked compiler input until the PowerShell handle confirms exit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    startupFailure = 'compiler-timeout';
    const outcome = execGit(['status'], '/synthetic-compiler-no-close').catch(error => error);
    await vi.waitFor(() => expect(compiler).not.toBeNull());
    compiler.kill.mockReturnValue(true);
    const { directory } = process[key];
    await vi.advanceTimersByTimeAsync(WINDOWS_GIT_COMPILER_BUDGET_MS);
    expect(await outcome).toMatchObject({ code: 'GIT_CONTAINMENT_UNAVAILABLE', startupPhase: 'compiler-timeout',
      compilerStage: 'unobserved', compilerElapsedMs: expect.any(Number) });
    const cleanup = globalThis.__portosGitSupervisorCleanup().catch(error => error);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await cleanup).toMatchObject({ code: 'GIT_SETTLEMENT_HELD', settlementReasons: ['compiler-unconfirmed'] });
    await expect(access(directory)).resolves.toBeUndefined();
    const released = releaseWindowsGitSupervisorForTests();
    await vi.advanceTimersByTimeAsync(5000);
    await released;
    compiler.emit('close', null, 'SIGTERM');
    await releaseWindowsGitSupervisorForTests();
    await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(requests).toEqual([]);
  });

  it.each(['add-type-start', 'add-type-complete'])('retains the observed %s phase through the public timeout boundary', async stage => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    startupFailure = 'compiler-active-timeout';
    const outcome = execGit(['status'], '/synthetic-compiler-progress').catch(error => error);
    await vi.waitFor(() => expect(compiler).not.toBeNull());
    const { directory } = process[key];
    await writeFile(join(directory, 'compiler-progress.json'), JSON.stringify({
      stage, elapsedMs: 73, startedAt: Date.now(), ...(stage === 'add-type-complete' ? { addTypeMs: 61 } : {}),
    }));
    await vi.advanceTimersByTimeAsync(WINDOWS_GIT_COMPILER_BUDGET_MS);
    const failure = await outcome;
    expect(failure).toMatchObject({ code: 'GIT_CONTAINMENT_UNAVAILABLE', startupPhase: 'compiler-timeout',
      compilerStage: stage, compilerScriptMs: 73, compilerScriptStartMs: expect.any(Number), compilerElapsedMs: expect.any(Number) });
    const timingFields = ['compilerScriptMs', 'compilerScriptStartMs', 'compilerElapsedMs'];
    if (stage === 'add-type-complete') {
      expect(failure.compilerAddTypeMs).toBe(61);
      timingFields.push('compilerAddTypeMs');
    }
    expect(Object.keys(failure).sort()).toEqual(['code', 'startupPhase', 'compilerStage', ...timingFields].sort());
    expect(requests).toEqual([]);
    await expect(globalThis.__portosGitSupervisorCleanup()).rejects.toMatchObject({
      code: 'GIT_SETTLEMENT_HELD', settlementReasons: ['compiler-unconfirmed'],
    });
    await expect(access(process[key].directory)).resolves.toBeUndefined();
  });

  it.each([
    null,
    '{"stage":"synthetic-private-incomplete',
    JSON.stringify({ stage: 'synthetic-private-stage', elapsedMs: 3, startedAt: 0 }),
    'synthetic-private-output'.repeat(20),
  ])('keeps an incomplete or invalid compiler receipt inconclusive and private', async receipt => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    startupFailure = 'compiler-active-timeout';
    const outcome = execGit(['status'], '/synthetic-compiler-invalid-progress').catch(error => error);
    await vi.waitFor(() => expect(compiler).not.toBeNull());
    const { directory } = process[key];
    if (receipt !== null) await writeFile(join(directory, 'compiler-progress.json'), receipt);
    await vi.advanceTimersByTimeAsync(WINDOWS_GIT_COMPILER_BUDGET_MS);
    const failure = await outcome;
    expect(failure).toMatchObject({ code: 'GIT_CONTAINMENT_UNAVAILABLE', startupPhase: 'compiler-timeout',
      compilerStage: receipt === null ? 'unobserved' : 'unconfirmed-progress', compilerElapsedMs: expect.any(Number) });
    expect(Object.keys(failure).sort()).toEqual(['code', 'startupPhase', 'compilerStage', 'compilerElapsedMs'].sort());
    expect(`${failure.message} ${JSON.stringify(failure)}`).not.toMatch(/synthetic|private|startedAt/);
    expect(requests).toEqual([]);
    await expect(globalThis.__portosGitSupervisorCleanup()).rejects.toMatchObject({
      code: 'GIT_SETTLEMENT_HELD', settlementReasons: ['compiler-unconfirmed'],
    });
  });

  it('distinguishes a settled native launch refusal from startup loss without retaining an obligation', async () => {
    const cwd = '/synthetic-native-launch';
    const failure = execGit(['status'], cwd).catch(error => error);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    broker.stdout.write(`${JSON.stringify({ kind: 'done', id: requests[0].id,
      settled: true, launched: false, exitCode: 1, reason: 'launch-failed' })}\n`);
    expect(await failure).toMatchObject({ code: 'GIT_CONTAINMENT_UNAVAILABLE', startupPhase: 'native-launch' });
    expect(() => assertGitWorkSettled(cwd)).not.toThrow();
    await globalThis.__portosGitSupervisorCleanup();
  });

  it.each(['malformed-completion', 'broker-loss', 'dispatch-failure'])('retains mutation admission and a bounded obligation on %s', async mode => {
    const retain = vi.fn();
    const cwd = `/synthetic-broker-${mode}`;
    const outcome = withGitMutationLifetime(() => execGit(['status', 'synthetic-private-argument'], cwd), retain).catch(error => error);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    if (mode === 'malformed-completion') {
      broker.stdout.write(`${JSON.stringify({ kind: 'done', id: requests[0].id, settled: 'yes', launched: true, exitCode: 0, reason: 'settled' })}\n`);
    } else if (mode === 'dispatch-failure') {
      broker.stdin.emit('error', new Error('synthetic-private-transport-detail'));
    } else broker.emit('close', 1);
    const failure = await outcome;
    expect(failure).toMatchObject({ code: 'GIT_SETTLEMENT_HELD', settlement: 'held', settlementReason: 'supervisor-unconfirmed',
      startupPhase: { 'malformed-completion': 'broker-protocol', 'broker-loss': 'broker-exit', 'dispatch-failure': 'broker-transport' }[mode] });
    expect(failure.message).not.toMatch(/synthetic|argument|transport/);
    expect(retain).toHaveBeenCalledOnce();
    expect(() => assertGitWorkSettled(cwd)).toThrow(/held/);
    await expect(globalThis.__portosGitSupervisorCleanup()).rejects.toMatchObject({
      code: 'GIT_SETTLEMENT_HELD', settlementReasons: ['supervisor-unconfirmed'],
    });
  });
});
