#!/usr/bin/env node
// `npm run lint`: run Biome over the lintable workspaces, as pregate and CI do.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isDirectlyInvoked } from './lib/directInvocation.js';
import {
  CLIENT_LINT_CONFIG_RE,
  CLIENT_LINT_RE,
  SERVER_LINT_CONFIG_RE,
  SERVER_LINT_FILE_RE,
  SHARED_LINT_FILE_RE,
} from './lib/serverLintSurface.js';

const repoRoot = join(import.meta.dirname, '..');

// Biome ships a Node wrapper (`#!/usr/bin/env node`) as its bin, which then execs
// the platform binary from the matching @biomejs/cli-* optional dependency. So it
// is spawned through the current `process.execPath` exactly like the old eslint bin
// was — no PATH lookup, and no Windows `.cmd` shim in play.
export const BIOME_BIN = join(
  repoRoot, 'client', 'node_modules', '@biomejs', 'biome', 'bin', 'biome',
);

export const LINT_MODES = ['files', 'full'];

// CI's lint job used to run this fixture as a separate step. It proves Biome and
// the GritQL plugins still reject known-bad code, so a rule edit that silently
// stops biting fails here and in pregate, not only in CI.
export const RUNTIME_LINT_FIXTURE = 'scripts/fixtures/biome/runtime-lint.mjs';
export const UI_COPY_CHECK = 'scripts/check-ui-copy.js';
export const UI_COPY_GLOSSARY = 'server/lib/ui/copyGlossary.js';
export const UI_COPY_TRIGGER_FILES = [UI_COPY_CHECK, UI_COPY_GLOSSARY];

/** Narrow a repo-wide changed-file list to the client sources Biome lints. */
export function selectClientFiles(repoFiles) {
  return repoFiles
    .filter((path) => CLIENT_LINT_RE.test(path))
    .map((path) => path.replace(/^client\//, ''));
}

/** Narrow a repo-wide changed-file list to the server sources Biome lints, stripping `server/`. */
export function selectServerFiles(repoFiles) {
  return repoFiles
    .filter((path) => SERVER_LINT_FILE_RE.test(path))
    .map((path) => path.replace(/^server\//, ''));
}

/** Narrow a repo-wide changed-file list to the shared root sources Biome lints. */
export function selectSharedFiles(repoFiles) {
  return repoFiles.filter((path) => SHARED_LINT_FILE_RE.test(path));
}

/** True when a changed-file list touches a client or shared Biome config or GritQL plugin. */
export function touchesClientLintConfig(repoFiles) {
  return repoFiles.some((path) => CLIENT_LINT_CONFIG_RE.test(path));
}

/** True when a changed-file list touches a server or repo-root Biome config or GritQL plugin. */
export function touchesLintConfig(repoFiles) {
  return repoFiles.some((path) => SERVER_LINT_CONFIG_RE.test(path));
}

/** True when a changed-file list touches the UI copy checker or its banned-term glossary. */
export function triggersFullUiCopyCheck(repoFiles) {
  return repoFiles.some((path) => UI_COPY_TRIGGER_FILES.includes(path));
}

// Both trees reject warnings, including diagnostics whose severity comes from tool defaults.
const SERVER_LINT_BASE = ['lint', '--error-on-warnings', '--max-diagnostics=20'];
export const SERVER_LINT_ARGS = [...SERVER_LINT_BASE, '.'];
// Repo root. Pass the linted trees and root config explicitly: `biome lint .`
// errors on the nested server/ and client/ configs, which are their own roots.
// biome.jsonc's includes still drop lib/slashdo and node_modules.
export const SHARED_LINT_ARGS = [...SERVER_LINT_BASE, 'scripts', 'lib', 'autofixer', 'browser', 'ecosystem.config.cjs'];

/** Build the Biome argv for a client lint run. Pure, so the CI matrix is testable. */
export function buildLintArgs({ mode, clientFiles = [], configChanged = false }) {
  // `--error-on-warnings` holds the client's documented lint policy: every rule is
  // 'error' or off, never 'warn'. Biome defaults many rules to warn, so a rule
  // added later without an explicit severity would otherwise slip through CI.
  const base = ['lint', '--error-on-warnings'];
  if (mode === 'full' || configChanged) return [...base, '.'];
  // The CI plan excludes deleted paths. A remaining path can still be excluded
  // by biome.jsonc's `files.includes`, which can leave Biome with no files.
  return [...base, '--no-errors-on-unmatched', ...clientFiles];
}

/** Build the Biome argv for a server lint run. */
export function buildServerLintArgs({ mode, serverFiles = [], configChanged = false }) {
  if (mode === 'full' || configChanged) return SERVER_LINT_ARGS;
  return [...SERVER_LINT_BASE, '--no-errors-on-unmatched', ...serverFiles];
}

/** Build the Biome argv for a shared repo-root lint run. */
export function buildSharedLintArgs({ mode, sharedFiles = [], configChanged = false }) {
  if (mode === 'full' || configChanged) return SHARED_LINT_ARGS;
  return [...SERVER_LINT_BASE, '--no-errors-on-unmatched', ...sharedFiles];
}

function runNode(args, cwd) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.on('data', chunk => stderr.push(chunk));
    child.on('error', error => stderr.push(Buffer.from(`${error.message}\n`)));
    child.on('close', status => resolve({ status: status ?? 1, stdout, stderr }));
  });
}

function runBiome(args, cwd) {
  return runNode([BIOME_BIN, ...args], cwd);
}

async function main() {
  const mode = process.env.CI_LINT_MODE || 'full';
  if (!LINT_MODES.includes(mode)) {
    console.error(`Unsupported CI lint mode: ${mode}`);
    process.exit(2);
  }

  const repoFiles = JSON.parse(process.env.CI_LINT_FILES || '[]');
  const clientFiles = selectClientFiles(repoFiles);
  const serverFiles = selectServerFiles(repoFiles);
  const sharedFiles = selectSharedFiles(repoFiles);
  const clientConfigChanged = touchesClientLintConfig(repoFiles);
  const configChanged = touchesLintConfig(repoFiles);
  const fullClientTree = mode === 'full' || clientConfigChanged;
  const fullServerTree = mode === 'full' || configChanged;
  const lintClient = fullClientTree || clientFiles.length > 0;
  const lintServer = fullServerTree || serverFiles.length > 0;
  const lintShared = fullServerTree || sharedFiles.length > 0;
  const lintRuntimeFixtures = fullServerTree || repoFiles.includes(RUNTIME_LINT_FIXTURE);
  const uiCopyFiles = repoFiles.filter((file) => /^client\/src\/.*\.jsx$/i.test(file) && !/\.test\.jsx$/i.test(file));
  const checkUiCopyFull = mode === 'full' || triggersFullUiCopyCheck(repoFiles);
  const checkUiCopy = checkUiCopyFull || uiCopyFiles.length > 0;
  if (!lintClient && !lintServer && !lintShared && !lintRuntimeFixtures && !checkUiCopy) {
    console.log('No changed client, server, scripts, lib, autofixer, or browser JavaScript files require linting.');
    process.exit(0);
  }

  if (!existsSync(BIOME_BIN)) {
    console.error(`❌ Biome not found at ${BIOME_BIN} — run \`npm ci --prefix client\` first.`);
    process.exit(1);
  }

  const checks = [];
  if (lintClient) {
    const heading = fullClientTree
      ? (mode === 'full' ? 'Running client lint in full mode.' : 'Running client lint (whole tree).')
      : `Running client lint in files mode (${clientFiles.length} file(s)).`;
    checks.push({
      heading,
      result: runBiome(buildLintArgs({ mode, clientFiles, configChanged: clientConfigChanged }), join(repoRoot, 'client')),
    });
  }
  if (lintServer) {
    const heading = fullServerTree
      ? 'Running server lint (whole tree).'
      : `Running server lint in files mode (${serverFiles.length} file(s)).`;
    checks.push({
      heading,
      result: runBiome(buildServerLintArgs({ mode, serverFiles, configChanged }), join(repoRoot, 'server')),
    });
  }
  if (lintShared) {
    const heading = fullServerTree
      ? 'Running scripts, lib, autofixer, and browser lint.'
      : `Running shared lint in files mode (${sharedFiles.length} file(s)).`;
    checks.push({
      heading,
      result: runBiome(buildSharedLintArgs({ mode, sharedFiles, configChanged }), repoRoot),
    });
  }

  if (lintRuntimeFixtures) {
    checks.push({
      heading: 'Running runtime lint fixtures.',
      result: runNode(['--test', RUNTIME_LINT_FIXTURE], repoRoot),
    });
  }

  if (checkUiCopy) {
    const args = checkUiCopyFull ? [UI_COPY_CHECK] : [UI_COPY_CHECK, ...uiCopyFiles];
    checks.push({
      heading: 'Running UI copy check.',
      result: runNode(args, repoRoot),
    });
  }

  // The processes are already running. Emit complete workspace reports in order.
  let status = 0;
  for (const check of checks) {
    const result = await check.result;
    console.log(check.heading);
    process.stdout.write(Buffer.concat(result.stdout));
    process.stderr.write(Buffer.concat(result.stderr));
    status = result.status || status;
  }
  process.exitCode = status;
}

if (isDirectlyInvoked(import.meta.url)) await main();
