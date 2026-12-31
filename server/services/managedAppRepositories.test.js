import { beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  pathExists: vi.fn(),
  getOriginInfo: vi.fn(),
  readRemoteUrl: vi.fn(),
  execGit: vi.fn(),
  fetchOrigin: vi.fn(),
  isFetchFresh: vi.fn(),
  resolveForgeForRepo: vi.fn(),
  execGh: vi.fn(),
  inspectPinnedSubmoduleDrift: vi.fn(),
  runningNames: vi.fn(),
  readAppLifecycleStatus: vi.fn(),
}));

vi.mock('../lib/fileUtils.js', async (importOriginal) => ({
  ...(await importOriginal()),
  pathExists: mock.pathExists,
}));
vi.mock('../lib/gitRemote.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getOriginInfo: mock.getOriginInfo,
  readRemoteUrl: mock.readRemoteUrl,
}));
vi.mock('../lib/execGit.js', async (importOriginal) => ({
  ...(await importOriginal()),
  execGitSafe: mock.execGit,
}));
vi.mock('./git/fetch.js', () => ({
  fetchOrigin: mock.fetchOrigin,
  isFetchFresh: mock.isFetchFresh,
}));
vi.mock('./forgeAuth.js', () => ({
  resolveForgeForRepo: mock.resolveForgeForRepo,
}));
vi.mock('./github/github.js', () => ({ execGh: mock.execGh }));
vi.mock('./appRuntime/lifecycleStatus.js', () => ({ readAppLifecycleStatus: mock.readAppLifecycleStatus }));
vi.mock('./pm2.js', () => ({ getProcessesToRestartOnUpdate: mock.runningNames }));
vi.mock('./gitPinnedSubmodules.js', () => ({ inspectPinnedSubmoduleDrift: mock.inspectPinnedSubmoduleDrift }));

import {
  getManagedAppRepositorySources,
  resolveManagedAppIssueTarget,
  resolveAppContributionTarget,
  pinAppForkOperation,
  resolvePinnedForkOperationApp,
  resetRepositoryMetadataCache,
  resolveRepositoryTopology,
  syncManagedAppFork,
} from './managedAppRepositories.js';

const REPO = '/example/app';
const app = { id: 'app-example', name: 'Example App', repoPath: REPO, pm2ProcessNames: ['example-app'] };
const forkOrigin = {
  hasOrigin: true,
  originUrl: 'git@github.com:example-owner/example-app.git',
  host: 'github.com',
  owner: 'example-owner',
  repo: 'example-app',
  fullName: 'example-owner/example-app',
  isGithub: true,
  isFork: false,
  isUpstream: false,
};

describe('managed app repository topology', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRepositoryMetadataCache();
    mock.inspectPinnedSubmoduleDrift.mockResolvedValue({ repairablePaths: [], onlyRepairable: false });
    mock.pathExists.mockResolvedValue(true);
    mock.runningNames.mockImplementation(async (names) => names);
    mock.getOriginInfo.mockResolvedValue(forkOrigin);
    mock.readRemoteUrl.mockResolvedValue(null);
    mock.fetchOrigin.mockResolvedValue(true);
    mock.isFetchFresh.mockReturnValue(false);
    mock.resolveForgeForRepo.mockResolvedValue({ env: { GH_TOKEN: 'test-token' } });
    mock.execGh.mockImplementation(async (args) => {
      if (args[1] === 'repos/example-owner/example-app') {
        return JSON.stringify({
          fullName: 'example-owner/example-app',
          defaultBranch: 'main',
          isFork: true,
          canPush: true,
          parentFullName: 'example-org/example-app',
          parentDefaultBranch: 'main',
          sourceFullName: 'example-org/example-app',
          sourceDefaultBranch: 'main',
        });
      }
      if (String(args[1]).includes('/compare/')) {
        return JSON.stringify({ status: 'behind', ahead: 0, behind: 2 });
      }
      return 'Synced the main branch';
    });
    mock.execGit.mockImplementation(async (args) => {
      if (args[0] === 'status') return { stdout: '', stderr: '', exitCode: 0 };
      if (args[0] === 'rev-list') return { stdout: '0\t1\n', stderr: '', exitCode: 0 };
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return { stdout: 'main\n', stderr: '', exitCode: 0 };
      if (args[0] === 'rev-parse' && args[1] === '--verify') return { stdout: `${'2'.repeat(40)}\n`, stderr: '', exitCode: 0 };
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { stdout: `${'1'.repeat(40)}\n`, stderr: '', exitCode: 0 };
      return { stdout: '', stderr: '', exitCode: 1 };
    });
  });

  describe('verified upstream contribution target', () => {
    const selected = { ...app, contributionMode: 'upstream', forgeAccount: 'test-user' };
    const metadata = {
      id: 101, fullName: forkOrigin.fullName, defaultBranch: 'fork-default', isFork: true, canPush: true,
      source: { id: 202, fullName: 'example-org/canonical', defaultBranch: 'stable' },
      parent: { id: 303, fullName: 'example-org/intermediate', defaultBranch: 'main' },
    };
    beforeEach(() => {
      mock.execGit.mockImplementation(async (args) => args.join(' ') === 'remote get-url --push --all origin'
        ? { exitCode: 0, stdout: forkOrigin.originUrl }
        : { exitCode: 1, stdout: '' });
      mock.execGh.mockResolvedValue(JSON.stringify(metadata));
    });

    it('leaves ordinary apps unchanged without repository or credential reads', async () => {
      await expect(resolveAppContributionTarget(app)).resolves.toBeNull();
      await expect(resolveAppContributionTarget({ ...app, contributionMode: 'origin' })).resolves.toBeNull();
      expect(mock.getOriginInfo).not.toHaveBeenCalled();
      expect(mock.execGh).not.toHaveBeenCalled();
    });

    it('binds canonical repository IDs and default branches, independent of runtime branch', async () => {
      const result = await resolveAppContributionTarget(selected);
      expect(result).toEqual({
        origin: { role: 'origin', forge: 'github', fullName: forkOrigin.fullName, owner: forkOrigin.owner, repo: forkOrigin.repo,
          host: 'github.com', apiHost: 'github.com', webHost: 'github.com', repoSpec: 'github.com/example-owner/example-app',
          branch: 'fork-default', ref: 'refs/heads/fork-default', repositoryId: 101 },
        upstream: { role: 'upstream', forge: 'github', fullName: 'example-org/canonical', owner: 'example-org', repo: 'canonical',
          host: 'github.com', apiHost: 'github.com', webHost: 'github.com', repoSpec: 'github.com/example-org/canonical',
          branch: 'stable', ref: 'refs/heads/stable', repositoryId: 202 },
      });
      expect(mock.resolveForgeForRepo).toHaveBeenCalledWith(REPO, { forgeAccount: 'test-user' });
      expect(mock.execGh).toHaveBeenCalledWith(expect.arrayContaining(['api', 'repos/example-owner/example-app']), 60000,
        expect.objectContaining({ cwd: REPO, env: expect.objectContaining({ GH_HOST: 'github.com' }) }));
      expect(mock.readRemoteUrl).not.toHaveBeenCalled();
    });

    it('pins explicit fork authority without changing the app default, and fails closed on identity drift', async () => {
      const pin = await pinAppForkOperation(selected);
      expect(pin).toEqual({ contributionModeAtQueue: 'origin', contributionTargetAtQueue: {
        originRepo: 'github.com/example-owner/example-app',
        upstreamRepo: 'github.com/example-org/canonical',
        originId: 101, upstreamId: 202, baseBranch: 'stable', originBranch: 'fork-default',
      } });
      expect(await resolvePinnedForkOperationApp(selected, pin)).toMatchObject({ contributionMode: 'origin' });
      expect(selected.contributionMode).toBe('upstream');
      await expect(resolvePinnedForkOperationApp(selected, { ...pin, contributionAuthorityConflict: true }))
        .rejects.toMatchObject({ code: 'CONTRIBUTION_TARGET_UNVERIFIED' });
      mock.execGh.mockResolvedValue(JSON.stringify({ ...metadata, id: 102 }));
      await expect(resolvePinnedForkOperationApp(selected, pin))
        .rejects.toMatchObject({ code: 'CONTRIBUTION_TARGET_CHANGED' });
    });

    it.each([
      { isFork: false }, { isFork: null }, { canPush: false }, { canPush: null },
      { id: null }, { fullName: 'wrong-org/example-app' }, { defaultBranch: null },
      { source: { id: 101, fullName: 'example-org/canonical', defaultBranch: 'main' } },
      { source: { id: 202, fullName: 'example-org/canonical', defaultBranch: null } },
      { source: { id: 202, fullName: 'example-org/canonical', defaultBranch: 'refs/heads/main' } },
      { source: null, parent: null },
    ])('refuses incomplete or contradictory forge metadata: %j', async patch => {
      mock.execGh.mockResolvedValue(JSON.stringify({ ...metadata, ...patch }));
      await expect(resolveAppContributionTarget(selected)).rejects.toMatchObject({ code: 'CONTRIBUTION_TARGET_UNVERIFIED' });
    });

    it('never uses cached or explicitly named upstream when fresh verification fails', async () => {
      await resolveAppContributionTarget(selected);
      mock.readRemoteUrl.mockResolvedValue('git@github.com:example-org/canonical.git');
      mock.execGh.mockRejectedValue(new Error('offline'));
      await expect(resolveAppContributionTarget(selected)).rejects.toMatchObject({ code: 'CONTRIBUTION_TARGET_UNVERIFIED' });
      expect(mock.execGh).toHaveBeenCalledTimes(2);
    });

    it('rejects non-GitHub origins and worktrees from a different registered repository', async () => {
      mock.getOriginInfo.mockResolvedValueOnce({ ...forkOrigin, host: 'gitlab.com' });
      await expect(resolveAppContributionTarget(selected)).rejects.toMatchObject({ code: 'CONTRIBUTION_TARGET_UNVERIFIED' });
      mock.getOriginInfo.mockResolvedValueOnce({ ...forkOrigin, fullName: 'other/fork' }).mockResolvedValueOnce(forkOrigin);
      await expect(resolveAppContributionTarget(selected, { repoPath: '/example/worktree' })).rejects.toMatchObject({ code: 'CONTRIBUTION_TARGET_UNVERIFIED' });
      expect(mock.execGh).not.toHaveBeenCalled();
    });

    it.each([
      '', 'git@github.com:example-org/canonical.git',
      'git@github.com:example-owner/example-app.git\ngit@github.com:example-org/canonical.git',
      'file://github.com/example-owner/example-app',
    ])('refuses a missing or different origin push target: %s', async stdout => {
      mock.execGit.mockResolvedValue({ exitCode: 0, stdout });
      await expect(resolveAppContributionTarget(selected)).rejects.toMatchObject({ code: 'CONTRIBUTION_TARGET_UNVERIFIED' });
      expect(mock.execGh).not.toHaveBeenCalled();
    });
  });

  it('refuses fork sync before any forge operation when the pinned account is unavailable', async () => {
    mock.resolveForgeForRepo.mockRejectedValue(Object.assign(new Error('Pinned account unavailable'), { code: 'FORGE_ACCOUNT_UNAVAILABLE' }));
    await expect(syncManagedAppFork(app)).rejects.toMatchObject({ code: 'FORGE_ACCOUNT_UNAVAILABLE' });
    expect(mock.execGh).not.toHaveBeenCalled();
  });

  it('discovers a canonical upstream from GitHub fork metadata without app-specific constants', async () => {
    const topology = await resolveRepositoryTopology(REPO);

    expect(topology).toMatchObject({
      isFork: true,
      origin: { fullName: 'example-owner/example-app', isFork: true, isUpstream: false },
      upstream: { fullName: 'example-org/example-app', branch: 'main' },
    });
    expect(mock.execGh).toHaveBeenCalledWith(
      expect.arrayContaining(['api', 'repos/example-owner/example-app']),
      60000,
      expect.objectContaining({ cwd: REPO }),
    );
  });

  it('only promises a restart when one of the app\'s processes is running', async () => {
    expect((await getManagedAppRepositorySources(app)).updateRestartsApp).toBe(true);
    mock.runningNames.mockResolvedValueOnce([]);
    expect((await getManagedAppRepositorySources(app)).updateRestartsApp).toBe(false);
  });

  it('previews native restarts from the configured listener rather than PM2 metadata', async () => {
    const native = { ...app, lifecycle: { statusPort: 9000 } };
    mock.readAppLifecycleStatus.mockResolvedValueOnce('online');
    expect((await getManagedAppRepositorySources({ ...native, pm2ProcessNames: [] })).updateRestartsApp).toBe(true);
    expect(mock.readAppLifecycleStatus).toHaveBeenCalledWith(expect.objectContaining({ lifecycle: { statusPort: 9000 } }));
    mock.readAppLifecycleStatus.mockResolvedValueOnce('stopped').mockResolvedValueOnce('unknown');
    expect((await getManagedAppRepositorySources(native)).updateRestartsApp).toBe(false);
    expect((await getManagedAppRepositorySources(native)).updateRestartsApp).toBe(false);
    expect(mock.runningNames).not.toHaveBeenCalled();
  });

  it('reports sanitized source state and defaults issue filing to upstream', async () => {
    const result = await getManagedAppRepositorySources(app);

    expect(result).toMatchObject({
      kind: 'managed-app',
      updateAvailable: true,
      updatePullsAll: true,
      issueTargets: {
        default: 'upstream',
        canChoose: true,
        origin: { fullName: 'example-owner/example-app', role: 'origin' },
        upstream: { fullName: 'example-org/example-app', role: 'upstream' },
      },
      sources: [{
        id: 'primary',
        branch: 'main',
        localVsOrigin: { ahead: 0, behind: 1, state: 'behind' },
        forkVsUpstream: { ahead: 0, behind: 2, state: 'behind' },
      }],
    });
    expect(mock.execGh).toHaveBeenCalledWith(
      [
        'api',
        'repos/example-org/example-app/compare/example-org%3Amain...example-owner%3Amain',
        '--jq',
        '{status: .status, ahead: .ahead_by, behind: .behind_by}',
      ],
      60000,
      expect.objectContaining({ cwd: REPO }),
    );
    expect(JSON.stringify(result)).not.toContain(REPO);
    expect(mock.fetchOrigin).toHaveBeenCalledWith(REPO);
  });

  it('offers an update for stale submodules even when the parent is current', async () => {
    mock.execGit.mockImplementation(async (args) => {
      if (args[0] === 'status') return { exitCode: 0, stdout: ' M lib/dep\n' };
      if (args[0] === 'rev-list') return { exitCode: 0, stdout: '0\t0\n' };
      return { exitCode: 0, stdout: args.includes('--abbrev-ref') ? 'main\n' : `${'1'.repeat(40)}\n` };
    });
    mock.execGh.mockResolvedValue('{}');
    mock.getOriginInfo.mockResolvedValue({ ...forkOrigin, isUpstream: true });
    mock.inspectPinnedSubmoduleDrift.mockResolvedValue({ repairablePaths: ['lib/dep'], onlyRepairable: true });
    const result = await getManagedAppRepositorySources(app);
    expect(result).toMatchObject({ updateAvailable: true, sources: [{ clean: false, submodulesOnly: true }] });
  });

  // The Eidoverse page runs this read on every visit, so an ungated fetch would
  // be a network hop per mount for refs that were just refreshed.
  it('skips the network fetch for refs already refreshed inside the freshness window', async () => {
    mock.isFetchFresh.mockReturnValue(true);

    const result = await getManagedAppRepositorySources(app);

    expect(mock.fetchOrigin).not.toHaveBeenCalled();
    expect(result.sources[0]).toMatchObject({ remoteFresh: true, remoteError: null });
    expect(result.updateAvailable).toBe(true);
  });

  // Cloning someone else's fork of a third project is normal — Eidoverse's video
  // checkout is `anima-research`'s fork of the canonical repo. PortOS can read
  // that fork but never push to it, so its drift from upstream is not an update
  // PortOS can offer, and claiming otherwise raises an advisory that no button
  // clears (#6321).
  it('hides fork-only updates and refuses sync when push permission is not confirmed', async () => {
    const runGit = mock.execGit.getMockImplementation();
    const runGh = mock.execGh.getMockImplementation();
    mock.execGit.mockImplementation(args => args[0] === 'rev-list' ? { stdout: '0\t0\n', exitCode: 0 } : runGit(args));
    mock.execGh.mockImplementation(async args => args[1] === 'repos/example-owner/example-app'
      ? JSON.stringify({ ...JSON.parse(await runGh(args)), canPush: null }) : runGh(args));
    expect(await getManagedAppRepositorySources(app)).toMatchObject({
      updateAvailable: false, sources: [{ forkSyncable: false, forkVsUpstream: { behind: 2 } }],
    });
    await expect(syncManagedAppFork(app, { includeRuntimeBranch: true })).rejects.toMatchObject({ code: 'FORK_WRITE_ACCESS_UNKNOWN' });
    expect(mock.execGh.mock.calls.some(([args]) => args[0] === 'repo' || args.includes('POST'))).toBe(false);
  });

  it('rechecks permission at write time instead of relying on a cached positive result', async () => {
    expect((await getManagedAppRepositorySources(app)).sources[0].forkSyncable).toBe(true);
    mock.execGh.mockResolvedValueOnce(JSON.stringify({ fullName: 'example-owner/example-app', isFork: true, canPush: false, sourceFullName: 'example-org/example-app', sourceDefaultBranch: 'main' }));
    await expect(syncManagedAppFork(app)).rejects.toMatchObject({ code: 'FORK_NOT_WRITABLE' });
    expect(mock.execGh.mock.calls.some(([args]) => args[0] === 'repo' || args.includes('POST'))).toBe(false);
  });

  it('still offers a pull-only update when GitHub credentials are unavailable', async () => {
    mock.resolveForgeForRepo.mockRejectedValue(new Error('GitHub credentials unavailable'));
    const status = await getManagedAppRepositorySources(app);
    expect(status).toMatchObject({
      updateAvailable: true, sources: [{ forkSyncable: false, localVsOrigin: { behind: 1 } }],
    });
    expect(mock.execGh).not.toHaveBeenCalled();
  });

  it('refreshes the fork comparison after sync without waiting for its cache to expire', async () => {
    expect((await getManagedAppRepositorySources(app)).sources[0].forkVsUpstream.behind).toBe(2);
    const runGh = mock.execGh.getMockImplementation();
    mock.execGh.mockImplementation(args => args[1]?.includes('/compare/')
      ? Promise.resolve(JSON.stringify({ status: 'identical', ahead: 0, behind: 0 })) : runGh(args));
    await syncManagedAppFork(app);
    expect((await getManagedAppRepositorySources(app)).sources[0].forkVsUpstream.behind).toBe(0);
  });

  it('does not call a fork it cannot push to an available update', async () => {
    mock.execGh.mockImplementation(async (args) => {
      if (args[1] === 'repos/example-owner/example-app') {
        return JSON.stringify({
          fullName: 'example-owner/example-app',
          defaultBranch: 'main',
          isFork: true,
          canPush: false,
          sourceFullName: 'example-org/example-app',
          sourceDefaultBranch: 'main',
        });
      }
      if (String(args[1]).includes('/compare/')) return JSON.stringify({ status: 'behind', ahead: 0, behind: 12 });
      return '';
    });
    // The checkout itself is level with its origin; only the fork is behind.
    mock.execGit.mockImplementation(async (args) => {
      if (args[0] === 'status') return { stdout: '', stderr: '', exitCode: 0 };
      if (args[0] === 'rev-list') return { stdout: '0\t0\n', stderr: '', exitCode: 0 };
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return { stdout: 'main\n', stderr: '', exitCode: 0 };
      if (args[0] === 'rev-parse') return { stdout: `${'1'.repeat(40)}\n`, stderr: '', exitCode: 0 };
      return { stdout: '', stderr: '', exitCode: 1 };
    });

    const result = await getManagedAppRepositorySources(app);

    // The drift stays reported — it is true, and the Git tab shows it.
    expect(result.sources[0]).toMatchObject({
      forkSyncable: false,
      origin: { canPush: false, isFork: true },
      forkVsUpstream: { behind: 12, state: 'behind' },
    });
    expect(result.updateAvailable).toBe(false);
    await expect(syncManagedAppFork(app)).rejects.toMatchObject({ code: 'FORK_NOT_WRITABLE', status: 403 });
  });

  // `syncManagedAppFork` only ever touches `app.repoPath`, so a companion's fork
  // has no sync path at all — and pulling that companion from its own origin
  // cannot move it past what the fork already has.
  it('does not call a companion checkout fork behind upstream an available update', async () => {
    const withCompanion = { ...app, companionRepoPaths: ['/example/companion'] };
    mock.execGit.mockImplementation(async (args) => {
      if (args[0] === 'status') return { stdout: '', stderr: '', exitCode: 0 };
      if (args[0] === 'rev-list') return { stdout: '0\t0\n', stderr: '', exitCode: 0 };
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return { stdout: 'main\n', stderr: '', exitCode: 0 };
      if (args[0] === 'rev-parse') return { stdout: `${'1'.repeat(40)}\n`, stderr: '', exitCode: 0 };
      return { stdout: '', stderr: '', exitCode: 1 };
    });
    // The companion is a checkout of someone else's fork, behind its upstream.
    mock.getOriginInfo.mockImplementation(async (repoPath) => (repoPath === '/example/companion'
      ? { ...forkOrigin, owner: 'other-owner', repo: 'companion', fullName: 'other-owner/companion', originUrl: 'git@github.com:other-owner/companion.git' }
      : forkOrigin));
    mock.execGh.mockImplementation(async (args) => {
      if (args[1] === 'repos/other-owner/companion') {
        return JSON.stringify({
          fullName: 'other-owner/companion',
          defaultBranch: 'main',
          isFork: true,
          canPush: true,
          sourceFullName: 'example-org/companion',
          sourceDefaultBranch: 'main',
        });
      }
      if (args[1] === 'repos/example-owner/example-app') {
        return JSON.stringify({ fullName: 'example-owner/example-app', defaultBranch: 'main', isFork: false, canPush: true });
      }
      if (String(args[1]).includes('/compare/')) return JSON.stringify({ status: 'behind', ahead: 0, behind: 12 });
      return '';
    });

    const result = await getManagedAppRepositorySources(withCompanion);

    expect(result.sources[1]).toMatchObject({
      id: 'companion-1',
      forkSyncable: false,
      forkVsUpstream: { behind: 12, state: 'behind' },
    });
    expect(result.updateAvailable).toBe(false);
  });

  it('resolves upstream by default while honoring an explicit origin choice', async () => {
    await expect(resolveManagedAppIssueTarget(app)).resolves.toMatchObject({
      role: 'upstream',
      repoSpec: 'github.com/example-org/example-app',
    });
    await expect(resolveManagedAppIssueTarget(app, 'origin')).resolves.toMatchObject({
      role: 'origin',
      repoSpec: 'github.com/example-owner/example-app',
    });
  });

  it('syncs a fork from its detected upstream without force', async () => {
    const result = await syncManagedAppFork(app);
    const syncArgs = mock.execGh.mock.calls.at(-1)[0];

    expect(syncArgs).toEqual([
      'repo', 'sync', 'example-owner/example-app',
      '--source', 'example-org/example-app', '--branch', 'main',
    ]);
    expect(syncArgs).not.toContain('--force');
    expect(result).toMatchObject({ fullName: 'example-owner/example-app', source: 'example-org/example-app' });
  });

  describe('combined fork and runtime update', () => {
    const head = 'a'.repeat(40);
    let runGh;
    let runGit;
    beforeEach(() => {
      runGh = mock.execGh.getMockImplementation();
      runGit = mock.execGit.getMockImplementation();
      mock.execGit.mockImplementation(async (args) => {
        if (args[0] === 'config') return { stdout: 'release/portos\n', exitCode: 0 };
        if (args[0] === 'merge-base') return { stdout: head, exitCode: 0 };
        if (args[0] === 'rev-list') return {
          stdout: args.at(-1) === 'refs/remotes/origin/release/portos...refs/remotes/origin/main' ? '8\t2\n' : '0\t0\n',
          exitCode: 0,
        };
        return runGit(args);
      });
      mock.execGh.mockImplementation(async (args) => {
        if (args[1]?.includes('/compare/')) return JSON.stringify({ status: 'identical', ahead: 0, behind: 0 });
        if (args[1]?.endsWith('/git/ref/heads/main')) return head;
        if (args.includes('repos/example-owner/example-app/merges')) return '';
        return runGh(args);
      });
    });

    it('offers an update when runtime is behind even if fork main and local checkout are current', async () => {
      const status = await getManagedAppRepositorySources(app);
      expect(status.updateAvailable).toBe(true);
      expect(status.sources[0].runtimeBranchVsFork).toEqual({ source: 'main', target: 'release/portos', behind: 2 });
    });

    it('does not infer runtime drift from truncated Git history without a merge base', async () => {
      const original = mock.execGit.getMockImplementation();
      mock.execGit.mockImplementation(args => args[0] === 'merge-base' ? Promise.resolve({ exitCode: 1 }) : original(args));
      const status = await getManagedAppRepositorySources(app);
      expect(status.updateAvailable).toBe(false);
      expect(status.sources[0].runtimeBranchVsFork).toEqual({ source: 'main', target: 'release/portos', behind: null });
    });

    it('does not merge the runtime branch for a standalone fork sync', async () => {
      await syncManagedAppFork(app);
      expect(mock.execGh.mock.calls.at(-1)[0].slice(0, 2)).toEqual(['repo', 'sync']);
    });

    it('syncs first and then merges an exact fork commit into the runtime branch, accepting HTTP 204', async () => {
      await expect(syncManagedAppFork(app, { includeRuntimeBranch: true })).resolves.toMatchObject({
        runtimeMerge: { source: 'main', target: 'release/portos', alreadyUpToDate: true },
      });
      expect(mock.execGh.mock.calls.slice(-3).map(([args]) => args)).toEqual([
        ['repo', 'sync', 'example-owner/example-app', '--source', 'example-org/example-app', '--branch', 'main'],
        ['api', 'repos/example-owner/example-app/git/ref/heads/main', '--jq', '.object.sha'],
        ['api', '--method', 'POST', 'repos/example-owner/example-app/merges',
          '--raw-field', 'base=release/portos', '--raw-field', `head=${head}`],
      ]);
    });

    it('does not send a bad runtime branch name to GitHub', async () => {
      mock.execGit.mockResolvedValueOnce({ stdout: 'refs/heads/portos\n', exitCode: 0 });
      await expect(syncManagedAppFork(app, { includeRuntimeBranch: true })).rejects.toMatchObject({
        status: 400, code: 'FORK_RUNTIME_BRANCH_INVALID',
      });
      expect(mock.execGh.mock.calls.map(([args]) => args[0])).not.toContain('repo');
    });

    it('fails closed if the runtime branch setting could not be read', async () => {
      mock.execGit.mockResolvedValueOnce({ stdout: '', stderr: 'fatal: bad config', exitCode: 1 });
      await expect(syncManagedAppFork(app, { includeRuntimeBranch: true })).rejects.toMatchObject({
        status: 502, code: 'FORK_RUNTIME_BRANCH_UNAVAILABLE',
      });
      expect(mock.execGh.mock.calls.map(([args]) => args[0])).not.toContain('repo');
    });

    it('reports a runtime merge conflict as actionable recovery', async () => {
      const handler = mock.execGh.getMockImplementation();
      mock.execGh.mockImplementation(async args => {
        if (args.includes('repos/example-owner/example-app/merges')) throw new Error('gh: Merge conflict (HTTP 409)');
        return handler(args);
      });
      await expect(syncManagedAppFork(app, { includeRuntimeBranch: true })).rejects.toMatchObject({
        status: 409,
        code: 'FORK_RUNTIME_MERGE_CONFLICT',
        message: expect.stringContaining('Resolve them on a separate branch or pull request'),
      });
    });
  });

  it('reports a fork sync refused for a missing token scope as a credential fix, not a failed sync', async () => {
    const refusal = 'GraphQL: refusing to allow an OAuth App to create or update workflow `.github/workflows/ci.yml` without `workflow` scope';
    const topologyImpl = mock.execGh.getMockImplementation();
    mock.execGh.mockImplementation(async (args, ...rest) => {
      if (args[0] === 'repo' && args[1] === 'sync') throw Object.assign(new Error(refusal), { ghStderr: refusal });
      return topologyImpl ? topologyImpl(args, ...rest) : '';
    });

    await expect(syncManagedAppFork(app)).rejects.toMatchObject({
      status: 403,
      code: 'FORGE_TOKEN_SCOPE_MISSING',
      context: { host: 'github.com', scopes: ['workflow'], command: 'gh auth refresh -h github.com -s workflow' },
    });
  });

  it('uses an explicit upstream remote when forge metadata is unavailable', async () => {
    mock.execGh.mockResolvedValue(null);
    mock.readRemoteUrl.mockResolvedValue('git@github.com:example-org/example-app.git');

    await expect(resolveRepositoryTopology(REPO)).resolves.toMatchObject({
      isFork: true,
      upstream: { fullName: 'example-org/example-app' },
    });
  });

  it('keeps successful forge metadata authoritative over an unrelated upstream remote', async () => {
    mock.readRemoteUrl.mockResolvedValue('git@github.com:example-org/example-app.git');
    mock.execGh.mockResolvedValue(JSON.stringify({
      fullName: 'example-owner/example-app',
      defaultBranch: 'trunk',
      isFork: false,
      parentFullName: null,
      sourceFullName: null,
    }));

    await expect(resolveRepositoryTopology(REPO)).resolves.toMatchObject({
      isFork: false,
      origin: { isUpstream: true },
      upstream: { fullName: 'example-owner/example-app', branch: 'trunk' },
    });
  });

  it('targets the origin GitHub host when syncing an enterprise fork', async () => {
    mock.getOriginInfo.mockResolvedValue({
      ...forkOrigin,
      originUrl: 'git@github.example.com:example-owner/example-app.git',
      host: 'github.example.com',
    });
    mock.execGh.mockImplementation(async (args) => {
      if (args.includes('repos/example-owner/example-app')) {
        return JSON.stringify({
          fullName: 'example-owner/example-app',
          defaultBranch: 'main',
          isFork: true,
          canPush: true,
          parentFullName: 'example-org/example-app',
          parentDefaultBranch: 'main',
          sourceFullName: 'example-org/example-app',
          sourceDefaultBranch: 'main',
        });
      }
      return 'Synced the main branch';
    });

    await syncManagedAppFork(app);

    expect(mock.execGh.mock.calls[0][0]).toEqual(expect.arrayContaining([
      'api', '--hostname', 'github.example.com', 'repos/example-owner/example-app',
    ]));
    expect(mock.execGh.mock.calls.at(-1)[2].env).toMatchObject({ GH_HOST: 'github.example.com' });
  });

  it('preserves upstream intent when canonical discovery is temporarily unavailable', async () => {
    mock.execGh.mockResolvedValue(null);
    mock.readRemoteUrl.mockResolvedValue(null);

    const result = await getManagedAppRepositorySources(app);

    expect(result.issueTargets).toMatchObject({ default: 'upstream', canChoose: false });
    await expect(resolveManagedAppIssueTarget(app)).resolves.toBeNull();
    await expect(resolveManagedAppIssueTarget(app, 'origin')).resolves.toMatchObject({
      role: 'origin',
      fullName: 'example-owner/example-app',
    });
    await expect(syncManagedAppFork(app)).rejects.toMatchObject({
      status: 502,
      code: 'UPSTREAM_UNAVAILABLE',
    });
  });

  it('shares concurrent repository and fork comparison probes for one checkout', async () => {
    // Each response stamps checkedAt independently of the shared probes.
    vi.useFakeTimers({ toFake: ['Date'] });
    const checkedAt = '2026-01-01T00:00:00.000Z';
    vi.setSystemTime(new Date(checkedAt));
    try {
      const results = await Promise.all([
        getManagedAppRepositorySources(app),
        getManagedAppRepositorySources(app),
        getManagedAppRepositorySources(app),
      ]);

      expect(results[0].checkedAt).toBe(checkedAt);
      expect(results[0].sources[0].forkVsUpstream).toMatchObject({ available: true, behind: 2 });
      expect(results[1]).toEqual(results[0]);
      expect(results[2]).toEqual(results[0]);
      expect(mock.execGh.mock.calls.map(([args]) => args[1])).toEqual([
        'repos/example-owner/example-app',
        'repos/example-org/example-app/compare/example-org%3Amain...example-owner%3Amain',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps permission-bearing metadata separate for different checkouts of the same origin', async () => {
    mock.execGh.mockImplementation(async (_args, _timeout, { cwd }) => JSON.stringify({
      fullName: forkOrigin.fullName,
      canPush: cwd === REPO,
    }));

    const [primary, other] = await Promise.all([
      resolveRepositoryTopology(REPO),
      resolveRepositoryTopology('/example/other'),
    ]);

    expect(primary.origin.canPush).toBe(true);
    expect(other.origin.canPush).toBe(false);
    expect(mock.execGh).toHaveBeenCalledTimes(2);
  });

  it('evicts old entries from both repository caches at their size limit', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const read = async index => {
        const fullName = `example-owner/fork-${index}`;
        mock.getOriginInfo.mockResolvedValue({ ...forkOrigin, fullName, repo: `fork-${index}` });
        mock.execGh.mockImplementation(async args => args[1].includes('/compare/')
          ? JSON.stringify({ ahead: 0, behind: 1 })
          : JSON.stringify({ fullName, sourceFullName: 'example-org/example-app', sourceDefaultBranch: `branch-${index}` }));
        await getManagedAppRepositorySources(app);
        vi.setSystemTime(Date.now() + 1);
      };

      for (let index = 0; index <= 256; index++) await read(index);

      mock.execGh.mockClear();
      await read(256);
      expect(mock.execGh).not.toHaveBeenCalled();
      await read(0);
      expect(mock.execGh.mock.calls.map(([args]) => args[1])).toEqual([
        'repos/example-owner/fork-0',
        'repos/example-org/example-app/compare/example-org%3Abranch-0...example-owner%3Abranch-0',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes expired comparisons and retries after a shared failed request', async () => {
    await getManagedAppRepositorySources(app);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 3 * 60_000);
      mock.execGh.mockClear();
      mock.execGh.mockRejectedValueOnce(new Error('GitHub temporarily unavailable'));
      const results = await Promise.all([getManagedAppRepositorySources(app), getManagedAppRepositorySources(app)]);

      expect(results.map(result => result.sources[0].forkVsUpstream.available)).toEqual([false, false]);
      expect(mock.execGh).toHaveBeenCalledTimes(1);
      const retry = await getManagedAppRepositorySources(app);
      expect(retry.sources[0].forkVsUpstream).toMatchObject({ available: true, behind: 2 });
      expect(mock.execGh).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops last-known topology after the metadata retention window', async () => {
    await resolveRepositoryTopology(REPO);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
      mock.execGh.mockRejectedValue(new Error('GitHub temporarily unavailable'));

      await expect(resolveRepositoryTopology(REPO)).resolves.toMatchObject({ available: false, upstream: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reuses the last known upstream when a later GitHub lookup is throttled', async () => {
    const first = await getManagedAppRepositorySources(app);
    expect(first.sources[0].upstream).toMatchObject({ fullName: 'example-org/example-app' });
    const lookups = () => mock.execGh.mock.calls.filter(([args]) => args[1] === 'repos/example-owner/example-app').length;
    expect(lookups()).toBe(1);

    // Inside the fresh window the answer is reused without asking GitHub again.
    await resolveRepositoryTopology(REPO);
    expect(lookups()).toBe(1);

    const compares = () => mock.execGh.mock.calls.filter(([args]) => String(args[1]).includes('/compare/')).length;
    expect(compares()).toBe(1);
    await getManagedAppRepositorySources(app);
    expect(compares()).toBe(1);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 11 * 60_000);
    mock.execGh.mockRejectedValue(Object.assign(new Error('HTTP 403'), { ghStderr: 'HTTP 403: API rate limit exceeded' }));
    const topology = await resolveRepositoryTopology(REPO).finally(() => vi.useRealTimers());
    expect(lookups()).toBe(2);
    expect(topology).toMatchObject({ available: true, isFork: true, error: null, upstream: { fullName: 'example-org/example-app' } });
  });

  it('reports an unanswered upstream lookup apart from a successful origin fetch', async () => {
    mock.execGh.mockRejectedValue(Object.assign(new Error('HTTP 403'), { ghStderr: 'HTTP 403: API rate limit exceeded for user' }));

    const { sources: [primary] } = await getManagedAppRepositorySources(app);

    expect(primary).toMatchObject({
      remoteFresh: true,
      remoteError: null,
      upstream: null,
      upstreamError: expect.stringContaining('rate limit'),
    });
  });
});
