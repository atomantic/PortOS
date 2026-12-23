import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setupHooks } from './setup-hooks.js';

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initRepo(dir) {
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.name', 'Test User');
  git(dir, 'config', 'user.email', 'test@example.com');
  mkdirSync(join(dir, '.githooks'), { recursive: true });
  writeFileSync(join(dir, '.githooks', 'pre-push'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(dir, '.githooks', 'pre-push'), 0o644);
  git(dir, 'add', '.');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'init');
}

describe('setupHooks', () => {
  it('configures core.hooksPath=.githooks and sets executable mode on POSIX', () => {
    const repo = makeTempDir('portos-setup-hooks-');
    initRepo(repo);

    const logs = [];
    const errors = [];
    const code = setupHooks({
      root: repo,
      log: (msg) => logs.push(msg),
      error: (msg) => errors.push(msg),
    });

    expect(code).toBe(0);
    expect(errors).toEqual([]);
    expect(git(repo, 'config', '--get', 'core.hooksPath')).toBe('.githooks');
    if (process.platform !== 'win32') {
      const mode = statSync(join(repo, '.githooks', 'pre-push')).mode;
      expect(mode & 0o111).not.toBe(0);
    }
    expect(logs.join('\n')).toContain('core.hooksPath=.githooks');
  });

  it('is idempotent when run repeatedly', () => {
    const repo = makeTempDir('portos-setup-hooks-idem-');
    initRepo(repo);

    const logs = [];
    expect(setupHooks({ root: repo, log: (msg) => logs.push(msg) })).toBe(0);
    expect(setupHooks({ root: repo, log: (msg) => logs.push(msg) })).toBe(0);
    expect(git(repo, 'config', '--get', 'core.hooksPath')).toBe('.githooks');
  });

  it('replaces every earlier hooks path and names the one it switched off', () => {
    const repo = makeTempDir('portos-setup-hooks-replace-');
    initRepo(repo);
    git(repo, 'config', 'core.hooksPath', 'first-hooks');
    git(repo, 'config', '--add', 'core.hooksPath', 'own-hooks');

    const logs = [];
    expect(setupHooks({ root: repo, log: (msg) => logs.push(msg) })).toBe(0);
    expect(git(repo, 'config', '--get-all', '--local', 'core.hooksPath')).toBe('.githooks');
    expect(logs.join('\n')).toContain('own-hooks');
  });

  it('works inside a linked git worktree and shares core.hooksPath via common config', () => {
    const repo = makeTempDir('portos-setup-hooks-primary-');
    const worktree = makeTempDir('portos-setup-hooks-wt-');
    rmSync(worktree, { recursive: true, force: true });
    initRepo(repo);
    git(repo, 'worktree', 'add', '-q', '-b', 'wt-branch', worktree);

    const logs = [];
    const errors = [];
    const code = setupHooks({
      root: worktree,
      log: (msg) => logs.push(msg),
      error: (msg) => errors.push(msg),
    });

    expect(code).toBe(0);
    expect(errors).toEqual([]);
    expect(git(worktree, 'config', '--get', 'core.hooksPath')).toBe('.githooks');
    expect(git(repo, 'config', '--get', 'core.hooksPath')).toBe('.githooks');
    if (process.platform !== 'win32') {
      const mode = statSync(join(worktree, '.githooks', 'pre-push')).mode;
      expect(mode & 0o111).not.toBe(0);
    }
  });

  it('skips cleanly with exit 0 and non-failure log in a non-Git archive directory', () => {
    const archive = makeTempDir('portos-setup-hooks-nogit-');
    const logs = [];
    const errors = [];
    let execCalled = false;

    const code = setupHooks({
      root: archive,
      exec: () => {
        execCalled = true;
        return { status: 0 };
      },
      log: (msg) => logs.push(msg),
      error: (msg) => errors.push(msg),
    });

    expect(code).toBe(0);
    expect(execCalled).toBe(false);
    expect(errors).toEqual([]);
    expect(logs.join('\n')).toMatch(/not a git checkout/i);
  });

  it('skips chmod on win32 while still configuring core.hooksPath', () => {
    const repo = makeTempDir('portos-setup-hooks-win-');
    initRepo(repo);

    let chmodCalled = false;
    const code = setupHooks({
      root: repo,
      platform: 'win32',
      chmod: () => { chmodCalled = true; },
      log: () => {},
    });

    expect(code).toBe(0);
    expect(chmodCalled).toBe(false);
    expect(git(repo, 'config', '--get', 'core.hooksPath')).toBe('.githooks');
  });

  it('returns non-zero and logs an error when git config fails', () => {
    const repo = makeTempDir('portos-setup-hooks-fail-');
    mkdirSync(join(repo, '.git'));

    const errors = [];
    const code = setupHooks({
      root: repo,
      exec: () => ({ status: 2, stderr: 'permission denied' }),
      log: () => {},
      error: (msg) => errors.push(msg),
    });

    expect(code).toBe(2);
    expect(errors.join('\n')).toContain('Failed to configure git hooks');
    expect(errors.join('\n')).toContain('permission denied');
  });
});
