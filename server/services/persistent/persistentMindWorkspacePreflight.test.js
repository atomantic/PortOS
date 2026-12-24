import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { assessPersistentMindWorkspaceReadiness, PERSISTENT_MIND_WORKSPACE_PREFLIGHT_LIMITS, PERSISTENT_MIND_WORKSPACE_PREFLIGHT_TTL_MS, readPersistentMindWorkspacePreflight, readPersistentMindWorkspacePreflights, resetPersistentMindWorkspacePreflightCache } from './persistentMindWorkspacePreflight.js';
import { satisfiesVersionRequirement } from '../../../scripts/checkNodeVersion.js';

const appFor = (repoPath, overrides = {}) => ({
  id: 'fixture-app',
  name: 'Fixture App',
  repoPath,
  workTracker: 'github',
  ...overrides,
});

const createDependencies = ({ git, origin = 'git@github.com:example/fixture.git', installed = true, auth = true, forgeHost = null } = {}) => ({
  execGit: vi.fn(git || (async (args) => ({
    stdout: args[0] === 'rev-parse' ? 'true\n' : '',
    stderr: '',
    exitCode: 0,
  }))),
  readOriginRemoteUrl: vi.fn(async () => origin),
  resolveAppForgeTarget: vi.fn(async (app) => {
    const tracker = app?.workTracker === 'auto'
      ? origin?.includes('gitlab') ? 'gitlab' : origin ? 'github' : 'plan'
      : app?.workTracker || 'plan';
    const forge = origin?.includes('gitlab') ? 'gitlab'
      : origin ? 'github'
        : ['github', 'gitlab'].includes(tracker) ? tracker : null;
    return { tracker, target: forge ? { forge, apiHost: forgeHost || (forge === 'github' ? 'github.com' : null) } : null };
  }),
  commandExists: vi.fn(async () => installed),
  execFile: vi.fn(async (command, args) => {
    if (args[0] === 'auth') {
      if (auth === true) return { stdout: 'authenticated as example-user\n' };
      if (auth === null) throw Object.assign(new Error('probe timed out'), { code: 'ETIMEDOUT', killed: true });
      throw Object.assign(new Error('not authenticated'), { code: 'AUTH_REQUIRED' });
    }
    return { stdout: command === 'npm' ? '12.0.0\n' : '1.0.0\n' };
  }),
  getCodeReviewDefaults: vi.fn(async () => ({
    reviewers: ['codex'],
    usernames: ['example-reviewer'],
    optionalReviewers: [],
  })),
  getReviewerCliInstalled: vi.fn(async () => ({ codex: installed })),
});

const writeManifest = (repoPath, relativePath, manifest) => writeFile(
  join(repoPath, relativePath),
  JSON.stringify(manifest),
);

describe('persistent mind workspace preflight', () => {
  let repoPath;

  beforeEach(async () => {
    resetPersistentMindWorkspacePreflightCache();
    repoPath = await mkdtemp(join(tmpdir(), 'portos-preflight-fixture-'));
  });

  afterEach(async () => {
    resetPersistentMindWorkspacePreflightCache();
    await rm(repoPath, { recursive: true, force: true });
  });

  it('supports portable engine ranges without copying the Node floor', () => {
    expect(satisfiesVersionRequirement('24.1.0', '>=22.12.0')).toBe(true);
    expect(satisfiesVersionRequirement('22.11.9', '>=22.12.0')).toBe(false);
    expect(satisfiesVersionRequirement('20.19.0', '>=22.12.0 || ^18.20.0')).toBe(false);
    expect(satisfiesVersionRequirement('22.12.3', '^22.12.0')).toBe(true);
    expect(satisfiesVersionRequirement('23.0.0', '^22.12.0')).toBe(false);
    expect(satisfiesVersionRequirement('22.12.3', '22.12.x')).toBe(true);
    expect(satisfiesVersionRequirement('22.13.0', '22.12.x')).toBe(false);
    expect(satisfiesVersionRequirement('22.12.3', '~22.12')).toBe(true);
    expect(satisfiesVersionRequirement('22.12.1', '>22.12')).toBe(false);
    expect(satisfiesVersionRequirement('22.13.0', '>22.12')).toBe(true);
    expect(satisfiesVersionRequirement('0.0.5', '^0.0')).toBe(true);
    expect(satisfiesVersionRequirement('0.1.0', '^0.0')).toBe(false);
    expect(satisfiesVersionRequirement('not-a-version', '>=22.12.0')).toBe(null);
  });

  // Regression: the shipped authoring floor rejected npm versions that already
  // preserve libc metadata, blocking otherwise compatible workspaces.
  it('accepts the shipped npm floor while retaining npm and Node incompatibility blockers', async () => {
    const { engines } = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8'));
    await writeManifest(repoPath, 'package.json', { engines });
    const dependencies = createDependencies();
    for (const [nodeVersion, npmVersion, blocked] of [
      ['24.15.0', '11.11.0', false],
      ['26.0.0', '11.12.1', false],
      ['26.0.0', '11.10.1', true],
      ['22.11.0', '11.11.0', true],
    ]) {
      const snapshot = await readPersistentMindWorkspacePreflight(appFor(repoPath), {
        force: true,
        dependencies,
        runtime: { nodeVersion, packageManagerVersions: { npm: npmVersion } },
      });
      const assessment = assessPersistentMindWorkspaceReadiness(snapshot, ['engines']);
      expect(assessment.blockers.length > 0, `Node ${nodeVersion}, npm ${npmVersion}`).toBe(blocked);
      expect(snapshot.readiness === 'blocked').toBe(blocked);
    }
  });

  it('reports npm workspaces, absent dependencies, submodules, engines, forge auth, and reviewers as semantic facts', async () => {
    await mkdir(join(repoPath, 'packages', 'client'), { recursive: true });
    await writeManifest(repoPath, 'package.json', {
      name: 'fixture-root',
      workspaces: ['packages/*'],
      packageManager: 'npm@12.0.0',
      engines: { node: '>=22.12.0', npm: '>=12.0.0' },
      scripts: { test: 'node test.js', build: 'node build.js', lint: 'node lint.js' },
    });
    await writeFile(join(repoPath, 'package-lock.json'), '{}');
    await writeManifest(repoPath, 'packages/client/package.json', {
      name: 'fixture-client',
      engines: { node: '>=25.0.0' },
      scripts: { 'test:unit': 'node test.js', 'build:client': 'node build.js' },
    });
    await writeFile(join(repoPath, '.gitmodules'), '[submodule "fixture"]\n\tpath = vendor/fixture\n');

    const dependencies = createDependencies({
      git: async (args) => ({
        stdout: args[0] === 'rev-parse' ? 'true\n' : args[0] === 'submodule' ? '-abc123 vendor/fixture\n' : '',
        stderr: '',
        exitCode: 0,
      }),
      installed: true,
      auth: false,
    });
    const preflight = await readPersistentMindWorkspacePreflight(appFor(repoPath), {
      now: 1_000,
      runtime: { nodeVersion: '24.1.0' },
      dependencies,
    });

    expect(preflight).toMatchObject({
      schemaVersion: 1,
      capturedAt: '1970-01-01T00:00:01.000Z',
      readiness: 'blocked',
      repository: { configured: true, reachable: true },
      checkout: { state: 'clean' },
      submodules: { configured: true, initialized: false, status: 'uninitialized' },
      forge: { provider: 'github', cli: 'gh', installed: true, authenticated: false, status: 'unavailable' },
      reviewers: {
        required: { configured: 2, available: 1, unavailable: 1, unknown: 0, status: 'unavailable' },
        optional: { configured: 0, status: 'not-configured' },
      },
    });
    expect(preflight.workspaces.map((workspace) => workspace.id)).toEqual(['root', 'packages/client']);
    expect(preflight.workspaces[0]).toMatchObject({
      manifest: 'ready',
      lockfile: { status: 'present', type: 'npm', scope: 'workspace' },
      dependencies: { status: 'absent' },
      engines: {
        node: { required: '>=22.12.0', actual: '24.1.0', status: 'compatible' },
        packageManager: { name: 'npm', required: '>=12.0.0', actual: '12.0.0', status: 'compatible' },
      },
      scripts: { test: ['test'], build: ['build'] },
    });
    expect(preflight.workspaces[1]).toMatchObject({
      lockfile: { status: 'present', type: 'npm', scope: 'root' },
      dependencies: { status: 'absent' },
      engines: { node: { status: 'incompatible' }, packageManager: null },
      scripts: { test: ['test:unit'], build: ['build:client'] },
    });
    const serialized = JSON.stringify(preflight);
    expect(serialized).not.toContain(repoPath);
    expect(serialized).not.toContain('fixture.git');
    expect(serialized).not.toContain('example-reviewer');
    expect(dependencies.execFile.mock.calls.every(([, args]) => !args.includes('install'))).toBe(true);
    expect(dependencies.execGit.mock.calls.every(([args]) => !args.includes('init'))).toBe(true);
  });

  it('keeps missing dependencies advisory for docs-only work but blocks declared validation', async () => {
    await writeManifest(repoPath, 'package.json', {
      name: 'fixture-root',
      engines: { node: '>=22.12.0', npm: '>=12.0.0' },
      scripts: { test: 'node test.js' },
    });
    const preflight = await readPersistentMindWorkspacePreflight(appFor(repoPath, { workTracker: 'plan' }), {
      now: 2_000,
      runtime: { nodeVersion: '24.1.0', packageManagerVersions: { npm: '12.0.0' } },
      dependencies: createDependencies({ origin: null, installed: true, auth: true }),
    });

    expect(preflight.readiness).toBe('degraded');
    expect(assessPersistentMindWorkspaceReadiness(preflight, [])).toMatchObject({ readiness: 'degraded', blockers: [] });
    expect(assessPersistentMindWorkspaceReadiness(preflight, ['dependencies'])).toMatchObject({
      readiness: 'blocked',
      blockers: [{ check: 'dependencies', status: 'unavailable' }],
    });
  });

  it('allows setup repair with incompatible engines while enforcing explicit engine requirements', () => {
    const preflight = {
      readiness: 'blocked', workspaceDiscovery: 'ready', warnings: [],
      workspaces: [{ manifest: 'ready', engines: { node: { status: 'incompatible' } } }],
    };
    expect(assessPersistentMindWorkspaceReadiness(preflight).blockers).toEqual([]);
    expect(assessPersistentMindWorkspaceReadiness(preflight, ['engines']).blockers).toEqual([
      expect.objectContaining({ check: 'engines', status: 'unavailable' }),
    ]);
  });

  it('does not flag native repositories for missing Node setup, but still detects missing declared workspaces', async () => {
    const options = { now: 2_100, dependencies: createDependencies(), force: true };
    const native = await readPersistentMindWorkspacePreflight(appFor(repoPath), options);
    expect(native.readiness).toBe('ready');
    expect(assessPersistentMindWorkspaceReadiness(native, ['dependencies', 'engines']).blockers).toEqual([]);
    expect(native.warnings).not.toEqual(expect.arrayContaining([expect.objectContaining({ check: 'engines' })]));
    await writeManifest(repoPath, 'package.json', { workspaces: ['missing-child'] });
    const incomplete = await readPersistentMindWorkspacePreflight(appFor(repoPath), options);
    expect(incomplete.readiness).toBe('unknown');
    expect(assessPersistentMindWorkspaceReadiness(incomplete, ['engines']).blockers).toEqual([
      expect.objectContaining({ check: 'engines', status: 'unknown' }),
    ]);
  });

  it('reports an unconfigured app and does not claim truncated workspace discovery is ready', async () => {
    const entries = await readPersistentMindWorkspacePreflights([
      { id: 'unconfigured-app', name: 'Unconfigured App' },
    ], {
      now: 2_500,
      dependencies: createDependencies(),
    });

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      appId: 'unconfigured-app',
      appName: 'Unconfigured App',
      preflight: {
        readiness: 'blocked',
        repository: { configured: false, reachable: false },
      },
    });
    expect(assessPersistentMindWorkspaceReadiness({
      workspaceDiscovery: 'truncated',
      workspaces: [{ manifest: 'ready', dependencies: { status: 'installed' } }],
    }, ['dependencies'])).toMatchObject({
      readiness: 'blocked',
      blockers: [{ check: 'dependencies', status: 'unknown' }],
    });
  });

  it('resolves forge readiness from the app forge target for auto-tracked workspaces', async () => {
    await writeManifest(repoPath, 'package.json', { name: 'fixture-root' });
    const dependencies = createDependencies();
    const preflight = await readPersistentMindWorkspacePreflight(appFor(repoPath, { workTracker: 'auto' }), {
      now: 2_600,
      dependencies,
    });

    expect(preflight.forge).toMatchObject({
      provider: 'github',
      cli: 'gh',
      installed: true,
      authenticated: true,
      status: 'ready',
    });
    expect(dependencies.resolveAppForgeTarget).toHaveBeenCalledWith(expect.objectContaining({ workTracker: 'auto' }));
  });

  it('authenticates GitHub Enterprise against the resolved forge host', async () => {
    await writeManifest(repoPath, 'package.json', { name: 'fixture-root' });
    const dependencies = createDependencies({
      origin: 'git@github.enterprise.example:example/fixture.git',
      forgeHost: 'github.enterprise.example',
    });
    await readPersistentMindWorkspacePreflight(appFor(repoPath, { workTracker: 'auto' }), {
      now: 2_650,
      dependencies,
    });

    expect(dependencies.execFile).toHaveBeenCalledWith(
      'gh',
      ['auth', 'status', '--hostname', 'github.enterprise.example'],
      expect.any(Object),
    );
  });

  it('flattens nested workspace globs without collapsing to unknown', async () => {
    await mkdir(join(repoPath, 'packages', 'one', 'plugins', 'first'), { recursive: true });
    await mkdir(join(repoPath, 'packages', 'two', 'plugins', 'second'), { recursive: true });
    await writeManifest(repoPath, 'package.json', {
      name: 'fixture-root',
      workspaces: ['packages/*/plugins/*'],
    });
    await writeManifest(repoPath, 'packages/one/plugins/first/package.json', { name: 'first-plugin' });
    await writeManifest(repoPath, 'packages/two/plugins/second/package.json', { name: 'second-plugin' });

    const preflight = await readPersistentMindWorkspacePreflight(appFor(repoPath), {
      now: 2_675,
      dependencies: createDependencies(),
    });

    expect(preflight.workspaceDiscovery).toBe('ready');
    expect(preflight.workspaces.map((workspace) => workspace.id)).toEqual([
      'root',
      'packages/one/plugins/first',
      'packages/two/plugins/second',
    ]);
  });

  it('does not report Copilot as available for a GitLab workspace', async () => {
    await writeManifest(repoPath, 'package.json', { name: 'fixture-root' });
    const dependencies = createDependencies({ origin: 'git@gitlab.com:example/fixture.git' });
    dependencies.getCodeReviewDefaults.mockResolvedValue({
      reviewers: ['copilot'],
      usernames: [],
      optionalReviewers: [],
    });
    const preflight = await readPersistentMindWorkspacePreflight(appFor(repoPath, { workTracker: 'auto' }), {
      now: 2_700,
      dependencies,
    });

    expect(preflight.reviewers.required).toMatchObject({ configured: 1, available: 0, unavailable: 1, status: 'unavailable' });
  });

  it('reports a provider-backed reviewer from its review transport instead of leaving it unknown', async () => {
    await writeManifest(repoPath, 'package.json', { name: 'fixture-root' });
    const dependencies = createDependencies();
    dependencies.getCodeReviewDefaults.mockResolvedValue({
      reviewers: ['provider:capable-cli', 'provider:no-transport', 'provider:not-listed'],
      usernames: [],
      optionalReviewers: ['provider:no-transport', 'provider:not-listed'],
    });
    dependencies.getProviderReviewCapability = vi.fn(async () => ({
      capable: new Set(['provider:capable-cli']),
      unsupported: { 'provider:no-transport': 'REVIEWER_UNSUPPORTED' },
    }));
    const preflight = await readPersistentMindWorkspacePreflight(appFor(repoPath), { now: 2_700, dependencies });

    expect(preflight.reviewers.required).toMatchObject({ configured: 1, available: 1, status: 'ready' });
    expect(preflight.reviewers.optional).toMatchObject({ configured: 2, unavailable: 1, unknown: 1 });
    expect(assessPersistentMindWorkspaceReadiness(preflight, ['reviewers']).blockers).toEqual([]);
  });

  it('reports a required local-LLM reviewer from its backend reachability, probed once per batch', async () => {
    await writeManifest(repoPath, 'package.json', { name: 'fixture-root' });
    for (const [reachability, status] of [
      [async () => ({ ollama: true }), 'ready'],
      [async () => ({ ollama: false }), 'unavailable'],
      [async () => ({ ollama: null }), 'unknown'],
      [async () => { throw new Error('probe failed'); }, 'unknown'],
    ]) {
      const dependencies = createDependencies();
      dependencies.getCodeReviewDefaults.mockResolvedValue({ reviewers: ['ollama'], usernames: [], optionalReviewers: [] });
      dependencies.getLocalReviewerReachability = vi.fn(reachability);
      const entries = await readPersistentMindWorkspacePreflights([
        appFor(repoPath, { id: 'fixture-one' }),
        appFor(repoPath, { id: 'fixture-two' }),
      ], { force: true, now: 2_700, dependencies });

      for (const entry of entries) {
        expect(entry.preflight.reviewers.required, status).toMatchObject({ configured: 1, status });
      }
      expect(dependencies.getLocalReviewerReachability).toHaveBeenCalledTimes(1);
      expect(dependencies.getLocalReviewerReachability).toHaveBeenCalledWith(['ollama']);
    }
  });

  it('does not probe local backends when no local-LLM reviewer is configured', async () => {
    await writeManifest(repoPath, 'package.json', { name: 'fixture-root' });
    const dependencies = createDependencies();
    dependencies.getLocalReviewerReachability = vi.fn(async () => ({}));
    await readPersistentMindWorkspacePreflight(appFor(repoPath), { now: 2_700, dependencies });

    expect(dependencies.getLocalReviewerReachability).not.toHaveBeenCalled();
  });

  it('treats a newer patch of an exact engine pin as compatible drift, not a broken workspace', async () => {
    await writeManifest(repoPath, 'package.json', { engines: { bun: '1.4.4' } });
    const dependencies = createDependencies();
    for (const [actual, status, drift] of [
      ['1.4.4', 'compatible', undefined],
      ['1.4.5', 'compatible', 'newer-patch'],
      ['1.4.3', 'incompatible', undefined],
      ['1.5.0', 'incompatible', undefined],
    ]) {
      const snapshot = await readPersistentMindWorkspacePreflight(appFor(repoPath), {
        force: true,
        dependencies,
        runtime: { packageManagerVersions: { bun: actual } },
      });
      expect(snapshot.workspaces[0].engines.packageManager, `bun ${actual}`).toMatchObject({ name: 'bun', required: '1.4.4', actual, status });
      expect(snapshot.workspaces[0].engines.packageManager.drift).toBe(drift);
    }
  });

  it('shares the reviewer defaults and CLI probe across a bounded app batch', async () => {
    await writeManifest(repoPath, 'package.json', { name: 'fixture-root' });
    const dependencies = createDependencies();
    await readPersistentMindWorkspacePreflights([
      appFor(repoPath, { id: 'fixture-one' }),
      appFor(repoPath, { id: 'fixture-two' }),
    ], {
      force: true,
      now: 2_700,
      dependencies,
    });

    expect(dependencies.getCodeReviewDefaults).toHaveBeenCalledTimes(1);
    expect(dependencies.getReviewerCliInstalled).toHaveBeenCalledTimes(1);
  });

  it('shares forge CLI and auth probes per unique forge and host while probing distinct hosts and forges separately', async () => {
    await writeManifest(repoPath, 'package.json', { name: 'fixture-root' });
    const targetsById = {
      'gh-one': { tracker: 'github', target: { forge: 'github', apiHost: 'github.com' } },
      'gh-two': { tracker: 'github', target: { forge: 'github', apiHost: 'github.com' } },
      'ghe-one': { tracker: 'github', target: { forge: 'github', apiHost: 'github.enterprise.example' } },
      'ghe-two': { tracker: 'github', target: { forge: 'github', apiHost: 'github.enterprise.example' } },
      'gl-one': { tracker: 'gitlab', target: { forge: 'gitlab', apiHost: 'gitlab.example' } },
    };
    const dependencies = createDependencies();
    dependencies.resolveAppForgeTarget = vi.fn(async (app) => targetsById[app.id]);
    dependencies.execFile = vi.fn(async (command, args) => {
      if (args[0] === 'auth') {
        if (args.includes('github.enterprise.example')) {
          throw Object.assign(new Error('not authenticated'), { code: 'AUTH_REQUIRED' });
        }
        return { stdout: 'authenticated\n' };
      }
      return { stdout: '1.0.0\n' };
    });

    const entries = await readPersistentMindWorkspacePreflights(
      Object.keys(targetsById).map((id) => appFor(repoPath, { id, name: id })),
      { force: true, now: 2_725, dependencies },
    );

    expect(entries.map((entry) => entry.appId)).toEqual(['gh-one', 'gh-two', 'ghe-one', 'ghe-two', 'gl-one']);
    expect(entries[0].preflight.forge).toMatchObject({ provider: 'github', cli: 'gh', authenticated: true, status: 'ready' });
    expect(entries[1].preflight.forge).toMatchObject({ provider: 'github', cli: 'gh', authenticated: true, status: 'ready' });
    expect(entries[2].preflight.forge).toMatchObject({ provider: 'github', cli: 'gh', authenticated: false, status: 'unavailable' });
    expect(entries[3].preflight.forge).toMatchObject({ provider: 'github', cli: 'gh', authenticated: false, status: 'unavailable' });
    expect(entries[4].preflight.forge).toMatchObject({ provider: 'gitlab', cli: 'glab', authenticated: true, status: 'ready' });

    const commandExistsCalls = dependencies.commandExists.mock.calls.map(([cli]) => cli);
    expect(commandExistsCalls.filter((cli) => cli === 'gh')).toHaveLength(1);
    expect(commandExistsCalls.filter((cli) => cli === 'glab')).toHaveLength(1);

    const authCalls = dependencies.execFile.mock.calls.filter(([, args]) => args[0] === 'auth');
    expect(authCalls).toHaveLength(3);
    expect(authCalls).toEqual(expect.arrayContaining([
      ['gh', ['auth', 'status', '--hostname', 'github.com'], expect.any(Object)],
      ['gh', ['auth', 'status', '--hostname', 'github.enterprise.example'], expect.any(Object)],
      ['glab', ['auth', 'status', '--hostname', 'gitlab.example'], expect.any(Object)],
    ]));
  });

  it('bounds per-app concurrency in batch preflights while preserving candidate order', async () => {
    await writeManifest(repoPath, 'package.json', { name: 'fixture-root' });
    let inFlight = 0;
    let peakInFlight = 0;
    const dependencies = createDependencies({
      git: async (args) => {
        if (args[0] === 'rev-parse') {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 15));
          inFlight -= 1;
          return { stdout: 'true\n', stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    });
    const apps = Array.from({ length: 10 }, (_, index) => appFor(repoPath, {
      id: `app-${index + 1}`,
      name: `App ${index + 1}`,
    }));

    const entries = await readPersistentMindWorkspacePreflights(apps, {
      force: true,
      now: 2_730,
      dependencies,
    });

    expect(peakInFlight).toBeLessThanOrEqual(4);
    expect(peakInFlight).toBeGreaterThan(1);
    expect(entries.map((entry) => entry.appId)).toEqual(apps.map((app) => app.id));
  });

  it('keeps unavailable optional reviewers advisory', async () => {
    await writeManifest(repoPath, 'package.json', { name: 'fixture-root' });
    const dependencies = createDependencies({ installed: false });
    dependencies.getCodeReviewDefaults.mockResolvedValue({
      reviewers: ['codex'],
      usernames: [],
      optionalReviewers: ['codex'],
    });
    const preflight = await readPersistentMindWorkspacePreflight(appFor(repoPath), {
      now: 2_750,
      dependencies,
    });

    expect(preflight.reviewers).toMatchObject({
      required: { configured: 0, status: 'not-configured' },
      optional: { configured: 1, unavailable: 1, status: 'unavailable' },
      status: 'degraded',
    });
    expect(preflight.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'workspace-reviewers-optional-unavailable', severity: 'advisory' }),
    ]));
    expect(assessPersistentMindWorkspaceReadiness(preflight, ['reviewers']).blockers).toEqual([]);
  });

  it('preserves unknown probe state, cache freshness, and explicit truncation', async () => {
    await writeManifest(repoPath, 'package.json', { name: 'fixture-root' });
    const dependencies = createDependencies({
      git: vi.fn(async () => { throw Object.assign(new Error('unavailable'), { code: 'EIO' }); }),
      auth: null,
    });
    const first = await readPersistentMindWorkspacePreflight(appFor(repoPath), { now: 3_000, dependencies });
    const cached = await readPersistentMindWorkspacePreflight(appFor(repoPath), { now: 3_000 + PERSISTENT_MIND_WORKSPACE_PREFLIGHT_TTL_MS - 1, dependencies });
    const refreshed = await readPersistentMindWorkspacePreflight(appFor(repoPath), { now: 3_000 + PERSISTENT_MIND_WORKSPACE_PREFLIGHT_TTL_MS + 1, dependencies });

    expect(first.repository.reachable).toBe(null);
    expect(first.readiness).toBe('unknown');
    expect(cached.freshness.state).toBe('fresh');
    expect(refreshed.freshness.state).toBe('fresh');
    expect(dependencies.execGit).toHaveBeenCalledTimes(2);

    resetPersistentMindWorkspacePreflightCache();
    await writeFile(join(repoPath, 'package.json'), 'x'.repeat(PERSISTENT_MIND_WORKSPACE_PREFLIGHT_LIMITS.maxPackageManifestBytes + 1));
    const truncated = await readPersistentMindWorkspacePreflight(appFor(repoPath), {
      now: 4_000,
      dependencies: createDependencies(),
    });
    expect(truncated.truncated).toBe(true);
    expect(truncated.workspaces[0].manifest).toBe('truncated');
  });
});
