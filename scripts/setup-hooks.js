#!/usr/bin/env node
/**
 * Configures Git to use the committed `.githooks` directory (`core.hooksPath`)
 * and ensures `.githooks/pre-push` is executable on POSIX hosts.
 *
 * Called by `npm run setup:hooks` and `scripts/setup.js`. Imports only Node
 * builtins (and `./lib/directInvocation.js`) so it runs on a bare checkout
 * before `npm install` creates `node_modules`.
 *
 * Safe and idempotent in primary checkouts, linked worktrees (`.git` file),
 * and non-Git archive directories (skips cleanly with exit 0 when `.git` is
 * absent).
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectlyInvoked } from './lib/directInvocation.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HOOKS_DIR = '.githooks';
const PRE_PUSH_HOOK = 'pre-push';

function runGit(args, cwd) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

/** Configures core.hooksPath=.githooks and executable mode; returns process exit code. */
export function setupHooks({
  root = ROOT,
  platform = process.platform,
  exec = runGit,
  chmod = chmodSync,
  log = console.log,
  error = console.error,
} = {}) {
  if (!existsSync(join(root, '.git'))) {
    log('ℹ️ Skipping git hooks setup: not a git checkout (no .git metadata found).');
    return 0;
  }

  const result = exec(['config', 'core.hooksPath', HOOKS_DIR], root);
  if (result.status !== 0) {
    const detail = (result.stderr || result.error?.message || '').trim() || `exit ${result.status ?? 1}`;
    error(`❌ Failed to configure git hooks (core.hooksPath=${HOOKS_DIR}): ${detail}`);
    return result.status ?? 1;
  }

  const hookPath = join(root, HOOKS_DIR, PRE_PUSH_HOOK);
  if (platform !== 'win32' && existsSync(hookPath)) {
    try {
      chmod(hookPath, 0o755);
    } catch (err) {
      error(`❌ Failed to make ${HOOKS_DIR}/${PRE_PUSH_HOOK} executable: ${err.message ?? err}`);
      return 1;
    }
  }

  log(`✅ Configured git hooks for PortOS (core.hooksPath=${HOOKS_DIR}).`);
  return 0;
}

if (isDirectlyInvoked(import.meta.url)) {
  process.exitCode = setupHooks();
}
