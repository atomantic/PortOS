import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execGit } from '../lib/execGit.js';
import { makeGitSandbox, destroyGitSandbox, SKIP_HEAVY_INTEGRATION } from '../lib/gitTestRepo.js';
import {
  checkout, checkoutRemoteBranch, commit, getBranchComparison, getCommits,
  getGitInfo, getStatus, mergeBranch, push, stageFiles, unstageFiles
} from './git.js';

// Real git: what these pin is how git itself spells subjects and paths.
describe.skipIf(SKIP_HEAVY_INTEGRATION)('Git tab reads', () => {
  let sandbox;
  let repo;
  const git = (...args) => execGit(args, repo);
  const row = async (path) => (await getStatus(repo)).files.find(file => file.path === path);

  beforeEach(async () => {
    sandbox = await makeGitSandbox();
    repo = sandbox.repo;
  });
  afterEach(() => destroyGitSandbox(sandbox.scratch));

  it('lists and counts a commit whose subject holds quotes or a backslash', async () => {
    await git('checkout', '-q', '-b', 'dev');
    await git('commit', '-q', '--allow-empty', '-m', 'Revert "a change"');
    await git('commit', '-q', '--allow-empty', '-m', 'fix: escape \\d in a pattern');

    expect((await getCommits(repo, 2)).map(commit => commit.message))
      .toEqual(['fix: escape \\d in a pattern', 'Revert "a change"']);
    expect(await getBranchComparison(repo, 'main', 'dev')).toMatchObject({ ahead: 2 });
  });

  it('compares against origin when the base has no local copy, and refuses a missing ref', async () => {
    await git('checkout', '-q', '-b', 'dev');
    await writeFile(join(repo, 'release.txt'), 'x\n');
    await git('add', '--', 'release.txt');
    await git('commit', '-q', '-m', 'unreleased');
    await git('update-ref', 'refs/remotes/origin/main', 'main');
    await git('branch', '-q', '-D', 'main');

    expect(await getBranchComparison(repo, 'main', 'dev')).toMatchObject({
      ahead: 1,
      commits: [{ message: 'unreleased' }],
      stats: { files: 1, insertions: 1 }
    });
    await git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    expect(await getBranchComparison(repo, 'main', 'HEAD')).toMatchObject({ ahead: 1 });
    await expect(getBranchComparison(repo, 'nope', 'dev')).rejects.toMatchObject({
      status: 404, code: 'GIT_REF_NOT_FOUND', message: expect.stringContaining('nope')
    });
  });

  it('stages and unstages a path with a space and a renamed file', async () => {
    await writeFile(join(repo, 'my file.txt'), 'x\n');
    await stageFiles(repo, [(await row('my file.txt')).path]);
    expect(await row('my file.txt')).toMatchObject({ staged: true });
    await git('commit', '-q', '-m', 'add');

    await git('mv', 'my file.txt', 'moved.txt');
    const renamed = await row('moved.txt');
    expect(renamed).toMatchObject({ staged: true, origPath: 'my file.txt' });
    await unstageFiles(repo, [renamed.path, renamed.origPath]);
    expect((await getStatus(repo)).staged).toBe(0);
  });

  it('refuses an unstage blocked by an index lock with a typed 409', async () => {
    await writeFile(join(repo, 'staged.txt'), 'x\n');
    await git('add', '--', 'staged.txt');
    await writeFile(join(repo, '.git', 'index.lock'), '');

    await expect(unstageFiles(repo, ['staged.txt'])).rejects.toMatchObject({
      status: 409, code: 'GIT_UNSTAGE_FAILED', message: expect.stringContaining('index.lock')
    });
  });

  it('reports a conflicting merge with exact paths and leaves the merge available for resolution', async () => {
    const path = 'café notes.txt';
    await writeFile(join(repo, path), 'base\n');
    await git('add', '--', path);
    await git('commit', '-m', 'base');
    await git('checkout', '-b', 'feature');
    await writeFile(join(repo, path), 'feature edit\n');
    await git('commit', '-am', 'feature edit');
    await git('checkout', 'main');
    await writeFile(join(repo, path), 'local edit\n');

    await expect(checkout(repo, 'feature')).rejects.toMatchObject({
      status: 409, code: 'GIT_CHECKOUT_FAILED', message: expect.stringContaining('would be overwritten by checkout')
    });
    await git('commit', '-am', 'main edit');

    await expect(mergeBranch(repo, 'feature')).rejects.toMatchObject({
      status: 409,
      code: 'GIT_MERGE_CONFLICT',
      message: expect.stringContaining(`"${path}". Resolve the conflicts and commit, or run git merge --abort.`),
      context: { conflicted: [path] }
    });
    expect(await getGitInfo(repo)).toMatchObject({
      pendingOperations: ['merge'],
      status: { clean: false, files: [expect.objectContaining({ path })] }
    });
  });

  it.each([
    ['empty commit', repo => commit(repo, 'empty'), 'GIT_COMMIT_FAILED', 'nothing to commit'],
    ['push without a remote', repo => push(repo), 'GIT_PUSH_FAILED', 'No configured push destination'],
    ['missing local branch', repo => checkout(repo, 'missing'), 'GIT_CHECKOUT_FAILED', 'did not match any file'],
    ['missing remote branch', repo => checkoutRemoteBranch(repo, 'missing'), 'GIT_CHECKOUT_FAILED', 'origin/missing'],
    ['missing path', repo => stageFiles(repo, ['missing.txt']), 'GIT_STAGE_FAILED', 'did not match any files'],
    ['missing merge ref', repo => mergeBranch(repo, 'missing'), 'GIT_MERGE_FAILED', 'not something we can merge']
  ])('reports the Git diagnostic for %s', async (_scenario, run, code, diagnostic) => {
    await expect(run(repo)).rejects.toMatchObject({ status: 409, code, message: expect.stringContaining(diagnostic) });
  });

  it('counts staged changes in the branch summary', async () => {
    await writeFile(join(repo, 'a.txt'), 'one\n');
    await git('add', 'a.txt');
    await git('commit', '-q', '-m', 'add a');
    await appendFile(join(repo, 'a.txt'), 'two\n');
    await stageFiles(repo, ['a.txt']);

    expect((await getGitInfo(repo)).diffStats).toMatchObject({ files: 1, insertions: 1 });
  });

  it('reports pending sequencer operations even when the working tree is clean', async () => {
    expect((await getGitInfo(repo)).pendingOperations).toEqual([]);

    // An empty cherry-pick leaves CHERRY_PICK_HEAD while status stays clean.
    await execGit(['cherry-pick', 'HEAD'], repo, { ignoreExitCode: true });
    const info = await getGitInfo(repo);
    expect(info.status.clean).toBe(true);
    expect(info.pendingOperations).toContain('cherry-pick');
  });

  it('reports status.clean as null rather than true when git status fails', async () => {
    const info = await getGitInfo(join(sandbox.scratch, 'missing-repo'));
    expect(info.status).toEqual({ clean: null, files: [] });
    expect(info.pendingOperations).toBeNull();
  });
});
