import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { spawn } from '../lib/childProcess.js';
import { createRunnerService } from '../lib/aiToolkit/runner.js';
import { analyzeError } from '../lib/aiToolkit/errorDetection.js';
import { executeCliRun, serializeRunDeletion, setAIToolkit } from './runner.js';

vi.mock('../lib/childProcess.js', async importOriginal => ({
  ...await importOriginal(),
  spawn: vi.fn(),
}));
vi.mock('../lib/provider/restrictedOpenCodeCli.js', async importOriginal => ({
  ...await importOriginal(),
  restrictedOpenCodeExecutable: vi.fn(async () => '/example/bin/opencode'),
}));

const model = 'mtplx/mtplx-inkling-2-mini-optimized-speed';
const provider = {
  id: 'opencode-mtplx', command: 'opencode', type: 'cli', mtplxBacked: true,
  models: [model], args: ['run', '-m', model],
};
const prompt = 'Return a standalone HTML document.';
let dataDir;
let runner;

beforeEach(async () => {
  vi.clearAllMocks();
  dataDir = await mkdtemp(join(tmpdir(), 'opencode-isolation-'));
  runner = createRunnerService({ dataDir });
  setAIToolkit({ services: { runner, errorDetection: { analyzeError } } }, { dataDir });
});
afterEach(async () => { await rm(dataDir, { recursive: true, force: true }); });

async function start(runId, timeout = 0) {
  const runDir = join(dataDir, 'runs', runId);
  await mkdir(runDir, { recursive: true });
  await writeFile(join(runDir, 'prompt.txt'), prompt);
  await writeFile(join(runDir, 'metadata.json'), JSON.stringify({ id: runId, source: 'html-pages-bench' }));
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  const killed = new Promise(resolve => { child.kill = resolve; });
  spawn.mockReturnValueOnce(child);
  let onComplete;
  const done = new Promise(resolve => { onComplete = resolve; });
  await executeCliRun({ runId, provider, prompt, workspacePath: dataDir, toolFree: true, isolateMtplxOpenCode: true, timeout, onComplete });
  const { cwd, env } = spawn.mock.lastCall[2];
  await mkdir(env.HOME, { recursive: true });
  await writeFile(join(env.HOME, 'scratch'), 'child-owned scratch');
  return { runDir, cwd, env, child, killed, done };
}

describe('isolated OpenCode run records', () => {
  it.each([
    ['success', { success: true, exitCode: 0 }],
    ['failure', { success: false, exitCode: 1 }],
    ['timeout', { success: false, completionReason: 'timeout' }],
    ['stop', { success: false, completionReason: 'canceled' }],
    ['spawn error', { success: false, errorCategory: 'spawn_error' }],
  ])('removes the private working directory and home on %s while retaining the record', async (outcome, result) => {
    const { runDir, cwd, env, child, killed, done } = await start('run', outcome === 'timeout' ? 1 : 0);
    expect(env.HOME).toBe(join(runDir, 'opencode'));
    expect(cwd).not.toBe(dataDir);
    expect(env.PWD).toBe(cwd);
    expect(await stat(cwd)).toBeDefined();
    child.stdout.write('Answer');
    if (outcome === 'stop') await runner.stopRun('run');
    if (outcome === 'timeout' || outcome === 'stop') {
      await killed;
      expect(await readFile(join(env.HOME, 'scratch'), 'utf8')).toBe('child-owned scratch');
      child.emit('close', null, 'SIGTERM');
    } else if (outcome === 'spawn error') {
      child.emit('error', Object.assign(new Error('missing CLI'), { code: 'ENOENT' }));
      child.emit('close', -1);
    } else {
      child.emit('close', result.exitCode);
    }
    expect(await done).toMatchObject(result);
    await expect(stat(cwd)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(env.HOME)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(runDir, 'prompt.txt'), 'utf8')).toBe(prompt);
    expect(await readFile(join(runDir, 'output.txt'), 'utf8')).toBe('Answer');
    expect(JSON.parse(await readFile(join(runDir, 'metadata.json'), 'utf8'))).toMatchObject({
      ...result, id: 'run', source: 'html-pages-bench',
    });
  });

  it('shares the package cache across runs with distinct private homes', async () => {
    const first = await start('first');
    first.child.emit('close', 0);
    await first.done;
    const second = await start('second');
    second.child.emit('close', 0);
    await second.done;
    expect(first.env.HOME).not.toBe(second.env.HOME);
    expect(first.env.npm_config_cache).toBe(join(dataDir, 'cache', 'opencode-isolated-npm'));
    expect(second.env.npm_config_cache).toBe(first.env.npm_config_cache);
    expect(second.env.npm_config_prefer_offline).toBe('true');
  });

  it('leaves a record deleted if Delete wins the turn before close', async () => {
    const { runDir, child, done } = await start('run');
    const deleteRun = serializeRunDeletion(runner.deleteRun);
    expect(await deleteRun('run')).toBe(true);
    child.emit('close', null, 'SIGTERM');
    expect(await done).toMatchObject({ success: false, canceled: true });
    await expect(readFile(join(runDir, 'metadata.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
