import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), clients: [] }));
vi.mock('pm2', () => ({ default: { custom: function () { return mocks.clients.shift(); } } }));
vi.mock('../lib/childProcess.js', async original => ({ ...(await original()), spawn: mocks.spawn }));
import { clearJlistCache, getLogs, listProcessesStrict, stopApp } from './pm2.js';

const client = () => {
  const list = vi.fn();
  return { connect: vi.fn(cb => cb(null)), list, stop: vi.fn(), disconnect: vi.fn(cb => cb(null)),
    Client: { launchRPC: vi.fn(cb => cb(null)), client: { call: (_method, _data, cb) => list(cb) } } };
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  clearJlistCache();
  vi.useRealTimers();
  vi.restoreAllMocks();
  mocks.clients.length = 0;
  mocks.spawn.mockReset();
});

it('reads the PM2 error tail from stderr while filtering out its headers', async () => {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
  mocks.spawn.mockReturnValueOnce(child);
  const logs = getLogs('example-worker', 10, '/example/pm2', { errorOnly: true });

  expect(mocks.spawn.mock.calls[0][1].slice(-7)).toEqual(['logs', 'example-worker', '--lines', '10', '--nostream', '--raw', '--err']);
  child.stdout.emit('data', '[TAILING] Last 10 lines\n');
  child.stderr.emit('data', 'missing runtime dependency\n');
  child.emit('close', 0);

  await expect(logs).resolves.toBe('missing runtime dependency\n');
});

it('expires a shared native list, starts a fresh read and ignores its predecessor’s late callback', async () => {
  const first = client();
  const second = client();
  mocks.clients.push(first, second);
  const pending = [listProcessesStrict(), listProcessesStrict()];
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await Promise.all(pending)).toEqual([null, null]);
  expect(first.list).toHaveBeenCalledTimes(1);
  expect(first.disconnect).toHaveBeenCalledTimes(1);

  const next = listProcessesStrict();
  await vi.advanceTimersByTimeAsync(0);
  const stale = [{ name: 'stale', pm2_env: { status: 'online' } }];
  first.list.mock.calls[0][0](null, stale);
  const joined = listProcessesStrict();
  second.list.mock.calls[0][0](null, []);
  expect(await Promise.all([next, joined])).toEqual([[], []]);
  expect(second.list).toHaveBeenCalledTimes(1);
  expect(await listProcessesStrict()).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it('closes a native connection that arrives after timeout without issuing its delayed RPC', async () => {
  const delayed = client();
  delayed.Client.launchRPC.mockImplementation(() => {});
  mocks.clients.push(delayed);
  const pending = listProcessesStrict();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await pending).toBeNull();
  delayed.disconnect.mockImplementation(cb => cb(new Error('late socket cleanup failed')));
  delayed.Client.launchRPC.mock.calls[0][0](null);
  await vi.advanceTimersByTimeAsync(0);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('late socket cleanup failed'));
  expect(delayed.list).not.toHaveBeenCalled();
  expect(delayed.disconnect).toHaveBeenCalledTimes(2);
});

it('a completed mutation closes only its own client while a list is pending', async () => {
  const reader = client();
  const writer = client();
  mocks.clients.push(reader);
  const pending = listProcessesStrict();
  await vi.advanceTimersByTimeAsync(0);
  mocks.clients.push(writer);
  writer.stop.mockImplementation((name, cb) => cb(null));
  expect(await stopApp('example-worker')).toEqual({ success: true });
  expect(writer.disconnect).toHaveBeenCalledTimes(1);
  expect(reader.disconnect).not.toHaveBeenCalled();
  reader.list.mock.calls[0][0](null, []);
  expect(await pending).toEqual([]);
});

it('reports unavailable rather than success when an owned native client cannot disconnect', async () => {
  const broken = client();
  broken.list.mockImplementation(cb => cb(null, []));
  broken.disconnect.mockImplementation(cb => cb(new Error('socket teardown failed')));
  mocks.clients.push(broken);
  expect(await listProcessesStrict()).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it('bounds native teardown when disconnect never calls back', async () => {
  const stalled = client();
  stalled.list.mockImplementation(cb => cb(null, []));
  stalled.disconnect.mockImplementation(() => {});
  mocks.clients.push(stalled);
  const pending = listProcessesStrict();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await pending).toBeNull();
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('disconnect timed out'));
  expect(vi.getTimerCount()).toBe(0);
});

it('ends a read at the first RPC reconnect attempt when no daemon listens, without waiting for the deadline', async () => {
  const rpcSocket = Object.assign(new EventEmitter(), { connected: false, close: vi.fn() });
  const absent = client();
  absent.Client.client_sock = rpcSocket;
  absent.Client.launchRPC.mockImplementation(() => { void Promise.resolve().then(() => rpcSocket.emit('reconnect attempt')); });
  mocks.clients.push(absent);
  const pending = listProcessesStrict();
  await vi.advanceTimersByTimeAsync(0);
  expect(await pending).toBeNull();
  expect(rpcSocket.close).toHaveBeenCalledOnce();
  expect(absent.list).not.toHaveBeenCalled();
  expect(absent.connect).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('bounds a custom-home native read and releases its shared slot for a fresh read', async () => {
  const stalled = client();
  mocks.clients.push(stalled);
  const pending = listProcessesStrict('/tmp/example-pm2');
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await pending).toBeNull();
  expect(stalled.disconnect).toHaveBeenCalledOnce();

  const fresh = client();
  fresh.list.mockImplementation(cb => cb(null, []));
  mocks.clients.push(fresh);
  expect(await listProcessesStrict('/tmp/example-pm2')).toEqual([]);
  expect(fresh.Client.launchRPC).toHaveBeenCalledOnce();
  expect(fresh.connect).not.toHaveBeenCalled();
  expect(mocks.spawn).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('honors a shorter caller timeoutMs on listProcessesStrict while keeping the shared read on the 15s deadline', async () => {
  const stalled = client();
  mocks.clients.push(stalled);
  const pending = listProcessesStrict(null, { timeoutMs: 3_500 });
  await vi.advanceTimersByTimeAsync(3_500);
  expect(await pending).toBeNull();
  expect(stalled.disconnect).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(11_500);
  expect(stalled.disconnect).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('isolates interactive 3.5s wait when a 15s caller starts first and PM2 responds after 3.5s', async () => {
  const slow = client();
  mocks.clients.push(slow);
  const background = listProcessesStrict();
  await vi.advanceTimersByTimeAsync(0);
  const interactive = listProcessesStrict(null, { timeoutMs: 3_500 });

  await vi.advanceTimersByTimeAsync(3_500);
  expect(await interactive).toBeNull();
  expect(slow.disconnect).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(1_500);
  slow.list.mock.calls[0][0](null, [{ name: 'example-api', pm2_env: { status: 'online' } }]);
  expect(await background).toEqual([expect.objectContaining({ name: 'example-api', status: 'online' })]);
  expect(slow.disconnect).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('preserves the 15s read budget for a maintenance caller joining an interactive 3.5s read', async () => {
  const slow = client();
  mocks.clients.push(slow);
  const interactive = listProcessesStrict(null, { timeoutMs: 3_500 });
  await vi.advanceTimersByTimeAsync(0);
  const maintenance = listProcessesStrict();

  await vi.advanceTimersByTimeAsync(3_500);
  expect(await interactive).toBeNull();
  expect(slow.disconnect).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(1_500);
  slow.list.mock.calls[0][0](null, [{ name: 'example-launcher', pm2_env: { status: 'online' } }]);
  expect(await maintenance).toEqual([expect.objectContaining({ name: 'example-launcher', status: 'online' })]);
  expect(slow.list).toHaveBeenCalledTimes(1);
  expect(slow.disconnect).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
