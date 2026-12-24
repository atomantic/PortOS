import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), launchRPC: vi.fn(), list: vi.fn(), disconnect: vi.fn(cb => cb(null)) }));
vi.mock('pm2', () => ({ default: { custom: function () { return { disconnect: mocks.disconnect, connect: vi.fn(), Client: { launchRPC: mocks.launchRPC, client: { call: (_method, _data, cb) => mocks.list(cb) } } }; } } }));
vi.mock('../lib/childProcess.js', async (importOriginal) => ({ ...(await importOriginal()), spawn: mocks.spawn }));
import { clearJlistCache, relaunchFromEcosystem, restartFromEcosystem } from './pm2.js';

// PM2 keeps an entry's original `script` across restart and even
// `start <ecosystem>`, so a changed launcher only applies once the entry is
// deleted and recreated from the config.

let dir;
let pm2Home;
const proc = name => ({ name, pm_id: 1, pid: 1, pm2_env: { status: 'errored' } });
const cliCalls = () => mocks.spawn.mock.calls.map(([, args]) => args.slice(1));

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pm2-relaunch-'));
  pm2Home = join(dir, 'pm2');
  await writeFile(join(dir, 'ecosystem.config.cjs'), `module.exports = { apps: [
  { name: 'example-api', script: 'server/index.js' },
  { name: 'example-ui', script: 'npm', args: 'exec --no -- vite --port 5580' }
] };
`);
});
afterAll(() => rm(dir, { recursive: true, force: true }));

beforeEach(() => {
  mocks.launchRPC.mockImplementation(cb => setImmediate(() => cb(null)));
  mocks.list.mockImplementation(cb => setImmediate(() => cb(null, [proc('example-ui'), proc('example-other')])));
  mocks.spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() });
    setImmediate(() => child.emit('close', 0));
    return child;
  });
});
afterEach(() => { vi.clearAllMocks(); clearJlistCache(pm2Home); });

it('recreates a declared, registered process from the ecosystem config on restart', async () => {
  expect(await restartFromEcosystem('example-ui', dir, pm2Home)).toMatchObject({ success: true, recreated: ['example-ui'] });
  expect(cliCalls()).toEqual([['delete', 'example-ui'], ['start', 'ecosystem.config.cjs', '--only', 'example-ui']]);
  expect(mocks.spawn.mock.calls[1][2].cwd).toBe(dir);
});

it('plainly restarts a process the ecosystem config does not declare, or an app with no repo path', async () => {
  await restartFromEcosystem('example-other', dir, pm2Home);
  await restartFromEcosystem('example-ui', undefined, pm2Home);
  expect(cliCalls()).toEqual([['restart', 'example-other'], ['restart', 'example-ui']]);
});

it('deletes only the registered declared processes before one ecosystem start', async () => {
  expect((await relaunchFromEcosystem(dir, ['example-api', 'example-ui'], pm2Home)).recreated).toEqual(['example-ui']);
  expect(cliCalls()).toEqual([['delete', 'example-ui'], ['start', 'ecosystem.config.cjs', '--only', 'example-api,example-ui']]);
});

it('keeps the in-place start when the PM2 list cannot be read', async () => {
  mocks.list.mockImplementation(cb => setImmediate(() => cb(new Error('daemon unreachable'))));
  await relaunchFromEcosystem(dir, ['example-ui'], pm2Home);
  expect(cliCalls()).toEqual([['start', 'ecosystem.config.cjs', '--only', 'example-ui']]);
});

it('still starts the processes it deleted when a later delete fails, then reports that failure', async () => {
  mocks.list.mockImplementation(cb => setImmediate(() => cb(null, [proc('example-api'), proc('example-ui')])));
  mocks.spawn.mockImplementation((_bin, args) => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() });
    const failing = args.slice(1).join(' ') === 'delete example-ui';
    setImmediate(() => {
      if (failing) child.stderr.emit('data', Buffer.from('delete refused'));
      child.emit('close', failing ? 1 : 0);
    });
    return child;
  });
  await expect(relaunchFromEcosystem(dir, ['example-api', 'example-ui'], pm2Home)).rejects.toThrow('delete refused');
  expect(cliCalls()).toEqual([
    ['delete', 'example-api'], ['delete', 'example-ui'], ['start', 'ecosystem.config.cjs', '--only', 'example-api,example-ui'],
  ]);
});
