import { recordingOperatorIo } from '../test/recordingOperatorIo.js';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listActiveRenders } from './renderActivity.js';
import { __testing, getHomebrewStatus, setHomebrewHold, setHomebrewIgnored, startHomebrewJob } from './homebrewUpgrades.js';
import { runtimeUpdateEvents } from './runtimeUpdateEvents.js';

const BREW = '/opt/homebrew/bin/brew';
const nativePostgres = async () => ({ mode: 'native', major: 17, build: 'Homebrew' });
const okStream = vi.fn(async () => ({ success: true }));

function makeIo() {
  const frames = [];
  return { frames, io: recordingOperatorIo((event, payload) => frames.push([event, payload])) };
}

/** Resolves once the job's `software:changed` lands; fails loudly instead of leaving the job registered for the next test. */
const settled = (frames) => vi.waitFor(() => {
  if (!frames.some(([event]) => event === 'software:changed')) throw new Error('Homebrew job did not settle');
}, { timeout: 10_000, interval: 5 });

const outdated = {
  formulae: [
    { name: 'pgvector', installed_versions: ['0.8.1'], current_version: '0.8.7_1', pinned: false },
    { name: 'wget', installed_versions: ['1.24'], current_version: '1.25', pinned: false },
  ],
  casks: [],
};
const infos = { formulae: [
  { name: 'pgvector', dependencies: ['postgresql@18'], installed: [{ runtime_dependencies: [{ full_name: 'postgresql@17', declared_directly: true }] }] },
  { name: 'wget', dependencies: [], installed: [{ runtime_dependencies: [] }] },
] };
const read = async (_brew, args) => (args[0] === 'outdated' ? outdated : infos);

let dataDir;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'brew-checkpoint-test-')); });
afterEach(() => {
  __testing.reset();
  vi.clearAllMocks();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('getHomebrewStatus', () => {
  it('degrades to unsupported off macOS and without Homebrew', async () => {
    expect(await getHomebrewStatus({ deps: { platform: 'win32' } })).toMatchObject({ supported: false });
    expect(await getHomebrewStatus({ deps: { platform: 'darwin', brew: null } })).toMatchObject({ supported: false, reason: 'Homebrew is not installed.' });
  });

  it('lists outdated packages with their risk and reports an extension that no longer loads', async () => {
    const query = vi.fn(async () => { throw Object.assign(new Error('could not access file "$libdir/vector": No such file or directory'), { code: '58P01' }); });
    const status = await getHomebrewStatus({ fresh: true, deps: {
      platform: 'darwin', brew: BREW, read, stream: okStream, query, readPostgres: nativePostgres, listPythons: async () => [],
    } });
    expect(okStream).toHaveBeenCalledWith(BREW, ['update', '--quiet'], null, expect.any(Object));
    expect(status.packages.map((pkg) => [pkg.name, pkg.risk])).toEqual([['pgvector', 'breaking'], ['wget', 'safe']]);
    expect(status.problems).toEqual([expect.objectContaining({ id: 'postgres-extensions', detail: expect.stringContaining('$libdir/vector') })]);
  });
});

describe('PortOS-only Homebrew ignores', () => {
  it('applies an ignore and its reversal to cached inventory without calling brew', async () => {
    const { frames, io } = makeIo();
    const saved = {};
    const saveIgnored = vi.fn(async patch => Object.assign(saved, patch));
    const inventory = { ...outdated, casks: [{ name: 'little-snitch', installed_versions: ['6.0'], current_version: '7.0' }] };
    const readInventory = vi.fn(async (_brew, args) => (args[0] === 'outdated' ? inventory : infos));
    const deps = { platform: 'darwin', brew: BREW, read: readInventory, query: async () => ({}),
      readPostgres: nativePostgres, listPythons: async () => [], readIgnored: async () => saved };
    await getHomebrewStatus({ deps });
    const baseReads = readInventory.mock.calls.length;
    const choice = { name: 'little-snitch', kind: 'cask' };
    expect(await setHomebrewIgnored({ ...choice, ignored: true, io, deps: { saveIgnored } })).toEqual({ ...choice, ignored: true });
    expect((await getHomebrewStatus({ deps })).packages.find(pkg => pkg.name === choice.name)).toMatchObject({ ignored: true });
    expect(saveIgnored).toHaveBeenCalledWith({ 'cask:little-snitch': true });
    expect(frames).toContainEqual(['software:changed', { reason: 'homebrew' }]);
    await setHomebrewIgnored({ ...choice, ignored: false, io, deps: { saveIgnored } });
    expect((await getHomebrewStatus({ deps })).packages.find(pkg => pkg.name === choice.name)).not.toHaveProperty('ignored');
    expect(readInventory).toHaveBeenCalledTimes(baseReads);
  });
});

describe('startHomebrewJob', () => {
  const baseDeps = (overrides = {}) => ({
    platform: 'darwin', brew: BREW, read, stream: okStream, readPostgres: nativePostgres, listPythons: async () => [],
    dataDir, findCommand: () => null,
    dumpPostgres: vi.fn(async (path) => { writeFileSync(path, 'test dump', { mode: 0o600 }); return { status: 'ok' }; }),
    assertIdle: vi.fn(async () => {}), query: vi.fn(async () => ({ rows: [] })),
    checkHealth: async () => ({ connected: true, hasSchema: true }), probe: vi.fn(async () => ({})),
    ...overrides,
  });
  const readStatus = (deps) => () => getHomebrewStatus({ deps });

  it('refuses a stale direct request for an ignored package before launching brew', async () => {
    const deps = baseDeps({ readIgnored: async () => ({ 'formula:wget': true }) });
    deps.readStatus = readStatus(deps);
    await expect(startHomebrewJob({ kind: 'upgrade', names: ['wget'], acknowledgeRisk: true, deps }))
      .rejects.toMatchObject({ code: 'HOMEBREW_IGNORED', status: 409 });
    expect(okStream).not.toHaveBeenCalled();
  });

  it('warns before a breaking upgrade and goes ahead when the owner acknowledges it', async () => {
    const deps = baseDeps();
    deps.readStatus = readStatus(deps);
    await expect(startHomebrewJob({ kind: 'upgrade', names: ['pgvector'], deps })).rejects.toMatchObject({ code: 'HOMEBREW_UPGRADE_RISK', status: 409 });
    const { io, frames } = makeIo();
    const started = await startHomebrewJob({ kind: 'upgrade', names: ['pgvector', 'wget'], acknowledgeRisk: true, io, deps });
    expect(started).toMatchObject({ started: true, names: ['pgvector', 'wget'], jobId: expect.any(String) });
    await settled(frames);
    const upgrades = okStream.mock.calls.filter(([, args]) => args[0] === 'upgrade').map(([, args]) => args);
    expect(upgrades).toEqual([['upgrade', '--formula', 'pgvector'], ['upgrade', '--formula', 'wget']]);
    expect(okStream.mock.calls.find(([, args]) => args[0] === 'upgrade')?.[3].env.HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK).toBe('1');
    expect(frames.find(([, frame]) => frame?.step === 'complete')?.[1].message).toMatch(/Upgraded 2; all checks pass/);
    const terminals = frames.filter(([name, frame]) => name === 'software:homebrew' && ['complete', 'error'].includes(frame.event));
    expect(terminals).toEqual([['software:homebrew', expect.objectContaining({ event: 'complete', jobId: started.jobId })]]);
    expect(__testing.getJob()).toBeNull();
  });

  const databasePackages = {
    postgresFormula: 'postgresql@17',
    packages: [
      { name: 'pgvector', kind: 'formula', risk: 'caution', checks: ['postgres-extensions'] },
      { name: 'postgresql@17', kind: 'formula', risk: 'caution', checks: ['postgres-extensions'] },
      { name: 'wget', kind: 'formula', risk: 'safe', checks: [] },
    ],
  };
  const databaseNames = databasePackages.packages.map(({ name }) => name);

  it('publishes the dump, upgrades PostgreSQL, and waits for its restart before upgrading extensions', async () => {
    const checkpoint = join(dataDir, 'homebrew-checkpoints', 'portos-db.sql');
    const operations = [];
    const stream = vi.fn(async (cmd, args) => {
      if (cmd === BREW) operations.push(args.join(' '));
      if (args[0] === 'upgrade') expect(readFileSync(checkpoint, 'utf8')).toBe('test dump');
      return { success: true };
    });
    const query = async (sql) => { if (sql === 'SELECT 1') operations.push('database ready'); return { rows: [] }; };
    const deps = baseDeps({ readStatus: async () => databasePackages, query, stream });
    const { io, frames } = makeIo();
    const names = [...databaseNames, 'postgresql@17', 'pgvector'];
    await expect(startHomebrewJob({ kind: 'upgrade', names, io, deps })).resolves.toMatchObject({
      names: ['postgresql@17', 'pgvector', 'wget'],
    });
    await settled(frames);
    expect(operations).toEqual([
      'upgrade --formula postgresql@17', 'services restart postgresql@17', 'database ready',
      'upgrade --formula pgvector', 'upgrade --formula wget',
    ]);
    expect(stream.mock.calls[0][3].env.HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK).toBe('1');
    expect(readdirSync(join(dataDir, 'homebrew-checkpoints'))).toEqual(['portos-db.sql']);
    expect(frames).toContainEqual(['software:homebrew', expect.objectContaining({ step: 'checkpoint', status: 'done' })]);
  });

  it('stops before all upgrades on dump failure and allows an acknowledged retry', async () => {
    const checkpointDir = join(dataDir, 'homebrew-checkpoints');
    const checkpoint = join(checkpointDir, 'portos-db.sql');
    mkdirSync(checkpointDir);
    writeFileSync(checkpoint, 'previous verified dump');
    const dumpPostgres = async (path) => { writeFileSync(path, 'partial'); return { status: 'failed', reason: 'dump_error' }; };
    const readStatus = async () => databasePackages;
    const deps = baseDeps({ dumpPostgres, readStatus });
    const names = ['wget', 'pgvector'];
    const first = makeIo();
    await startHomebrewJob({ kind: 'upgrade', names, io: first.io, deps });
    await settled(first.frames);
    expect(okStream).not.toHaveBeenCalled();
    expect(readFileSync(checkpoint, 'utf8')).toBe('previous verified dump');
    expect(readdirSync(checkpointDir)).toEqual(['portos-db.sql']);
    const { lastRun } = await getHomebrewStatus({ deps });
    expect(lastRun).toMatchObject({ checkpointRetry: names, results: [{ id: 'postgres-checkpoint', ok: false }] });
    expect(first.frames).toContainEqual(['software:homebrew', expect.objectContaining({ step: 'error', message: expect.stringContaining('stopped before changing any packages') })]);

    const second = makeIo();
    await startHomebrewJob({ kind: 'upgrade', names, acknowledgeRisk: true, io: second.io, deps });
    await settled(second.frames);
    expect(okStream).toHaveBeenCalledWith(BREW, ['upgrade', '--formula', 'pgvector'], expect.any(Function), expect.any(Object));
    expect(second.frames).toContainEqual(['software:homebrew', expect.objectContaining({ step: 'checkpoint', status: 'error', message: expect.stringContaining('acknowledged risk') })]);
  });

  it('skips the extension if PostgreSQL fails to restart', async () => {
    const stream = vi.fn(async (_cmd, args) => args[0] === 'services' ? { success: false, error: 'restart failed' } : { success: true });
    const deps = baseDeps({ readStatus: async () => databasePackages, stream });
    const { io, frames } = makeIo();
    await startHomebrewJob({ kind: 'upgrade', names: databaseNames, io, deps });
    await settled(frames);
    const { lastRun } = await getHomebrewStatus({ deps });
    expect(lastRun).toMatchObject({ upgraded: ['postgresql@17', 'wget'], failed: ['pgvector'] });
    expect(lastRun.results).toContainEqual(expect.objectContaining({ id: 'postgres', ok: false }));
    expect(stream.mock.calls.map(([, args]) => args)).not.toContainEqual(['upgrade', '--formula', 'pgvector']);
  });

  it.each([true, false])('probes git and gh without reinstalling them and repairs only Brew-owned yt-dlp (%s)', async (brewOwned) => {
    const ytdlp = brewOwned ? '/opt/homebrew/Cellar/yt-dlp/1.0/bin/yt-dlp' : '/example/bin/yt-dlp';
    const commands = { 'yt-dlp': ytdlp, git: '/opt/homebrew/Cellar/git/1.0/bin/git', gh: '/opt/homebrew/bin/gh' };
    let reinstalled = false;
    const stream = vi.fn(async (cmd, args) => {
      if (cmd === BREW && args[0] === 'reinstall') reinstalled = true;
      return { success: cmd !== commands.git && (cmd !== ytdlp || reinstalled), error: 'loader error' };
    });
    const { io, frames } = makeIo();
    const deps = baseDeps({ stream, findCommand: (name) => commands[name] });
    await startHomebrewJob({ kind: 'repair', io, deps });
    await settled(frames);
    for (const path of Object.values(commands)) {
      expect(stream).toHaveBeenCalledWith(path, ['--version'], expect.any(Function), expect.any(Object));
    }
    expect(stream.mock.calls.filter(([, args]) => args[0] === 'reinstall').map(([, args]) => args)).toEqual(brewOwned ? [['reinstall', 'yt-dlp']] : []);
    const { lastRun } = await getHomebrewStatus({ deps });
    expect(lastRun.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'yt-dlp', ok: brewOwned, repaired: brewOwned }),
      expect.objectContaining({ id: 'git', ok: false, repaired: false }),
      expect.objectContaining({ id: 'gh', ok: true }),
    ]));
  });

  it('refuses names that are not outdated and a second job while one runs', async () => {
    const deps = baseDeps();
    deps.readStatus = readStatus(deps);
    await expect(startHomebrewJob({ kind: 'upgrade', names: ['curl'], deps })).rejects.toMatchObject({ code: 'HOMEBREW_NOT_OUTDATED' });
    let release;
    const slow = vi.fn(() => new Promise((resolve) => { release = resolve; }));
    const { io, frames } = makeIo();
    const { jobId } = await startHomebrewJob({ kind: 'repair', io, deps: { ...deps, query: slow } });
    await vi.waitFor(() => expect(slow).toHaveBeenCalled());
    const status = await getHomebrewStatus({ deps });
    expect(status.job).toMatchObject({
      id: jobId, kind: 'repair', lines: [expect.objectContaining({ jobId, message: 'Checking what PortOS runs on…' })],
    });
    await expect(startHomebrewJob({ kind: 'repair', deps })).rejects.toMatchObject({ code: 'SOFTWARE_JOB_BUSY' });
    expect(listActiveRenders()).toEqual([expect.objectContaining({ kind: 'software' })]);
    release({ rows: [] });
    await settled(frames);
    expect(listActiveRenders()).toEqual([]);
  });

  it('frees the shared Homebrew lock when a test resets a job that is still running', async () => {
    const deps = baseDeps();
    let release;
    const slow = vi.fn(() => new Promise((resolve) => { release = resolve; }));
    await startHomebrewJob({ kind: 'repair', deps: { ...deps, query: slow } });
    await vi.waitFor(() => expect(slow).toHaveBeenCalled());
    __testing.reset();
    const { io, frames } = makeIo();
    await expect(startHomebrewJob({ kind: 'repair', io, deps })).resolves.toMatchObject({ started: true });
    await settled(frames);
    release({ rows: [] });
  });

  it('repairs a pgvector library an upgrade removed by running the database setup', async () => {
    let loads = false;
    const query = vi.fn(async (sql) => {
      if (sql.includes('::vector') && !loads) throw new Error('could not access file "$libdir/vector": No such file or directory');
      return { rows: [] };
    });
    const stream = vi.fn(async (cmd, args) => {
      if (String(args[0]).endsWith('setup-db.js')) loads = true;
      return { success: true };
    });
    const { io, frames } = makeIo();
    const changed = vi.spyOn(runtimeUpdateEvents, 'emit');
    await startHomebrewJob({ kind: 'repair', io, deps: baseDeps({ query, stream }) });
    await settled(frames);
    expect(changed).toHaveBeenCalledWith('changed');
    changed.mockRestore();
    expect(stream.mock.calls.some(([, args]) => String(args[0]).endsWith('scripts/setup-db.js'))).toBe(true);
    const { results } = (await getHomebrewStatus({ deps: baseDeps({ query, stream }) })).lastRun;
    expect(results.find((result) => result.id === 'postgres-extensions')).toMatchObject({ ok: true, repaired: true });
  });

  it('rebuilds a pyenv Python that stopped starting', async () => {
    const python = { path: '/home/u/.pyenv/versions/3.8.9/bin/python3', real: '/home/u/.pyenv/versions/3.8.9/bin/python3.8', pyenvVersion: '3.8.9', label: 'pyenv Python 3.8.9' };
    let rebuilt = false;
    const probe = vi.fn(async () => { if (!rebuilt) throw Object.assign(new Error('exit 134'), { stderr: 'dyld: Library not loaded: libintl.8.dylib' }); return {}; });
    const stream = vi.fn(async (_cmd, args) => { if (args[0] === 'install') rebuilt = true; return { success: true }; });
    const listPythons = async () => [python];
    const first = makeIo();
    await startHomebrewJob({ kind: 'repair', io: first.io, deps: baseDeps({ stream, probe, listPythons, pyenv: null }) });
    await settled(first.frames);
    // Without pyenv the failure names the rebuild command.
    expect(first.frames.some(([, frame]) => frame?.message?.includes('pyenv install --force 3.8.9'))).toBe(true);
    expect(rebuilt).toBe(false);

    const second = makeIo();
    await startHomebrewJob({ kind: 'repair', io: second.io, deps: baseDeps({ stream, probe, listPythons, pyenv: '/usr/local/bin/pyenv' }) });
    await settled(second.frames);
    expect(stream).toHaveBeenCalledWith('/usr/local/bin/pyenv', ['install', '--force', '3.8.9'], expect.any(Function), expect.any(Object));
    expect(second.frames.find(([, frame]) => frame?.step === 'complete')?.[1].message).toMatch(/all checks pass/);
  });

  it('is unsupported off macOS', async () => {
    await expect(startHomebrewJob({ kind: 'repair', deps: { platform: 'linux' } })).rejects.toMatchObject({ code: 'HOMEBREW_UNSUPPORTED' });
  });
});

describe('readJson', () => {
  const ARGS = ['outdated', '--json=v2'];
  const failure = (fields) => vi.fn(async () => { throw Object.assign(new Error('Command failed'), fields); });

  it('parses brew JSON output', async () => {
    const run = vi.fn(async () => ({ stdout: '{"formulae":[]}' }));
    expect(await __testing.readJson(BREW, ARGS, run)).toEqual({ formulae: [] });
  });

  it('maps a non-zero brew exit to a 502 string code instead of the numeric exit code', async () => {
    const run = failure({ code: 1, stderr: 'Error: lock held\n  by another process' });
    const error = await __testing.readJson(BREW, ARGS, run).catch((e) => e);
    expect(error).toMatchObject({ status: 502, code: 'HOMEBREW_READ_FAILED' });
    expect(error.message).toBe('brew outdated failed: Error: lock held by another process');
  });

  it('maps a timed-out brew run to a 504 timeout', async () => {
    const run = failure({ killed: true, signal: 'SIGTERM', code: null });
    expect(await __testing.readJson(BREW, ARGS, run).catch((e) => e))
      .toMatchObject({ status: 504, code: 'HOMEBREW_TIMEOUT', message: 'brew outdated timed out' });
  });

  it('reports an oversized output as a read failure, not a timeout', async () => {
    const run = failure({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true, signal: 'SIGTERM' });
    expect(await __testing.readJson(BREW, ARGS, run).catch((e) => e))
      .toMatchObject({ status: 502, code: 'HOMEBREW_READ_FAILED' });
  });

  it('maps unparseable stdout to a 502 string code', async () => {
    const run = vi.fn(async () => ({ stdout: 'Warning: tap is stale\n{"formulae":[]}' }));
    expect(await __testing.readJson(BREW, ARGS, run).catch((e) => e))
      .toMatchObject({ status: 502, code: 'HOMEBREW_READ_FAILED', message: expect.stringMatching(/^brew outdated returned invalid JSON/) });
  });
});

describe('setHomebrewHold', () => {
  it('pins and unpins through brew and announces the change', async () => {
    const run = vi.fn(async () => ({ stdout: '' }));
    const { io, frames } = makeIo();
    const changed = vi.spyOn(runtimeUpdateEvents, 'emit');
    expect(await setHomebrewHold({ names: ['pgvector'], hold: true, io, deps: { platform: 'darwin', brew: BREW, run } })).toEqual({ names: ['pgvector'], held: true });
    expect(run).toHaveBeenCalledWith(BREW, ['pin', 'pgvector'], expect.any(Object));
    expect(frames).toContainEqual(['software:changed', { reason: 'homebrew' }]);
    expect(changed).toHaveBeenCalledWith('changed');
    changed.mockRestore();
  });
});

describe('linkedFormulae', () => {
  it('names the formulae a Python built outside Homebrew links, on Apple Silicon and Intel prefixes', async () => {
    const prefix = mkdtempSync(join(tmpdir(), 'brew-linked-'));
    try {
      mkdirSync(join(prefix, 'bin'));
      mkdirSync(join(prefix, 'lib', 'python3.8', 'lib-dynload'), { recursive: true });
      writeFileSync(join(prefix, 'bin', 'python3.8'), '');
      writeFileSync(join(prefix, 'lib', 'python3.8', 'lib-dynload', '_ssl.so'), '');
      const run = vi.fn(async () => ({ stdout: [
        `${prefix}/bin/python3.8:`,
        '\t/opt/homebrew/opt/gettext/lib/libintl.8.dylib (compatibility version 12.0.0)',
        '\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0)',
        `${prefix}/lib/python3.8/lib-dynload/_ssl.so:`,
        '\t/opt/homebrew/Cellar/openssl@3/3.4.0/lib/libssl.3.dylib (compatibility version 3.0.0)',
        '\t/usr/local/opt/xz/lib/liblzma.5.dylib (compatibility version 6.0.0)',
      ].join('\n') }));
      const python = { real: join(prefix, 'bin', 'python3.8') };
      expect(await __testing.linkedFormulae(python, { run })).toEqual(['gettext', 'openssl@3', 'xz']);
      expect(run.mock.calls[0][1]).toEqual(['-L', python.real, join(prefix, 'lib', 'python3.8', 'lib-dynload', '_ssl.so')]);
    } finally {
      rmSync(prefix, { recursive: true, force: true });
    }
  });
});
