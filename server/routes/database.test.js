/**
 * Tests for the database route boundary and destructive admin operations.
 *
 * Strategy: mock child_process.execFile — which is what runCmd() wraps — so
 * we can control every shell invocation without touching the real filesystem
 * or running actual Docker/psql commands.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import express from '../lib/http/index.js';
import { homedir } from 'node:os';
import { request } from '../lib/testHelper.js';

vi.mock('../lib/paths.js', async (importOriginal) => {
  const { makePathsProxy, lazyTempDataRoot } = await import('../lib/mockPathsDataRoot.js');
  return makePathsProxy(await importOriginal(), {
    dataRoot: lazyTempDataRoot('portos-database-admin-'),
  });
});

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, userInfo: vi.fn(actual.userInfo) };
});

// resolveBashBinary and the db.sh path are resolved at module load — mock
// the dependencies before the route is imported.
vi.mock('../lib/bashResolver.js', async (importOriginal) => ({
  ...(await importOriginal()),   // real toBashPath — only the binary needs pinning
  resolveBashBinary: vi.fn(() => 'bash'),
}));

vi.mock('../lib/pgTools.js', async (importOriginal) => ({
  ...await importOriginal(),
  resolvePgDumpBinary: vi.fn(async () => ({ binary: 'pg_dump', satisfies: true })),
  resolvePsqlBinary: vi.fn(async () => 'psql'),
}));

vi.mock('../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../lib/fileUtils.js');
  return {
    ...actual,
    PATHS: { ...actual.PATHS, root: '/fake/root' },
  };
});

vi.mock('../lib/db.js', () => ({
  POOL_CONFIG: { host: 'localhost', port: 5432, user: 'example_role', database: 'example_db', password: 'example_password' },
  checkHealth: vi.fn(async () => ({ healthy: true })),
  query: vi.fn(async () => ({ rows: [] })),
}));

vi.mock('../services/dockerEngine.js', async (importOriginal) => ({
  ...await importOriginal(),
  resolveDockerCli: vi.fn(async () => null),
  probeDocker: vi.fn(async () => ({ installed: false, running: false })),
}));

// Wrap fs so a test can substitute a dump source that fails mid-stream — the
// mid-import read error the abort path exists for. Everything else delegates
// to the real module (the suite writes real temp dumps).
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createReadStream: vi.fn(actual.createReadStream),
  };
});

// Mock child_process.execFile + spawn at the module level.
vi.mock('../lib/childProcess.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    execFile: vi.fn(),
    spawn: vi.fn(),
  };
});

import { POOL_CONFIG, query, checkHealth } from '../lib/db.js';
import { userInfo } from 'node:os';
import { execFile, spawn } from '../lib/childProcess.js';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable, Writable } from 'node:stream';
import { writeFileSync, mkdtempSync, readFileSync, createReadStream, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join as pathJoin } from 'node:path';
import databaseRoutes from './database.js';
import { probeDocker, resolveDockerCli } from '../services/dockerEngine.js';
import { PATHS } from '../lib/paths.js';
import { createDatabaseMaintenanceJournal } from '../lib/databaseMaintenanceJournal.js';
import { cleanupTempDataRoots } from '../lib/mockPathsDataRoot.js';
import { hostControlRouteGate } from '../services/authGate.js';

afterAll(cleanupTempDataRoots);

// A managed PortOS process exports its configured backend ports; tests assert
// the defaults unless they stub an override.
const inheritedPorts = ['PORTOS_NATIVE_PGPORT', 'PGPORT_DOCKER']
  .map(key => [key, process.env[key]]);
beforeAll(() => { for (const [key] of inheritedPorts) delete process.env[key]; });
afterAll(() => {
  for (const [key, value] of inheritedPorts) if (value !== undefined) process.env[key] = value;
});
import { importDumpFile, _importReplayFile } from '../services/dbAdmin.js';

// Helper: make execFile call the callback with controlled output
function mockExecFile(responses) {
  // responses: array of { exitCode, stdout, stderr } in call order.
  // Any call beyond the list resolves with exitCode=0.
  let callIndex = 0;
  execFile.mockImplementation((_cmd, _args, _opts, callback) => {
    const resp = responses[callIndex++] ?? { exitCode: 0, stdout: '', stderr: '' };
    if (resp.exitCode !== 0) {
      const err = Object.assign(new Error(resp.stderr || 'error'), { code: resp.exitCode });
      callback(err, resp.stdout || '', resp.stderr || '');
    } else {
      callback(null, resp.stdout || '', resp.stderr || '');
    }
    // Return a dummy handle (execFile should return a ChildProcess)
    return { pid: 0 };
  });
}

const NO_SUCH_VOLUME = { exitCode: 1, stdout: '', stderr: 'Error response from daemon: get x: no such volume' };
const NO_SUCH_CONTAINER = { exitCode: 1, stdout: '', stderr: 'Error response from daemon: No such container: example' };
const DOCKER_CONTAINER = 'abc123def456';
const DOCKER_VOLUME = 'example_project_portos-pgdata';
const DATA_MOUNT = { Type: 'volume', Destination: '/var/lib/postgresql/data', Name: DOCKER_VOLUME };
// Resolve container + mounted volume, stop/remove the exact container, prove
// its absence, then remove and verify only its data volume.
const dockerDestroyResponses = (statusMode = 'native', overrides = {}) => {
  const calls = [
    { exitCode: 0, stdout: `Current mode: ${statusMode}` },
    { exitCode: 0, stdout: DOCKER_CONTAINER },
    { exitCode: 0, stdout: JSON.stringify([DATA_MOUNT]) },
    { exitCode: 0 }, { exitCode: 0 }, NO_SUCH_CONTAINER,
    { exitCode: 0 }, NO_SUCH_VOLUME,
  ];
  for (const [index, response] of Object.entries(overrides)) calls[index] = response;
  return calls;
};

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/database', databaseRoutes);
  app.use((err, _req, res, _next) => {
    res.status(err.status ?? 500).json({ error: err.message, code: err.code });
  });
  return app;
}

describe('GET /api/database/status', () => {
  it.each([
    ['a failed script', { code: 1 }, 'Current mode: native\nContainer portos-db is running'],
    ['a timed-out script', { killed: true, signal: 'SIGTERM' }, ''],
    ['empty output', null, ''],
  ])('returns the coded 503 for %s', async (_reason, error, stdout) => {
    execFile.mockImplementationOnce((_cmd, _args, _opts, callback) => {
      callback(error && Object.assign(new Error('Status check failed'), error), stdout, '');
      return { pid: 0 };
    });

    const res = await request(makeApp()).get('/api/database/status');

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'DATABASE_STATUS_UNAVAILABLE' });
    expect(res.body.docker).toBeUndefined();
    expect(execFile).toHaveBeenLastCalledWith('bash', [expect.stringContaining('db.sh'), 'status'],
      expect.objectContaining({ timeout: 20_000 }), expect.any(Function));
  });

  it.each([
    ['Docker daemon is not responding', true, false, false],
    ['Docker daemon is not running', true, true, false],
    ['Container portos-db is not running', true, true, true],
    ['Docker not installed', false, false, false],
  ])('reports Docker status for "%s" alongside native status', async (message, installed, responding, daemonRunning) => {
    mockExecFile([{ exitCode: 0, stdout: `Current mode: native\n${message}\nNative PostgreSQL installed but not running` }]);

    const res = await request(makeApp()).get('/api/database/status');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      mode: 'native',
      docker: { installed, responding, daemonRunning, containerRunning: false },
      native: { installed: true, running: false },
    });
  });
});

describe('configured backend ports', () => {
  // Exports create their dump directory under the fake, unwritable root.
  const fsSpies = [];
  beforeEach(async () => {
    const fsMod = await import('node:fs');
    for (const name of ['mkdirSync', 'chmodSync']) {
      fsSpies.push(vi.spyOn(fsMod, name).mockImplementation(() => undefined));
    }
  });
  afterEach(() => {
    for (const spy of fsSpies.splice(0)) spy.mockRestore();
    vi.unstubAllEnvs();
  });

  const argPort = (args) => args[args.indexOf('-p') + 1];
  const statusOutput = (nativeLine) => [
    'Current mode: docker', 'Container portos-db is not running',
    nativeLine, 'PortOS database exists',
  ].join('\n');

  it.each([
    ['the port db.sh reports', 'System PostgreSQL is running on port 6544', '6543', '6544'],
    ['the configured port when db.sh names none', 'System PostgreSQL is running', '6543', '6543'],
    ['the default when the configured port is invalid', 'System PostgreSQL is running', '5432abc', '5432'],
  ])('sizes the native database on %s, not the active Docker port', async (_case, line, configured, expected) => {
    vi.stubEnv('PGPORT', '5561');
    vi.stubEnv('PORTOS_NATIVE_PGPORT', configured);
    vi.clearAllMocks();
    execFile.mockImplementation((cmd, args, _opts, callback) => {
      callback(null, args.includes('status') ? statusOutput(line) : cmd === 'psql' ? '12 MB' : '', '');
    });

    const res = await request(makeApp()).get('/api/database/status');

    expect(res.status).toBe(200);
    expect(res.body.native.diskUsage).toBe('12 MB');
    const psql = execFile.mock.calls.find(([cmd]) => cmd === 'psql');
    expect(argPort(psql[1])).toBe(expected);
    expect(psql[2].env.PGPORT).toBe(expected);
  });

  it.each(['start', 'stop'])('binds native %s to PORTOS_NATIVE_PGPORT', async (action) => {
    vi.stubEnv('PORTOS_NATIVE_PGPORT', '6543');
    vi.clearAllMocks();
    mockExecFile([]);

    const res = await request(makeApp()).post(`/api/database/${action}`).send({ backend: 'native' });

    expect(res.status).toBe(200);
    expect(execFile.mock.calls[0][2].env.PGPORT).toBe('6543');
  });

  it.each(['', 'abc', '5432abc', '0', '65536', '6543.5'])(
    'falls back to the default native port for %j', async (value) => {
      vi.stubEnv('PORTOS_NATIVE_PGPORT', value);
      vi.clearAllMocks();
      mockExecFile([]);

      const res = await request(makeApp()).post('/api/database/start').send({ backend: 'native' });

      expect(res.status).toBe(200);
      expect(execFile.mock.calls[0][2].env.PGPORT).toBe('5432');
    });

  it.each([['native', '6543'], ['docker', '6561']])('exports %s from its configured port', async (backend, port) => {
    vi.stubEnv('PORTOS_NATIVE_PGPORT', '6543');
    vi.stubEnv('PGPORT_DOCKER', '6561');
    vi.clearAllMocks();
    mockExecFile([{ exitCode: 0 }, { exitCode: 0, stdout: '170004' }, { exitCode: 1, stderr: 'stop here' }]);

    await request(makeApp()).post('/api/database/export').send({ backend });

    expect(execFile.mock.calls.map(([, args]) => argPort(args))).toEqual([port, port, port]);
  });

  it('drops the native database on PORTOS_NATIVE_PGPORT', async () => {
    vi.stubEnv('PGHOST', 'localhost');
    vi.stubEnv('PGPORT', '6561');
    vi.stubEnv('PORTOS_NATIVE_PGPORT', '6543');
    vi.clearAllMocks();
    mockExecFile([{ exitCode: 0, stdout: 'Current mode: docker' }]);

    const res = await request(makeApp()).post('/api/database/destroy').send({ backend: 'native' });

    expect(res.status).toBe(200);
    expect(argPort(execFile.mock.calls[1][1])).toBe('6543');
  });

  it('refuses to destroy Docker data when PGPORT_DOCKER aliases the active endpoint', async () => {
    vi.stubEnv('PGHOST', 'localhost');
    vi.stubEnv('PGPORT', '6543');
    vi.stubEnv('PGPORT_DOCKER', '6543');
    vi.clearAllMocks();
    mockExecFile([{ exitCode: 0, stdout: 'Current mode: native' }]);

    const res = await request(makeApp()).post('/api/database/destroy').send({ backend: 'docker' });

    expect(res.status).toBe(400);
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('syncs between the configured endpoints', async () => {
    vi.stubEnv('PORTOS_NATIVE_PGPORT', '6543');
    vi.stubEnv('PGPORT_DOCKER', '6561');
    vi.clearAllMocks();
    const original = { host: POOL_CONFIG.host, port: POOL_CONFIG.port };
    Object.assign(POOL_CONFIG, { host: 'localhost', port: 6561 });
    mockExecFile([
      { exitCode: 0, stdout: 'Current mode: docker' },
      { exitCode: 0 }, { exitCode: 0, stdout: '170004' }, // source ready, version
      { exitCode: 0 }, // pg_dump
      { exitCode: 1 }, // target not ready: stop before any write
    ]);
    try {
      const res = await request(makeApp()).post('/api/database/sync').send({});

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/native database not running on port 6543/);
      expect(execFile.mock.calls.slice(1).map(([, args]) => argPort(args)))
        .toEqual(['6561', '6561', '6561', '6543']);
    } finally {
      Object.assign(POOL_CONFIG, original);
    }
  });
});

describe('database child environments', () => {
  const secrets = ['PRIVACY_VAULT_KEY', 'PORTOS_API_TOKEN', 'OPENAI_API_KEY'];
  const routing = ['PGHOSTADDR', 'PGSERVICE', 'PGSERVICEFILE', 'PGOPTIONS'];

  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of [...secrets, ...routing]) vi.stubEnv(key, 'ambient-value');
    vi.stubEnv('PGUSER', 'env_role');
    vi.stubEnv('PGPASSWORD', 'env_password');
    vi.stubEnv('PGSSLMODE', 'require');
    vi.stubEnv('PGHOST', 'localhost');
    vi.stubEnv('PGPORT', '5561');
  });
  afterEach(() => vi.unstubAllEnvs());

  // An omitted env takes the childProcess.js scrubbed default.
  const childEnvs = () => execFile.mock.calls.map(([cmd, args, opts]) => ({ cmd, args, env: opts.env }));
  const expectScrubbed = () => {
    for (const { env } of childEnvs()) {
      for (const key of [...secrets, ...routing]) expect(env ?? {}).not.toHaveProperty(key);
    }
  };

  it('keeps db.sh configuration and pins the native DROP DATABASE endpoint', async () => {
    mockExecFile([{ exitCode: 0, stdout: 'Current mode: docker' }]);

    const res = await request(makeApp()).post('/api/database/destroy').send({ backend: 'native' });

    expect(res.status).toBe(200);
    const [status, drop] = childEnvs();
    expect(status.env).toMatchObject({ PGUSER: 'env_role', PGPASSWORD: 'env_password', PGPORT: '5561', PGSSLMODE: 'require' });
    expect(drop.env).toMatchObject({ PGHOST: 'localhost', PGPORT: '5432', PGPASSWORD: 'example_password', PGSSLMODE: 'require' });
    expectScrubbed();
  });

  // db.sh runs pg_ctl against an explicit PGDATA where no service manager owns the cluster.
  it.each(['start', 'stop'])('keeps PGDATA for native %s', async (action) => {
    vi.stubEnv('PGDATA', '/example/pgdata');
    mockExecFile([]);

    const res = await request(makeApp()).post(`/api/database/${action}`).send({ backend: 'native' });

    expect(res.status).toBe(200);
    expect(childEnvs()[0].env).toMatchObject({ PGDATA: '/example/pgdata', PGMODE: 'native', PGPORT: '5432', PGSSLMODE: 'require' });
    expectScrubbed();
  });

  it('gives every Compose call the interpolated database settings and nothing secret', async () => {
    mockExecFile(dockerDestroyResponses('native', {
      1: { exitCode: 0, stdout: '' },
      2: { exitCode: 0, stdout: JSON.stringify({
        services: { db: { volumes: [{ type: 'volume', source: 'data', target: '/var/lib/postgresql/data' }] } },
        volumes: { data: { name: DOCKER_VOLUME } },
      }) },
      3: { exitCode: 0 },
      4: NO_SUCH_VOLUME,
    }));
    vi.stubEnv('PGPORT', '5432');

    const res = await request(makeApp()).post('/api/database/destroy').send({ backend: 'docker' });

    expect(res.status).toBe(200);
    const compose = childEnvs().filter(({ args }) => args[0] === 'compose');
    expect(compose.map(({ args }) => args[1])).toEqual(['ps', 'config']);
    for (const { env } of compose) expect(env).toMatchObject({ PGUSER: 'env_role', PGPASSWORD: 'env_password' });
    expectScrubbed();
  });
});

// A PM2-launched server's PATH can omit Docker Desktop's CLI (#28024).
describe('Docker CLI missing from the server PATH', () => {
  const dockerBin = '/Applications/Docker.app/Contents/Resources/bin/docker';
  const serverPath = ['/example/node/bin', '/usr/bin'].join(delimiter);
  const withDockerDir = [serverPath, dirname(dockerBin)].join(delimiter);

  beforeEach(() => {
    vi.clearAllMocks();
    resolveDockerCli.mockResolvedValue({ bin: dockerBin });
    probeDocker.mockResolvedValue({ installed: true, running: true });
    vi.stubEnv('PATH', serverPath);
    vi.stubEnv('PGHOST', 'localhost');
    vi.stubEnv('PGPORT', '5432');
  });
  afterEach(() => {
    resolveDockerCli.mockResolvedValue(null);
    probeDocker.mockResolvedValue({ installed: false, running: false });
    vi.unstubAllEnvs();
  });

  const envPath = (env) => env.PATH ?? env.Path;
  const calls = () => execFile.mock.calls.map(([cmd, args, { env }]) => ({ cmd, args, path: envPath(env) }));

  it.each(['start', 'stop'])('runs Docker %s with the discovered CLI', async (action) => {
    mockExecFile([]);

    const res = await request(makeApp()).post(`/api/database/${action}`).send({ backend: 'docker' });

    expect(res.status).toBe(200);
    // Compose pulls through credential helpers that sit beside the CLI.
    expect(calls()).toMatchObject([{ cmd: dockerBin, path: withDockerDir }]);
  });

  it('runs every Docker destroy command with the discovered CLI', async () => {
    mockExecFile(dockerDestroyResponses());

    const res = await request(makeApp()).post('/api/database/destroy').send({ backend: 'docker' });

    expect(res.status).toBe(200);
    expect(calls().map(({ cmd }) => cmd)).toEqual(['bash', ...Array(7).fill(dockerBin)]);
  });

  it('reports status, stats and disk usage through the discovered CLI', async () => {
    execFile.mockImplementation((cmd, args, _opts, callback) => {
      let stdout = '';
      if (cmd === 'bash') stdout = 'Current mode: docker\nContainer portos-db is running';
      else if (cmd !== dockerBin) return callback(Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' }), '', '');
      else if (args[0] === 'stats') stdout = '1%\t2MiB\t3%\t4kB\t5kB\t6';
      else if (args[0] === 'inspect') stdout = DOCKER_VOLUME;
      else if (args[0] === 'system') stdout = `${DOCKER_VOLUME}   1   42MB`;
      callback(null, stdout, '');
    });

    const res = await request(makeApp()).get('/api/database/status');

    expect(res.status).toBe(200);
    expect(res.body.docker).toMatchObject({ installed: true, containerRunning: true, stats: { cpu: '1%', pids: '6' }, diskUsage: '42MB' });
    const [status] = execFile.mock.calls;
    expect(status[2].env.PORTOS_DOCKER_READY).toBe('1');
    expect(envPath(status[2].env)).toBe(withDockerDir);
  });

  it.each(['fix', 'export'])('lets db.sh %s find the discovered CLI', async (action) => {
    mockExecFile([{ exitCode: 0, stdout: 'done' }]);

    const res = await request(makeApp()).post(`/api/database/${action}`).send({});

    expect(res.status).toBe(200);
    expect(calls()).toMatchObject([{ cmd: 'bash', path: withDockerDir }]);
  });

  it('keeps PATH order when the CLI is already on it', async () => {
    const path = [serverPath, dirname(dockerBin), '/example/last'].join(delimiter);
    vi.stubEnv('PATH', path);
    mockExecFile([]);

    await request(makeApp()).post('/api/database/fix').send({});

    expect(calls()).toMatchObject([{ cmd: 'bash', path }]);
  });
});

// Regression: raw shell admin operations bypass the pooled DB write fence.
// Exercise the real durable journal through HTTP, without a live database.
describe('database admin maintenance admission', () => {
  it('refuses every admin operation while fenced and resumes after source-only cancellation', async () => {
    vi.clearAllMocks();
    const journal = createDatabaseMaintenanceJournal(PATHS.data);
    const source = { mode: 'native', host: 'localhost', port: 5432, database: 'example_test', user: 'example_role' };
    const operation = journal.begin({ source, target: { ...source, mode: 'docker', port: 5561 } });
    try {
      for (const [route, body] of [
        ['sync', {}], ['start', { backend: 'docker' }],
        ['stop', { backend: 'native' }], ['destroy', { backend: 'docker' }],
        ['setup-native', {}], ['fix', {}],
        ['export', {}], ['export', { backend: 'docker' }],
      ]) {
        const res = await request(makeApp()).post(`/api/database/${route}`).send(body);
        expect(res.status, route).toBe(503);
        expect(res.body.code, route).toBe('DATABASE_MAINTENANCE');
      }
      expect(execFile).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
      expect(checkHealth).not.toHaveBeenCalled();
    } finally {
      journal.cancel(operation.id, source);
    }
    mockExecFile([{ exitCode: 0, stdout: 'started' }]);
    expect((await request(makeApp()).post('/api/database/start').send({ backend: 'docker' })).status).toBe(200);
    expect(execFile).toHaveBeenCalledTimes(1);
  });
});

// #10888: db.sh picks start/stop from the mode it loads, which is the ACTIVE
// backend (inherited env / saved .env). A native request must pin the child to
// native, and must never touch Docker or the process's own environment.
it('scrubs database repair output and truncates failures before returning them', async () => {
  const password = 'fixture-pg-password';
  vi.stubEnv('PGPASSWORD', password);
  const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    mockExecFile([{
      exitCode: 1,
      stdout: `Some output from ${homedir()}/example using ${password}`,
      stderr: `Could not open ${homedir()}/example with ${password} ${'x'.repeat(500)}`,
    }]);

    const res = await request(makeApp()).post('/api/database/fix').send({});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: false, output: 'Some output from ~/example using ***' });
    expect(res.body.error).toMatch(/^Could not open ~\/example with \*\*\* x+\.\.\.$/);
    expect(res.body.error).toHaveLength(403);
    expect(logs).toHaveBeenCalledWith(expect.stringContaining(res.body.error));
  } finally {
    logs.mockRestore();
    vi.unstubAllEnvs();
  }
});

describe('lifecycle command failures (#10889)', () => {
  it.each([
    ['start', 'docker'], ['start', 'native'], ['stop', 'docker'], ['stop', 'native'],
  ])('returns a non-2xx coded error when %s %s exits nonzero', async (action, backend) => {
    mockExecFile([{ exitCode: 1, stderr: 'boom \u001b[31mfailure\u001b[0m' }]);

    const res = await request(makeApp()).post(`/api/database/${action}`).send({ backend });

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ code: 'DATABASE_COMMAND_FAILED' });
    expect(res.body.error).toMatch(new RegExp(`Failed to ${action} ${backend}`, "i"));
    expect(res.body.error).toContain('boom failure');
    expect(res.body.timestamp).toBeDefined();
  });

  it('bounds the diagnostic included in the error', async () => {
    mockExecFile([{ exitCode: 1, stderr: 'x'.repeat(5000) }]);
    const res = await request(makeApp()).post('/api/database/start').send({ backend: 'docker' });
    expect(res.status).toBe(500);
    expect(res.body.error.length).toBeLessThan(600);
  });
});

describe('native lifecycle targeting', () => {
  const saved = { PGMODE: process.env.PGMODE, PGPORT: process.env.PGPORT, PGHOST: process.env.PGHOST };
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  it.each(['start', 'stop'])('binds native %s to the native endpoint while Docker is the active mode', async (action) => {
    process.env.PGMODE = 'docker';
    process.env.PGPORT = '5561';
    process.env.PGHOST = 'docker-host.example.com';
    mockExecFile([{ exitCode: 0, stdout: `native ${action}` }]);

    const res = await request(makeApp()).post(`/api/database/${action}`).send({ backend: 'native' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, output: `native ${action}` });
    expect(execFile).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = execFile.mock.calls[0];
    expect(cmd).toBe('bash');
    expect(args.at(-1)).toBe(action);
    expect(opts.env).toMatchObject({ PGMODE: 'native', PGHOST: 'localhost', PGPORT: '5432' });
    // Child-only: the server's own active-backend environment is unchanged.
    expect(process.env).toMatchObject({ PGMODE: 'docker', PGPORT: '5561', PGHOST: 'docker-host.example.com' });
  });

  it.each([
    ['start', ['compose', 'up', '-d', 'db']],
    ['stop', ['compose', 'stop', 'db']],
  ])('keeps Docker %s on Docker and away from db.sh', async (action, composeArgs) => {
    process.env.PGMODE = 'native';
    mockExecFile([{ exitCode: 0, stdout: '' }]);

    const res = await request(makeApp()).post(`/api/database/${action}`).send({ backend: 'docker' });

    expect(res.status).toBe(200);
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(execFile.mock.calls[0][0]).toBe('docker');
    expect(execFile.mock.calls[0][1]).toEqual(composeArgs);
  });

  it('refuses native lifecycle before any child process when the native endpoint aliases Docker', async () => {
    vi.resetModules();
    vi.doMock('../lib/ports.js', async (importOriginal) => ({
      ...(await importOriginal()),
      resolvePostgresPort: () => 5561,
    }));
    try {
      const { startDatabase, stopDatabase } = await import('../services/dbAdmin.js');
      for (const lifecycle of [startDatabase, stopDatabase]) {
        await expect(lifecycle('native')).rejects.toThrow(/distinct native database endpoint/);
      }
      expect(execFile).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('../lib/ports.js');
      vi.resetModules();
    }
  });
});

// A fenced operation must remain inspectable without pool/shell admission,
// while endpoint identities and damaged on-disk bytes never reach the API.
describe('database maintenance status', () => {
  afterEach(() => {
    rmSync(pathJoin(PATHS.data, 'database-maintenance'), { recursive: true, force: true });
  });

  it('reports idle and current durable progress without exposing endpoints or reopening admission', async () => {
    vi.clearAllMocks();
    const app = makeApp();
    const idle = await request(app).get('/api/database/maintenance/status');
    expect(idle.status).toBe(200);
    expect(idle.body).toEqual({ stage: 'idle', fenced: false });
    expect(idle.headers['cache-control']).toBe('no-store');

    const journal = createDatabaseMaintenanceJournal(PATHS.data);
    const source = { mode: 'native', host: 'localhost', port: 5432, database: 'example_test', user: 'example_role' };
    const operation = journal.begin({ source, target: { ...source, mode: 'docker', port: 5561 } });
    const accepted = await request(app).get('/api/database/maintenance/status');
    expect(accepted.body).toEqual({
      id: operation.id, stage: 'accepted', coordinator: 'unclaimed', source: 'native', target: 'docker', fenced: true,
    });
    const owner = journal.acquireCoordinator(operation.id);
    const stages = ['accepted', 'quiescing', 'exporting', 'importing'];
    for (let i = 1; i < stages.length; i++) {
      journal.transition(operation.id, owner, stages[i - 1], stages[i]);
    }
    const importing = await request(app).get('/api/database/maintenance/status');
    expect(importing.status).toBe(200);
    expect(importing.body).toEqual({ ...accepted.body, stage: 'importing', coordinator: 'unregistered' });
    expect(() => journal.assertAdmission()).toThrow();
    expect(execFile).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(checkHealth).not.toHaveBeenCalled();
  });

  it('returns a non-cacheable maintenance error for damaged state instead of reporting idle', async () => {
    vi.clearAllMocks();
    const journal = createDatabaseMaintenanceJournal(PATHS.data);
    const source = { mode: 'docker', host: 'localhost', port: 5561, database: 'example_test', user: 'example_role' };
    journal.begin({ source, target: { ...source, mode: 'native', port: 5432 } });
    writeFileSync(pathJoin(PATHS.data, 'database-maintenance', 'operation.json'), 'example damaged private bytes');
    const response = await request(makeApp()).get('/api/database/maintenance/status');
    expect(response.status).toBe(503);
    expect(response.body.code).toBe('DATABASE_MAINTENANCE');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.text).not.toContain('example damaged private bytes');
    expect(() => journal.assertAdmission()).toThrow();
    expect(execFile).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(checkHealth).not.toHaveBeenCalled();
  });
});

describe('importDumpFile (no-shell streaming import)', () => {
  const dumpDirs = [];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    for (const dir of dumpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  // Build a fake psql child process backed by real streams. `closeOnKill`
  // models a terminated psql emitting 'close' asynchronously; tests that must
  // control exactly when the close lands pass false and emit it themselves.
  function makeFakePsql({ closeOnKill = true } = {}) {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const writes = [];
    child.stdin = new PassThrough();
    child.stdin.on('data', (chunk) => writes.push(Buffer.from(chunk)));
    child.stdin.on('finish', () => {
      // Emulate psql exiting cleanly once stdin closes.
      child.emit('close', 0);
    });
    child.kill = vi.fn((signal) => {
      if (closeOnKill) process.nextTick(() => child.emit('close', null, signal));
      return true;
    });
    // Raw bytes piped to psql stdin, concatenated.
    child.__pipedBuffer = () => Buffer.concat(writes);
    child.__piped = (encoding = 'latin1') => Buffer.concat(writes).toString(encoding);
    return child;
  }

  // A dump source that delivers `prefix` (complete SQL statements), then fails
  // the read — the mid-import error that must abort the child, not EOF it.
  function makeFailingSource(prefix, message = 'dump read failed mid-stream') {
    return Readable.from((async function* () {
      yield prefix;
      throw new Error(message);
    })(), { encoding: 'latin1' });
  }

  it('spawns psql via argv without a shell and pipes filtered dump to stdin', async () => {
    const child = makeFakePsql();
    spawn.mockReturnValue(child);

    const dir = mkdtempSync(pathJoin(tmpdir(), 'portos-dump-'));
    dumpDirs.push(dir);
    const dumpPath = pathJoin(dir, 'dump.sql');
    writeFileSync(dumpPath,
      '\\restrict token\n' +
      'SET transaction_timeout = 0;\n' +
      'CREATE TABLE foo (id int);\n' +
      '\\unrestrict token\n' +
      "INSERT INTO foo VALUES (1);\n"
    );

    const result = await importDumpFile(dumpPath, '5561', { PGPASSWORD: 'x' });

    expect(result.exitCode).toBe(0);
    // spawn called with the psql binary and an argv array (no shell / no bash -c).
    expect(spawn).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = spawn.mock.calls[0];
    expect(cmd).toBe('psql');
    expect(Array.isArray(args)).toBe(true);
    expect(args).toContain('--single-transaction');
    expect(args).toContain('ON_ERROR_STOP=1');
    // No shell option and no interpolated command string.
    expect(opts.shell).toBeFalsy();
    expect(args.join(' ')).not.toMatch(/sed|\|/);

    // The pg17-only directives were stripped; real SQL survived.
    const piped = child.__piped();
    expect(piped).not.toMatch(/\\restrict/);
    expect(piped).not.toMatch(/\\unrestrict/);
    expect(piped).not.toMatch(/SET transaction_timeout/);
    expect(piped).toMatch(/CREATE TABLE foo/);
    expect(piped).toMatch(/INSERT INTO foo VALUES \(1\);/);
  });

  it('preserves raw bytes (non-utf8-safe) instead of round-tripping through utf8', async () => {
    const child = makeFakePsql();
    spawn.mockReturnValue(child);

    const dir = mkdtempSync(pathJoin(tmpdir(), 'portos-dump-'));
    dumpDirs.push(dir);
    const dumpPath = pathJoin(dir, 'dump.sql');
    // A lone 0xE9 byte (LATIN1 'é') is NOT valid standalone UTF-8; a utf8
    // decode→re-encode would replace it with 0xEFBFBD. Plus a valid multibyte
    // UTF-8 sequence (emoji) that must also survive unchanged.
    const body = Buffer.concat([
      Buffer.from('INSERT INTO t VALUES (', 'utf8'),
      Buffer.from([0xe9]),               // raw LATIN1 byte
      Buffer.from(' -- 😀\n', 'utf8'),   // valid UTF-8 multibyte
    ]);
    writeFileSync(dumpPath, body);

    const result = await importDumpFile(dumpPath, '5561', {});
    expect(result.exitCode).toBe(0);

    // Bytes piped to psql must equal the input bytes exactly (line kept; the
    // '\n' terminator is re-emitted by the line filter).
    expect(child.__pipedBuffer().equals(body)).toBe(true);
  });

  it('preserves CR bytes in CRLF-terminated dumps (does not normalize to LF)', async () => {
    const child = makeFakePsql();
    spawn.mockReturnValue(child);

    const dir = mkdtempSync(pathJoin(tmpdir(), 'portos-dump-'));
    dumpDirs.push(dir);
    const dumpPath = pathJoin(dir, 'dump.sql');
    // A CRLF file with a stripped directive line and two data lines. The CR
    // bytes on the surviving lines must be preserved.
    const body = Buffer.from(
      '\\restrict tok\r\nCREATE TABLE t (id int);\r\nINSERT INTO t VALUES (1);\r\n',
      'latin1'
    );
    writeFileSync(dumpPath, body);

    const result = await importDumpFile(dumpPath, '5561', {});
    expect(result.exitCode).toBe(0);

    const expected = Buffer.from(
      'CREATE TABLE t (id int);\r\nINSERT INTO t VALUES (1);\r\n',
      'latin1'
    );
    expect(child.__pipedBuffer().equals(expected)).toBe(true);
  });

  it('stages extension metadata, preserves stored bytes, and respects replay backpressure', async () => {
    const { databaseImportFixture } = await import('../test/fixtures/databaseImportDump.js');
    const { original, replay } = databaseImportFixture();
    const child = makeFakePsql();
    const piped = [];
    child.stdin = new Writable({ highWaterMark: 1, write(chunk, _encoding, done) {
      piped.push(Buffer.from(chunk));
      setImmediate(done);
    } });
    child.stdin.on('finish', () => child.emit('close', 0));
    spawn.mockReturnValue(child);
    const dir = mkdtempSync(pathJoin(tmpdir(), 'portos-dump-'));
    dumpDirs.push(dir);
    const file = pathJoin(dir, 'dump.sql');
    writeFileSync(file, original);
    expect((await importDumpFile(file, '5561', {})).exitCode).toBe(0);
    expect(Buffer.concat(piped)).toEqual(replay);
    expect(readFileSync(file)).toEqual(original);
  });

  it('does not spawn a target writer after a staging read failure', async () => {
    createReadStream.mockImplementationOnce(() => Readable.from((async function* () {
      yield Buffer.from('DROP TABLE example;\n');
      throw new Error('dump read failed mid-stream');
    })()));
    const result = await importDumpFile('/fake/dump.sql', '5561', {});
    expect(result).toMatchObject({ exitCode: 1, stderr: 'dump read failed mid-stream' });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('resolves with a non-zero exitCode when the dump file cannot be read (no throw)', async () => {
    const child = makeFakePsql();
    spawn.mockReturnValue(child);

    const result = await importDumpFile('/nonexistent/dump.sql', '5432', {});
    expect(result.exitCode).not.toBe(0);
  });

  it('aborts psql without a normal EOF when the dump read fails after a complete SQL prefix', async () => {
    // closeOnKill: false — the test owns when the child's 'close' lands, so it
    // can prove the promise stays unsettled until then.
    const child = makeFakePsql({ closeOnKill: false });
    spawn.mockReturnValue(child);
    const stdinEnd = vi.spyOn(child.stdin, 'end');
    createReadStream.mockImplementationOnce(() => makeFailingSource(
      'DROP TABLE memories;\nINSERT INTO memories VALUES (1);\n'
    ));

    let settled = false;
    const promise = _importReplayFile('/fake/dump.sql', '5561', {})
      .then((r) => { settled = true; return r; });

    // The destructive prefix reached psql's stdin, the read failed, and the
    // child was told to terminate — before the promise resolves.
    await vi.waitFor(() => {
      expect(child.__piped()).toContain('DROP TABLE memories;');
      expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    });

    // No end-of-script EOF: stdin.end() is what would let psql commit the
    // already-delivered statements under --single-transaction.
    expect(stdinEnd).not.toHaveBeenCalled();
    // The caller is NOT told the import finished while the child could still
    // be alive — settlement waits on the confirmed close.
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);

    child.emit('close', null, 'SIGTERM');
    const result = await promise;
    expect(result.exitCode).not.toBe(0);
    // The original read error is preserved in the returned diagnostic.
    expect(result.stderr).toContain('dump read failed mid-stream');
    expect(stdinEnd).not.toHaveBeenCalled();
  });

  it('escalates a stalled abort to SIGKILL and still resolves the failure bounded', async () => {
    vi.useFakeTimers();
    try {
      const child = makeFakePsql({ closeOnKill: false }); // wedged: never closes
      spawn.mockReturnValue(child);
      createReadStream.mockImplementationOnce(() => makeFailingSource(
        'DROP TABLE memories;\n'
      ));

      const promise = _importReplayFile('/fake/dump.sql', '5561', {});
      // Under fake timers the stream's internal setImmediate is faked too;
      // advancing the clock by 0 pumps it plus the generator microtasks, so
      // the yield→data→throw→error chain runs and abort() fires SIGTERM.
      await vi.advanceTimersByTimeAsync(0);
      expect(child.kill).toHaveBeenCalledWith('SIGTERM');
      expect(child.kill).not.toHaveBeenCalledWith('SIGKILL');

      // SIGTERM grace, then SIGKILL grace — both bounds elapse with no close,
      // so the import reports failure rather than hanging the sync request.
      const result = await Promise.race([
        promise,
        vi.advanceTimersByTimeAsync(10_000).then(() => 'still pending'),
      ]);
      const signals = child.kill.mock.calls.map((c) => c[0]);
      expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
      expect(result).not.toBe('still pending');
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain('dump read failed mid-stream');
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds escalation when both termination signals synchronously emit errors', async () => {
    vi.useFakeTimers();
    try {
      const child = makeFakePsql({ closeOnKill: false });
      const failKill = () => {
        child.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM' }));
        return false;
      };
      // Two consecutive failures reproduce Node's synchronous error delivery;
      // the fallback prevents a regressed implementation overflowing the test runner.
      child.kill.mockImplementation(() => false)
        .mockImplementationOnce(failKill).mockImplementationOnce(failKill);
      spawn.mockReturnValue(child);
      const stdinEnd = vi.spyOn(child.stdin, 'end');
      createReadStream.mockImplementationOnce(() => makeFailingSource('SELECT 1;\n'));

      const promise = _importReplayFile('/fake/dump.sql', '5561', {});
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await promise;
      expect(child.kill.mock.calls.map(([signal]) => signal)).toEqual(['SIGTERM', 'SIGKILL']);
      expect(stdinEnd).not.toHaveBeenCalled();
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('dump read failed mid-stream');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps waiting for close when the child errors mid-abort and settles once', async () => {
    const child = makeFakePsql({ closeOnKill: false });
    spawn.mockReturnValue(child);
    createReadStream.mockImplementationOnce(() => makeFailingSource(
      'DROP TABLE memories;\n'
    ));

    const promise = _importReplayFile('/fake/dump.sql', '5561', {});
    await vi.waitFor(() => expect(child.kill).toHaveBeenCalledWith('SIGTERM'));

    // A failed termination surfaces as 'error' — the child may still be
    // running, so the abort escalates instead of resolving early.
    child.emit('error', new Error('kill failed'));
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');

    // The confirmed close settles the promise; a duplicate lifecycle event is
    // a no-op.
    child.emit('close', null, 'SIGKILL');
    child.emit('close', null, 'SIGKILL');
    const result = await promise;
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('dump read failed mid-stream');
  });
});

describe('POST /api/database/destroy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('input validation', () => {
    it('returns 400 when backend is missing', async () => {
      const app = makeApp();
      const res = await request(app).post('/api/database/destroy').send({});
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
      expect(res.body.context.details.some((d) => d.path === 'backend')).toBe(true);
    });

    it('returns 400 when backend is an unknown value', async () => {
      const app = makeApp();
      const res = await request(app)
        .post('/api/database/destroy')
        .send({ backend: 'mysql' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_ERROR');
      expect(res.body.context.details.some((d) => d.path === 'backend')).toBe(true);
    });

    it('returns 400 when backend is null', async () => {
      const app = makeApp();
      const res = await request(app)
        .post('/api/database/destroy')
        .send({ backend: null });
      expect(res.status).toBe(400);
    });
  });

  describe('active-backend safety guard', () => {
    it('returns 400 when the requested backend matches the active backend (docker)', async () => {
      // First execFile call is runDbScript(['status']) → returns "Current mode: docker"
      mockExecFile([
        { exitCode: 0, stdout: 'Current mode: docker\nSome other output', stderr: '' },
      ]);

      const app = makeApp();
      const res = await request(app)
        .post('/api/database/destroy')
        .send({ backend: 'docker' });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/active/i);
    });

    it('returns 400 when the requested backend matches the active backend (native)', async () => {
      mockExecFile([
        { exitCode: 0, stdout: 'Current mode: native', stderr: '' },
      ]);

      const app = makeApp();
      const res = await request(app)
        .post('/api/database/destroy')
        .send({ backend: 'native' });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/active/i);
    });
  });

  describe('docker destroy path', () => {
    it('destroys only the selected container and its custom-project volume, preserving unrelated legacy names', async () => {
      vi.stubEnv('PGHOST', 'localhost');
      vi.stubEnv('PGPORT', '5432');
      const volumes = new Set([DOCKER_VOLUME, 'portos_portos-pgdata', 'portos-pgdata']);
      let containerExists = true;
      execFile.mockImplementation((cmd, args, _opts, callback) => {
        let stdout = '';
        let failure;
        if (cmd === 'bash') stdout = 'Current mode: native';
        else if (args[0] === 'compose') stdout = containerExists ? DOCKER_CONTAINER : '';
        else if (args[0] === 'inspect' && args.includes('{{json .Mounts}}')) stdout = JSON.stringify([DATA_MOUNT]);
        else if (args[0] === 'rm') containerExists = false;
        else if (args[0] === 'inspect' && !containerExists) failure = 'No such container';
        else if (args[0] === 'volume' && args[1] === 'rm') volumes.delete(args.at(-1));
        else if (args[0] === 'volume' && args[1] === 'inspect' && !volumes.has(args.at(-1))) failure = 'no such volume';
        callback(failure ? Object.assign(new Error(failure), { code: 1 }) : null, stdout, failure || '');
      });

      const app = makeApp();
      const res = await request(app)
        .post('/api/database/destroy')
        .send({ backend: 'docker' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);

      expect(containerExists).toBe(false);
      expect([...volumes]).toEqual(['portos_portos-pgdata', 'portos-pgdata']);
      expect(execFile.mock.calls.filter(([cmd]) => cmd === 'docker').map(([, args]) => args)).toEqual([
        ['compose', 'ps', '-a', '-q', 'db'],
        ['inspect', '--type', 'container', '--format', '{{json .Mounts}}', DOCKER_CONTAINER],
        ['stop', DOCKER_CONTAINER], ['rm', DOCKER_CONTAINER], ['inspect', '--type', 'container', '--format', '{{.Id}}', DOCKER_CONTAINER],
        ['volume', 'rm', '-f', DOCKER_VOLUME], ['volume', 'inspect', DOCKER_VOLUME],
      ]);
      expect(execFile.mock.calls.some(c => c[0] === 'psql')).toBe(false);
    });
  });

  describe('docker destroy failures (#10889)', () => {
    beforeEach(() => {
      vi.stubEnv('PGHOST', 'localhost');
      vi.stubEnv('PGPORT', '5432');
    });

    it.each([
      ['container listing', 1],
      ['mount inspection', 2],
      ['container stop', 3],
      ['container removal', 4],
      ['volume removal', 6],
    ])('reports a failed %s instead of success and stops issuing commands', async (_step, index) => {
      mockExecFile(dockerDestroyResponses('native', { [index]: { exitCode: 1, stderr: 'permission denied' } }));

      const res = await request(makeApp()).post('/api/database/destroy').send({ backend: 'docker' });

      expect(res.status).toBe(500);
      expect(res.body).toMatchObject({ code: 'DATABASE_COMMAND_FAILED' });
      expect(res.body.error).toMatch(index === 2 ? /inspection failed/ : /permission denied/);
      expect(res.body.timestamp).toBeDefined();
      expect(execFile).toHaveBeenCalledTimes(index + 1);
    });

    it('fails when a selected volume still exists after removal', async () => {
      mockExecFile(dockerDestroyResponses('native', { 7: { exitCode: 0, stdout: '[]' } }));
      const res = await request(makeApp()).post('/api/database/destroy').send({ backend: 'docker' });
      expect(res.status).toBe(500);
      expect(res.body.error).toMatch(/still exists/);
    });

    it('does not mistake a daemon failure during verification for an absent volume', async () => {
      mockExecFile(dockerDestroyResponses('native', { 7: { exitCode: 1, stderr: 'Cannot connect to the Docker daemon' } }));
      const res = await request(makeApp()).post('/api/database/destroy').send({ backend: 'docker' });
      expect(res.status).toBe(500);
      expect(res.body.error).toMatch(/Cannot connect to the Docker daemon/);
    });

    it('does not delete its volume while the captured container still exists', async () => {
      mockExecFile(dockerDestroyResponses('native', { 5: { exitCode: 0, stdout: '[{}]' } }));
      const res = await request(makeApp()).post('/api/database/destroy').send({ backend: 'docker' });
      expect(res.status).toBe(500);
      expect(res.body.error).toMatch(/container still exists/);
      expect(execFile.mock.calls.some(([, args]) => args[0] === 'volume')).toBe(false);
    });

    it('refuses volume deletion when container absence cannot be verified', async () => {
      mockExecFile(dockerDestroyResponses('native', { 5: { exitCode: 1, stderr: 'Cannot connect to the Docker daemon' } }));
      const res = await request(makeApp()).post('/api/database/destroy').send({ backend: 'docker' });
      expect(res.status).toBe(500);
      expect(res.body.error).toMatch(/Cannot connect to the Docker daemon/);
      expect(execFile.mock.calls.some(([, args]) => args[0] === 'volume')).toBe(false);
    });

    it.each(['', 'permission denied'])('uses the configured volume when no container exists (inspection failure: %s)', async (failure) => {
      const config = { services: { db: { volumes: [{ type: 'volume', source: 'db-data', target: '/var/lib/postgresql/data' }] } }, volumes: { 'db-data': { name: DOCKER_VOLUME } } };
      mockExecFile([
        { exitCode: 0, stdout: 'Current mode: native' }, { exitCode: 0, stdout: '' },
        { exitCode: failure ? 1 : 0, stdout: JSON.stringify(config), stderr: failure },
        { exitCode: 0 }, NO_SUCH_VOLUME,
      ]);
      const res = await request(makeApp()).post('/api/database/destroy').send({ backend: 'docker' });
      expect(res.status).toBe(failure ? 500 : 200);
      const calls = execFile.mock.calls.filter(([cmd]) => cmd === 'docker').map(([, args]) => args);
      expect(calls).toEqual([
        ['compose', 'ps', '-a', '-q', 'db'], ['compose', 'config', '--format', 'json'],
        ...(!failure ? [['volume', 'rm', '-f', DOCKER_VOLUME], ['volume', 'inspect', DOCKER_VOLUME]] : []),
      ]);
    });

    it('does not expose resolved Compose credentials when configuration inspection fails', async () => {
      const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        mockExecFile([
          { exitCode: 0, stdout: 'Current mode: native' }, { exitCode: 0, stdout: '' },
          { exitCode: 1, stdout: '{"password":"fixture-compose-secret"}', stderr: 'Invalid fixture-compose-secret' },
        ]);
        const res = await request(makeApp()).post('/api/database/destroy').send({ backend: 'docker' });
        expect(res.status).toBe(500);
        expect(JSON.stringify(res.body)).not.toContain('fixture-compose-secret');
        expect(JSON.stringify(logs.mock.calls)).not.toContain('fixture-compose-secret');
        expect(execFile).toHaveBeenCalledTimes(3);
      } finally {
        logs.mockRestore();
      }
    });

    it.each([
      ['malformed configuration', '{'],
      ['unresolved volume name', JSON.stringify({ services: { db: { volumes: [{ type: 'volume', source: 'db-data', target: '/var/lib/postgresql/data' }] } }, volumes: { 'db-data': {} } })],
      ['bind-mounted configuration', JSON.stringify({ services: { db: { volumes: [{ type: 'bind', source: '/fixture/data', target: '/var/lib/postgresql/data' }] } } })],
    ])('refuses %s with no container before deleting any volume', async (_reason, stdout) => {
      mockExecFile([{ exitCode: 0, stdout: 'Current mode: native' }, { exitCode: 0, stdout: '' }, { exitCode: 0, stdout }]);
      const res = await request(makeApp()).post('/api/database/destroy').send({ backend: 'docker' });
      expect(res.status).toBe(500);
      expect(res.body.error).toMatch(/No data was destroyed/);
      expect(execFile).toHaveBeenCalledTimes(3);
    });

    it.each([
      ['ambiguous containers', 1, `${DOCKER_CONTAINER}\n012345abcdef`],
      ['malformed mounts', 2, '{'],
      ['missing data mount', 2, '[]'],
      ['ambiguous data mounts', 2, JSON.stringify([DATA_MOUNT, DATA_MOUNT])],
      ['bind-mounted data', 2, JSON.stringify([{ ...DATA_MOUNT, Type: 'bind' }])],
      ['missing volume name', 2, JSON.stringify([{ ...DATA_MOUNT, Name: '' }])],
    ])('refuses %s before any mutation', async (_reason, index, stdout) => {
      mockExecFile(dockerDestroyResponses('native', { [index]: { exitCode: 0, stdout } }));
      const res = await request(makeApp()).post('/api/database/destroy').send({ backend: 'docker' });
      expect(res.status).toBe(500);
      expect(res.body.error).toMatch(/No data was destroyed/);
      expect(execFile).toHaveBeenCalledTimes(index + 1);
    });
  });

  describe('native destroy path', () => {
    it('uses the OS username for native PostgreSQL when USER is unset', async () => {
      vi.stubEnv('USER', '');
      vi.stubEnv('USERNAME', 'windows-admin');
      userInfo.mockReturnValueOnce({ username: 'native-admin' });
      vi.stubEnv('PGHOST', 'localhost');
      vi.stubEnv('PGPORT', '5561');
      mockExecFile([
        { exitCode: 0, stdout: 'Current mode: docker' },
        { exitCode: 0, stdout: 'DROP DATABASE' },
      ]);

      const res = await request(makeApp()).post('/api/database/destroy').send({ backend: 'native' });

      expect(res.status).toBe(200);
      const psqlCall = execFile.mock.calls.find(([command]) => command === 'psql');
      expect(psqlCall[1].slice(psqlCall[1].indexOf('-U'), psqlCall[1].indexOf('-U') + 2))
        .toEqual(['-U', 'native-admin']);
    });

    it('reports a failed DROP DATABASE instead of success (#10889)', async () => {
      vi.stubEnv('PGHOST', 'localhost');
      vi.stubEnv('PGPORT', '5561');
      mockExecFile([
        { exitCode: 0, stdout: 'Current mode: docker' },
        { exitCode: 2, stderr: 'connection refused' },
      ]);
      const res = await request(makeApp()).post('/api/database/destroy').send({ backend: 'native' });
      expect(res.status).toBe(500);
      expect(res.body.error).toMatch(/connection refused/);
    });

    it('targets the canonical native endpoint instead of the active Docker port', async () => {
      vi.stubEnv('PGHOST', 'localhost');
      vi.stubEnv('PGPORT', '5561');
      // Call order:
      // 0: runDbScript(['status']) → mode is "docker" (so native is non-active)
      // 1: psql DROP DATABASE …
      mockExecFile([
        { exitCode: 0, stdout: 'Current mode: docker', stderr: '' },
        { exitCode: 0, stdout: 'DROP DATABASE', stderr: '' },
      ]);

      const app = makeApp();
      const res = await request(app)
        .post('/api/database/destroy')
        .send({ backend: 'native' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);

      // Verify a psql call was made
      const psqlCall = execFile.mock.calls.find(c => c[0] === 'psql');
      expect(psqlCall).toBeDefined();
      // The args should contain a DROP DATABASE statement
      expect(psqlCall[1].join(' ')).toMatch(/DROP DATABASE/i);
      expect(psqlCall[1][psqlCall[1].indexOf('-p') + 1]).toBe('5432');
      expect(psqlCall[1]).not.toContain('5561');
    });
  });

  describe('endpoint identity safety', () => {
    it.each([
      ['native', 'docker', '5432', '127.0.0.1'],
      ['docker', 'native', '5561', '::1'],
    ])('refuses %s when its target aliases the active %s endpoint', async (backend, mode, port, host) => {
      vi.stubEnv('PGHOST', host);
      vi.stubEnv('PGPORT', port);
      mockExecFile([
        { exitCode: 0, stdout: `Current mode: ${mode}`, stderr: '' },
      ]);

      const app = makeApp();
      const res = await request(app)
        .post('/api/database/destroy')
        .send({ backend });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/active backend/i);
      expect(execFile).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['failed', { exitCode: 1, stdout: '', stderr: 'status failed' }],
      ['unparseable', { exitCode: 0, stdout: 'Database status unavailable', stderr: '' }],
    ])('fails closed on a %s status probe', async (_case, statusResponse) => {
      vi.stubEnv('PGHOST', 'localhost');
      vi.stubEnv('PGPORT', '5561');
      mockExecFile([statusResponse]);

      const app = makeApp();
      const res = await request(app)
        .post('/api/database/destroy')
        .send({ backend: 'native' });

      expect(res.status).toBe(500);
      expect(res.body.error).toMatch(/cannot verify/i);
      expect(execFile).toHaveBeenCalledTimes(1);
    });
  });
});


describe('POST /api/database/sync endpoint safety', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    POOL_CONFIG.host = 'localhost';
    POOL_CONFIG.port = 5432;
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['docker', 5432, '127.0.0.1'],
    ['native', 5561, '::1'],
    ['native', 5432, 'db.example.com'],
  ])('refuses saved %s with a mismatched running endpoint', async (mode, port, host) => {
    Object.assign(POOL_CONFIG, { port, host });
    // Environment drift must not override the pool captured at startup.
    vi.stubEnv('PGPORT', mode === 'docker' ? '5561' : '5432');
    mockExecFile([{ exitCode: 0, stdout: `Current mode: ${mode}` }]);
    const res = await request(makeApp()).post('/api/database/sync').send({});
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/restart before syncing/);
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    { exitCode: 1, stdout: 'Current mode: native', stderr: 'failed' },
    { exitCode: 0, stdout: 'Current mode: unknown' },
    { exitCode: 0, stdout: '' },
  ])('refuses an unsuccessful or unknown status probe: %j', async (response) => {
    mockExecFile([response]);
    const res = await request(makeApp()).post('/api/database/sync').send({});
    expect(res.status).toBe(409);
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([['native', 5432, '5561'], ['docker', 5561, '5432']])(
    'pins %s export and import to distinct endpoints with configured credentials',
    async (mode, port, targetPort) => {
      POOL_CONFIG.port = port;
      const fsMod = await import('node:fs');
      const mkdir = vi.spyOn(fsMod, 'mkdirSync').mockImplementation(() => undefined);
      const chmod = vi.spyOn(fsMod, 'chmodSync').mockImplementation(() => undefined);
      createReadStream.mockImplementationOnce(() => Readable.from([Buffer.from('SELECT 1;\n')]));
      execFile.mockImplementation((_cmd, args, _opts, callback) => {
        callback(null, args.includes('status') ? `Current mode: ${mode}` : '1', '');
      });
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      child.stdin.resume();
      child.stdin.on('finish', () => child.emit('close', 0));
      spawn.mockReturnValue(child);
      try {
        const res = await request(makeApp()).post('/api/database/sync').send({});
        expect(res.status).toBe(200);
        const dump = execFile.mock.calls.find(([cmd]) => cmd === 'pg_dump');
        expect(dump[1]).toEqual(expect.arrayContaining(['-h', 'localhost', '-p', String(port), '-U', 'example_role', '-d', 'example_db']));
        expect(dump[2].env).toMatchObject({ PGPORT: String(port), PGPASSWORD: 'example_password' });
        expect(spawn.mock.calls[0][1]).toEqual(expect.arrayContaining(['-p', targetPort, '-U', 'example_role', '-d', 'example_db']));
        expect(spawn.mock.calls[0][2].env).toMatchObject({ PGPORT: targetPort, PGPASSWORD: 'example_password' });
        expect(execFile.mock.calls.filter(([, args]) => args.includes('export'))).toHaveLength(0);
      } finally {
        mkdir.mockRestore();
        chmod.mockRestore();
      }
    }
  );

  it('provisions the native role via stdin \\getenv without leaking pgPassword into argv or error logs and removes the temporary sync dump', async () => {
    POOL_CONFIG.port = 5561;
    const fsMod = await import('node:fs');
    const mkdir = vi.spyOn(fsMod, 'mkdirSync').mockImplementation(() => undefined);
    const chmod = vi.spyOn(fsMod, 'chmodSync').mockImplementation(() => undefined);
    const rm = vi.spyOn(fsMod, 'rmSync').mockImplementation(() => undefined);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    createReadStream.mockImplementationOnce(() => Readable.from([Buffer.from('SELECT 1;\n')]));

    const stdinByCall = [];
    execFile.mockImplementation((cmd, args, opts, callback) => {
      let capturedInput = '';
      const child = {
        pid: 0,
        stdin: {
          end(chunk) {
            capturedInput += String(chunk ?? '');
            stdinByCall.push({ cmd, args, env: opts?.env, input: capturedInput });
          },
        },
      };
      if (args.includes('status')) {
        callback(null, 'Current mode: docker', '');
      } else if (cmd === 'psql' && args.includes('-tA')) {
        // Role does not exist yet — triggers CREATE ROLE via stdin + \getenv.
        callback(null, '', '');
      } else if (cmd === 'psql' && args.includes('ON_ERROR_STOP=1')) {
        // Simulate a failure whose stderr echoes the password to verify log redaction.
        const err = Object.assign(new Error('role failed: example_password'), { code: 1 });
        callback(err, '', 'ERROR: invalid password example_password');
      } else {
        callback(null, '1', '');
      }
      return child;
    });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.stdin.resume();
    child.stdin.on('finish', () => child.emit('close', 0));
    spawn.mockReturnValue(child);

    try {
      const res = await request(makeApp()).post('/api/database/sync').send({});
      expect(res.status).toBe(200);
      // Password must never appear in any child argv.
      for (const [, args] of execFile.mock.calls) {
        expect(args.join(' ')).not.toContain('example_password');
      }
      for (const [, args] of spawn.mock.calls) {
        expect(args.join(' ')).not.toContain('example_password');
      }
      // Role creation uses psql stdin + \getenv with PORTOS_BOOTSTRAP_PASSWORD in env only.
      const createCall = stdinByCall.find((c) => c.input.includes('CREATE ROLE'));
      expect(createCall).toBeDefined();
      expect(createCall.input).toContain('\\getenv role PORTOS_BOOTSTRAP_ROLE');
      expect(createCall.input).toContain('\\getenv pw PORTOS_BOOTSTRAP_PASSWORD');
      expect(createCall.env).toMatchObject({
        PORTOS_BOOTSTRAP_ROLE: 'example_role',
        PORTOS_BOOTSTRAP_PASSWORD: 'example_password',
      });
      // Failure logs must redact pgPassword.
      expect(consoleError).toHaveBeenCalled();
      for (const call of consoleError.mock.calls) {
        expect(call.join(' ')).not.toContain('example_password');
      }
      // Temporary sync dump is cleaned up after sync.
      expect(rm).toHaveBeenCalledWith(expect.stringMatching(/portos-docker-backup-\d+\.sql$/), { force: true });
    } finally {
      mkdir.mockRestore();
      chmod.mockRestore();
      rm.mockRestore();
      consoleError.mockRestore();
    }
  });

  it('restricts export dump permissions, scrubs home paths, and removes partial dumps on failure', async () => {
    const fsMod = await import('node:fs');
    const { homedir } = await import('node:os');
    const mkdir = vi.spyOn(fsMod, 'mkdirSync').mockImplementation(() => undefined);
    const chmod = vi.spyOn(fsMod, 'chmodSync').mockImplementation(() => undefined);
    const rm = vi.spyOn(fsMod, 'rmSync').mockImplementation(() => undefined);

    try {
      // Explicit backend export sets 0o700 dir / 0o600 dump file.
      mockExecFile([
        { exitCode: 0, stdout: '' },
        { exitCode: 0, stdout: '170004\n' },
        { exitCode: 0, stdout: '' },
      ]);
      const okRes = await request(makeApp()).post('/api/database/export').send({ backend: 'native' });
      expect(okRes.status).toBe(200);
      expect(mkdir).toHaveBeenCalledWith(expect.stringMatching(/db-dumps$/), { recursive: true, mode: 0o700 });
      if (process.platform !== 'win32') {
        expect(chmod).toHaveBeenCalledWith(expect.stringMatching(/db-dumps$/), 0o700);
        expect(chmod).toHaveBeenCalledWith(expect.stringMatching(/portos-native-backup-\d+\.sql$/), 0o600);
      }

      // Default db.sh export scrubs the running user's home directory from dumpFile and output.
      const home = homedir();
      if (home && home !== '/' && home !== '\\') {
        const fakeDump = `${home}/PortOS/data/db-dumps/portos-20261128.sql`;
        mockExecFile([{ exitCode: 0, stdout: `Exporting...\n${fakeDump}\n` }]);
        const scrubbedRes = await request(makeApp()).post('/api/database/export').send({});
        expect(scrubbedRes.status).toBe(200);
        expect(scrubbedRes.body.dumpFile).toBe('~/PortOS/data/db-dumps/portos-20261128.sql');
        expect(scrubbedRes.body.output).not.toContain(home);
      }

      // Failed pg_dump cleans up any partial dump file.
      rm.mockClear();
      mockExecFile([
        { exitCode: 0, stdout: '' },
        { exitCode: 0, stdout: '170004\n' },
        { exitCode: 1, stderr: 'pg_dump: connection failed' },
      ]);
      const failRes = await request(makeApp()).post('/api/database/export').send({ backend: 'native' });
      expect(failRes.status).toBe(500);
      expect(rm).toHaveBeenCalledWith(expect.stringMatching(/portos-native-backup-\d+\.sql$/), { force: true });

      // Refuses export if dump directory permissions cannot be restricted on POSIX.
      if (process.platform !== 'win32') {
        execFile.mockClear();
        chmod.mockImplementationOnce(() => { throw new Error('EPERM'); });
        mockExecFile([{ exitCode: 0, stdout: '' }]);
        const permFailRes = await request(makeApp()).post('/api/database/export').send({ backend: 'native' });
        expect(permFailRes.status).toBe(500);
        expect(permFailRes.body.error).toMatch(/dump directory permissions/i);
        expect(execFile.mock.calls.filter(([cmd]) => cmd === 'pg_dump')).toHaveLength(0);
      }
    } finally {
      mkdir.mockRestore();
      chmod.mockRestore();
      rm.mockRestore();
    }
  });

  it('rejects competing mutations while sync is pending and releases after failure', async () => {
    let finishProbe;
    execFile.mockImplementation((_cmd, _args, _opts, callback) => { finishProbe = callback; });
    const app = makeApp();
    const pending = request(app).post('/api/database/sync').send({}).then(res => res);
    await vi.waitFor(() => expect(finishProbe).toBeTypeOf('function'));
    for (const [route, body] of [
      ['destroy', { backend: 'docker' }],
      ['sync', {}],
      ['export', {}],
    ]) {
      const res = await request(app).post(`/api/database/${route}`).send(body);
      expect(res.status).toBe(409);
      expect(res.body.error).toMatch(/in progress/);
    }
    expect(execFile).toHaveBeenCalledTimes(1);
    finishProbe(new Error('probe failed'), '', 'probe failed');
    expect((await pending).status).toBe(409);
    mockExecFile(dockerDestroyResponses());
    const res = await request(app).post('/api/database/destroy').send({ backend: 'docker' });
    expect(res.status).toBe(200);
  });
});

// Every host-executing database route requires operator authority (#8897).
describe('database admin routes host-control gating', () => {
  const gated = express();
  gated.use((req, _res, next) => { req.portosAuthContext = { enabled: true, authenticated: false }; next(); });
  gated.use(hostControlRouteGate);
  gated.use(express.json());
  gated.use('/api/database', databaseRoutes);

  it.each([
    ['start', { backend: 'docker' }],
    ['stop', { backend: 'native' }],
    ['destroy', { backend: 'docker' }],
    ['setup-native', {}],
    ['export', {}],
    ['sync', {}],
    ['fix', {}],
  ])('refuses POST /api/database/%s without host control and runs nothing', async (route, body) => {
    const res = await request(gated).post(`/api/database/${route}`).send(body);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('HOST_CONTROL_FORBIDDEN');
    expect(execFile).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });
});
