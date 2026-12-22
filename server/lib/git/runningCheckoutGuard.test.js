import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execGit } from '../execGit.js';
import { destroyGitSandbox, makeGitSandbox } from '../gitTestRepo.js';
import { runningCheckoutRefusal } from './runningCheckoutGuard.js';

describe('runningCheckoutRefusal', () => {
  let sandbox;
  let linked;
  let other;

  beforeAll(async () => {
    sandbox = await makeGitSandbox();
    linked = join(sandbox.scratch, 'linked');
    await execGit(['worktree', 'add', '-b', 'topic', linked], sandbox.repo);
    other = await makeGitSandbox();
  });
  afterAll(async () => {
    await destroyGitSandbox(sandbox?.scratch);
    await destroyGitSandbox(other?.scratch);
  });

  it('refuses the running checkout and every worktree sharing its refs', async () => {
    const nested = join(sandbox.repo, 'nested');
    await mkdir(nested);
    expect(runningCheckoutRefusal(sandbox.repo, sandbox.repo)).toMatch(/refused under the test runner/);
    expect(runningCheckoutRefusal(linked, sandbox.repo)).toBeTruthy();
    expect(runningCheckoutRefusal(sandbox.repo, linked)).toBeTruthy();
    expect(runningCheckoutRefusal(nested, sandbox.repo)).toBeTruthy();
  });

  it('does not throw on a stale worktree pointer', async () => {
    const stale = join(sandbox.scratch, 'stale');
    await mkdir(stale);
    await writeFile(join(stale, '.git'), `gitdir: ${join(sandbox.scratch, 'deleted')}\n`);
    expect(runningCheckoutRefusal(stale, sandbox.repo)).toBeNull();
  });

  it('climbs past an invalid nested .git directory, as git does', async () => {
    const hollow = join(sandbox.repo, 'hollow');
    await mkdir(join(hollow, '.git'), { recursive: true });
    expect(runningCheckoutRefusal(hollow, sandbox.repo)).toBeTruthy();
  });

  it('refuses a repository whose metadata cannot be read', async () => {
    const unreadable = join(sandbox.scratch, 'unreadable');
    await mkdir(unreadable);
    await writeFile(join(unreadable, '.git'), `gitdir: ${join(sandbox.scratch, 'trap')}\n`);
    await mkdir(join(sandbox.scratch, 'trap', 'commondir'), { recursive: true });
    await writeFile(join(sandbox.scratch, 'trap', 'HEAD'), 'ref: refs/heads/main\n');
    expect(runningCheckoutRefusal(unreadable, sandbox.repo)).toMatch(/could not identify/);
  });

  // Directory symlinks need elevation on Windows.
  it.skipIf(process.platform === 'win32')('follows a symlinked worktree git dir before reading commondir', async () => {
    const admin = join(sandbox.repo, '.git', 'worktrees', 'linked');
    const moved = join(sandbox.scratch, 'elsewhere');
    await symlink(admin, moved);
    await writeFile(join(linked, '.git'), `gitdir: ${moved}\n`);
    expect(runningCheckoutRefusal(linked, sandbox.repo)).toBeTruthy();
  });

  it('allows an independent repository and stays inert in production', () => {
    expect(runningCheckoutRefusal(other.repo, sandbox.repo)).toBeNull();
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('VITEST', undefined);
    expect(runningCheckoutRefusal(sandbox.repo, sandbox.repo)).toBeNull();
    vi.unstubAllEnvs();
  });
});
