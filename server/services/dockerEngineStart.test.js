import { describe, expect, it, vi } from 'vitest';
import { ensureDockerEngine } from './dockerEngineStart.js';

const stopped = { state: 'docker-stopped', ready: false, message: 'Docker is installed but stopped.' };
const ready = { state: 'ready', ready: true, message: 'Ready.' };
const sequence = (...verdicts) => vi.fn(async () => (verdicts.length > 1 ? verdicts.shift() : verdicts[0]));
const deps = (overrides) => ({
  resolveEngine: sequence(stopped, stopped, ready), run: vi.fn(async () => ({ success: true })), sleep: vi.fn(async () => {}),
  platform: 'darwin', exists: () => false, which: async () => null, isRoot: false, record: null, ...overrides,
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
    expect(d.run.mock.calls.map(([bin, args]) => [bin, args])).toEqual([command]);
  });

  it('starts the virtual machine PortOS installed, and reports a docker command with no engine as missing', async () => {
    const owned = deps({ which: async () => '/opt/homebrew/bin/colima', record: { manager: 'brew', packages: ['colima'], vm: true } });
    await ensureDockerEngine(owned);
    expect(owned.run.mock.calls[0][1].slice(0, 2)).toEqual(['start', 'portos']);
    expect(owned.run.mock.calls[0][2].env.PATH).toMatch(/^\/opt\/homebrew\/bin:/);
    expect(await ensureDockerEngine(deps())).toMatchObject({ state: 'docker-missing', ready: false });
  });

  it.each([[ready], [{ state: 'docker-missing', ready: false }], [{ state: 'docker-remote-refused', ready: false }]])('starts nothing when the engine is %j', async (verdict) => {
    const d = deps({ resolveEngine: sequence(verdict), exists: () => true });
    expect(await ensureDockerEngine(d)).toEqual(verdict);
    expect(d.run).not.toHaveBeenCalled();
  });

  it('says why Docker did not start, and gives up on an engine that never answers', async () => {
    const failed = await ensureDockerEngine(deps({ platform: 'linux', which: async () => '/usr/bin/systemctl', run: async () => ({ success: false, stderr: 'sudo: a password is required' }) }));
    expect(failed).toMatchObject({ state: 'docker-stopped', ready: false, message: expect.stringContaining('a password is required') });
    let clock = 0;
    const silent = await ensureDockerEngine(deps({ exists: () => true, resolveEngine: sequence(stopped), now: () => clock, sleep: async (ms) => { clock += ms; } }));
    expect(silent).toEqual(stopped);
  });
});
