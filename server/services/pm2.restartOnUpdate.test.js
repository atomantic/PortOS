import { afterEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ launchRPC: vi.fn(), list: vi.fn(), disconnect: vi.fn(cb => cb(null)) }));
vi.mock('pm2', () => ({ default: { custom: function () { return { ...mocks, connect: vi.fn(), Client: { launchRPC: mocks.launchRPC, client: { call: (_method, _data, cb) => mocks.list(cb) } } }; } } }));
import { clearJlistCache, getProcessesToRestartOnUpdate, listProcessesStrict } from './pm2.js';

afterEach(() => { vi.clearAllMocks(); clearJlistCache(); });

const proc = (name, status) => ({ name, pm_id: 1, pid: 1, pm2_env: { status } });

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
