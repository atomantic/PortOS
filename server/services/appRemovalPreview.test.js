import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execGit } from '../lib/execGit.js';
import { materializeGitRepo } from '../lib/gitTestRepo.js';

vi.mock('./branchReconcileOutcome.js', () => ({ getBranchReconcileOutcome: vi.fn() }));
import { getBranchReconcileOutcome } from './branchReconcileOutcome.js';
import { getAppRemovalPreview } from './appRemovalPreview.js';

describe('app removal preview (real Git)', () => {
  let scratch;
  let repoPath;
  const app = () => ({ id: 'app-1', repoPath });

  beforeAll(async () => {
    scratch = realpathSync(await mkdtemp(join(tmpdir(), 'portos-removal-preview-')));
    repoPath = join(scratch, 'repo');
    await mkdir(repoPath);
    await materializeGitRepo(repoPath);
  });

  afterAll(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  it('does not count the primary repository as an unfinished checkout', async () => {
    getBranchReconcileOutcome.mockResolvedValue(null);
    expect(await getAppRemovalPreview(app())).toEqual({ remainingCount: 0, inventoryUnavailable: false });
  });

  it('finds existing linked work even without a scan, deduplicates recorded work, and leaves files alone', async () => {
    const path = join(scratch, 'linked');
    await execGit(['worktree', 'add', '-b', 'feat/linked', path], repoPath);
    await writeFile(join(path, 'unfinished.txt'), 'keep the draft');
    const before = await execGit(['worktree', 'list', '--porcelain'], repoPath);
    getBranchReconcileOutcome.mockResolvedValue(null);
    expect(await getAppRemovalPreview(app())).toEqual({ remainingCount: 1, inventoryUnavailable: false });

    getBranchReconcileOutcome.mockResolvedValue({ remaining: [
      { path, branch: 'feat/linked' }, { branch: 'remote-only', reason: 'remote-branch-held' },
    ] });
    expect(await getAppRemovalPreview(app())).toEqual({ remainingCount: 1, inventoryUnavailable: false });
    expect((await execGit(['worktree', 'list', '--porcelain'], repoPath)).stdout).toBe(before.stdout);
    expect(await readFile(join(path, 'unfinished.txt'), 'utf8')).toBe('keep the draft');
  });

  it('warns about a surviving recorded checkout even when the registered repository is missing', async () => {
    const path = join(scratch, 'survivor');
    await mkdir(path);
    getBranchReconcileOutcome.mockResolvedValue({ remaining: [{ path, branch: 'feat/linked' }] });
    expect(await getAppRemovalPreview({ id: 'app-1', repoPath: join(scratch, 'missing') }))
      .toEqual({ remainingCount: 1, inventoryUnavailable: false });
  });
});
