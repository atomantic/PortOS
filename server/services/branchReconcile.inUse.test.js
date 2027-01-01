/**
 * Which unfinished branches branch-reconcile hands to an agent while somebody
 * else may still work on them (#26389), on real Git. Workers outside PortOS
 * leave no record, so only activity in the checkout can tell; every permutation
 * of the pure rule is in branchRetirementDecision.test.js.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execGit } from '../lib/execGit.js';
import { attachBareOrigin, materializeGitRepo, SKIP_HEAVY_INTEGRATION } from '../lib/gitTestRepo.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/paths.js', async importOriginal => makePathsProxy(await importOriginal(), {
  dataRoot: () => lazyTempDataRoot('portos-reconcile-in-use-'),
}));
afterAll(cleanupTempDataRoots);

const injected = vi.hoisted(() => ({ occupied: new Set(), unprobed: new Set(), listings: 0 }));
// lsof is absent on some CI hosts, so a checkout a process sits in is named here.
vi.mock('../lib/processCwdProbe.js', () => {
  const probe = async dir => (injected.unprobed.has(dir) ? null : injected.occupied.has(dir));
  return { createProcessCwdProbe: () => { injected.listings += 1; return probe; }, probeProcessCwdInside: probe,
    hasProcessCwdInside: async dir => await probe(dir) !== false };
});
vi.mock('./branchCompletionPolicy.js', async original => ({ ...await original(), readBranchCompletionPolicies: async () => [], readBranchCompletionHold: async () => null }));
vi.mock('./supersededLedger.js', async original => ({ ...await original(), readVerdictLedger: async () => [] }));
vi.mock('./mergedPrEvidence.js', async original => ({ ...await original(), findMergedPullRequest: async () => { throw new Error('merged-pr-forge-unavailable'); } }));

const { reconcile, describeIdleReconcilePark } = await import('./branchReconcile.js');
const { checkReconcileOwnership } = await import('./cos/cosClaimOwnership.js');

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
// Above every real PID, so the operating system reports no such process.
const DEAD_PID = 2147483646;

describe.skipIf(SKIP_HEAVY_INTEGRATION)('branches somebody still works on (real git)', () => {
  let scratch;
  let repo;

  beforeEach(async () => {
    Object.assign(injected, { occupied: new Set(), unprobed: new Set(), listings: 0 });
    scratch = realpathSync(await mkdtemp(join(tmpdir(), 'portos-reconcile-in-use-')));
    const path = join(scratch, 'repo');
    await mkdir(path);
    await materializeGitRepo(path, { identity: { email: 'test@example.com', name: 'Test' } });
    repo = (await execGit(['rev-parse', '--show-toplevel'], path)).stdout.trim() || path;
    await attachBareOrigin(scratch, repo);
  });
  afterEach(() => rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  const git = (args, cwd = repo, options) => execGit(args, cwd, options);
  /** A clean sibling checkout whose branch holds one commit nobody published. */
  async function unfinished(branch, { name = branch.replaceAll('/', '-'), quietFor } = {}) {
    const path = join(scratch, name);
    await git(['worktree', 'add', '-b', branch, path, 'main']);
    await mkdir(join(path, 'src', 'deep'), { recursive: true });
    await writeFile(join(path, 'src', 'deep', 'work.js'), `${branch}\n`);
    await git(['add', '.'], path);
    await git(['commit', '-m', `feat: ${branch}`], path);
    if (quietFor) await quiet(path, quietFor);
    return path;
  }
  /** Date everything the scan reads in a checkout back by `ms`. */
  async function quiet(path, ms, files = []) {
    const gitDir = (await git(['rev-parse', '--absolute-git-dir'], path)).stdout.trim();
    const then = new Date(Date.now() - ms);
    for (const stamp of [join(gitDir, 'index'), join(gitDir, 'logs', 'HEAD'), path, ...files.map(file => join(path, file))]) await utimes(stamp, then, then);
  }
  const scan = async (agents = []) => {
    const result = await reconcile(repo, { cleanup: false, activeAgentIds: new Set(), claimOwners: { agents, readAgents: async () => agents } });
    return {
      handed: result.inFlight.map(row => `${row.branch} ${row.state}`).sort(),
      held: Object.fromEntries(result.wip.map(row => [row.branch, row.liveOwnerReason])),
      retryAt: Object.fromEntries(result.wip.map(row => [row.branch, row.retryAt])),
      result,
    };
  };
  const inMinutes = iso => Math.round((Date.parse(iso) - Date.now()) / MINUTE);

  it('reconciles idle external harness detached checkouts but retains work and unknown locations (real git)', async () => {
    // All test-owned paths are inside scratch, including the simulated harness home.
    const home = join(scratch, 'home');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    try {
      await writeFile(join(repo, '.gitignore'), 'node_modules\n.env\n');
      await git(['add', '.gitignore']);
      await git(['commit', '-m', 'test: ignored artifacts']);
      const external = join(home, '.gemini', 'antigravity-cli', 'worktrees', 'run-id');
      await mkdir(external, { recursive: true });
      const paths = Object.fromEntries(['clean', 'dirty', 'ignored', 'ignoredNested', 'busy', 'recent', 'unmerged'].map(name => [name, join(external, name)]));
      paths.manual = join(scratch, 'manual');
      for (const path of Object.values(paths)) await git(['worktree', 'add', '--detach', path, 'main']);
      await mkdir(join(repo, 'node_modules'));
      await writeFile(join(repo, 'node_modules', 'cache'), 'generated');
      await symlink(join(repo, 'node_modules'), join(paths.clean, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
      await mkdir(join(paths.ignoredNested, 'node_modules'));
      await writeFile(join(paths.ignoredNested, 'node_modules', '.env'), 'synthetic ignored data');
      await writeFile(join(paths.dirty, 'notes.txt'), 'edit');
      await writeFile(join(paths.ignored, '.env'), 'synthetic data');
      injected.occupied.add(paths.busy);
      await git(['commit', '--allow-empty', '-m', 'unmerged detached work'], paths.unmerged);
      for (const [name, path] of Object.entries(paths)) await quiet(path, name === 'recent' ? HOUR : 48 * HOUR);
      const result = await reconcile(repo, { cleanup: true, activeAgentIds: new Set(), claimOwners: { agents: [], readAgents: async () => [] } });
      expect(result.cleaned).toContain(paths.clean);
      expect(result.detachedWorktrees).toEqual(expect.arrayContaining([
        expect.objectContaining({ path: paths.dirty, reason: 'worktree-dirty' }),
        expect.objectContaining({ path: paths.ignored, reason: 'worktree-dirty' }),
        expect.objectContaining({ path: paths.ignoredNested, reason: 'worktree-dirty' }),
        expect.objectContaining({ path: paths.busy, reason: 'checkout-process-active' }),
        expect.objectContaining({ path: paths.recent, reason: 'checkout-recently-touched' }),
        expect.objectContaining({ path: paths.manual, reason: 'worktree-unmanaged-location' }),
      ]));
      expect(result.worktreeInventory).toContainEqual(expect.objectContaining({ path: paths.unmerged, reason: 'worktree-detached-head-not-verified' }));
      const worktrees = (await git(['worktree', 'list', '--porcelain'])).stdout;
      for (const [name, path] of Object.entries(paths)) {
        if (name === 'clean') expect(worktrees).not.toContain(path);
        else expect(worktrees).toContain(path);
      }
      const manual = await reconcile(repo, { manualReconcile: true, activeAgentIds: new Set(), claimOwners: { agents: [], readAgents: async () => [] } });
      expect(manual.cleaned.sort()).toEqual([paths.manual, paths.recent].sort());
      expect(manual.worktreeInventory.map(tree => tree.path).sort()).toEqual(
        [paths.busy, paths.dirty, paths.ignored, paths.ignoredNested, paths.unmerged].sort());
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('hands off unowned external branches and removes only integrated, inactive checkouts on an explicit run', async () => {
    const recent = await unfinished('outside/recent');
    const occupied = await unfinished('outside/busy');
    injected.occupied.add(occupied);
    const paths = {};
    for (const name of ['edit', 'integrated', 'locked', 'working', 'owner']) {
      paths[name] = join(scratch, name);
      await git(['worktree', 'add', '-b', 'outside/' + name, paths[name], 'main']);
    }
    await git(['worktree', 'lock', paths.locked]);
    injected.occupied.add(paths.working);
    await writeFile(join(paths.edit, 'notes.txt'), 'unfinished');
    await writeFile(join(paths.edit, 'package-lock.json'), '{}');
    const agents = [{ id: 'agent-owner', status: 'running', workspacePath: paths.owner }];
    const result = await reconcile(repo, { manualReconcile: true, activeAgentIds: new Set(['owner']),
      claimOwners: { agents, readAgents: async () => agents } });
    expect(result.inFlight.map(row => [row.branch, row.state])).toEqual([
      ['outside/edit', 'ABANDONED_WIP'], ['outside/recent', 'NEEDS_PR'],
    ]);
    expect(result.inFlight[0].dirtyPaths).toContain('package-lock.json');
    expect(result.cleaned).toEqual(['outside/integrated']);
    expect(result.worktreeInventory.map(tree => tree.path).sort()).toEqual(
      [recent, occupied, paths.edit, paths.locked, paths.working, paths.owner].sort());
    expect((await git(['status', '--porcelain'], paths.edit)).stdout).toContain('notes.txt');
    expect((await git(['branch', '--list', 'outside/integrated'])).stdout).toBe('');
  });

  it('holds an active checkout with the time to ask again, and hands the same branch over once it is quiet', async () => {
    const recent = await unfinished('feat/recent');
    await quiet(recent, 10 * MINUTE);
    const edited = await unfinished('feat/edited', { quietFor: 5 * HOUR });
    await writeFile(join(edited, 'src', 'deep', 'work.js'), 'an edit no index or directory shows\n');
    const occupied = await unfinished('feat/occupied', { quietFor: 72 * HOUR });
    injected.occupied.add(occupied);
    const unprobed = await unfinished('feat/unprobed', { quietFor: 5 * HOUR });
    injected.unprobed.add(unprobed);
    await unfinished('feat/quiet', { quietFor: 2 * HOUR });

    const first = await scan();
    // An uncommitted edit in a checkout without an owner record never went to an agent.
    expect(first.handed).toEqual(['feat/quiet NEEDS_PR']);
    expect(first.held).toMatchObject({ 'feat/recent': 'checkout-recently-touched',
      'feat/occupied': 'checkout-process-active', 'feat/unprobed': 'checkout-process-unverified' });
    expect(inMinutes(first.retryAt['feat/recent'])).toBe(50);
    expect(inMinutes(first.retryAt['feat/occupied'])).toBe(60);
    // One listing answered for every checkout of the scan.
    expect(injected.listings).toBe(1);

    // The page names the hold and its time, and the park ends at the earliest one.
    const park = describeIdleReconcilePark([], first.result.wip, { wip: first.result.wip, worktreeInventory: first.result.worktreeInventory });
    expect(park.remaining).toContainEqual(expect.objectContaining({ branch: 'feat/recent', reason: 'checkout-recently-touched',
      inUse: true, retryAt: first.retryAt['feat/recent'] }));
    expect(park.notLaterThan).toBe(first.retryAt['feat/recent']);

    // Looking is not activity: a second scan reports the same end of the hold.
    const second = await scan();
    expect(Math.abs(Date.parse(second.retryAt['feat/recent']) - Date.parse(first.retryAt['feat/recent']))).toBeLessThan(1000);

    await quiet(recent, HOUR + MINUTE);
    injected.occupied.clear();
    expect((await scan()).handed).toEqual(['feat/occupied NEEDS_PR', 'feat/quiet NEEDS_PR', 'feat/recent NEEDS_PR']);
  });

  it('hands over the unfinished work of an ended PortOS run at once, unless somebody took it up later', async () => {
    const path = await unfinished('cos/task-1/agent-done', { name: 'agent-done' });
    const file = join('src', 'deep', 'work.js');
    await writeFile(join(path, file), 'unfinished\n');
    const ended = ago => [{ id: 'agent-done', status: 'completed', completedAt: new Date(Date.now() - ago).toISOString(),
      metadata: { sourceWorkspace: repo, workspacePath: path } }];
    expect((await scan(ended(MINUTE))).handed).toEqual(['cos/task-1/agent-done ABANDONED_WIP']);

    // The run ended three hours ago and only a nested file changed since.
    await quiet(path, 3 * HOUR);
    const taken = await scan(ended(3 * HOUR));
    expect(taken.handed).toEqual([]);
    expect(taken.held).toEqual({ 'cos/task-1/agent-done': 'checkout-recently-touched' });

    // A directory named like an agent's, with no record, waits like any other.
    expect((await scan()).held).toEqual({ 'cos/task-1/agent-done': 'checkout-recently-touched' });
    await quiet(path, 2 * HOUR, [file]);
    expect((await scan()).handed).toEqual(['cos/task-1/agent-done ABANDONED_WIP']);

    // A deleted file leaves only the directory that held it as evidence.
    await unlink(join(path, file));
    expect((await scan()).held).toEqual({ 'cos/task-1/agent-done': 'checkout-recently-touched' });
  });

  it('lets a lock expire with the process it names, and keeps one that names none', async () => {
    const lock = async (branch, reason) => git(['worktree', 'lock', ...(reason ? ['--reason', reason] : []), await unfinished(branch, { quietFor: 2 * HOUR })]);
    await lock('feat/lock-dead', `outside agent (pid ${DEAD_PID})`);
    await lock('feat/lock-live', `outside agent (pid ${process.pid})`);
    await lock('feat/lock-person', 'keep for the demo');
    await lock('feat/lock-bare');
    const { handed, held } = await scan();
    expect(handed).toEqual(['feat/lock-dead NEEDS_PR']);
    expect(held).toEqual({ 'feat/lock-live': 'worktree-locked', 'feat/lock-person': 'worktree-locked', 'feat/lock-bare': 'worktree-locked' });
  });

  it('dates a branch without a checkout by the commit at its tip', async () => {
    const tree = (await git(['rev-parse', 'main^{tree}'])).stdout.trim();
    const branchCommittedAgo = async (branch, ms) => {
      const env = { ...process.env, GIT_COMMITTER_DATE: `${Math.round((Date.now() - ms) / 1000)} +0000` };
      const sha = (await git(['commit-tree', tree, '-p', 'main', '-m', branch], repo, { env })).stdout.trim();
      await git(['branch', branch, sha]);
    };
    await branchCommittedAgo('feat/pushed-now', 5 * MINUTE);
    await branchCommittedAgo('feat/pushed-before', 2 * HOUR);
    const { handed, held, retryAt } = await scan();
    expect(handed).toEqual(['feat/pushed-before NEEDS_PR']);
    expect(held).toEqual({ 'feat/pushed-now': 'branch-recently-committed' });
    expect(inMinutes(retryAt['feat/pushed-now'])).toBe(55);
  });

  it('refuses the recheck of a branch that became active after the scan', async () => {
    const path = await unfinished('feat/taken', { quietFor: 2 * HOUR });
    expect((await scan()).handed).toEqual(['feat/taken NEEDS_PR']);
    const recheck = () => checkReconcileOwnership({ appId: 'app-1', branch: 'feat/taken', worktreePath: path }, {
      getAppById: async () => ({ id: 'app-1', repoPath: repo }), getAgents: async () => [], getActiveAgentIds: () => [],
    });
    expect(await recheck()).toEqual({ admitted: true });
    await git(['commit', '--allow-empty', '-m', 'somebody goes on'], path);
    expect(await recheck()).toMatchObject({ admitted: false, reason: 'checkout-recently-touched', retryAt: expect.any(String) });
  });
});
