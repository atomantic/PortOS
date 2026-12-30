#!/usr/bin/env node

/**
 * Fail a pull request or local pregate run whose relative imports spell a path
 * in a case that differs from the tracked (or working-tree) file.
 *
 * macOS (APFS) and Windows (NTFS) resolve `./Foo.js` to a tracked `foo.js`;
 * Linux does not. Resolving relative specifiers against Git's exact spellings
 * lets both hosted CI (the always-run `impact` job) and local pregate catch
 * this class of Linux-only failure before push.
 *
 * For every changed JavaScript module (or every present one, when no base is
 * known or a case-only rename occurred), each relative specifier — static
 * `import`/`export … from`, a literal dynamic `import('./x')`, CommonJS
 * `require('./x')`, importer-anchored `createRequire()`, single-argument
 * `require.resolve('./x')`, and `new URL('./x', import.meta.url)` — is
 * resolved against the repo's exact
 * file spellings, trying the usual extension and index completions. A
 * specifier that matches a file only case-insensitively is a mismatch; one
 * that matches nothing at all is left to the module loader (an alias, a
 * generated file, a package path).
 *
 *   node scripts/check-import-case.js [--base <sha>] [--worktree]
 *     # default base: $CI_BASE_SHA, then $CI_GATED_BASE_SHA
 *
 * ZERO external dependencies — this runs before `npm ci` in the impact job
 * and during local pregate even when node_modules is missing or drifted.
 */

import { dirname, posix } from 'node:path';
import { createGuardCorpus } from '../lib/guardCorpus.js';
import { readWorktreeGit, runWorktreeGit } from '../lib/gitWorktree.js';
import { moduleImports } from './lib/sourceTokens.js';
import { isDirectlyInvoked } from './lib/directInvocation.js';

const MODULE_RE = /\.(?:[cm]?jsx?|tsx?)$/i;
const RAW_RELATIVE_LITERAL_RE = /(['"`])(\.\.?\/[^'"`\n\\]+)\1/g;
const COMPLETIONS = ['', '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '/index.js', '/index.jsx', '/index.ts', '/index.tsx'];

/** Relative specifiers in a module's executable code. */
export function relativeSpecifiers(source, options) {
  const { statics, deferred, assetUrls, requires } = moduleImports(source, { ...options, includeAssetUrls: true, includeRequires: true });
  const found = [...statics, ...deferred, ...assetUrls, ...requires];
  return found.filter((specifier) => specifier.startsWith('./') || specifier.startsWith('../'))
    .map((specifier) => specifier.split(/[?#]/)[0]);
}

/**
 * Case mismatches between a file's relative specifiers and the tracked tree.
 *
 * @param {string} file - repo-relative path of the importing module
 * @param {string} source - its text
 * @param {Set<string>} tracked - every `git ls-files` path, exact spelling
 * @param {Map<string, string[]>} [folded] - lowercase path → tracked spellings
 * @returns {Array<{file: string, specifier: string, resolved: string, tracked: string}>}
 */
export function importCaseMismatches(file, source, tracked, folded = foldTracked(tracked)) {
  // Fast path: tokenization is the expensive step on every tracked module. A
  // mismatch needs a relative quoted literal, so a file with none of them, or
  // whose literals all resolve exactly, cannot report one.
  if (!mayHaveCaseMismatch(file, source, tracked, folded)) return [];
  const mismatches = [];
  for (const specifier of relativeSpecifiers(source, { jsx: !/\.ts$/i.test(file) })) {
    const target = posix.normalize(posix.join(posix.dirname(file), specifier));
    if (target.startsWith('../')) continue;
    const candidates = COMPLETIONS.map((completion) => `${target}${completion}`);
    if (candidates.some((candidate) => tracked.has(candidate))) continue;
    const insensitive = candidates.flatMap((candidate) => folded.get(candidate.toLowerCase()) ?? []);
    if (insensitive.length > 0) mismatches.push({ file, specifier, resolved: target, tracked: insensitive[0] });
  }
  return mismatches;
}

/**
 * Cheap, conservative pre-check for `importCaseMismatches`: false only when the
 * exact scan could not report anything. Every executable specifier is a quoted
 * relative literal, so a raw-text scan that finds no case-only candidate proves
 * the full scan empty. A backslash inside a candidate's quotes can hide an
 * escaped specifier, so those files always take the exact path.
 */
function mayHaveCaseMismatch(file, source, tracked, folded) {
  if (/['"`]\\|\.\.?\\|\.\.?\/[^'"`\n]*\\/.test(source)) return true;
  if (!source.includes('./')) return false;
  for (const match of source.matchAll(RAW_RELATIVE_LITERAL_RE)) {
    const target = posix.normalize(posix.join(posix.dirname(file), match[2].split(/[?#]/)[0]));
    if (target.startsWith('../')) continue;
    const candidates = COMPLETIONS.map((completion) => `${target}${completion}`);
    if (candidates.some((candidate) => tracked.has(candidate))) continue;
    if (candidates.some((candidate) => folded.has(candidate.toLowerCase()))) return true;
  }
  return false;
}

/** Lowercased path → the tracked spellings that fold to it. */
function foldTracked(tracked) {
  const folded = new Map();
  for (const path of tracked) {
    const key = path.toLowerCase();
    folded.set(key, [...(folded.get(key) ?? []), path]);
  }
  return folded;
}

const gitOptions = { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 };
const gitPaths = (args, cwd) => readWorktreeGit(cwd, ['--no-optional-locks', ...args], gitOptions).split('\0').filter(Boolean);

function diffChangedPaths(diffArgs, cwd, folded) {
  const diff = runWorktreeGit(cwd, ['--no-optional-locks', 'diff', '--name-status', '-z', '--no-renames', ...diffArgs], gitOptions);
  if (diff.error || diff.status !== 0) return null;
  const fields = diff.stdout.split('\0');
  const changed = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [status, path] = [fields[index], fields[index + 1]];
    if (status === 'D') {
      // A case-only target move can break an unchanged importer. Check the
      // entire tree when a removed spelling still resolves case-insensitively.
      if (folded.has(path.toLowerCase())) return null;
    } else {
      changed.push(path);
    }
  }
  return changed;
}

function gatedChangedPaths(gatedBaseSha, cwd, folded) {
  // The green push base may be a disconnected shallow commit. Compare the
  // two trees directly, without asking git to find a merge base.
  return diffChangedPaths([`${gatedBaseSha}..HEAD`, '--'], cwd, folded);
}

function committedChangedPaths({ cwd, baseSha, gatedBaseSha, folded }) {
  if (baseSha) return diffChangedPaths([`${baseSha}...HEAD`, '--'], cwd, folded);
  if (gatedBaseSha) return gatedChangedPaths(gatedBaseSha, cwd, folded);
  return null;
}

function worktreePresentFiles(cwd) {
  const present = new Set(gitPaths(['ls-files', '-z'], cwd));
  for (const deleted of gitPaths(['ls-files', '--deleted', '-z'], cwd)) present.delete(deleted);
  const untracked = gitPaths(['ls-files', '--others', '--exclude-standard', '-z'], cwd);
  for (const path of untracked) present.add(path);
  return { present, untracked };
}

function worktreeChangedPaths({ cwd, baseSha, gatedBaseSha, folded, untracked }) {
  const committed = committedChangedPaths({ cwd, baseSha, gatedBaseSha, folded });
  if (committed === null) return null;
  const staged = diffChangedPaths(['--cached', 'HEAD', '--'], cwd, folded);
  if (staged === null) return null;
  const unstaged = diffChangedPaths(['--'], cwd, folded);
  if (unstaged === null) return null;
  return [...new Set([...committed, ...staged, ...unstaged, ...untracked])];
}

const isNodeModulesPath = (path) => path.startsWith('node_modules/') || path.includes('/node_modules/');

/**
 * Check the changed modules (or every tracked/present module) of a checkout.
 *
 * @param {{cwd?: string, baseSha?: string|null, gatedBaseSha?: string|null, worktree?: boolean}} [options]
 * @returns {{checked: number, mismatches: Array<object>}}
 */
export function checkImportCase({ cwd = process.cwd(), baseSha = null, gatedBaseSha = null, worktree = false } = {}) {
  let present;
  let untracked = [];
  if (worktree) {
    ({ present, untracked } = worktreePresentFiles(cwd));
  } else {
    present = new Set(gitPaths(['ls-files', '-z'], cwd));
  }
  const folded = foldTracked(present);
  const changed = worktree
    ? worktreeChangedPaths({ cwd, baseSha, gatedBaseSha, folded, untracked })
    : committedChangedPaths({ cwd, baseSha, gatedBaseSha, folded });
  const modules = (changed ?? [...present]).filter((path) => present.has(path) && MODULE_RE.test(path) && !isNodeModulesPath(path));
  const { read } = createGuardCorpus(cwd);
  const mismatches = modules.flatMap((file) => {
    let source;
    try {
      source = read(file);
    } catch {
      return [];
    }
    return importCaseMismatches(file, source, present, folded);
  });
  return { checked: modules.length, mismatches };
}

function parseArgs(argv) {
  const options = {
    baseSha: process.env.CI_BASE_SHA || null,
    gatedBaseSha: process.env.CI_GATED_BASE_SHA || null,
    worktree: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--base') {
      options.baseSha = argv[index + 1] || null;
      options.gatedBaseSha = null;
      index += 1;
    } else if (argv[index] === '--worktree') {
      options.worktree = true;
    } else {
      throw new Error(`Unknown option: ${argv[index]}.`);
    }
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const { checked, mismatches } = checkImportCase({ ...options, cwd: dirname(import.meta.dirname) });
  if (mismatches.length > 0) {
    console.error(`❌ check-import-case: ${mismatches.length} import path(s) differ from the tracked file only in case — Linux cannot resolve them:`);
    for (const { file, specifier, tracked } of mismatches) console.error(`  import ${file}: '${specifier}' → tracked as ${tracked}`);
    process.exitCode = 1;
    return;
  }
  console.log(`✅ Import case check: checked ${checked} module(s), every relative import matches the tracked spelling.`);
}

if (isDirectlyInvoked(import.meta.url)) main();
