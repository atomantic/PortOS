import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { liveMusic } from './mrt3.js';

const mock = vi.hoisted(() => ({ spawn: vi.fn(), exists: vi.fn() }));
vi.mock('../../lib/childProcess.js', async original => ({ ...await original(), spawn: mock.spawn }));
vi.mock('node:fs', async original => ({ ...await original(), existsSync: mock.exists }));

it('keeps the model exclusive, orders frames and refuses unrelated stop requests', async () => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn() });
  mock.spawn.mockReturnValue(child);
  mock.exists.mockReturnValue(true);
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  vi.spyOn(process, 'arch', 'get').mockReturnValue('arm64');
  try {
    const start = liveMusic({ action: 'start', role: 'bass', style: 'upright' });
    const options = mock.spawn.mock.calls[0][2];
    expect(options.env.PWD).toBe(options.cwd);
    expect(options.env.HF_HUB_OFFLINE).toBe('1');
    expect(JSON.parse(child.stdin.read().toString())).toEqual({ role: 'bass', style: 'upright' });
    child.stdout.write('ready\n');
    const { session } = await start;
    await expect(liveMusic({ action: 'start' })).rejects.toThrow(/in use/);
    await expect(liveMusic({ action: 'stop', session: 'wrong' })).rejects.toThrow(/expired/);
    const frame = liveMusic({ action: 'frame', session, pcm: 'input' });
    await expect(liveMusic({ action: 'frame', session, pcm: 'duplicate' })).rejects.toThrow(/progress/);
    child.stdout.write('return\n');
    await expect(frame).resolves.toEqual({ pcm: 'return' });
    await liveMusic({ action: 'stop', session });
    expect(child.kill).toHaveBeenCalledOnce();
  } finally {
    vi.restoreAllMocks();
  }
});

it('terminates the warming worker and clears the busy lock on AbortSignal or scoped cancel action without affecting other warmups', async () => {
  const child1 = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn() });
  const child2 = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn() });
  const child3 = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn() });
  mock.spawn.mockReturnValueOnce(child1).mockReturnValueOnce(child2).mockReturnValueOnce(child3);
  mock.exists.mockReturnValue(true);
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  vi.spyOn(process, 'arch', 'get').mockReturnValue('arm64');
  const tokenA = '11111111-1111-4111-8111-111111111111';
  const tokenB = '22222222-2222-4222-8222-222222222222';
  const tokenC = '33333333-3333-4333-8333-333333333333';
  try {
    // 1. Cancel warmup A via AbortSignal (client disconnect).
    const controller = new AbortController();
    const firstStart = liveMusic({ action: 'start', role: 'bass', style: 'upright', startupToken: tokenA }, { signal: controller.signal });
    expect((await liveMusic({ action: 'status' })).busy).toBe(true);
    controller.abort();
    await expect(firstStart).rejects.toThrow(/cancelled/i);
    expect(child1.kill).toHaveBeenCalledWith('SIGKILL');
    expect((await liveMusic({ action: 'status' })).busy).toBe(false);

    // 2. Start warmup B; a delayed cancel from A (or an unscoped cancel) must NOT kill B.
    const secondStart = liveMusic({ action: 'start', role: 'drums', style: 'brush kit', startupToken: tokenB });
    expect((await liveMusic({ action: 'status' })).busy).toBe(true);
    expect((await liveMusic({ action: 'cancel', startupToken: tokenA })).busy).toBe(true);
    expect((await liveMusic({ action: 'cancel' })).busy).toBe(true);
    expect(child2.kill).not.toHaveBeenCalled();

    // Scoped cancel with B's startupToken terminates B and clears the busy lock.
    const afterCancel = await liveMusic({ action: 'cancel', startupToken: tokenB });
    expect(afterCancel.busy).toBe(false);
    await expect(secondStart).rejects.toThrow(/cancelled/i);
    expect(child2.kill).toHaveBeenCalledWith('SIGKILL');

    // 3. Runtime is ready for a new session, and cancel does not kill an already-running session.
    const thirdStart = liveMusic({ action: 'start', role: 'bass', style: 'warm bass', startupToken: tokenC });
    child3.stdout.write('ready\n');
    const { session } = await thirdStart;
    const whileRunning = await liveMusic({ action: 'cancel', startupToken: tokenC });
    expect(whileRunning.busy).toBe(true);
    expect(child3.kill).not.toHaveBeenCalled();
    await liveMusic({ action: 'stop', session });
    expect(child3.kill).toHaveBeenCalledOnce();
  } finally {
    vi.restoreAllMocks();
  }
});

it('keeps the unused cloud and CLI dependencies out of the hashed lock', () => {
  const lock = readFileSync(new URL('../../../scripts/ml/mrt3.lock', import.meta.url), 'utf8');
  const entries = lock.split('\n').filter(line => line && !line.startsWith('#'));
  const names = entries.map(line => line.split('==')[0]);
  for (const name of ['google-cloud-storage', 'simple-term-menu', 'gcsfs', 'grpcio', 'cryptography', 'aiohttp']) {
    expect(names).not.toContain(name);
  }
  expect(entries.filter(line => !/ --hash=sha256:[0-9a-f]{64}/.test(line))).toEqual([]);
});
