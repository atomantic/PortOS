#!/usr/bin/env node
// Run the pinned ruff over tracked Python files using ruff.toml.

import { spawnSync } from 'node:child_process';
import { join, relative, resolve } from 'node:path';
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { probeRuff, RUFF_VERSION, selectPythonFiles, touchesRuffConfig, touchesRuffTooling } from './lib/ruff.js';
import { trackedFiles } from './lib/trackedFiles.js';

const repoRoot = join(import.meta.dirname, '..');

/** Every tracked Python file eligible for ruff, for a full run. */
export function allPythonFiles({ root = repoRoot } = {}) {
  return selectPythonFiles(trackedFiles(root, ['*.py'])).sort();
}

/**
 * Which files to lint. Positional paths (the CI proof that ruff rejects a
 * known-bad fixture) win; otherwise the CI lint env decides, as run-actionlint.js
 * and run-shellcheck.js do.
 */
export function resolveTargets({ argv = [], env = process.env, cwd = process.cwd(), root = repoRoot } = {}) {
  if (argv.length > 0) return argv.map((path) => relative(root, resolve(cwd, path)));
  const mode = env.CI_LINT_MODE || 'full';
  if (mode === 'full') return allPythonFiles({ root });
  const repoFiles = JSON.parse(env.CI_LINT_FILES || '[]');
  const selected = selectPythonFiles(repoFiles);
  if (touchesRuffConfig(repoFiles) || touchesRuffTooling(repoFiles)) {
    return [...new Set([...allPythonFiles({ root }), ...selected])].sort();
  }
  return selected;
}

function main() {
  const files = resolveTargets({ argv: process.argv.slice(2) });
  if (files.length === 0) {
    console.log('No changed Python files require ruff.');
    process.exit(0);
  }
  // Pregate passes the binary it has already probed. Standalone and CI runs
  // validate ruff on PATH (or RUFF_BIN) before linting.
  const checkedBin = process.env.PORTOS_PREGATE_RUFF_BIN;
  const probe = checkedBin ? { ok: true, bin: checkedBin, version: RUFF_VERSION } : probeRuff();
  if (!probe.ok) {
    console.error(`❌ ruff unavailable: ${probe.reason}`);
    process.exit(1);
  }
  console.log(`Running ruff ${probe.version} on ${files.length} Python file(s).`);
  const result = spawnSync(
    probe.bin,
    ['check', '--no-cache', '--config', join(repoRoot, 'ruff.toml'), '--', ...files],
    { cwd: repoRoot, stdio: 'inherit' },
  );
  if (result.error) {
    console.error(result.error.message);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}

if (isDirectlyInvoked(import.meta.url)) main();
