import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execGit } from '../../lib/execGit.js';
import { destroyGitSandbox, makeGitSandbox, SKIP_HEAVY_INTEGRATION } from '../../lib/gitTestRepo.js';
import { mergeBaseIntoFeatureWorktree, removePersistentWorktree } from './persistent.js';

const { paths } = vi.hoisted(() => ({ paths: {} }));
vi.mock('./paths.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, get WORKTREES_DIR() { return paths.worktrees; } };
});

describe.skipIf(SKIP_HEAVY_INTEGRATION)('persistent feature worktrees', () => {
  const agentId = 'fixture-agent';
  const branch = 'feature/example';
  let sandbox;
  let worktreePath;

  beforeEach(async () => {
    sandbox = await makeGitSandbox({ origin: true });
    paths.worktrees = join(sandbox.scratch, 'worktrees');
    worktreePath = join(sandbox.scratch, 'feature-agents', agentId, 'worktree');
  });

  afterEach(async () => {
    await destroyGitSandbox(sandbox?.scratch);
    sandbox = undefined;
  });

  // A checkout as pre-v5.0.0 installs left it.
  const create = () => execGit(['worktree', 'add', '--no-track', '-b', branch, worktreePath, 'main'], sandbox.repo);
  const remove = () => removePersistentWorktree(agentId, sandbox.repo, branch);
  const merge = () => mergeBaseIntoFeatureWorktree(agentId, 'main');
  const gitText = async (args, cwd = sandbox.repo) => (await execGit(args, cwd)).stdout.trim();
  const hasRef = async (ref, cwd = sandbox.repo) =>
    (await execGit(['rev-parse', '--verify', '--quiet', ref], cwd, { ignoreExitCode: true })).exitCode === 0;
  const commitEdit = async (cwd, contents) => {
    await writeFile(join(cwd, 'initial.txt'), contents);
    await execGit(['commit', '-am', 'Edit initial file'], cwd);
  };

  it('removes an existing worktree with its unmerged branch', async () => {
    await create();
    await commitEdit(worktreePath, 'unmerged feature edit\n');
    expect(await remove()).toEqual({ removed: true, warnings: [] });
    expect(existsSync(worktreePath)).toBe(false);
    expect(await hasRef(`refs/heads/${branch}`)).toBe(false);
    expect(await gitText(['worktree', 'list', '--porcelain'])).not.toContain(`branch refs/heads/${branch}`);
    expect(await remove()).toEqual({ removed: false });
  });

  it('merges a newer base and aborts a subsequent content conflict', async () => {
    expect(await merge()).toEqual({ merged: false, reason: 'worktree-missing' });
    await create();
    await commitEdit(sandbox.repo, 'first upstream edit\n');
    await execGit(['push', 'origin', 'main'], sandbox.repo);
    expect(await merge()).toEqual({ merged: true });
    expect(await readFile(join(worktreePath, 'initial.txt'), 'utf8')).toBe('first upstream edit\n');

    await commitEdit(worktreePath, 'feature edit\n');
    const featureTip = await gitText(['rev-parse', 'HEAD'], worktreePath);
    await commitEdit(sandbox.repo, 'conflicting upstream edit\n');
    await execGit(['push', 'origin', 'main'], sandbox.repo);

    expect(await merge()).toEqual({ merged: false, reason: expect.any(String) });
    expect(await hasRef('MERGE_HEAD', worktreePath)).toBe(false);
    expect(await gitText(['status', '--porcelain'], worktreePath)).toBe('');
    expect(await gitText(['rev-parse', 'HEAD'], worktreePath)).toBe(featureTip);
    expect(await readFile(join(worktreePath, 'initial.txt'), 'utf8')).toBe('feature edit\n');
  });
});
