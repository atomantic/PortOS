import { describe, expect, it, vi } from 'vitest';
import { ensureDockerEngine } from './dockerEngineStart.js';

const stopped = { state: 'docker-stopped', ready: false, message: 'Docker is installed but stopped.' };
const ready = { state: 'ready', ready: true, message: 'Ready.' };
const sequence = (...verdicts) => vi.fn(async () => (verdicts.length > 1 ? verdicts.shift() : verdicts[0]));
const deps = (overrides) => ({
  resolveEngine: sequence(stopped, stopped, ready), spawn: vi.fn(async () => ({ success: true })), sleep: vi.fn(async () => {}),
  platform: 'darwin', exists: () => false, which: async () => null, isRoot: false, ...overrides,
});

describe('ensureDockerEngine', () => {
  it.each([
    ['Docker Desktop', { exists: (path) => path.startsWith('/Applications/') }, ['open', ['-g', '-a', 'Docker']]],
    ['OrbStack', { exists: (path) => path === '/Applications/OrbStack.app' }, ['open', ['-g', '-a', 'OrbStack']]],
    ['Colima', { which: async () => '/opt/homebrew/bin/colima' }, ['/opt/homebrew/bin/colima', ['start']]],
    ['the Linux service', { platform: 'linux', which: async () => '/usr/bin/systemctl' }, ['sudo', ['-n', 'systemctl', 'start', 'docker']]],
  ])('starts %s and waits until the engine answers', async (_name, overrides, command) => {
    const d = deps(overrides);
    expect(await ensureDockerEngine(d)).toEqual(ready);
    expect(d.spawn.mock.calls.map(([bin, args]) => [bin, args])).toEqual([command]);
  });

  it.each([[ready], [{ state: 'docker-missing', ready: false }], [{ state: 'docker-remote-refused', ready: false }]])('starts nothing when the engine is %j', async (verdict) => {
    const d = deps({ resolveEngine: sequence(verdict), exists: () => true });
    expect(await ensureDockerEngine(d)).toEqual(verdict);
    expect(d.spawn).not.toHaveBeenCalled();
  });

  it('says why Docker did not start, and gives up on an engine that never answers', async () => {
    const failed = await ensureDockerEngine(deps({ platform: 'linux', which: async () => '/usr/bin/systemctl', spawn: async () => ({ success: false, stderr: 'sudo: a password is required' }) }));
    expect(failed).toMatchObject({ state: 'docker-stopped', ready: false, message: expect.stringContaining('a password is required') });
    let clock = 0;
    const silent = await ensureDockerEngine(deps({ exists: () => true, resolveEngine: sequence(stopped), now: () => clock, sleep: async (ms) => { clock += ms; } }));
    expect(silent).toEqual(stopped);
  });
});
