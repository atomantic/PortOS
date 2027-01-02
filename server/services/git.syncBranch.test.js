import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const observation = vi.hoisted(() => ({ commands: [], beforePull: null, afterPull: null, pullOverride: null, pullExitCode: null }));
vi.mock('../lib/execGit.js', async importOriginal => {
  const actual = await importOriginal();
  return {
    ...actual,
    execGit: async (...args) => {
      observation.commands.push(args[0]);
      if (args[0][0] === 'pull') await observation.beforePull?.();
      const result = await actual.execGit(...args);
      if (args[0][0] === 'pull') {
        observation.pullExitCode = result.exitCode;
        await observation.afterPull?.();
        return observation.pullOverride ?? result;
      }
      return result;
    }
  };
});
import { execGit } from '../lib/execGit.js';
import { makeGitSandbox, destroyGitSandbox, SKIP_HEAVY_INTEGRATION } from '../lib/gitTestRepo.js';
import { checkout, pushAll, syncBranch, updateBranches } from './git.js';

// Real Git pins autostash preservation and ownership across the entire Sync.
describe.skipIf(SKIP_HEAVY_INTEGRATION)('branch Sync', () => {
  let sandbox;
  afterEach(async () => {
    observation.beforePull = null;
    observation.afterPull = null;
    observation.pullOverride = null;
    observation.pullExitCode = null;
    observation.commands = [];
    await destroyGitSandbox(sandbox?.scratch);
    sandbox = null;
  });
  const head = async dir => (await execGit(['rev-parse', 'HEAD'], dir)).stdout.trim();
  const commitFile = async (dir, file, contents) => {
    await writeFile(join(dir, file), contents);
    await execGit(['add', file], dir);
    await execGit(['commit', '-m', `Update ${file}`], dir);
  };
  const prepare = async ({ conflict = false, localCommit = true } = {}) => {
    sandbox = await makeGitSandbox({ origin: true });
    const { repo, origin, scratch } = sandbox;
    const other = join(scratch, 'other');
    await execGit(['clone', origin, other], scratch);
    await execGit(['config', 'user.email', 'agent@example.com'], other);
    await execGit(['config', 'user.name', 'Example Agent'], other);
    await execGit(['config', 'commit.gpgsign', 'false'], other);
    await commitFile(other, conflict ? 'initial.txt' : 'remote.txt', 'remote change\n');
    await execGit(['push', 'origin', 'main'], other);
    if (localCommit) await commitFile(repo, conflict ? 'initial.txt' : 'local.txt', 'local change\n');
    observation.commands = [];
    return repo;
  };

  it('does not report worktree-held, ahead-only or upstream-deleted branches as failed, and still fast-forwards behind ones', async () => {
    sandbox = await makeGitSandbox({ origin: true });
    const { repo, origin, scratch } = sandbox;
    for (const branch of ['held', 'ahead', 'gone', 'behind']) {
      await execGit(['checkout', '-b', branch, 'main'], repo);
      await execGit(['push', '-u', 'origin', branch], repo);
    }
    await execGit(['checkout', 'ahead'], repo);
    await commitFile(repo, 'ahead.txt', 'local\n');
    await execGit(['checkout', 'main'], repo);
    await execGit(['worktree', 'add', join(scratch, 'held-wt'), 'held'], repo);
    const other = join(scratch, 'other');
    await execGit(['clone', origin, other], scratch);
    await execGit(['config', 'user.email', 'agent@example.com'], other);
    await execGit(['config', 'user.name', 'Example Agent'], other);
    await execGit(['config', 'commit.gpgsign', 'false'], other);
    for (const branch of ['held', 'behind']) {
      await execGit(['checkout', branch], other);
      await commitFile(other, `${branch}.txt`, 'remote\n');
      await execGit(['push', 'origin', branch], other);
    }
    await execGit(['push', 'origin', '--delete', 'gone'], other);
    const results = await updateBranches(repo);
    expect(results).toMatchObject({
      currentBranch: 'main', held: 'skipped-worktree', ahead: 'up to date', gone: 'skipped-gone', behind: 'updated'
    });
    expect(Object.values(results)).not.toContain('failed');
  });

  it('skips the dirty current branch and leaves its HEAD and untracked work untouched', async () => {
    const repo = await prepare({ localCommit: false });
    const before = await head(repo);
    await writeFile(join(repo, 'untracked.txt'), 'another agent work\n');
    expect(await updateBranches(repo)).toMatchObject({ currentBranch: 'main', main: 'skipped-dirty' });
    expect(await head(repo)).toBe(before);
    expect(await readFile(join(repo, 'untracked.txt'), 'utf8')).toBe('another agent work\n');
  });

  it('reports locked branches as failed and skips diverged branches without touching them', async () => {
    sandbox = await makeGitSandbox({ origin: true });
    const { repo, origin, scratch } = sandbox;
    await execGit(['checkout', '-b', 'feature'], repo);
    await execGit(['push', '-u', 'origin', 'feature'], repo);
    await execGit(['checkout', '-b', 'diverged'], repo);
    await execGit(['push', '-u', 'origin', 'diverged'], repo);
    await commitFile(repo, 'local.txt', 'local\n');
    await execGit(['checkout', 'main'], repo);
    const other = join(scratch, 'other');
    await execGit(['clone', origin, other], scratch);
    await execGit(['config', 'user.email', 'agent@example.com'], other);
    await execGit(['config', 'user.name', 'Example Agent'], other);
    await execGit(['config', 'commit.gpgsign', 'false'], other);
    for (const branch of ['feature', 'diverged']) {
      await execGit(['checkout', branch], other);
      await commitFile(other, `${branch}.txt`, 'remote\n');
      await execGit(['push', 'origin', branch], other);
    }
    await writeFile(join(repo, '.git', 'refs', 'heads', 'feature.lock'), '');
    const locked = await execGit(['fetch', 'origin', 'feature:feature'], repo, { ignoreExitCode: true });
    expect(locked.exitCode).not.toBe(0);
    expect(locked.stderr).not.toMatch(/fatal|rejected/);
    expect(await updateBranches(repo)).toMatchObject({ currentBranch: 'main', main: 'up to date', feature: 'failed', diverged: 'skipped-diverged' });
  });

  describe('checked-out branch states', () => {
    const cloneOther = async (origin, scratch) => {
      const other = join(scratch, 'other');
      await execGit(['clone', origin, other], scratch);
      await execGit(['config', 'user.email', 'agent@example.com'], other);
      await execGit(['config', 'user.name', 'Example Agent'], other);
      await execGit(['config', 'commit.gpgsign', 'false'], other);
      return other;
    };

    it('reports a clean checked-out branch whose remote was deleted as skipped-gone, not failed', async () => {
      sandbox = await makeGitSandbox({ origin: true });
      const { repo, origin, scratch } = sandbox;
      await execGit(['checkout', '-b', 'feature', 'main'], repo);
      await execGit(['push', '-u', 'origin', 'feature'], repo);
      const other = await cloneOther(origin, scratch);
      await execGit(['push', 'origin', '--delete', 'feature'], other);
      const before = await head(repo);
      const results = await updateBranches(repo);
      expect(results).toMatchObject({ currentBranch: 'feature', feature: 'skipped-gone' });
      expect(Object.values(results)).not.toContain('failed');
      expect(await head(repo)).toBe(before);
    });

    it('reports a clean checked-out branch with nothing to pull as up to date', async () => {
      sandbox = await makeGitSandbox({ origin: true });
      const { repo } = sandbox;
      expect(await updateBranches(repo)).toMatchObject({ currentBranch: 'main', main: 'up to date' });
    });

    it('fast-forwards a clean checked-out branch that is behind', async () => {
      sandbox = await makeGitSandbox({ origin: true });
      const { repo, origin, scratch } = sandbox;
      const other = await cloneOther(origin, scratch);
      await commitFile(other, 'remote.txt', 'remote change\n');
      await execGit(['push', 'origin', 'main'], other);
      expect(await updateBranches(repo)).toMatchObject({ currentBranch: 'main', main: 'updated' });
      expect(await head(repo)).toBe(await head(origin));
    });

    it.each([true, false])('skips nonmatching tracking refs without touching the local branch (checked out: %s)', async checkedOut => {
      sandbox = await makeGitSandbox({ origin: true });
      const { repo, origin, scratch } = sandbox;
      await execGit(['checkout', '-b', 'topic', 'main'], repo);
      await commitFile(repo, 'topic.txt', 'topic base\n');
      await execGit(['push', '-u', 'origin', 'topic'], repo);

      const other = await cloneOther(origin, scratch);
      await execGit(['checkout', '-b', 'reference', 'main'], other);
      await commitFile(other, 'reference.txt', 'another line\n');
      await execGit(['push', '-u', 'origin', 'reference'], other);
      await execGit(['checkout', 'topic'], other);
      await commitFile(other, 'next.txt', 'safe same-name fast-forward\n');
      await execGit(['push', 'origin', 'topic'], other);

      await execGit(['fetch', 'origin'], repo);
      await execGit(['branch', '--set-upstream-to=origin/reference', 'topic'], repo);
      const before = await head(repo);
      if (!checkedOut) await execGit(['checkout', 'main'], repo);
      observation.commands = [];
      expect(await updateBranches(repo)).toMatchObject({ topic: 'skipped-other-tracking' });
      expect(observation.commands.some(args => args.includes('topic:topic') || args.includes('origin/topic'))).toBe(false);
      expect((await execGit(['rev-parse', 'topic'], repo)).stdout.trim()).toBe(before);
    });

    it('skips a diverged clean checked-out branch without attempting a merge', async () => {
      sandbox = await makeGitSandbox({ origin: true });
      const { repo, origin, scratch } = sandbox;
      const other = await cloneOther(origin, scratch);
      await commitFile(other, 'remote.txt', 'remote change\n');
      await execGit(['push', 'origin', 'main'], other);
      await commitFile(repo, 'local.txt', 'local change\n');
      const before = await head(repo);
      observation.commands = [];
      expect(await updateBranches(repo)).toMatchObject({ currentBranch: 'main', main: 'skipped-diverged' });
      expect(observation.commands.some(args => args[0] === 'merge')).toBe(false);
      expect(await head(repo)).toBe(before);
    });
  });

  it('publishes reconciled commits and preserves dirty work while refusing concurrent mutations', async () => {
    const repo = await prepare();
    await writeFile(join(repo, 'initial.txt'), 'uncommitted work\n');
    let markPulled;
    let releasePull;
    const pulled = new Promise(resolve => { markPulled = resolve; });
    const proceed = new Promise(resolve => { releasePull = resolve; });
    observation.afterPull = () => { markPulled(); return proceed; };
    const syncing = syncBranch(repo, 'main');
    await pulled;
    try {
      await expect(syncBranch(repo, 'main')).rejects.toMatchObject({ code: 'GIT_BUSY' });
      await expect(checkout(repo, 'feature/work')).rejects.toMatchObject({ code: 'GIT_BUSY' });
    } finally {
      releasePull();
      await syncing;
    }
    expect(await syncing).toMatchObject({ success: true, pulled: true, pushed: true });
    expect(await head(repo)).toBe(await head(sandbox.origin));
    expect(await readFile(join(repo, 'initial.txt'), 'utf8')).toBe('uncommitted work\n');
    expect(await readFile(join(repo, 'local.txt'), 'utf8')).toBe('local change\n');
    expect(await readFile(join(repo, 'remote.txt'), 'utf8')).toBe('remote change\n');
    observation.afterPull = null;
    expect(await syncBranch(repo)).toMatchObject({ success: true, pulled: true, pushed: true });
  });

  it('refuses sync for another branch and preserves both branch tips and the working tree', async () => {
    sandbox = await makeGitSandbox({ origin: true });
    const { repo } = sandbox;
    const main = await head(repo);
    await execGit(['checkout', '-b', 'feature'], repo);
    await commitFile(repo, 'feature.txt', 'feature work\n');
    const feature = await head(repo);
    await execGit(['push', '-u', 'origin', 'feature'], repo);
    await execGit(['checkout', 'main'], repo);
    await writeFile(join(repo, 'initial.txt'), 'uncommitted work\n');
    observation.commands = [];

    expect(await syncBranch(repo, 'feature')).toEqual({
      success: false, pulled: false, pushed: false, error: 'Check out feature before syncing it.'
    });
    expect(observation.commands.some(args => ['pull', 'push'].includes(args[0]))).toBe(false);
    expect((await execGit(['branch', '--show-current'], repo)).stdout.trim()).toBe('main');
    expect(await head(repo)).toBe(main);
    expect((await execGit(['rev-parse', 'refs/heads/feature'], repo)).stdout.trim()).toBe(feature);
    expect(await readFile(join(repo, 'initial.txt'), 'utf8')).toBe('uncommitted work\n');
    expect(existsSync(join(repo, 'feature.txt'))).toBe(false);
  });

  it('refuses to sync a detached checkout with or without an explicit branch', async () => {
    sandbox = await makeGitSandbox({ origin: true });
    const { repo } = sandbox;
    await execGit(['checkout', '--detach', 'main'], repo);
    observation.commands = [];

    expect(await syncBranch(repo, 'main')).toMatchObject({
      success: false, pulled: false, pushed: false, error: 'Check out main before syncing it.'
    });
    expect(await syncBranch(repo)).toMatchObject({
      success: false, pulled: false, pushed: false, error: 'Check out a branch before syncing.'
    });
    expect(observation.commands.some(args => ['pull', 'push'].includes(args[0]))).toBe(false);
  });

  it('preserves a conflicting rebase and its autostash for explicit recovery without pushing', async () => {
    const repo = await prepare({ conflict: true });
    await writeFile(join(repo, 'dirty.txt'), 'tracked work\n');
    await execGit(['add', 'dirty.txt'], repo);
    const [local, remote] = await Promise.all([head(repo), head(sandbox.origin)]);
    observation.commands = [];
    expect(await syncBranch(repo, 'main')).toMatchObject({ success: false, pulled: false, pushed: false, error: expect.stringMatching(/CONFLICT|could not apply/) });
    expect(observation.commands).not.toContainEqual(['rebase', '--abort']);
    expect(existsSync(join(repo, '.git', 'rebase-merge'))).toBe(true);
    const stash = (await readFile(join(repo, '.git', 'rebase-merge', 'autostash'), 'utf8')).trim();
    expect((await execGit(['show', `${stash}:dirty.txt`], repo, { bufferOutput: true })).stdout).toEqual(Buffer.from('tracked work\n'));
    // Explicit recovery still restores the original head and stashed bytes.
    await execGit(['rebase', '--abort'], repo);
    expect(observation.commands.some(args => args[0] === 'push')).toBe(false);
    expect(await head(repo)).toBe(local);
    expect(await head(sandbox.origin)).toBe(remote);
    expect(existsSync(join(repo, '.git', 'rebase-merge'))).toBe(false);
    expect(await readFile(join(repo, 'dirty.txt'), 'utf8')).toBe('tracked work\n');
  });

  it('preserves zero-exit autostash conflicts and their saved stash without pushing', async () => {
    const repo = await prepare({ conflict: true, localCommit: false });
    await writeFile(join(repo, 'initial.txt'), 'uncommitted local change\n');
    const remote = await head(sandbox.origin);
    observation.commands = [];
    expect(await syncBranch(repo, 'main')).toMatchObject({ success: false, pulled: false, pushed: false, error: expect.stringContaining('autostashed local changes conflicted') });
    expect(observation.pullExitCode).toBe(0);
    expect(observation.commands.some(args => args[0] === 'push' || args[0] === 'rebase')).toBe(false);
    expect((await execGit(['diff', '--name-only', '--diff-filter=U'], repo)).stdout.trim()).toBe('initial.txt');
    expect((await execGit(['stash', 'show', '-p'], repo)).stdout).toContain('uncommitted local change');
    expect(await readFile(join(repo, 'initial.txt'), 'utf8')).toContain('uncommitted local change');
    expect(await head(sandbox.origin)).toBe(remote);
  });

  it('preserves recovery state after an interrupted pull', async () => {
    const repo = await prepare({ conflict: true });
    const remote = await head(sandbox.origin);
    observation.pullOverride = { exitCode: null, signal: 'SIGTERM', terminated: true, stdout: '', stderr: '' };
    observation.commands = [];
    expect(await syncBranch(repo, 'main')).toMatchObject({ success: false, pushed: false, error: expect.stringMatching(/Pull failed.*preserved/) });
    expect(observation.commands.some(args => args[0] === 'rebase' || args[0] === 'push')).toBe(false);
    expect(existsSync(join(repo, '.git', 'rebase-merge'))).toBe(true);
    expect(await head(sandbox.origin)).toBe(remote);
  });

  it.each(['before pull', 'after failed pull', 'after failed pull with same operation'])(
    "preserves an external actor's operation and raw resolution bytes %s", async boundary => {
      const repo = await prepare({ conflict: true });
      const remote = await head(sandbox.origin);
      // Bypass the Sync adapter: these are independent real Git invocations.
      const { execGit: externalGit } = await vi.importActual('../lib/execGit.js');
      const resolution = Buffer.from('unfinished resolution\r\nno final newline');
      const interfere = async () => {
        if (boundary === 'after failed pull') await externalGit(['rebase', '--abort'], repo);
        if (boundary !== 'after failed pull with same operation') {
          await externalGit(['fetch', 'origin'], repo);
          const rebased = await externalGit(['rebase', 'origin/main'], repo, { ignoreExitCode: true });
          expect(rebased.exitCode).not.toBe(0);
        }
        await writeFile(join(repo, 'initial.txt'), resolution);
      };
      if (boundary === 'before pull') observation.beforePull = interfere;
      else observation.afterPull = interfere;
      observation.commands = [];
      const result = await syncBranch(repo, 'main');
      expect(await readFile(join(repo, 'initial.txt'))).toEqual(resolution);
      expect(result).toMatchObject({
        success: false, pulled: false, pushed: false, error: expect.stringContaining('preserved')
      });
      expect(observation.pullExitCode).not.toBe(0);
      expect(observation.commands.some(args => args[0] === 'rebase' || args[0] === 'push')).toBe(false);
      expect(existsSync(join(repo, '.git', 'rebase-merge'))).toBe(true);
      expect(await head(sandbox.origin)).toBe(remote);
    }
  );

  it('refuses to push when pull exits zero during an external rebase with staged resolutions', async () => {
    const repo = await prepare({ conflict: true });
    const remote = await head(sandbox.origin);
    const { execGit: externalGit } = await vi.importActual('../lib/execGit.js');
    const resolution = Buffer.from('staged external resolution\r\n');
    observation.beforePull = async () => {
      await externalGit(['fetch', 'origin'], repo);
      const rebased = await externalGit(['rebase', 'origin/main'], repo, { ignoreExitCode: true });
      expect(rebased.exitCode).not.toBe(0);
      await writeFile(join(repo, 'initial.txt'), resolution);
      await externalGit(['add', 'initial.txt'], repo);
    };
    observation.commands = [];
    expect(await syncBranch(repo, 'main')).toMatchObject({
      success: false, pulled: false, pushed: false, error: expect.stringContaining('preserved')
    });
    expect(observation.pullExitCode).toBe(0);
    expect(observation.commands.some(args => args[0] === 'rebase' || args[0] === 'push')).toBe(false);
    expect(existsSync(join(repo, '.git', 'rebase-merge'))).toBe(true);
    expect(await readFile(join(repo, 'initial.txt'))).toEqual(resolution);
    expect((await externalGit(['show', ':initial.txt'], repo, { bufferOutput: true })).stdout).toEqual(resolution);
    expect(await head(sandbox.origin)).toBe(remote);
  });

  it.each(['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer'])(
    'leaves an existing %s operation untouched', async marker => {
      sandbox = await makeGitSandbox({ origin: true });
      const markerPath = join(sandbox.repo, '.git', marker);
      if (marker.includes('-') || marker === 'sequencer') await mkdir(markerPath);
      else await writeFile(markerPath, `${await head(sandbox.repo)}\n`);
      observation.commands = [];
      expect(await syncBranch(sandbox.repo, 'main')).toMatchObject({ success: false, pulled: false, pushed: false, error: expect.stringContaining('already in progress') });
      expect(existsSync(markerPath)).toBe(true);
      expect(observation.commands.some(args => ['pull', 'push', 'rebase'].includes(args[0]))).toBe(false);
    }
  );

  it('pushAll pushes ahead local branches and skips branches checked out in another linked worktree', async () => {
    sandbox = await makeGitSandbox({ origin: true });
    const { repo, origin, scratch } = sandbox;

    // Create a linked worktree branch with a tracking upstream and an unpushed commit.
    const wtDir = join(scratch, 'wt-agent');
    await execGit(['worktree', 'add', '-b', 'agent/work', wtDir, 'main'], repo);
    await execGit(['push', '-u', 'origin', 'agent/work'], wtDir);
    await commitFile(wtDir, 'agent.txt', 'agent work\n');

    // Main checkout is clean and synced with origin/main: pushAll must skip the linked worktree branch.
    const nothingResult = await pushAll(repo);
    expect(nothingResult).toMatchObject({ success: true, pushed: 0 });
    expect(await head(wtDir)).not.toBe((await execGit(['rev-parse', 'refs/heads/agent/work'], origin)).stdout.trim());

    // Add a commit on main itself: pushAll pushes main while still skipping the linked worktree branch.
    await commitFile(repo, 'local.txt', 'local main work\n');
    const pushedMain = await pushAll(repo);
    expect(pushedMain).toMatchObject({ success: true, pushed: 1, total: 1 });
    expect(Object.keys(pushedMain.results)).toEqual(['main']);
    expect(await head(repo)).toBe(await head(origin));
    expect(await head(wtDir)).not.toBe((await execGit(['rev-parse', 'refs/heads/agent/work'], origin)).stdout.trim());
  });
});
