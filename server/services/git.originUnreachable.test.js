import { afterEach, describe, expect, it, vi } from 'vitest';
import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import { execGit } from '../lib/execGit.js';
import { makeGitSandbox, destroyGitSandbox, SKIP_HEAVY_INTEGRATION } from '../lib/gitTestRepo.js';
import { getRemoteBranches, updateBranches, rebaseAndPushDefaultBranch, pushAll, clearFetchCache } from './git.js';
import { normalizeError } from '../lib/errorHandler.js';
import { getSubmodules } from './gitSubmodules.js';

// Real Git, except a command matched here times out as it would against an origin that hangs.
const stall = vi.hoisted(() => ({ matches: null }));

vi.mock('../lib/execGit.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    execGit: (args, ...rest) => (stall.matches?.(args)
      ? Promise.reject(Object.assign(new Error('git command timed out after 30s'), { code: 'GIT_TIMEOUT' }))
      : actual.execGit(args, ...rest)),
  };
});

// Real Git: each surface answers from local tracking refs after a fetch, so it
// has to say when that fetch could not reach origin.
describe.skipIf(SKIP_HEAVY_INTEGRATION)('unreachable origin', () => {
  let sandbox;
  afterEach(async () => {
    stall.matches = null;
    clearFetchCache();
    if (sandbox) await destroyGitSandbox(sandbox.scratch);
    sandbox = null;
  });
  const setup = async () => {
    sandbox = await makeGitSandbox({ origin: true });
    return sandbox;
  };
  const moveAway = origin => rename(origin, `${origin}.gone`);

  it('returns the last known remote branches and marks them as not fetched', async () => {
    const { repo, origin } = await setup();
    const fresh = await getRemoteBranches(repo, { force: true });
    expect(fresh.fetched).toBe(true);

    await moveAway(origin);
    const stale = await getRemoteBranches(repo, { force: true });

    expect(stale).toMatchObject({ fetched: false, branches: fresh.branches });
    expect(stale.branches.map(b => b.name)).toContain('main');
  });

  it('does not report a repository without an origin as stale', async () => {
    const { repo } = await setup();
    await execGit(['remote', 'remove', 'origin'], repo);
    expect(await getRemoteBranches(repo, { force: true })).toMatchObject({ fetched: true, branches: [] });
  });

  it('does not count a submodule behind from stale refs', async () => {
    const { repo, scratch, origin } = await setup();
    const subOrigin = join(scratch, 'dep.git');
    await execGit(['clone', '--bare', origin, subOrigin], scratch);
    await execGit(['-c', 'protocol.file.allow=always', 'submodule', 'add', subOrigin, 'dep'], repo);
    expect(await getSubmodules(repo)).toMatchObject([{ path: 'dep', fetched: true, behind: 0 }]);

    await moveAway(subOrigin);

    const [sub] = await getSubmodules(repo);
    expect(sub).toMatchObject({ fetched: false, behind: null });
    expect(sub.latestCommit).toBe(sub.currentCommit);
  });

  it.each([
    ['update branches', updateBranches],
    ['rebase and push', rebaseAndPushDefaultBranch],
  ])('refuses to %s with a typed 502', async (_name, operation) => {
    const { repo, origin } = await setup();
    await moveAway(origin);
    await expect(operation(repo)).rejects.toMatchObject({ status: 502, code: 'GIT_FETCH_FAILED' });
  });

  it.each([
    ['update branches', 'the first fetch', updateBranches, args => args.join(' ') === 'fetch --prune origin'],
    ['update branches', 'a later branch fetch', updateBranches, args => args.join(' ') === 'fetch origin topic:topic'],
    ['rebase and push', 'the fetch', rebaseAndPushDefaultBranch, args => args.join(' ') === 'fetch origin'],
    ['rebase and push', 'the push', rebaseAndPushDefaultBranch, args => args[0] === 'push'],
  ])('answers 504 to %s when %s times out', async (_name, _command, operation, matches) => {
    const { repo } = await setup();
    await execGit(['branch', 'topic'], repo);
    await execGit(['push', '-u', 'origin', 'topic'], repo);
    await execGit(['commit', '--allow-empty', '-m', 'Local work'], repo);
    await execGit(['push', 'origin', 'main:topic'], repo); // topic is now behind, so it gets its own fetch
    stall.matches = matches;

    const error = await operation(repo).catch((err) => err);
    expect(normalizeError(error)).toMatchObject({ status: 504, code: 'GIT_TIMEOUT' });
  });

  // Each of a, b and c is one commit ahead of its own origin branch.
  const setupAhead = async () => {
    const { repo } = await setup();
    for (const name of ['a', 'b', 'c']) {
      await execGit(['checkout', '-b', name, 'main'], repo);
      await execGit(['push', '-u', 'origin', name], repo);
      await execGit(['commit', '--allow-empty', '-m', `Work on ${name}`], repo);
    }
    await execGit(['checkout', 'main'], repo);
    return repo;
  };

  it('keeps the pushed branches when a later push times out, and stops there', async () => {
    const repo = await setupAhead();
    stall.matches = args => args[0] === 'push' && args[2] === 'b';

    expect(await pushAll(repo)).toMatchObject({
      success: false,
      pushed: 1,
      failed: 2,
      total: 3,
      results: { a: { success: true }, b: { success: false, timedOut: true }, c: { success: false, notAttempted: true } },
    });
    const ahead = await execGit(['rev-list', '--count', 'origin/c..c'], repo);
    expect(ahead.stdout.trim()).toBe('1');
  });

  it('rejects push all when the first push times out', async () => {
    const repo = await setupAhead();
    stall.matches = args => args[0] === 'push';

    await expect(pushAll(repo)).rejects.toMatchObject({ code: 'GIT_TIMEOUT' });
  });
});
