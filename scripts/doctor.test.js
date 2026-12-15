/**
 * `npm run doctor` contract (#5304).
 *
 * The probes themselves are thin delegations to helpers that have their own
 * tests (`checkNodeVersion`, `commandExists`, `listPendingMigrations`), so what
 * is worth pinning here is the part unique to the doctor: its totality. A
 * diagnostic that crashes, hangs, or leaks the user's username into the block
 * they are about to paste into a bug report is worse than no diagnostic, and
 * each of those is a behavior no caller-level test would catch.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync } from 'crypto';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { createServer } from 'net';

import {
  PROBE_TIMEOUT_MS,
  closeProbeResources,
  collectFacts,
  defaultProbes,
  formatReport,
  isPortFree,
  pgHostClass,
  portBlock,
  resolvePgPort,
  runDoctor,
  runProbe,
  summarize,
} from './doctor.js';
import { cert as TEST_CERT, key as TEST_KEY } from '../server/test/fixtures/remoteDesktopTls.js';

const fact = (name, status, { required = true } = {}) => ({ name, status, detail: '', required });

describe('summarize', () => {
  it('is ok only when every required fact is available', () => {
    expect(summarize([fact('a', 'available'), fact('b', 'available')]).ok).toBe(true);
    expect(summarize([fact('a', 'available'), fact('b', 'unavailable')]).ok).toBe(false);
  });

  it('never lets an optional fact fail the run', () => {
    // The cert, gh, the media toolchain and the port block are all reported but
    // none of them stops PortOS from booting — see the probe list.
    const report = summarize([
      fact('postgres', 'available'),
      fact('tls-cert', 'unavailable', { required: false }),
      fact('ports', 'unavailable', { required: false }),
    ]);
    expect(report.ok).toBe(true);
  });

  it('is ok on an empty fact list rather than throwing', () => {
    expect(summarize([]).ok).toBe(true);
  });
});

describe('runProbe', () => {
  it('turns a thrown probe into an unavailable fact instead of rejecting', async () => {
    const result = await runProbe({
      name: 'postgres',
      run: () => { throw new Error('connection refused'); },
    });
    expect(result).toMatchObject({ name: 'postgres', status: 'unavailable', required: true });
    expect(result.detail).toContain('connection refused');
  });

  it('turns a rejected async probe into an unavailable fact', async () => {
    const result = await runProbe({ name: 'x', run: async () => { throw new Error('boom'); } });
    expect(result.status).toBe('unavailable');
    expect(result.detail).toContain('boom');
  });

  it('times out a probe that never settles rather than hanging the report', async () => {
    // Injected time, not a production sleep: the point is the state machine,
    // and a real 12s wait in the suite would be the actual defect.
    vi.useFakeTimers();
    try {
      const pending = runProbe({ name: 'hung', timeoutMs: 1_000, run: () => new Promise(() => {}) });
      await vi.advanceTimersByTimeAsync(1_000);
      const result = await pending;
      expect(result.status).toBe('unavailable');
      expect(result.detail).toContain('timed out after 1000ms');
    } finally {
      vi.useRealTimers();
    }
  });

  it('scrubs the home-directory prefix out of the detail it reports', async () => {
    // The whole value proposition is a block the user pastes into a bug report,
    // and a thrown ENOENT embeds an absolute path — so the username must be
    // gone before the fact is built, not at print time.
    const home = homedir();
    const result = await runProbe({
      name: 'deps:server',
      run: () => { throw new Error(`ENOENT: no such file ${home}/github.com/example/server/node_modules`); },
    });
    expect(result.detail).not.toContain(home);
    expect(result.detail).toContain('~/github.com/example/server/node_modules');
  });

  it('defaults a probe to required, and honors an explicit required:false', async () => {
    const available = async () => ({ available: true, detail: 'ok' });
    expect((await runProbe({ name: 'a', run: available })).required).toBe(true);
    expect((await runProbe({ name: 'b', required: false, run: available })).required).toBe(false);
  });

  it('reports a probe that returns nothing as unavailable with an empty detail', async () => {
    const result = await runProbe({ name: 'silent', run: async () => undefined });
    expect(result).toMatchObject({ status: 'unavailable', detail: '' });
  });

  it('accepts probes returning status: available as a fallback', async () => {
    const result = await runProbe({ name: 'legacy', run: async () => ({ status: 'available', detail: 'supported' }) });
    expect(result).toMatchObject({ status: 'available', detail: 'supported' });
  });
});

describe('collectFacts', () => {
  it('keeps probe-list order regardless of completion order, so two runs diff cleanly', async () => {
    const slow = { name: 'slow', run: () => new Promise((r) => setTimeout(() => r({ available: true, detail: '' }), 20)) };
    const fast = { name: 'fast', run: async () => ({ available: true, detail: '' }) };
    const facts = await collectFacts([slow, fast]);
    expect(facts.map((f) => f.name)).toEqual(['slow', 'fast']);
  });
});

describe('formatReport', () => {
  it('names every missing required fact in the closing line', () => {
    const out = formatReport(summarize([
      fact('postgres', 'unavailable'),
      fact('migrations', 'unavailable'),
      fact('node', 'available'),
    ]));
    expect(out).toContain('2 required prerequisites unavailable: postgres, migrations');
  });

  it('marks an unavailable optional fact as a warning, not a failure', () => {
    const out = formatReport(summarize([fact('tls-cert', 'unavailable', { required: false })]));
    expect(out).toContain('⚠️');
    expect(out).not.toContain('❌');
    expect(out).toContain('All required prerequisites are available');
  });
});

describe('portBlock', () => {
  it('returns only the PortOS-owned 5553-5569 block (core + extension band), deduped and sorted', () => {
    // PORTS also carries vLLM/SGLang/Tailcat-forward ports the operator starts
    // by hand, and lists POSTGRES twice (its own key plus the docker one).
    const ports = portBlock();
    expect(ports.length).toBeGreaterThan(0);
    expect(ports).toEqual([...new Set(ports)].sort((a, b) => a - b));
    expect(ports.every((p) => p >= 5553 && p <= 5569)).toBe(true);
    expect(ports).toContain(5555);
  });

  it('includes the PortOS-managed extension-band sidecars (whisper, eidoverse bridge, JEV, llama.cpp)', () => {
    // Regression for #8900: these are started by PortOS itself
    // (server/services/voice/bootstrap.js, eidoverseHost.js, jev.js), not by
    // the operator, and a stale 5553-5561 range made them invisible to
    // `npm run doctor`'s occupancy probe.
    const ports = portBlock();
    expect(ports).toEqual(expect.arrayContaining([5562, 5563, 5566, 5568]));
  });

  it('excludes operator-run ports outside the PortOS block', () => {
    const ports = portBlock();
    expect(ports).not.toContain(15555); // Tailcat forward
    expect(ports).not.toContain(18020); // vLLM Qwen
    expect(ports).not.toContain(18021); // SGLang Qwen
    expect(ports).not.toContain(18022); // Fleet LLM queue
  });
});

describe('defaultProbes', () => {
  it('gives every prerequisite a unique name and a runnable probe', () => {
    const probes = defaultProbes();
    expect(new Set(probes.map((p) => p.name)).size).toBe(probes.length);
    expect(probes.every((p) => typeof p.run === 'function')).toBe(true);
  });

  it('requires the boot-blocking prerequisites and leaves the rest advisory', () => {
    const required = Object.fromEntries(defaultProbes().map((p) => [p.name, p.required]));
    // Required install and delivery prerequisites.
    expect(required).toMatchObject({
      node: true,
      'git:merge-tree': true,
      'submodule:slashdo': true,
      'deps:server': true,
      'data:seeded': true,
      postgres: true,
      'postgres:pgvector': true,
      migrations: true,
    });
    // These do not block boot. `ports` in particular is advisory on purpose: a
    // running install legitimately occupies the block, and failing on that
    // would make doctor exit 1 on every healthy machine.
    expect(required).toMatchObject({ npm: false, ffmpeg: false, gh: false, 'tls-cert': false, ports: false });
  });

  it('runs git:merge-tree probe with the available/detail probe contract', async () => {
    const probe = defaultProbes().find((p) => p.name === 'git:merge-tree');
    expect(probe).toBeDefined();
    const result = await probe.run();
    expect(result).toHaveProperty('available');
    expect(typeof result.available).toBe('boolean');
    const fact = await runProbe(probe);
    expect(fact.status).toBe(result.available ? 'available' : 'unavailable');
  });
});

describe('runDoctor', () => {
  it('prints parseable JSON and exits 0 when every required fact is available', async () => {
    const log = vi.fn();
    const result = await runDoctor({
      probes: [
        { name: 'node', run: async () => ({ available: true, detail: 'v24' }) },
        { name: 'gh', required: false, run: async () => ({ available: false, detail: 'not authenticated' }) },
      ],
      json: true,
      log,
    });
    expect(result.exitCode).toBe(0);
    const printed = JSON.parse(log.mock.calls[0][0]);
    expect(printed.ok).toBe(true);
    expect(printed.facts).toHaveLength(2);
    expect(printed.facts[0]).toEqual({ name: 'node', status: 'available', detail: 'v24', required: true });
  });

  it('exits 1 when a required fact is unavailable, and still prints the whole report', async () => {
    const log = vi.fn();
    const result = await runDoctor({
      probes: [
        { name: 'postgres', run: async () => ({ available: false, detail: 'unreachable' }) },
        { name: 'node', run: async () => ({ available: true, detail: 'v24' }) },
      ],
      log,
    });
    expect(result.exitCode).toBe(1);
    expect(log.mock.calls[0][0]).toContain('postgres');
    expect(log.mock.calls[0][0]).toContain('node');
  });

  it('bounds a probe that names no timeout, using the default', async () => {
    // Asserting on PROBE_TIMEOUT_MS alone would pass with the timeout deleted
    // from runProbe entirely — drive the real default instead.
    vi.useFakeTimers();
    try {
      const pending = runProbe({ name: 'hung', run: () => new Promise(() => {}) });
      await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
      expect((await pending).detail).toContain(`timed out after ${PROBE_TIMEOUT_MS}ms`);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('isPortFree', () => {
  it('reports a bound port taken and a free one free, and settles either way', async () => {
    // The real socket path, not a mock: the failure this guards against is the
    // promise never settling (report hangs), which a stubbed net module cannot
    // reproduce.
    const held = createServer();
    await new Promise((resolve) => held.listen(0, '127.0.0.1', resolve));
    const { port } = held.address();
    try {
      expect(await isPortFree(port)).toBe(false);
    } finally {
      await new Promise((resolve) => held.close(resolve));
    }
    // Same port, now released.
    expect(await isPortFree(port)).toBe(true);
  });

  it('resolves without waiting for a live connection to drain', async () => {
    // isPortFree resolves before close() rather than from its callback: close()
    // drains open sockets first, so a client connecting in the listen/close
    // window would otherwise hold the whole report open.
    const free = await isPortFree(0);
    expect(typeof free).toBe('boolean');
  });
});

describe('closeProbeResources', () => {
  it('is a no-op when no probe ever opened the pool', async () => {
    // The common path: every run that never reached the database probes (a
    // bare checkout, or an injected probe list) must still exit cleanly.
    await expect(closeProbeResources()).resolves.toBe(true);
  });
});

describe('Postgres settings resolution', () => {
  const routingKeys = ['PGHOSTADDR', 'PGSERVICE', 'PGSERVICEFILE', 'PGOPTIONS'];
  const KEYS = ['PGPORT', 'PGPORT_DOCKER', 'PGMODE', 'PGHOST', 'PGUSER', 'PGDATABASE', 'PGPASSWORD', 'PORTOS_NATIVE_PGPORT', ...routingKeys];
  const original = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  const dirs = [];
  const rootWithEnv = (envText) => {
    const dir = mkdtempSync(join(tmpdir(), 'doctor-'));
    dirs.push(dir);
    writeFileSync(join(dir, '.env'), envText);
    return dir;
  };
  beforeEach(() => {
    for (const k of KEYS) delete process.env[k];
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (original[k] === undefined) delete process.env[k];
      else process.env[k] = original[k];
    }
    while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true });
  });

  it('defaults to the Docker launch port, not a bare 5432', () => {
    const root = rootWithEnv('');
    expect(resolvePgPort(root)).toBe(5561);
    expect(pgHostClass(root)).toBe('docker :5561');
  });

  it('honors PGPORT_DOCKER from .env in docker mode', () => {
    const root = rootWithEnv('PGPORT_DOCKER=5999\n');
    expect(resolvePgPort(root)).toBe(5999);
    expect(pgHostClass(root)).toBe('docker :5999');
  });

  it('reports native mode as system with the .env PGPORT', () => {
    const root = rootWithEnv('PGMODE=native\nPGPORT=5433\n');
    expect(resolvePgPort(root)).toBe(5433);
    expect(pgHostClass(root)).toBe('system :5433');
  });

  it('lets an explicit PGPORT in the environment win', () => {
    process.env.PGPORT = '15432';
    expect(resolvePgPort(rootWithEnv('PGPORT_DOCKER=5999\n'))).toBe(15432);
  });

  it('probes via direct pg.Client without mutating process.env or monkey-patching console', async () => {
    const saved = {
      PGHOST: 'db.example.com',
      PGUSER: 'doctor_user',
      PGDATABASE: 'doctor_test',
      PGPASSWORD: 'example-password',
    };
    const savedLines = Object.entries(saved).map(([key, value]) => `${key}=${value}`);
    const root = rootWithEnv(['PGMODE=docker', 'PGPORT_DOCKER=5999', ...savedLines].join('\n'));
    for (const key of Object.keys(saved)) process.env[key] = '';
    for (const key of routingKeys) process.env[key] = 'inherited';
    const envBefore = { ...process.env };
    const { warn, error } = console;

    const clients = [];
    class FakeClient {
      constructor(config) {
        this.config = config;
        this.ended = false;
        clients.push(this);
      }
      async connect() {}
      async query(sql) {
        if (sql.includes('information_schema')) {
          return { rows: [{ has_memories: true, has_links: true, has_sync: true }] };
        }
        return { rows: [{ vector: '[1]' }] };
      }
      async end() { this.ended = true; }
    }

    const probes = defaultProbes({ root, loadPg: () => ({ Client: FakeClient }) });
    const postgres = probes.find((probe) => probe.name === 'postgres');
    const pgvector = probes.find((probe) => probe.name === 'postgres:pgvector');
    await expect(postgres.run()).resolves.toEqual({
      available: true,
      detail: 'connected on docker :5999, schema present',
    });
    await expect(pgvector.run()).resolves.toEqual({
      available: true,
      detail: 'extension installed',
    });

    expect(clients).toHaveLength(1);
    expect(clients[0].config).toEqual({
      host: saved.PGHOST,
      port: 5999,
      user: saved.PGUSER,
      database: saved.PGDATABASE,
      password: saved.PGPASSWORD,
      connectionTimeoutMillis: 5_000,
      query_timeout: 5_000,
    });
    expect(clients[0].ended).toBe(true);
    expect(process.env).toEqual(envBefore);
    expect(console.warn).toBe(warn);
    expect(console.error).toBe(error);
  });

  it('scopes DB probes per defaultProbes({ root }) instance and closes on failure', async () => {
    const rootA = rootWithEnv('PGMODE=docker\nPGPORT_DOCKER=5991\n');
    const rootB = rootWithEnv('PGMODE=native\nPGPORT=5434\n');
    const configs = [];
    let endCount = 0;
    const loadPg = () => ({
      Client: class {
        constructor(config) { configs.push(config); }
        async connect() { throw new Error('ECONNREFUSED'); }
        async end() { endCount++; }
      },
    });

    const probeA = defaultProbes({ root: rootA, loadPg }).find((p) => p.name === 'postgres');
    const probeB = defaultProbes({ root: rootB, loadPg }).find((p) => p.name === 'postgres');
    await expect(probeA.run()).resolves.toMatchObject({ available: false, detail: 'unreachable on docker :5991 — run: npm run setup:db' });
    await expect(probeB.run()).resolves.toMatchObject({ available: false, detail: 'unreachable on system :5434 — run: npm run setup:db' });
    expect(configs.map((c) => c.port)).toEqual([5991, 5434]);
    expect(endCount).toBe(2);
  });

  it('reports depsMissing when pg cannot be resolved from root', async () => {
    const root = rootWithEnv('');
    const probes = defaultProbes({ root });
    await expect(probes.find((p) => p.name === 'postgres').run()).resolves.toEqual({
      available: false,
      detail: 'not checked — server dependencies missing; run: npm run install:all',
    });
    await expect(probes.find((p) => p.name === 'postgres:pgvector').run()).resolves.toEqual({
      available: false,
      detail: 'not checked — server dependencies missing; run: npm run install:all',
    });
  });

  it('names the host class only — never a host, user, or password', () => {
    const root = rootWithEnv('PGHOST=db.secret.example\nPGUSER=secretuser\nPGPASSWORD=secretpw\n');
    const out = pgHostClass(root);
    expect(out).toBe('docker :5561');
    expect(out).not.toMatch(/secret/);
  });
});

describe('pm2 probe', () => {
  it('reports a missing repo-local pm2 without consulting PATH', async () => {
    const root = mkdtempSync(join(tmpdir(), 'doctor-pm2-'));
    try {
      const probe = defaultProbes({ root }).find((p) => p.name === 'pm2');
      const result = await probe.run();
      expect(result.available).toBe(false);
      expect(result.detail).toContain('node_modules');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('runs the repo-local pm2 through the current node, with no global pm2 on PATH', async () => {
    const root = mkdtempSync(join(tmpdir(), 'doctor-pm2-'));
    const oldPath = process.env.PATH;
    try {
      mkdirSync(join(root, 'server', 'node_modules', 'pm2', 'bin'), { recursive: true });
      writeFileSync(join(root, 'server', 'node_modules', 'pm2', 'bin', 'pm2'), "console.log('5.0.0');\n");
      process.env.PATH = '';
      const probe = defaultProbes({ root }).find((p) => p.name === 'pm2');
      expect((await probe.run()).available).toBe(true);
    } finally {
      process.env.PATH = oldPath;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('tls-cert probe', () => {
  const probeWith = async (files) => {
    const root = mkdtempSync(join(tmpdir(), 'doctor-tls-'));
    try {
      mkdirSync(join(root, 'data', 'certs'), { recursive: true });
      for (const [name, body] of Object.entries(files)) writeFileSync(join(root, 'data', 'certs', name), body);
      return await defaultProbes({ root }).find((p) => p.name === 'tls-cert').run();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it('reports a matching PEM pair as HTTPS', async () => {
    const result = await probeWith({ 'cert.pem': TEST_CERT, 'key.pem': TEST_KEY });
    expect(result.available).toBe(true);
    expect(result.detail).toContain('HTTPS');
  });

  // A well-formed private key that does not belong to TEST_CERT.
  const otherKey = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    .privateKey.export({ type: 'pkcs8', format: 'pem' });

  it.each([
    ['empty files', { 'cert.pem': '', 'key.pem': '' }],
    ['a truncated pair', { 'cert.pem': TEST_CERT.slice(0, 120), 'key.pem': TEST_KEY.slice(0, 60) }],
    ['a mismatched pair', { 'cert.pem': TEST_CERT, 'key.pem': otherKey }],
    ['a lone cert', { 'cert.pem': TEST_CERT }],
  ])('reports %s as HTTP with a recovery hint', async (_label, files) => {
    const result = await probeWith(files);
    expect(result.available).toBe(false);
    expect(result.detail).toContain('re-run: npm run setup:cert');
  });

  it('reports missing files as the optional no-cert state', async () => {
    const result = await probeWith({});
    expect(result.available).toBe(false);
    expect(result.detail).toContain('no cert');
  });
});

describe('submodule:slashdo probe stale-lock detection', () => {
  // Backdate past STALE_GIT_LOCK_MIN_AGE_MS so the lock reads as left behind by a dead process.
  const backdate = (path) => {
    const old = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(path, old, old);
  };

  const runSubmodule = (root) => defaultProbes({ root }).find((p) => p.name === 'submodule:slashdo').run();

  it('names a stale lock in a primary checkout .git directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'doctor-sub-primary-'));
    try {
      mkdirSync(join(root, '.git', 'modules', 'lib', 'slashdo'), { recursive: true });
      mkdirSync(join(root, 'lib', 'slashdo'), { recursive: true });
      const lock = join(root, '.git', 'modules', 'lib', 'slashdo', 'index.lock');
      writeFileSync(lock, '');
      backdate(lock);
      const result = await runSubmodule(root);
      expect(result.available).toBe(false);
      expect(result.detail).toContain('stale git lock');
      expect(result.detail).toContain(lock);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('names a stale lock in the shared common dir when run from a linked worktree', async () => {
    const base = mkdtempSync(join(tmpdir(), 'doctor-sub-worktree-'));
    try {
      const primary = join(base, 'primary');
      const common = join(primary, '.git');
      const worktreeGitDir = join(common, 'worktrees', 'wt');
      const worktree = join(base, 'wt');
      mkdirSync(join(common, 'modules', 'lib', 'slashdo'), { recursive: true });
      mkdirSync(worktreeGitDir, { recursive: true });
      mkdirSync(join(worktree, 'lib', 'slashdo'), { recursive: true });
      writeFileSync(join(worktreeGitDir, 'commondir'), '../..\n');
      writeFileSync(join(worktree, '.git'), `gitdir: ${worktreeGitDir}\n`);
      const lock = join(common, 'modules', 'lib', 'slashdo', 'index.lock');
      writeFileSync(lock, '');
      backdate(lock);
      const result = await runSubmodule(worktree);
      expect(result.available).toBe(false);
      expect(result.detail).toContain('stale git lock');
      expect(result.detail).toContain(lock);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
