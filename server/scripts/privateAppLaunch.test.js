import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { runPrivateAppLaunch } from './privateAppLaunch.js';

const token = 'a'.repeat(64);
const fixture = { host: '100.64.0.50', runtime: { launcher: { kind: 'node', file: 'serve.js' }, workDir: '/fixture/project', port: 5701 } };

function setup() {
  const runtimeProcess = Object.assign(new EventEmitter(), {
    env: { HOST: '127.0.0.1', PORTOS_DATA_ROOT: '/fixture/data', PORTOS_PRIVATE_TOKEN: token },
    platform: 'darwin', execPath: '/fixture/node', send: vi.fn(),
  });
  const child = Object.assign(new EventEmitter(), { pid: 123 });
  const release = vi.fn(async () => {});
  const terminate = vi.fn(() => { queueMicrotask(() => child.emit('close', 1)); return vi.fn(); });
  const deps = {
    runtimeProcess, resolveRuntime: vi.fn(async () => fixture), launch: vi.fn(() => child),
    check: vi.fn(async () => 'ready'), acquireGate: vi.fn(async () => release),
    waitGroup: vi.fn(async () => true), terminate,
  };
  return { deps, child, release, runtimeProcess };
}

describe('private PM2 runner', () => {
  it('refuses a revoked or stale policy before spawning any child on a raw PM2 restart', async () => {
    const { deps, release } = setup();
    deps.resolveRuntime.mockResolvedValue(null);
    expect(await runPrivateAppLaunch('fixture-app', token, deps)).toBe(1);
    expect(deps.launch).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });
  it('sends ready only after the exact listener proof, and injects private HOST into the child alone', async () => {
    const { deps, child, runtimeProcess, release } = setup();
    deps.check.mockImplementation(async () => {
      setTimeout(() => child.emit('close', 0), 10);
      return 'ready';
    });
    expect(await runPrivateAppLaunch('fixture-app', token, deps)).toBe(0);
    expect(deps.launch).toHaveBeenCalledWith('/fixture/node', ['/fixture/project/serve.js'], expect.objectContaining({
      shell: false, detached: true, env: { HOST: fixture.host, PORT: '5701' },
    }));
    expect(runtimeProcess.env.HOST).toBe('127.0.0.1');
    expect(runtimeProcess.send).toHaveBeenCalledWith('ready');
    expect(release.mock.invocationCallOrder[0]).toBeLessThan(deps.check.mock.invocationCallOrder[0]);
  });
  it('terminates an unsafe or unverifiable owned listener', async () => {
    const { deps, runtimeProcess } = setup();
    deps.check.mockResolvedValue('unsafe');
    deps.waitGroup.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    expect(await runPrivateAppLaunch('fixture-app', token, deps)).toBe(1);
    expect(deps.terminate).toHaveBeenCalled();
    expect(runtimeProcess.send).not.toHaveBeenCalled();
  });
  it('a PM2 stop racing admission prevents child spawn', async () => {
    const { deps, runtimeProcess } = setup();
    deps.resolveRuntime.mockImplementation(async () => {
      runtimeProcess.emit('SIGINT');
      return fixture;
    });
    expect(await runPrivateAppLaunch('fixture-app', token, deps)).toBe(0);
    expect(deps.launch).not.toHaveBeenCalled();
  });
});
