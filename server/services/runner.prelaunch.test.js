/** A CLI or TUI run that fails before its process starts still finishes its record (real toolkit files). */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';

const seam = vi.hoisted(() => ({ runDirError: null, bootstrapError: null, writeError: null, spawn: null }));
vi.mock('../lib/fileUtils.js', async importOriginal => {
  const actual = await importOriginal();
  return {
    ...actual,
    ensureDir: async (path) => { if (seam.runDirError) throw seam.runDirError; return actual.ensureDir(path); },
    atomicWrite: async (path, data, options) => {
      if (seam.writeError) throw seam.writeError;
      return actual.atomicWrite(path, data, options);
    },
  };
});
vi.mock('../lib/credentialBootstrap.js', async importOriginal => {
  const actual = await importOriginal();
  const guard = fn => (...args) => { if (seam.bootstrapError) throw seam.bootstrapError; return fn(...args); };
  return { ...actual, resolveCliSpawn: guard(actual.resolveCliSpawn), applyCredentialBootstrap: guard(actual.applyCredentialBootstrap) };
});
vi.mock('../lib/childProcess.js', async importOriginal => ({ ...await importOriginal(), spawn: (...args) => seam.spawn(...args) }));
vi.mock('node-pty', () => ({ spawn: (...args) => seam.spawn(...args) }));
vi.mock('../lib/processEnv.js', async importOriginal => ({ ...await importOriginal(), findCommandOnPath: () => '/usr/local/bin/example' }));

const { executeCliRun, setAIToolkit } = await import('./runner.js');
const { executeTuiRun } = await import('./tuiPromptRunner.js');
const { createRunnerService } = await import('../lib/aiToolkit/runner.js');

const root = await mkdtemp(join(tmpdir(), 'prelaunch-run-'));
const provider = { id: 'example', name: 'Example', command: 'codex', args: [], enabled: true, models: [], timeout: 5000 };
const hooks = { onRunFailed: vi.fn(), onRunCanceled: vi.fn() };
const service = createRunnerService({ dataDir: root, providerService: { getProviderById: async () => provider } });

const newRun = async () => (await service.createRun({ providerId: 'example', prompt: 'Example' })).runId;
const record = async (runId) => JSON.parse(await readFile(join(root, 'runs', runId, 'metadata.json'), 'utf-8'));
const fail = message => () => { throw new Error(message); };

afterAll(() => rm(root, { recursive: true, force: true }));
beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  Object.assign(seam, { runDirError: null, bootstrapError: null, writeError: null, spawn: vi.fn(fail('unexpected spawn')) });
  setAIToolkit({ services: { runner: service, errorDetection: null } }, { dataDir: root, hooks });
});

describe.each([
  ['CLI', executeCliRun, 'cli'],
  ['TUI', executeTuiRun, 'tui'],
])('%s run that fails before its process starts', (_, execute, type) => {
  const run = (runId, options) => execute({ runId, provider: { ...provider, type }, prompt: 'Example',
    workspacePath: process.cwd(), ...options });

  it.each([
    ['the run folder cannot be made', () => { seam.runDirError = new Error('disk full'); return {}; }, 'disk full'],
    ['the credential bootstrap fails', () => { seam.bootstrapError = new Error('bootstrap broke'); return {}; }, 'bootstrap broke'],
    ['admission is refused', () => ({ beforeExecute: fail('Production stopped') }), 'Production stopped'],
  ])('finishes the record when %s', async (__, arrange, message) => {
    const runId = await newRun();
    const options = arrange();
    await expect(run(runId, options)).rejects.toThrow(message);
    expect(await record(runId)).toMatchObject({ success: false, endTime: expect.any(String), error: expect.stringContaining(message) });
    expect(seam.spawn).not.toHaveBeenCalled();
    expect(hooks.onRunFailed.mock.calls.length + hooks.onRunCanceled.mock.calls.length).toBe(1);
  });

  it('leaves the provider-failure hook silent for a caller that reports its own failures', async () => {
    const runId = await newRun();
    seam.runDirError = new Error('disk full');
    await expect(run(runId, { reportFailure: false })).rejects.toThrow('disk full');
    expect((await record(runId)).endTime).toEqual(expect.any(String));
    expect(hooks.onRunFailed).not.toHaveBeenCalled();
  });

  it('does not finish a record a second time', async () => {
    const runId = await newRun();
    const path = join(root, 'runs', runId, 'metadata.json');
    const finished = { ...await record(runId), endTime: '2020-01-01T00:00:00.000Z', success: false, error: 'Earlier verdict' };
    await writeFile(path, JSON.stringify(finished));
    seam.runDirError = new Error('disk full');
    await expect(run(runId)).rejects.toThrow('disk full');
    expect(await record(runId)).toMatchObject({ endTime: finished.endTime, error: finished.error, exitCode: null });
    expect(hooks.onRunFailed).not.toHaveBeenCalled();
  });

  it('invents no record for a run that has none', async () => {
    seam.runDirError = new Error('disk full');
    await expect(run('never-recorded')).rejects.toThrow('disk full');
    await expect(record('never-recorded')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(hooks.onRunFailed).not.toHaveBeenCalled();
  });

  it.each([
    ['the failure', () => { seam.runDirError = new Error('disk full'); return {}; }, 'disk full'],
    ['the refusal', () => ({ beforeExecute: fail('Production stopped') }), 'Production stopped'],
  ])('rethrows %s when the record cannot be written', async (__, arrange, message) => {
    const runId = await newRun();
    const options = arrange();
    seam.writeError = Object.assign(new Error('no space left'), { code: 'ENOSPC' });
    await expect(run(runId, options)).rejects.toThrow(message);
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/could not .*ENOSPC/));
    expect((await record(runId)).endTime).toBeNull();
  });
});

it('leaves the record open when a CLI run throws after its process started', async () => {
  const runId = await newRun();
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(),
    stdin: Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn(), destroy: vi.fn() }), kill: vi.fn() });
  seam.spawn = vi.fn(() => child);
  setAIToolkit({ services: { runner: { ...service, registerExternalRun: fail('registry broke') }, errorDetection: null } },
    { dataDir: root, hooks });
  await expect(executeCliRun({ runId, provider: { ...provider, type: 'cli' }, prompt: 'Example', workspacePath: process.cwd() }))
    .rejects.toThrow('registry broke');
  expect((await record(runId)).endTime).toBeNull();
});
