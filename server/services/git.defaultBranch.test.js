import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execGit } from '../lib/execGit.js';
import { destroyGitSandbox, makeGitSandbox } from '../lib/gitTestRepo.js';
import { getDefaultBranch, getRepoBranches, suggestPRTitle } from './git.js';

let sandbox;
const git = args => execGit(args, sandbox.repo);

beforeEach(async () => {
  sandbox = await makeGitSandbox();
  await git(['checkout', '-b', 'feature/example']);
});

afterEach(async () => {
  await destroyGitSandbox(sandbox?.scratch);
});

it('recognizes main and dev held by other worktrees', async () => {
  await git(['branch', 'master']);
  await git(['branch', 'develop']);
  await git(['tag', 'main']);
  await git(['worktree', 'add', join(sandbox.scratch, 'main-holder'), 'main']);
  await git(['worktree', 'add', '-b', 'dev', join(sandbox.scratch, 'dev-holder')]);

  expect(await getDefaultBranch(sandbox.repo, { allowRemote: false, strict: true })).toBe('main');
  expect(await getDefaultBranch(sandbox.repo, { allowRemote: false })).toBe('main');
  expect(await getRepoBranches(sandbox.repo)).toEqual({ baseBranch: 'main', devBranch: 'dev' });
});

it('prefers a verified remote HEAD and falls back when that ref disappears', async () => {
  await git(['update-ref', 'refs/remotes/origin/trunk', 'HEAD']);
  await git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk']);

  expect(await getDefaultBranch(sandbox.repo, { allowRemote: false, strict: true })).toBe('trunk');
  expect(await getRepoBranches(sandbox.repo)).toEqual({ baseBranch: 'trunk', devBranch: null });

  await git(['update-ref', '-d', 'refs/remotes/origin/trunk']);
  await git(['branch', '-m', 'main', 'master']);
  expect(await getDefaultBranch(sandbox.repo, { allowRemote: false, strict: true })).toBe('master');
  expect(await getRepoBranches(sandbox.repo)).toEqual({ baseBranch: 'master', devBranch: null });

  await git(['branch', '-d', 'master']);
  expect(await getDefaultBranch(sandbox.repo, { allowRemote: false, strict: true })).toBeNull();
  expect(await getDefaultBranch(sandbox.repo, { allowRemote: false })).toBe('feature/example');
  expect(await getRepoBranches(sandbox.repo)).toEqual({ baseBranch: null, devBranch: null });
});

describe('PR title provenance with real git history', () => {
  it('excludes already-published commits despite stale local main and preserves quoted subjects', async () => {
    const fixture = await makeGitSandbox({ origin: true });
    try {
      const { repo } = fixture;
      await execGit(['checkout', '-b', 'audit'], repo);
      await execGit(['commit', '--allow-empty', '-m', 'chore: publish PortOS quality snapshot'], repo);
      await execGit(['push', 'origin', 'HEAD:main'], repo);
      await execGit(['commit', '--allow-empty', '-m', 'fix: preserve "unknown" call status'], repo);
      await execGit(['commit', '--allow-empty', '-m', 'test: cover follow-up'], repo);
      expect(await suggestPRTitle(repo, 'main', 'audit', 'fallback')).toBe('fix: preserve "unknown" call status');
    } finally {
      await destroyGitSandbox(fixture.scratch);
    }
  });

  it('supports local-only repositories and falls back when the branch has no commits', async () => {
    expect(await suggestPRTitle(sandbox.repo, 'main', 'main', 'Audit task\nMore detail')).toBe('Audit task');
    await git(['checkout', '-b', 'audit']);
    await git(['commit', '--allow-empty', '-m', 'fix: local task']);
    expect(await suggestPRTitle(sandbox.repo, 'main', 'audit', 'fallback')).toBe('fix: local task');
  });
});
