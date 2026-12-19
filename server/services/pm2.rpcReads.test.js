import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ launchRPC: vi.fn(), list: vi.fn(), disconnect: vi.fn(cb => cb(null)) }));
vi.mock('pm2', () => ({ default: { custom: function () { return { ...mocks, connect: vi.fn(), Client: { launchRPC: mocks.launchRPC, client: { call: (_method, _data, cb) => mocks.list(cb) } } }; } } }));
import { clearJlistCache, getProcessesToRestartOnUpdate, listMaintenanceProcesses, listProcessesStrict } from './pm2.js';

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  clearJlistCache();
});

const later = (fn) => (cb) => setImmediate(() => fn(cb));
const readLines = (spy, marker) => spy.mock.calls.map(([line]) => line).filter((line) => line.includes(marker));
const proc = (name, status) => ({ name, pm_id: 1, pid: 1, pm2_env: { status } });

describe('PM2 maintenance inventory reads', () => {
  it('reads fresh maintenance identities even while the display inventory remains cached', async () => {
    mocks.launchRPC.mockImplementation(cb => setImmediate(() => cb(null)));
    const original = { name: 'portos-server', pm_id: 13, pid: 1013,
      pm2_env: { status: 'online', pm_cwd: '/tmp/example-install', pm_exec_path: '/tmp/example-install/server/start.js', secret: 'not-projected' } };
    mocks.list.mockImplementation(cb => setImmediate(() => cb(null, [original])));
    expect((await listProcessesStrict())[0].status).toBe('online');
    mocks.list.mockImplementation(cb => setImmediate(() => cb(null, [{ ...original, pid: 0, pm2_env: { ...original.pm2_env, status: 'stopped' } }])));
    expect(await listMaintenanceProcesses()).toEqual([{ name: 'portos-server', pmId: 13, pid: 0,
      status: 'stopped', cwd: '/tmp/example-install', script: '/tmp/example-install/server/start.js' }]);
    expect(mocks.list).toHaveBeenCalledTimes(2);
  });

  it('rejects malformed or failed daemon reads instead of declaring an empty producer set', async () => {
    mocks.launchRPC.mockImplementation(cb => setImmediate(() => cb(null)));
    mocks.list.mockImplementation(cb => setImmediate(() => cb(null, null)));
    await expect(listMaintenanceProcesses()).rejects.toThrow('unavailable');
    mocks.list.mockImplementation(cb => setImmediate(() => cb(new Error('failed'))));
    await expect(listMaintenanceProcesses()).rejects.toThrow('unavailable');
    expect(mocks.disconnect).toHaveBeenCalledTimes(2);
  });
});

describe('PM2 restart-on-update selection and cache invalidation', () => {
  it('restarts only running processes, so an update never starts a stopped app', async () => {
    mocks.launchRPC.mockImplementation(cb => setImmediate(() => cb(null)));
    mocks.list.mockImplementation(cb => setImmediate(() => cb(null, [
      proc('example-api', 'online'), proc('example-worker', 'launching'),
      proc('example-ui', 'stopped'), proc('example-cron', 'errored'),
    ])));
    expect(await getProcessesToRestartOnUpdate(['example-api', 'example-worker', 'example-ui', 'example-cron', 'example-gone']))
      .toEqual(['example-api', 'example-worker']);
  });

  it('restarts every declared process when the PM2 state cannot be read', async () => {
    mocks.launchRPC.mockImplementation(cb => setImmediate(() => cb(null)));
    mocks.list.mockImplementation(cb => setImmediate(() => cb(new Error('daemon unreachable'))));
    expect(await getProcessesToRestartOnUpdate(['example-api', 'example-ui'])).toEqual(['example-api', 'example-ui']);
  });

  it('does not serve a list read that started before an invalidation', async () => {
    mocks.launchRPC.mockImplementation(cb => setImmediate(() => cb(null)));
    const pending = [];
    mocks.list.mockImplementation(cb => pending.push(cb));
    const stale = listProcessesStrict();
    await vi.waitFor(() => expect(pending).toHaveLength(1));

    clearJlistCache();
    const fresh = listProcessesStrict();
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    pending[1](null, [proc('example-ui', 'online')]);
    pending[0](null, [proc('example-ui', 'errored')]);

    expect((await stale).map(p => p.status)).toEqual(['errored']);
    expect((await fresh).map(p => p.status)).toEqual(['online']);
    // The pre-invalidation read finished last but must not have repopulated the cache.
    expect((await listProcessesStrict()).map(p => p.status)).toEqual(['online']);
  });
});

describe('PM2 read failure logging (#8431)', () => {
  it('logs a persistent failure once, a changed reason again, and one recovery line', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    mocks.launchRPC.mockImplementation(later((cb) => cb(new Error('connect ECONNREFUSED'))));

    for (let i = 0; i < 3; i++) expect(await listProcessesStrict()).toBeNull();
    expect(readLines(errorSpy, 'PM2 read failed')).toEqual(['❌ PM2 read failed (home=default): connect ECONNREFUSED']);

    mocks.launchRPC.mockImplementation(later((cb) => cb(new Error('daemon timeout'))));
    await listProcessesStrict();
    expect(readLines(errorSpy, 'PM2 read failed')).toHaveLength(2);

    mocks.launchRPC.mockImplementation(later((cb) => cb(null)));
    mocks.list.mockImplementation(later((cb) => cb(null, [])));
    expect(await listProcessesStrict()).toEqual([]);
    clearJlistCache();
    await listProcessesStrict();
    expect(readLines(logSpy, 'PM2 read recovered')).toHaveLength(1);
  });

  // #12852: the most common stall symptom carries its own busy-versus-starved attribution.
  it('attributes an RPC timeout to process CPU, GC, host load and context switches', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.launchRPC.mockImplementation(() => {});

    const read = listProcessesStrict();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await read).toBeNull();
    expect(readLines(errorSpy, 'PM2 read failed')).toEqual([expect.stringMatching(
      /^❌ PM2 read failed \(home=default\): pm2 RPC timed out; client disconnect requested, daemon outcome unknown wallMs=15000 cpuMs=\d+ load1=\d+(\.\d+)? cpus=\d+ gcMs=\d+ invCtx=\d+$/,
    )]);
  });
});
