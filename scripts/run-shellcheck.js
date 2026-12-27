#!/usr/bin/env node
// Run shellcheck over tracked shell scripts and composite action `sh`/`bash` run blocks.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import {
  YAML_FILE_RE,
  extractShellBlocks,
  remapShellcheckOutput,
  writeExtractedShellBlocks,
} from './lib/compositeActions.js';
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { probeShellcheck, selectShellFiles, shellcheckDriftNote, touchesShellcheckTooling } from './lib/shellcheck.js';
import { trackedFiles } from './lib/trackedFiles.js';

const repoRoot = join(import.meta.dirname, '..');

/** Every tracked POSIX sh / bash script and composite action eligible for shellcheck, for a full run. */
export function allShellFiles({ root = repoRoot } = {}) {
  return selectShellFiles(trackedFiles(root), { repoRoot: root }).sort();
}

/**
 * Which files to lint. Positional paths (the CI proof that shellcheck rejects a
 * known-bad fixture) win; otherwise the CI lint env decides, as run-actionlint.js does.
 */
export function resolveTargets({ argv = [], env = process.env, cwd = process.cwd(), root = repoRoot } = {}) {
  if (argv.length > 0) return argv.map((path) => relative(root, resolve(cwd, path)));
  const mode = env.CI_LINT_MODE || 'full';
  if (mode === 'full') return allShellFiles({ root });
  const repoFiles = JSON.parse(env.CI_LINT_FILES || '[]');
  const selected = selectShellFiles(repoFiles, { repoRoot: root });
  if (touchesShellcheckTooling(repoFiles)) return [...new Set([...allShellFiles({ root }), ...selected])].sort();
  return selected;
}

function main() {
  const files = resolveTargets({ argv: process.argv.slice(2) });
  if (files.length === 0) {
    console.log('No changed shell files require shellcheck.');
    process.exit(0);
  }

  const scriptFiles = [];
  const actionFiles = [];
  for (const file of files) {
    if (YAML_FILE_RE.test(file)) {
      actionFiles.push(file);
    } else {
      scriptFiles.push(file);
    }
  }

  const extractedBlocks = [];
  let actionsWithShellBlocks = 0;
  const parseErrors = [];
  for (const actionFile of actionFiles) {
    const content = readFileSync(join(repoRoot, actionFile), 'utf8');
    try {
      const blocks = extractShellBlocks(content, actionFile);
      if (blocks.length > 0) {
        actionsWithShellBlocks += 1;
        extractedBlocks.push(...blocks);
      }
    } catch (error) {
      parseErrors.push(`${actionFile}: ${error.message}`);
    }
  }
  if (parseErrors.length > 0) {
    for (const message of parseErrors) {
      console.error(`❌ shellcheck: ${message}`);
    }
    process.exit(1);
  }

  if (scriptFiles.length === 0 && extractedBlocks.length === 0) {
    console.log('No shell scripts or composite action shell blocks require shellcheck.');
    process.exit(0);
  }

  // Pregate passes the binary and version it has already probed. Standalone and CI runs
  // validate shellcheck on PATH (or SHELLCHECK_BIN) before linting.
  const checkedBin = process.env.PORTOS_PREGATE_SHELLCHECK_BIN;
  const probe = checkedBin
    ? { ok: true, bin: checkedBin, version: process.env.PORTOS_PREGATE_SHELLCHECK_VERSION || null }
    : probeShellcheck();
  if (!probe.ok) {
    console.error(`❌ shellcheck unavailable: ${probe.reason}`);
    process.exit(1);
  }
  const version = probe.version ? ` ${probe.version}` : '';
  if (extractedBlocks.length > 0) {
    console.log(
      `Running shellcheck${version} on ${scriptFiles.length} shell file(s) and ${extractedBlocks.length} composite action block(s) from ${actionsWithShellBlocks} action(s).`,
    );
  } else {
    console.log(`Running shellcheck${version} on ${scriptFiles.length} shell file(s).`);
  }
  const drift = shellcheckDriftNote(probe.version);
  if (drift) console.log(drift);

  if (extractedBlocks.length === 0) {
    const result = spawnSync(probe.bin, scriptFiles, { cwd: repoRoot, stdio: 'inherit' });
    if (result.error) {
      console.error(result.error.message);
      process.exit(1);
    }
    process.exit(result.status ?? 1);
  }

  const tempDir = mkdtempSync(join(tmpdir(), 'portos-shellcheck-'));
  let exitCode = 1;
  try {
    const entries = writeExtractedShellBlocks(extractedBlocks, tempDir);
    const args = [...scriptFiles, ...entries.map((entry) => entry.tempPath)];
    const result = spawnSync(probe.bin, args, { cwd: repoRoot, encoding: 'utf8' });
    if (result.stdout) process.stdout.write(remapShellcheckOutput(result.stdout, entries));
    if (result.stderr) process.stderr.write(remapShellcheckOutput(result.stderr, entries));
    if (result.error) {
      console.error(result.error.message);
      exitCode = 1;
    } else {
      exitCode = result.status ?? 1;
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
  process.exit(exitCode);
}

if (isDirectlyInvoked(import.meta.url)) main();
