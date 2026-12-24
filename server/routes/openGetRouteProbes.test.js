// test-memo: never — mounts every router server/index.js serves, read from disk.
/**
 * Runtime guard for open reads that work the host once per request (#25250).
 *
 * Every mounted GET that host control leaves open is called twice by a remote caller on a
 * password-free install, behind the real gates, with child processes, PTYs, PostgreSQL and
 * outbound HTTP doubled. The reads run as two concurrent passes, each settled once; the routes are
 * read one at a time only to name an offender. The second call must spawn nothing and send no credential: gate the
 * route in lib/hostControlRoutes.js, or reuse the last probe for callers without host control
 * (`reuseProbe: !requestHasHostControl(req)`). A source scan cannot see this class, which was
 * fixed route by route (#21919, #23136, #24006, #24184, #24476, #24478) and kept returning.
 *
 * It lives outside test/guards/ because mounting every router exceeds the always-run guard
 * budget. A pull request runs it only when it edits this file; `main` runs it after every merge.
 *
 * Runtime (#25636): the 6 s target for the main case is not met (12.4 s of a 33.6 s file in the
 * hosted run after #25541), and what is left is the coverage itself. Local proportions, under load:
 * - Importing the mounted routers in `beforeAll` is about half the file. The cost is spread over
 *   ~180 mounts and their shared graph, which Vitest loads again for each test file.
 * - The main case is mostly the first read of 600+ routes: CPU-bound lazy imports and tree-parsing
 *   reads (api-docs events/asyncapi took ~2 s of a 2 s first pass). The second pass is under 1.5 s
 *   and the quiet checks about 1 s.
 * Getting under 6 s would mean reading fewer routes or doubling the modules under test. Do not
 * import the routers concurrently to save time: a mock can be missed, which runs real commands.
 */
import { EventEmitter } from 'node:events';
import { writeFile, mkdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

const SECRET = 'fixture-secret-0123456789-abcdefghij';
const PEER_ID = 'fixture-peer-instance';

const work = vi.hoisted(() => ({ spawns: [], sends: [] }));

const dataRoot = () => lazyTempDataRoot('portos-open-get-');
vi.mock('../lib/fileUtils.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot }));
// Some services read `dataPath()` from the leaf, which the fileUtils proxy does not reach.
vi.mock('../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot, overrides: { dataPath: (...segments) => join(dataRoot(), ...segments) } }));
const auth = vi.hoisted(() => ({ enabled: false }));
vi.mock('../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(), isAuthEnabled: vi.fn(async () => auth.enabled),
}));

// Every child "succeeds" with no output, so a probe chain runs as far as it can.
vi.mock('node:child_process', async (importOriginal) => {
  const { promisify } = await import('node:util');
  const child = () => {
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      pid: undefined, exitCode: null, signalCode: null, kill: () => true, unref() {}, ref() {},
    });
    setImmediate(() => {
      proc.stdout.end();
      proc.stderr.end();
      proc.exitCode = 0;
      proc.emit('exit', 0, null);
      proc.emit('close', 0, null);
    });
    return proc;
  };
  const note = (command, args) => work.spawns.push([command, ...(Array.isArray(args) ? args : [])].join(' '));
  const spawned = (command, args) => { note(command, args); return child(); };
  const executed = (command, ...rest) => {
    note(command, rest[0]);
    const callback = rest.findLast((value) => typeof value === 'function');
    if (callback) setImmediate(callback, null, '', '');
    return child();
  };
  executed[promisify.custom] = async (command, args) => { note(command, args); return { stdout: '', stderr: '' }; };
  const overrides = {
    spawn: spawned,
    fork: spawned,
    exec: executed,
    execFile: executed,
    execSync: (command) => { note(command); return ''; },
    execFileSync: (command, args) => { note(command, args); return ''; },
    spawnSync: (command, args) => { note(command, args); return { status: 0, stdout: '', stderr: '', output: [] }; },
  };
  const actual = await importOriginal();
  return { ...actual, ...overrides, default: { ...actual, ...overrides } };
});

vi.mock('node-pty', () => {
  const spawn = (command, args = []) => {
    work.spawns.push([command, ...args].join(' '));
    return { pid: undefined, onData() {}, onExit(done) { setImmediate(done, { exitCode: 0 }); }, on() {}, kill() {}, write() {}, resize() {} };
  };
  return { spawn, default: { spawn } };
});

// PM2's own client talks to the daemon socket without a spawn; answer it as an idle daemon.
vi.mock('pm2', () => {
  const done = (callback) => setImmediate(callback, null);
  function custom() {
    return {
      connect: done,
      disconnect: done,
      Client: { launchRPC: done, client: { call: (_method, _args, callback) => setImmediate(callback, null, []) } },
    };
  }
  return { default: { custom } };
});

vi.mock('pg', () => {
  const answer = async () => ({ rows: [], rowCount: 0 });
  const client = { query: answer, release() {}, on() {}, off() {} };
  function Pool() { return { ...client, connectionParameters: {}, connect: async () => client, end: async () => {} }; }
  const pg = { Pool, Client: Pool, types: { setTypeParser() {} } };
  return { ...pg, default: pg };
});

// node:http(s) carries peer and pinned requests; `createServer` stays real for the test server.
const doubleRequests = vi.hoisted(() => async (importOriginal) => {
  const actual = await importOriginal();
  const request = (...args) => {
    const options = args.find((value) => value && typeof value === 'object' && !(value instanceof URL));
    work.sends.push({ url: String(args[0]?.href ?? args[0]?.host ?? args[0]), headers: options?.headers ?? {} });
    const pending = Object.assign(new PassThrough(), { setTimeout() {}, abort() {}, setHeader() {} });
    setImmediate(() => pending.emit('error', new Error('outbound requests are doubled')));
    return pending;
  };
  const overrides = { request, get: request };
  return { ...actual, ...overrides, default: { ...actual, ...overrides } };
});
vi.mock('node:http', (importOriginal) => doubleRequests(importOriginal));
vi.mock('node:https', (importOriginal) => doubleRequests(importOriginal));

// Optional runtimes read as installed, so the verdict does not depend on what this host has (#25359).
vi.mock('../lib/mtplxRuntime.js', async (importOriginal) => ({
  ...await importOriginal(),
  resolveMtplxBinary: () => '/fixture/bin/mtplx',
  describeMtplxRuntime: async () => ({ ready: true }),
}));

const { listApiRouteMounts, getApiRouteCatalog } = await import('../lib/apiRouteGraph.js');
const { isHostControlRoute } = await import('../lib/hostControlRoutes.js');

// Reviewed work a read may repeat on every request: only the named command, with why.
const PER_REQUEST_BY_DESIGN = {
  // Live memory pressure, which peer probes read.
  'GET /api/system/health/details': ['spawned vm_stat'],
};
// Reads answered from the last known value. The refresh a first read starts outlives its response,
// so finish it before the repeat, or a slow host counts its work against a later read (#25296).
const BACKGROUND_REFRESHES = {
  'GET /api/shell/bootstrap': async () => (await import('../services/installState.js')).refreshInstallState(),
};
// Routers server/index.js builds from a factory rather than a default export.
const ROUTER_FACTORIES = {
  'providers.js': 'createPortOSProviderRoutes',
  'runs.js': 'createPortOSRunsRoutes',
  'prompts.js': 'createPortOSPromptsRoutes',
};
const CREDENTIAL_HEADER = /authorization|api-?key|token|cookie|secret|peer-auth/i;
// A read is reported as timed out after this long with no answer to it or to any read beside it.
// Every answer restarts the wait, because a slow first read (api-docs events/asyncapi parses the
// whole tree) shares one thread with the rest of a concurrent pass, so on a loaded host a plain
// per-read deadline also counts the other reads' work.
const HANG_MS = 30_000;
const CONCURRENCY = 16;
// A pass is over when this long goes by without a new spawn or send.
const QUIET_MS = 250;
const QUIET_ROUNDS = 50;

// Operator-only since #25250, and the open reads that reuse a probe for everyone else.
const GATED = [
  '/api/writers-room/works/fixture-id/film/elevenlabs',
  '/api/image-gen/agy/models',
  '/api/providers/fixture-api/vision-health',
];
// Each with a command one probe of it runs.
const REUSED = {
  '/api/image-gen/status': 'codex --version',
  '/api/local-llm/status': 'ollama --version',
  '/api/eidoverse/travel/federation/capabilities': 'bun --version',
  '/api/providers/fleet-host': 'which docker',
};
// The provider's response shapes, so an authorized listing answers in full.
const ELEVENLABS_ANSWERS = {
  '/v2/voices': { voices: [], has_more: false },
  '/v1/models': [],
  '/v1/user/subscription': { tier: 'example', character_count: 0, character_limit: 10 },
};

const realFetch = globalThis.fetch;
const servers = [];
let mounts;
let harness;
let loopback;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = () => sleep(10);
const workDone = () => work.spawns.length + work.sends.length;
const quiet = async () => {
  for (let round = 0, seen = -1; round < QUIET_ROUNDS && seen !== workDone(); round += 1) {
    seen = workDone();
    await sleep(QUIET_MS);
  }
};

const deadlines = new Set();

// `settled: false` leaves the settling to the caller, which does it once for a whole pass.
const serve = async (address, { routers = mounts, settled = true, hangMs = HANG_MS } = {}) => {
  const server = await loopback.startLoopbackServer(await harness.hostControlApp(address, routers));
  servers.push(server);
  const origin = `http://127.0.0.1:${server.address().port}`;
  return async (path, headers = {}) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), hangMs);
    deadlines.add(timer);
    try {
      const response = await realFetch(`${origin}${path}`, { headers, signal: controller.signal, redirect: 'manual' });
      for (const deadline of deadlines) deadline.refresh();
      if (response.headers.get('content-type')?.includes('text/event-stream')) {
        await settle();
        controller.abort();
        return { status: response.status, text: '' };
      }
      return { status: response.status, text: await response.text() };
    } catch (err) {
      if (controller.signal.aborted) return { status: null, text: '' };
      throw err;
    } finally {
      clearTimeout(timer);
      deadlines.delete(timer);
      if (settled) await settle();
    }
  };
};

const credentialed = ({ url, headers }) => {
  const entries = Object.entries(headers instanceof Headers ? Object.fromEntries(headers) : headers);
  return url.includes(SECRET) || entries.some(([name, value]) => value && (CREDENTIAL_HEADER.test(name) || String(value).includes(SECRET)));
};
const credentialSends = () => work.sends.filter(credentialed);

/** What repeating would cost: call it, run the reads, call the result for the work they did. */
const meter = () => {
  const spawned = work.spawns.length;
  const sent = credentialSends().length;
  return () => [
    ...work.spawns.slice(spawned).map((command) => `spawned ${command}`),
    ...credentialSends().slice(sent).map(({ url }) => `sent a credential to ${url}`),
  ];
};

const pooled = async (items, run) => {
  const queue = items.values();
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    for (const item of queue) await run(item);
  }));
};

const writeFixtures = async (dataDir) => {
  await mkdir(dataDir, { recursive: true });
  const write = (name, value) => writeFile(join(dataDir, name), JSON.stringify(value));
  await write('settings.json', {
    elevenlabs: { apiKey: SECRET },
    imageGen: { mode: 'codex', codex: { enabled: true }, agy: { enabled: true } },
    instanceFeatures: { eidoverse: { enabled: true } },
  });
  await write('providers.json', {
    activeProvider: 'fixture-api',
    providers: {
      'fixture-api': {
        id: 'fixture-api', name: 'Fixture API', type: 'api', enabled: true, apiKey: SECRET,
        endpoint: 'https://api.openai.com/v1', models: ['fixture-model'], defaultModel: 'fixture-model',
      },
    },
  });
  await write('instances.json', {
    self: { instanceId: 'fixture-self', name: 'Fixture' },
    peers: [{ id: 'fixture-peer', name: 'Fixture Peer', instanceId: PEER_ID, address: '192.0.2.20', port: 5555, enabled: true, syncSecret: SECRET }],
  });
};

beforeAll(async () => {
  // `pg` is doubled above, but db.js still refuses a non-test name, and a read that fails there can
  // answer before its probe starts, which counts the probe against the repeat.
  vi.stubEnv('PGDATABASE', 'portos_test');
  // The entry point's late bindings, so routes behind them answer as they do in the server.
  await import('../services/serviceLoaders.js');
  harness = await import('../test/helpers/hostControlTestHarness.js');
  loopback = await import('../lib/testHelper.js');
  const dataDir = dataRoot();
  await writeFixtures(dataDir);
  // Host accounts and keys must not stand in for the fixtures.
  vi.stubEnv('HOME', dataDir);
  vi.stubEnv('USERPROFILE', dataDir);
  vi.stubEnv('ELEVENLABS_API_KEY', '');
  vi.stubEnv('PORTOS_API_TOKEN', '');
  vi.stubGlobal('fetch', async (input, init) => {
    const url = String(input?.url ?? input);
    work.sends.push({ url, headers: init?.headers ?? input?.headers ?? {} });
    const answer = Object.entries(ELEVENLABS_ANSWERS).find(([path]) => url.startsWith(`https://api.elevenlabs.io${path}`));
    return new Response(JSON.stringify(answer?.[1] ?? {}), { status: 200, headers: { 'content-type': 'application/json' } });
  });

  const { createAIToolkit } = await import('../lib/aiToolkit/index.js');
  const { Router } = await import('../lib/http/index.js');
  const { asyncHandler, ServerError } = await import('../lib/errorHandler.js');
  const aiToolkit = createAIToolkit({
    dataDir, providersFile: 'providers.json', runsDir: 'runs', promptsDir: 'prompts',
    screenshotsDir: join(dataDir, 'screenshots'), asyncHandler, ServerError, Router,
  });
  (await import('../services/provider/providers.js')).setAIToolkit(aiToolkit);
  (await import('../services/provider/providerStatus.js')).setAIToolkit(aiToolkit);
  (await import('../services/runner.js')).setAIToolkit(aiToolkit, { dataDir });
  (await import('../services/promptService.js')).setAIToolkit(aiToolkit);

  mounts = [];
  for (const { mountPath, filePath } of listApiRouteMounts()) {
    const module = await import(/* @vite-ignore */ filePath);
    const factory = ROUTER_FACTORIES[relative(import.meta.dirname, filePath)];
    const router = factory ? module[factory](aiToolkit) : module.default;
    if (!router) throw new Error(`Cannot mount ${mountPath}: add its factory to ROUTER_FACTORIES`);
    mounts.push([mountPath, router]);
  }
}, 180_000);

afterAll(async () => {
  await Promise.all(servers.map((server) => { server.closeAllConnections(); return loopback.closeLoopbackServer(server); }));
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  cleanupTempDataRoots();
});

beforeEach(() => { auth.enabled = false; });

const fixturePath = (path) => path
  .replace(/^\/api\/providers\/:id(?=\/|$)/, '/api/providers/fixture-api')
  .replace(/[{}]/g, '')
  .replace(/[:*][A-Za-z]+\??/g, 'fixture-id');

/** Reads a path already read once, and reports the work this repeat did. */
const repeatRead = async (read, path, wait) => {
  const route = `GET ${path}`;
  const repeated = meter();
  await read(path);
  await wait();
  const unreviewed = repeated().filter((entry) => !PER_REQUEST_BY_DESIGN[route]?.includes(entry));
  return unreviewed.length ? [`${route}: ${unreviewed.join('; ')}`] : [];
};

/** Reads each path, then reads it again and charges the repeat's work to it. */
const readOneByOne = async (read, paths) => {
  const offenders = [];
  for (const path of paths) {
    await read(path);
    await settle();
    await BACKGROUND_REFRESHES[`GET ${path}`]?.();
    offenders.push(...await repeatRead(read, path, settle));
  }
  return offenders;
};

/**
 * Runs `probe` with `Date.now` held still, so a short cache the first read fills cannot expire before
 * the repeat on a slow host (#25296). Timers keep real time: the timeout and the quiet wait use only those.
 */
const withClockHeld = async (probe) => {
  const realNow = Date.now;
  const now = realNow();
  Date.now = () => now;
  try {
    return await probe();
  } finally {
    Date.now = realNow;
  }
};

/** `get` must not settle per read. */
const probeRepeatedReads = (get, paths) => withClockHeld(async () => {
  const timedOut = new Set();
  const unexercised = [];
  // Every pass reads through here: a repeat that never answers shows nothing about its cost.
  const read = async (path) => {
    const response = await get(fixturePath(path));
    if (response.status === null) timedOut.add(`GET ${path}: timed out with no answer`);
    return response;
  };
  await pooled(paths, async (path) => {
    const first = await read(path);
    if (first.status === 404 && first.text.includes('Cannot GET')) unexercised.push(`GET ${path}`);
  });
  await quiet();
  const refreshes = paths.map((path) => BACKGROUND_REFRESHES[`GET ${path}`]).filter(Boolean);
  for (const refresh of refreshes) await refresh();
  // Without a refresh nothing has started since the check above.
  if (refreshes.length) await quiet();

  // A route with reviewed per-request work is repeated alone, so its allowance covers no other route.
  const offenders = [];
  const rest = [];
  for (const path of paths) {
    if (PER_REQUEST_BY_DESIGN[`GET ${path}`]) offenders.push(...await repeatRead(read, path, quiet));
    else rest.push(path);
  }
  const repeated = meter();
  await pooled(rest, read);
  await quiet();
  const unattributed = repeated();
  if (unattributed.length) {
    const named = await readOneByOne(read, rest);
    // Work that does not recur one route at a time still failed the repeat.
    offenders.push(...(named.length ? named : [`no single route repeats it: ${unattributed.join('; ')}`]));
  }
  return { timedOut: [...timedOut].sort(), unexercised, offenders };
});

describe('open GET routes', () => {
  it('spawn nothing and send no credential on a repeated remote read', async () => {
    const get = await serve(harness.REMOTE_ADDRESS, { settled: false });
    const open = getApiRouteCatalog().routes
      .filter(({ method, path }) => method === 'GET' && !isHostControlRoute('GET', fixturePath(path)))
      .map(({ path }) => path);
    const result = await probeRepeatedReads(get, open);
    expect(open.length).toBeGreaterThan(500);
    // A route listed as timed out or unexercised is not covered: it never answered, or its mount
    // did not serve it.
    expect(result).toEqual({ timedOut: [], unexercised: [], offenders: [] });
  }, 300_000);

  it('reports a read that never answers as timed out, apart from one no mount serves', async () => {
    const { Router } = await import('../lib/http/index.js');
    const router = Router();
    router.get('/hang', () => {});
    let reads = 0;
    router.get('/hang-on-repeat', (_req, res) => {
      reads += 1;
      if (reads === 1) res.json({});
    });
    const routers = [['/api/fixture', router]];
    const patient = await serve(harness.REMOTE_ADDRESS, { routers, settled: false });
    const impatient = await serve(harness.REMOTE_ADDRESS, { routers, settled: false, hangMs: 100 });
    const get = (path) => (path.includes('/hang') ? impatient : patient)(path);

    expect(await probeRepeatedReads(get, ['/api/fixture/hang', '/api/fixture/hang-on-repeat', '/api/fixture/absent'])).toEqual({
      timedOut: [
        'GET /api/fixture/hang-on-repeat: timed out with no answer',
        'GET /api/fixture/hang: timed out with no answer',
      ],
      unexercised: ['GET /api/fixture/absent'],
      offenders: [],
    });
  });

  it('names a route that works on every read, and fails on work no single route repeats', async () => {
    const { execFile } = await import('node:child_process');
    const { Router } = await import('../lib/http/index.js');
    const router = Router();
    let reads = 0;
    router.get('/every', (_req, res) => { execFile('fixture-every', []); res.json({}); });
    router.get('/quiet', (_req, res) => res.json({}));
    router.get('/once', (_req, res) => {
      reads += 1;
      if (reads === 2) execFile('fixture-once', []);
      res.json({});
    });
    const get = await serve(harness.REMOTE_ADDRESS, { routers: [['/api/fixture', router]], settled: false });

    expect((await probeRepeatedReads(get, ['/api/fixture/every', '/api/fixture/quiet'])).offenders)
      .toEqual(['GET /api/fixture/every: spawned fixture-every']);
    expect((await probeRepeatedReads(get, ['/api/fixture/once'])).offenders)
      .toEqual(['no single route repeats it: spawned fixture-once']);
  });

  it('lets no cache expire between the passes on a slow host, and still names work done on every read', async () => {
    const { execFile } = await import('node:child_process');
    const { Router } = await import('../lib/http/index.js');
    const router = Router();
    let filledAt = -Infinity;
    router.get('/cached', (_req, res) => {
      if (Date.now() - filledAt >= 10_000) {
        execFile('fixture-cached', []);
        filledAt = Date.now();
      }
      res.json({});
    });
    router.get('/every', (_req, res) => { execFile('fixture-every', []); res.json({}); });
    const get = await serve(harness.REMOTE_ADDRESS, { routers: [['/api/fixture', router]], settled: false });
    // Every look at this host's clock finds 11 s gone.
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => { now += 11_000; return now; });

    const { offenders } = await probeRepeatedReads(get, ['/api/fixture/cached', '/api/fixture/every']);
    clock.mockRestore();
    expect(offenders).toEqual(['GET /api/fixture/every: spawned fixture-every']);
  });

  const peerCredential = async () => {
    const { derivePeerAuthToken, PEER_AUTH_HEADER, PEER_INSTANCE_HEADER } = await import('../lib/peer/peerHttpClient.js');
    return { [PEER_INSTANCE_HEADER]: PEER_ID, [PEER_AUTH_HEADER]: derivePeerAuthToken(SECRET, PEER_ID) };
  };

  it('refuses the operator-only reads to a remote caller and a paired peer before any work', async () => {
    const get = await serve(harness.REMOTE_ADDRESS);
    const callers = [[false, {}], [false, await peerCredential()], [true, await peerCredential()]];
    for (const [enabled, headers] of callers) {
      auth.enabled = enabled;
      for (const path of GATED) {
        const before = workDone();
        expect((await get(path, headers)).status, path).toBe(403);
        expect(workDone(), path).toBe(before);
      }
    }
  });

  it('answers all seven reads for a local caller, an operator session and an agent session', async () => {
    const { createSession } = await import('../services/auth.js');
    const sessions = [await createSession(), await createSession({ label: 'agent' })];
    const local = await serve('127.0.0.1');
    const remote = await serve(harness.REMOTE_ADDRESS);
    for (const path of [...GATED, ...Object.keys(REUSED)]) expect((await local(path)).status, path).toBe(200);
    auth.enabled = true;
    for (const { token } of sessions) {
      for (const path of [...GATED, ...Object.keys(REUSED)]) {
        expect((await remote(path, { Authorization: `Bearer ${token}` })).status, path).toBe(200);
      }
    }
  });

  it('runs one probe set a minute for remote readers, a paired peer included, and probes fresh for the operator', async () => {
    const local = await serve('127.0.0.1');
    const remote = await serve(harness.REMOTE_ADDRESS);
    const peer = await peerCredential();
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    for (const [path, command] of Object.entries(REUSED)) {
      const cost = async (read) => {
        const before = work.spawns.length;
        await read();
        return work.spawns.slice(before).filter((entry) => entry === command).length;
      };
      await local(path);
      now += 61_000;
      const fresh = await cost(() => local(path));
      expect(fresh, path).toBeGreaterThan(0);
      now += 61_000;
      const burst = await cost(() => Promise.all(Array.from({ length: 5 }, () => remote(path))));
      expect(burst, path).toBe(fresh);
      expect(await cost(async () => {
        for (let i = 0; i < 3; i += 1) await remote(path);
      }), path).toBe(0);
      expect(await cost(() => local(path)), path).toBe(fresh);
    }
    auth.enabled = true;
    for (const path of ['/api/providers/fleet-host', '/api/eidoverse/travel/federation/capabilities']) {
      expect((await remote(path, peer)).status, path).toBe(200);
    }
    clock.mockRestore();
  });
});
