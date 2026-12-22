import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execGit } from './execGit.js';
import { destroyGitSandbox, makeGitSandbox } from './gitTestRepo.js';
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

  it('allows an independent repository and stays inert in production', () => {
    expect(runningCheckoutRefusal(other.repo, sandbox.repo)).toBeNull();
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('VITEST', undefined);
    expect(runningCheckoutRefusal(sandbox.repo, sandbox.repo)).toBeNull();
    vi.unstubAllEnvs();
  });
});
