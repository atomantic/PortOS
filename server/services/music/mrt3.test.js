import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { liveMusic } from './mrt3.js';

const mock = vi.hoisted(() => ({ spawn: vi.fn(), exists: vi.fn() }));
vi.mock('node:child_process', async original => ({ ...await original(), spawn: mock.spawn }));
vi.mock('node:fs', async original => ({ ...await original(), existsSync: mock.exists }));

it('keeps the model exclusive, orders frames and refuses unrelated stop requests', async () => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn() });
  mock.spawn.mockReturnValue(child);
  mock.exists.mockReturnValue(true);
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  vi.spyOn(process, 'arch', 'get').mockReturnValue('arm64');
  try {
    const start = liveMusic({ action: 'start', role: 'bass', style: 'upright' });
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
