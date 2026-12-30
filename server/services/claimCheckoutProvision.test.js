import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, realpathSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { execGit } from '../lib/execGit.js';
import { PATHS } from '../lib/fileUtils.js';
import { claimCheckoutIntact, provisionClaimCheckout, serverClaimCheckoutBranch } from './claimCheckoutProvision.js';
import { removeUnregisteredWorktreeResidue } from './worktree/remove.js';

const app = { id: 'app-fixture', name: 'Fixture App' };
const IDENTITY = ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false'];

let scratch;
let repo;
let worktreesRoot;
// The agent-cut claim flow's own path, so both producers name one directory.
const claimDir = () => join(worktreesRoot, 'claim-fixture-app-appfixtu-issue-42');

beforeEach(async () => {
  scratch = realpathSync(await mkdtemp(join(tmpdir(), 'portos-claim-provision-')));
  const origin = join(scratch, 'origin.git');
  repo = join(scratch, 'repo');
  worktreesRoot = join(scratch, 'worktrees');
  await execGit(['init', '--bare', '-b', 'main', origin], scratch);
  await execGit(['clone', origin, repo], scratch);
  await writeFile(join(repo, 'README.md'), 'fixture\n');
  await execGit([...IDENTITY, 'add', 'README.md'], repo);
  await execGit([...IDENTITY, 'commit', '-m', 'init'], repo);
  await execGit(['push', 'origin', 'HEAD:main'], repo);
  await execGit(['remote', 'set-head', 'origin', 'main'], repo);
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const pnpmLock = version => `lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      example:\n        specifier: ^${version}\n        version: ${version}\n`;
const npmLock = (version, root = {}) => JSON.stringify({
  lockfileVersion: 3,
  packages: { ...root, 'node_modules/example': { version } },
});

describe('provisionClaimCheckout', () => {
  it('cuts the claim branch from the fetched default branch at the agent-cut claim path', async () => {
    // Origin moved after the clone; the checkout must start from the fetched tip.
    const other = join(scratch, 'other');
    await execGit(['clone', join(scratch, 'origin.git'), other], scratch);
    await writeFile(join(other, 'NEW.md'), 'new\n');
    await execGit([...IDENTITY, 'add', 'NEW.md'], other);
    await execGit([...IDENTITY, 'commit', '-m', 'advance'], other);
    await execGit(['push', 'origin', 'HEAD:main'], other);
    const tip = (await execGit(['rev-parse', 'HEAD'], other)).stdout.trim();

    const result = await provisionClaimCheckout({ app, sourceWorkspace: repo, branch: 'claim/issue-42', worktreesRoot });

    const worktreePath = claimDir();
    expect(result).toEqual({ claimCheckout: { repoPath: repo, worktreePath, branchName: 'claim/issue-42', baseBranch: 'main', dependencies: [{ path: 'node_modules', status: 'absent' }] } });
    expect((await execGit(['rev-parse', '--abbrev-ref', 'HEAD'], worktreePath)).stdout.trim()).toBe('claim/issue-42');
    expect((await execGit(['rev-parse', 'HEAD'], worktreePath)).stdout.trim()).toBe(tip);
    // --no-track: nothing pushes to main by accident from the claim branch.
    const upstream = await execGit(['rev-parse', '--abbrev-ref', '@{u}'], worktreePath, { ignoreExitCode: true });
    expect(upstream.exitCode).not.toBe(0);
  });

  it.each([
    ['pnpm', 'matching', 'linked-match'],
    ['pnpm', 'stale', 'stale'],
    ['pnpm', 'missing receipt', 'unverified'],
    ['pnpm', 'absent', 'absent'],
    ['npm', 'matching', 'linked-match'],
    ['npm', 'stale root range', 'stale'],
    ['npm', 'stale', 'stale'],
  ])('checks the %s root lockfile before linking a %s install', async (manager, receiptState, expectedStatus) => {
    const pnpm = manager === 'pnpm';
    const filename = pnpm ? 'pnpm-lock.yaml' : 'package-lock.json';
    const receiptPath = join(repo, 'node_modules', pnpm ? '.pnpm/lock.yaml' : '.package-lock.json');
    const wanted = (version, range = `^${version}`) => pnpm ? pnpmLock(version) : npmLock(version, {
      '': { name: 'fixture', dependencies: { example: range } },
      'node_modules/platform-optional': { version: '1.0.0', optional: true },
    });
    const installVersion = ['matching', 'stale root range'].includes(receiptState) ? '2.0.0' : '1.0.0';
    const installRange = receiptState === 'stale root range' ? '2.0.0' : `^${installVersion}`;
    const receipt = pnpm ? pnpmLock(installVersion) : npmLock(installVersion);
    if (receiptState !== 'absent') await mkdir(join(repo, 'node_modules', '.pnpm'), { recursive: true });
    await mkdir(join(repo, 'client', 'node_modules'), { recursive: true });
    await writeFile(join(repo, 'client', 'package.json'), '{}');
    await writeFile(join(repo, filename), wanted('2.0.0'));
    await execGit([...IDENTITY, 'add', filename, 'client/package.json'], repo);
    await execGit([...IDENTITY, 'commit', '-m', 'add lockfile'], repo);
    await execGit(['push', 'origin', 'HEAD:main'], repo);
    // A matching lockfile in the primary checkout cannot justify linking into
    // a claim whose fetched branch wants a different dependency version.
    await writeFile(join(repo, filename), wanted(installVersion, installRange));
    const hasReceipt = !['absent', 'missing receipt'].includes(receiptState);
    if (hasReceipt) await writeFile(receiptPath, receipt);

    const { claimCheckout } = await provisionClaimCheckout({ app, sourceWorkspace: repo, branch: 'claim/issue-42', worktreesRoot });

    const root = join(claimDir(), 'node_modules');
    const child = join(claimDir(), 'client', 'node_modules');
    expect(claimCheckout.dependencies).toContainEqual(expect.objectContaining({ path: 'node_modules', status: expectedStatus }));
    if (receiptState === 'matching') {
      expect(realpathSync(root)).toBe(realpathSync(join(repo, 'node_modules')));
      expect(realpathSync(child)).toBe(realpathSync(join(repo, 'client', 'node_modules')));
    } else {
      expect(claimCheckout.dependencies).toEqual([{ path: 'node_modules', status: expectedStatus, manager, hasInstalledChildren: true }]);
      expect(existsSync(root)).toBe(false);
      expect(existsSync(child)).toBe(false);
    }
    if (hasReceipt) expect(await readFile(receiptPath, 'utf8')).toBe(receipt);
  });

  it('refuses, creating nothing, when the claim branch already exists on origin', async () => {
    await execGit(['push', 'origin', 'HEAD:refs/heads/claim/issue-42'], repo);
    const result = await provisionClaimCheckout({ app, sourceWorkspace: repo, branch: 'claim/issue-42', worktreesRoot });
    expect(result.refused).toMatch(/already exists on origin/);
    // A collision needs a person or the owning run, never a timed retry.
    expect(result.transient).toBeUndefined();
    expect(existsSync(claimDir())).toBe(false);
  });

  it('reclaims the target path after Git dropped its registration and marker', async () => {
    const path = claimDir();
    await execGit(['worktree', 'add', '--detach', path, 'HEAD'], repo);
    await execGit(['worktree', 'remove', path], repo);
    await mkdir(path);
    await writeFile(join(path, 'cache.txt'), 'leftover cache');

    const result = await provisionClaimCheckout({ app, sourceWorkspace: repo, branch: 'claim/issue-42', worktreesRoot });

    expect(result.claimCheckout?.worktreePath).toBe(path);
    expect(existsSync(join(path, 'cache.txt'))).toBe(false);
    expect((await execGit(['branch', '--show-current'], path)).stdout.trim()).toBe('claim/issue-42');
  });

  // A removal that stops on `Directory not empty` can drop the registration
  // while the `.git` file survives.
  async function leaveStaleCheckout(path) {
    await execGit(['worktree', 'add', '--detach', path, 'HEAD'], repo);
    await rm(join(repo, '.git', 'worktrees', basename(path)), { recursive: true });
  }

  it('reclaims the target path when the surviving .git file points at a dropped registration', async () => {
    const path = claimDir();
    await leaveStaleCheckout(path);
    await writeFile(join(path, 'cache.txt'), 'leftover cache');

    const result = await provisionClaimCheckout({ app, sourceWorkspace: repo, branch: 'claim/issue-42', worktreesRoot });

    expect(result.claimCheckout?.worktreePath).toBe(path);
    expect(existsSync(join(path, 'cache.txt'))).toBe(false);
    expect((await execGit(['branch', '--show-current'], path)).stdout.trim()).toBe('claim/issue-42');
  });

  // Each marker is one a removal must not mistake for its own leftover.
  const gone = (...parts) => `gitdir: ${join(...parts)}\n`;
  it.each([
    ['its target exists', async () => {
      // A real registration elsewhere: a hand-made admin directory would be pruned.
      await execGit(['worktree', 'add', '--detach', join(scratch, 'live'), 'HEAD'], repo);
      return gone(repo, '.git', 'worktrees', 'live');
    }],
    ['it points into another repository', async () => {
      const other = join(scratch, 'foreign');
      await execGit(['init', '-b', 'main', other], scratch);
      return gone(other, '.git', 'worktrees', 'dropped');
    }],
    ['it points deeper than a direct admin directory', () => gone(repo, '.git', 'worktrees', 'a', 'b')],
    ['it points at the common directory itself', () => gone(repo, '.git', 'missing')],
    ['it is unparseable', () => 'not a gitdir pointer\n'],
    ['it is empty', () => ''],
  ])('preserves a checkout whose .git file is kept because %s', async (_reason, marker) => {
    const path = claimDir();
    await mkdir(path, { recursive: true });
    await writeFile(join(path, '.git'), await marker());
    await writeFile(join(path, 'keep.txt'), 'preserve me');

    const result = await provisionClaimCheckout({ app, sourceWorkspace: repo, branch: 'claim/issue-42', worktreesRoot });

    expect(result.refused).toMatch(/already exists or could not be cleared/);
    expect(await readFile(join(path, 'keep.txt'), 'utf8')).toBe('preserve me');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('preserves a checkout whose .git file is unreadable', async () => {
    const path = claimDir();
    await leaveStaleCheckout(path);
    await chmod(join(path, '.git'), 0o000);

    const result = await provisionClaimCheckout({ app, sourceWorkspace: repo, branch: 'claim/issue-42', worktreesRoot });

    expect(result.refused).toMatch(/already exists or could not be cleared/);
    expect(existsSync(join(path, 'README.md'))).toBe(true);
  });

  it('preserves a still-registered checkout even when its .git file looks stale', async () => {
    const path = claimDir();
    await execGit(['worktree', 'add', '--detach', path, 'HEAD'], repo);
    await writeFile(join(path, '.git'), gone(repo, '.git', 'worktrees', 'dropped'));

    const result = await provisionClaimCheckout({ app, sourceWorkspace: repo, branch: 'claim/issue-42', worktreesRoot });

    expect(result.refused).toMatch(/already exists or could not be cleared/);
    expect(existsSync(join(path, 'README.md'))).toBe(true);
  });

  it('leaves a stale checkout outside the managed root untouched', async () => {
    const path = join(scratch, 'elsewhere');
    await leaveStaleCheckout(path);

    expect(await removeUnregisteredWorktreeResidue(repo, path, { worktreesRoot })).toBe(false);
    expect(existsSync(join(path, 'README.md'))).toBe(true);
  });

  it.each(['registered', 'git-marked', 'claim ref exists'])('preserves an occupied path when %s', async (state) => {
    const path = claimDir();
    if (state === 'registered') {
      await execGit(['worktree', 'add', '--detach', path, 'HEAD'], repo);
      await rm(join(path, '.git'));
    } else {
      await mkdir(path, { recursive: true });
      if (state === 'git-marked') await mkdir(join(path, '.git'));
      else await execGit(['branch', 'next/issue-42'], repo);
    }
    const keep = join(path, 'keep.txt');
    await writeFile(keep, 'preserve me');

    const result = await provisionClaimCheckout({ app, sourceWorkspace: repo, branch: 'claim/issue-42', worktreesRoot });

    expect(result.refused).toMatch(/already exists/);
    expect(await readFile(keep, 'utf8')).toBe('preserve me');
    expect((await execGit(['branch', '--list', 'claim/issue-42'], repo)).stdout.trim()).toBe('');
  });

  // A failed `-b` add used to leave the branch and directory behind, so every
  // later attempt refused on "already exists" and the issue was stuck.
  it('rolls back a failed add so the issue can be claimed again', async () => {
    const hook = join(repo, '.git', 'hooks', 'post-checkout');
    await writeFile(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const failed = await provisionClaimCheckout({ app, sourceWorkspace: repo, branch: 'claim/issue-42', worktreesRoot });
    expect(failed.refused).toMatch(/^git worktree add failed/);
    expect(existsSync(claimDir())).toBe(false);
    expect((await execGit(['branch', '--list', 'claim/issue-42'], repo)).stdout.trim()).toBe('');
    expect((await execGit(['worktree', 'list', '--porcelain'], repo)).stdout).not.toContain('claim-fixture-app');

    await rm(hook);
    const retried = await provisionClaimCheckout({ app, sourceWorkspace: repo, branch: 'claim/issue-42', worktreesRoot });
    expect(retried.claimCheckout?.worktreePath).toBe(claimDir());
  });

  it('provisions claims for one repository that start together after origin moved', async () => {
    const other = join(scratch, 'other');
    await execGit(['clone', join(scratch, 'origin.git'), other], scratch);
    await writeFile(join(other, 'NEW.md'), 'new\n');
    await execGit([...IDENTITY, 'add', 'NEW.md'], other);
    await execGit([...IDENTITY, 'commit', '-m', 'advance'], other);
    await execGit(['push', 'origin', 'HEAD:main'], other);
    const tip = (await execGit(['rev-parse', 'HEAD'], other)).stdout.trim();

    const results = await Promise.all([42, 43, 44].map(issue =>
      provisionClaimCheckout({ app, sourceWorkspace: repo, branch: `claim/issue-${issue}`, worktreesRoot })));

    for (const result of results) {
      expect(result.refused).toBeUndefined();
      expect((await execGit(['rev-parse', 'HEAD'], result.claimCheckout.worktreePath)).stdout.trim()).toBe(tip);
    }
  });

  it('marks an unreadable origin as a transient refusal that names git\'s error', async () => {
    await execGit(['remote', 'set-url', 'origin', join(scratch, 'missing.git')], repo);
    const result = await provisionClaimCheckout({ app, sourceWorkspace: repo, branch: 'claim/issue-42', worktreesRoot });
    expect(result.transient).toBe(true);
    expect(result.refused).toMatch(/^fetching origin\/main failed \(.+\)$/);
    expect(existsSync(claimDir())).toBe(false);
  });

  it('refuses when the claim branch already exists locally', async () => {
    await execGit(['branch', 'claim/issue-42'], repo);
    const result = await provisionClaimCheckout({ app, sourceWorkspace: repo, branch: 'claim/issue-42', worktreesRoot });
    expect(result.refused).toMatch(/already exists locally/);
    expect(existsSync(claimDir())).toBe(false);
  });

  it.each(['next/issue-42', 'cos/sys-claim/issue-42/agent-abc'])('refuses when a sibling documented claim ref %s exists locally', async (ref) => {
    await execGit(['branch', ref], repo);
    const result = await provisionClaimCheckout({ app, sourceWorkspace: repo, branch: 'claim/issue-42', worktreesRoot });
    expect(result.refused).toBe(`${ref} already exists locally`);
    expect(existsSync(claimDir())).toBe(false);
  });

  it.each(['next/issue-42', 'cos/sys-claim/issue-42/agent-abc'])('refuses when a sibling documented claim ref %s exists on origin', async (ref) => {
    await execGit(['push', 'origin', `HEAD:refs/heads/${ref}`], repo);
    const result = await provisionClaimCheckout({ app, sourceWorkspace: repo, branch: 'claim/issue-42', worktreesRoot });
    expect(result.refused).toBe(`${ref} already exists on origin`);
    expect(existsSync(claimDir())).toBe(false);
  });

  it('skips root lockfile verification without throwing when app is null or sourceWorkspace is PATHS.root', async () => {
    await mkdir(join(repo, 'node_modules', '.pnpm'), { recursive: true });
    await writeFile(join(repo, 'pnpm-lock.yaml'), pnpmLock('2.0.0'));
    await execGit([...IDENTITY, 'add', 'pnpm-lock.yaml'], repo);
    await execGit([...IDENTITY, 'commit', '-m', 'add lockfile'], repo);
    await execGit(['push', 'origin', 'HEAD:main'], repo);
    await writeFile(join(repo, 'node_modules', '.pnpm', 'lock.yaml'), pnpmLock('1.0.0'));

    const nullApp = await provisionClaimCheckout({ app: null, sourceWorkspace: repo, branch: 'claim/issue-42', worktreesRoot });
    expect(nullApp.refused).toBeUndefined();
    expect(nullApp.claimCheckout.worktreePath).toBe(join(worktreesRoot, 'claim-app-issue-42'));
    expect(nullApp.claimCheckout.dependencies).toEqual([{ path: 'node_modules', status: 'linked' }]);

    const origRoot = PATHS.root;
    PATHS.root = repo;
    try {
      const rootCheckout = await provisionClaimCheckout({ app: { id: 'other' }, sourceWorkspace: repo, branch: 'claim/issue-43', worktreesRoot });
      expect(rootCheckout.refused).toBeUndefined();
      expect(rootCheckout.claimCheckout.dependencies).toEqual([{ path: 'node_modules', status: 'linked' }]);
    } finally {
      PATHS.root = origRoot;
    }

    const managedApp = await provisionClaimCheckout({ app: { id: 'other' }, sourceWorkspace: repo, branch: 'claim/issue-44', worktreesRoot });
    expect(managedApp.refused).toBeUndefined();
    expect(managedApp.claimCheckout.dependencies).toEqual([
      expect.objectContaining({ path: 'node_modules', status: 'stale', manager: 'pnpm' }),
    ]);
  });
});

describe('provisionClaimCheckout taking over an earlier run\'s leftovers', () => {
  const branch = 'claim/issue-42';
  // The run that left the branch ended just now, so its activity is no hold.
  const ended = (claimBranch = branch) => ({ id: 'agent-old', status: 'completed', completedAt: new Date().toISOString(), metadata: { sourceWorkspace: repo, claimBranch } });
  const takeOver = (agents = [ended()]) => provisionClaimCheckout({
    app, sourceWorkspace: repo, branch, worktreesRoot, takeOver: true,
    takeoverDeps: { getAgents: async () => agents, getActiveAgentIds: () => [] },
  });
  const commit = async (cwd, file) => {
    await writeFile(join(cwd, file), 'partial work\n');
    await execGit([...IDENTITY, 'add', file], cwd);
    await execGit([...IDENTITY, 'commit', '-m', `add ${file}`], cwd);
  };
  const head = async cwd => (await execGit(['rev-parse', 'HEAD'], cwd)).stdout.trim();
  const currentBranch = async cwd => (await execGit(['branch', '--show-current'], cwd)).stdout.trim();

  it('continues in the leftover checkout with its commits and uncommitted changes', async () => {
    await execGit(['worktree', 'add', '-b', branch, claimDir(), 'HEAD'], repo);
    await commit(claimDir(), 'done.txt');
    await writeFile(join(claimDir(), 'draft.txt'), 'uncommitted\n');
    const tip = await head(claimDir());

    const { claimCheckout } = await takeOver();

    expect(claimCheckout).toMatchObject({ worktreePath: claimDir(), branchName: branch, takeover: { from: branch, reused: true } });
    expect(await head(claimDir())).toBe(tip);
    expect(await readFile(join(claimDir(), 'draft.txt'), 'utf8')).toBe('uncommitted\n');
  });

  it('checks out a leftover branch whose checkout directory is gone', async () => {
    const path = join(worktreesRoot, 'claim-old-name-issue-42');
    await execGit(['worktree', 'add', '-b', branch, path, 'HEAD'], repo);
    await commit(path, 'done.txt');
    await rm(path, { recursive: true });

    const { claimCheckout } = await takeOver();

    expect(claimCheckout).toMatchObject({ worktreePath: claimDir(), takeover: { from: branch, reused: false } });
    expect(existsSync(join(claimDir(), 'done.txt'))).toBe(true);
  });

  it('continues a branch that only origin has', async () => {
    const other = join(scratch, 'other');
    await execGit(['clone', join(scratch, 'origin.git'), other], scratch);
    await commit(other, 'done.txt');
    await execGit(['push', 'origin', `HEAD:refs/heads/${branch}`], other);

    const { claimCheckout } = await takeOver();

    expect(claimCheckout.takeover).toMatchObject({ from: branch, reused: false });
    expect(await head(claimDir())).toBe(await head(other));
  });

  it('continues a sibling claim ref on the claim branch and leaves its checkout alone', async () => {
    const sibling = 'cos/sys-claim/issue-42/agent-old';
    const path = join(worktreesRoot, 'agent-old');
    await execGit(['worktree', 'add', '-b', sibling, path, 'HEAD'], repo);
    await commit(path, 'done.txt');

    const { claimCheckout } = await takeOver([ended(sibling)]);

    expect(claimCheckout.takeover).toMatchObject({ from: sibling, earlierCheckout: path, reused: false });
    expect(await currentBranch(claimDir())).toBe(branch);
    expect(await head(claimDir())).toBe(await head(path));
    expect(await currentBranch(path)).toBe(sibling);
  });

  it('continues a sibling from origin when its local copy is behind', async () => {
    const sibling = 'next/issue-42';
    await execGit(['branch', sibling], repo);
    const other = join(scratch, 'other');
    await execGit(['clone', join(scratch, 'origin.git'), other], scratch);
    await commit(other, 'pushed.txt');
    await execGit(['push', 'origin', `HEAD:refs/heads/${sibling}`], other);
    await takeOver([ended(sibling)]);
    expect(await head(claimDir())).toBe(await head(other));
  });

  it('never points the agent at uncommitted files in an unmanaged checkout', async () => {
    const path = join(scratch, 'personal');
    await execGit(['worktree', 'add', '-b', 'next/issue-42', path, 'HEAD'], repo);
    await writeFile(join(path, 'private.txt'), 'mine\n');
    const { claimCheckout } = await takeOver([ended('next/issue-42')]);
    expect(claimCheckout.takeover.earlierCheckout).toBeNull();
    expect(existsSync(join(claimDir(), 'private.txt'))).toBe(false);
  });

  it('notices a checkout that was removed or moved to another branch', async () => {
    await execGit(['worktree', 'add', '-b', branch, claimDir(), 'HEAD'], repo);
    const { claimCheckout } = await takeOver();
    expect(await claimCheckoutIntact(claimCheckout)).toBe(true);
    await execGit(['switch', '-c', 'something-else'], claimDir());
    expect(await claimCheckoutIntact(claimCheckout)).toBe(false);
    await rm(claimDir(), { recursive: true });
    expect(await claimCheckoutIntact(claimCheckout)).toBe(false);
  });

  it('waits while a live run owns the branch', async () => {
    await execGit(['worktree', 'add', '-b', branch, claimDir(), 'HEAD'], repo);
    const result = await takeOver([{ ...ended(), status: 'running', completedAt: undefined }]);
    expect(result).toMatchObject({ transient: true, inUse: true, refused: expect.stringContaining('another PortOS run is working on it') });
  });

  it('waits, with a time to ask again, while an unknown worker changed the checkout recently', async () => {
    await execGit(['worktree', 'add', '-b', branch, claimDir(), 'HEAD'], repo);
    const result = await takeOver([]);
    expect(result).toMatchObject({ transient: true, inUse: true });
    expect(Date.parse(result.retryAt)).toBeGreaterThan(Date.now());
  });

  it('waits while another machine pushes commits the local branch lacks', async () => {
    await execGit(['branch', branch], repo);
    const other = join(scratch, 'other');
    await execGit(['clone', join(scratch, 'origin.git'), other], scratch);
    await commit(other, 'elsewhere.txt');
    await execGit(['push', 'origin', `HEAD:refs/heads/${branch}`], other);
    expect(await takeOver([])).toMatchObject({ transient: true, inUse: true });
    expect(existsSync(claimDir())).toBe(false);
  });

  it('refuses a claim branch checked out outside the managed worktrees', async () => {
    const path = join(scratch, 'personal');
    await execGit(['worktree', 'add', '-b', branch, path, 'HEAD'], repo);
    const result = await takeOver();
    expect(result.refused).toContain('which PortOS does not manage');
    expect(result.transient).toBeUndefined();
    expect(await currentBranch(path)).toBe(branch);
  });

  it('keeps the leftover branch when its checkout cannot be added', async () => {
    await execGit(['branch', branch], repo);
    await writeFile(join(repo, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    expect((await takeOver()).refused).toMatch(/^git worktree add failed/);
    expect((await execGit(['branch', '--list', branch], repo)).stdout).toContain(branch);
  });
});

describe('serverClaimCheckoutBranch', () => {
  it('names the branch only for a flagged claim pinned to an issue number', () => {
    const task = (metadata) => ({ metadata: { claimFlow: true, claimTarget: '42', ...metadata } });
    expect(serverClaimCheckoutBranch(task({ claimServerCheckout: true }))).toBe('claim/issue-42');
    expect(serverClaimCheckoutBranch(task({ claimServerCheckout: 'true' }))).toBe('claim/issue-42');
    expect(serverClaimCheckoutBranch(task({}))).toBeNull();
    expect(serverClaimCheckoutBranch(task({ claimServerCheckout: true, claimTarget: 'PROJ-12' }))).toBeNull();
    expect(serverClaimCheckoutBranch({ metadata: { claimServerCheckout: true, claimTarget: '42' } })).toBeNull();
  });
});
