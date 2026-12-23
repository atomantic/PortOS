#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { probeShellcheck, selectShellFiles } from './lib/shellcheck.js';
import { trackedFiles } from './lib/trackedFiles.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Every tracked POSIX sh / bash script eligible for shellcheck, for a full run. */
export function allShellFiles({ root = repoRoot } = {}) {
  return selectShellFiles(trackedFiles(root, ['*.sh']), { repoRoot: root }).sort();
}

/**
 * Which files to lint. Positional paths (the CI proof that shellcheck rejects a
 * known-bad fixture) win; otherwise the CI lint env decides, as run-actionlint.js does.
 */
export function resolveTargets({ argv = [], env = process.env, cwd = process.cwd(), root = repoRoot } = {}) {
  if (argv.length > 0) return argv.map((path) => relative(root, resolve(cwd, path)));
  const mode = env.CI_LINT_MODE || 'full';
  if (mode === 'full') return allShellFiles({ root });
  return selectShellFiles(JSON.parse(env.CI_LINT_FILES || '[]'), { repoRoot: root });
}

function main() {
  const files = resolveTargets({ argv: process.argv.slice(2) });
  if (files.length === 0) {
    console.log('No changed shell files require shellcheck.');
    process.exit(0);
  }
  // Pregate passes the binary it has already checked. Standalone and CI runs
  // validate shellcheck on PATH (or SHELLCHECK_BIN) before linting.
  const checkedBin = process.env.PORTOS_PREGATE_SHELLCHECK_BIN;
  const probe = checkedBin ? { ok: true, bin: checkedBin, version: null } : probeShellcheck();
  if (!probe.ok) {
    console.error(`❌ shellcheck unavailable: ${probe.reason}`);
    process.exit(1);
  }
  const version = probe.version ? ` ${probe.version}` : '';
  console.log(`Running shellcheck${version} on ${files.length} shell file(s).`);
  const result = spawnSync(probe.bin, files, { cwd: repoRoot, stdio: 'inherit' });
  if (result.error) {
    console.error(result.error.message);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}

if (isDirectlyInvoked(import.meta.url)) main();
