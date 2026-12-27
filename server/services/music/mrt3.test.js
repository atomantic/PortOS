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

it('locks every package by hash and leaves out the unused upstream cloud and CLI stack', () => {
  // The header holds the regeneration recipe; a refresh without its excludes brings these back.
  const entries = readFileSync(new URL('../../../scripts/ml/mrt3.lock', import.meta.url), 'utf8')
    .split(/\r?\n/).filter(line => line && !line.startsWith('#'));
  const names = entries.map(line => line.split('==')[0]);
  for (const name of ['google-cloud-storage', 'simple-term-menu', 'gcsfs', 'grpcio', 'cryptography', 'aiohttp']) {
    expect(names).not.toContain(name);
  }
  expect(entries.filter(line => !/ --hash=sha256:[0-9a-f]{64}/.test(line))).toEqual([]);
});
