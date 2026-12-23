/**
 * The test files each Vitest workspace collects, enumerated without Vitest.
 *
 * `scripts/run-ci-tests.js` needs the explicit set a `full` plan runs and the
 * candidate set a `related` plan selects from, before Vitest starts. The
 * globs live here and the workspace configs import them, so the runner and
 * the config cannot disagree; `workspaceTests.test.js` pins the enumeration
 * against `vitest list` as well.
 *
 * Paths are workspace-relative posix (`lib/x.test.js`, `../scripts/x.test.js`),
 * the form the configs and the runner selection file use. `toRepoPath` /
 * `toWorkspacePath` convert to and from repo-relative paths.
 */

import { readdirSync, statSync } from 'node:fs';
import { join, posix, sep } from 'node:path';
import { BROWSER_SUITES, HARDWARE_BROWSER_SUITES } from './browserSuites.js';
import { DB_TEST_INCLUDE, resolveDbTestFiles } from './dbTestFiles.js';
import { WORKSPACE_TEST_CACHE_ROOTS } from '../../server/lib/workspaceTestCacheRoots.js';

/**
 * Directories never walked: exactly what both Vitest configs exclude at any
 * depth (`**\/node_modules/**`, `**\/.git/**`). Anything else — a `data`,
 * `dist` or `.cache` directory with a test file in it — Vitest would
 * collect, so the walker must see it too; the `vitest list` parity tests
 * pin that.
 */
const SKIP_DIRS = new Set(['node_modules', '.git']);

/**
 * The server runner covers server, scripts/migrations, lib, autofixer, the
 * doc-parity guards, and the browser supervisor beside `browser/server.js`.
 * The client owns `client/src` (see each config for why).
 */
export const SERVER_TEST_INCLUDE = Object.freeze([
  '**/*.test.js',
  '../scripts/**/*.test.js',
  '../lib/**/*.test.js',
  '../autofixer/**/*.test.js',
  '../docs/**/*.test.js',
  '../browser/**/*.test.js',
]);

/**
 * The slashdo submodule ships node:test suites; DB suites run only under vitest.config.db.js.
 * Structural guard checks run only inside their runner (`test/guards/<subject>.guard.test.js`, #16996).
 */
export const SERVER_TEST_EXCLUDE = Object.freeze([
  '**/node_modules/**',
  '../lib/slashdo/**',
  'test/guards/*/**',
  ...DB_TEST_INCLUDE,
]);

/**
 * A helper holding (part of) a suite's fixture: what it renders or serves counts
 * as the importing suite's own, for the test memo and for shard sizing.
 */
export const TEST_FIXTURE_HELPER_RE = /(?:\.fixture|\.testFixtures)\.[cm]?[jt]sx?$/;

export const CLIENT_TEST_INCLUDE = Object.freeze(['src/**/*.{test,spec}.{js,jsx}']);
/** Client guard checks run only inside their runner (`src/test/guards/<subject>.guard.test.js`, #16996). */
export const CLIENT_TEST_EXCLUDE = Object.freeze(['**/node_modules/**', '**/.git/**', 'src/test/guards/*/**']);

/**
 * Linux CI gives the registered browser contracts one browser-owner job. An
 * explicitly exported `PORTOS_CI_BROWSER_OWNER=unit` (CI's Linux server shards,
 * and pregate on every platform) excludes them from the server unit runner, so
 * the hosted contracts run once in the browser stage. Hardware-only suites
 * stay out of the software-rendered jobs. Local and Windows defaults keep both.
 */
export function browserOwnerExcludes({ env = process.env } = {}) {
  return env.PORTOS_CI_BROWSER_OWNER === 'unit'
    ? [...BROWSER_SUITES, ...HARDWARE_BROWSER_SUITES].map(path => path.slice('server/'.length)) : [];
}

/**
 * Real-Chromium client suites (`src/**\/*.browser.test.{js,jsx}`) run on
 * scheduled, release and local runs. Ordinary PR and push runs set
 * `PORTOS_CI_SKIP_CLIENT_BROWSER=1` so the client matrix stays on fast
 * happy-dom shards (docs/TESTING_STRATEGY.md).
 */
export function clientBrowserExcludes({ env = process.env } = {}) {
  return env.PORTOS_CI_SKIP_CLIENT_BROWSER === '1'
    ? ['src/**/*.browser.test.{js,jsx}'] : [];
}

/** Explicit client selectors must respect the same browser exclusion as workspace discovery. */
export function clientTestSelectors(files, env = process.env) {
  if (env.PORTOS_CI_SKIP_CLIENT_BROWSER !== '1') return files;
  return files.filter((path) => !/\.browser\.test\.[cm]?[jt]sx?$/i.test(path));
}

/** Native contracts are collected only on the hosts where their launcher runs. */
export function nativeServerExcludes({ platform = process.platform } = {}) {
  return platform === 'win32' ? ['lib/detachedSpawn.posix.test.js'] : ['lib/detachedSpawn.win32.test.js'];
}

/** Explicit server selectors must respect the same ownership as workspace discovery. */
export function serverTestSelectors(files, env) {
  const excluded = new Set([
    ...[...browserOwnerExcludes({ env }), ...nativeServerExcludes()].map(path => `server/${path}`),
    ...resolveDbTestFiles(files),
  ]);
  return files.filter((path) => !excluded.has(path));
}

/**
 * Runner scopes. `db` is the serial `portos_test` suite: it lives in the
 * server workspace but has its own config, npm script and Vitest cache
 * directory (where the recorded-dependency depfile lands).
 */
export const TEST_SCOPES = Object.freeze({
  server: { ...WORKSPACE_TEST_CACHE_ROOTS.server, script: 'test:ci' },
  client: { ...WORKSPACE_TEST_CACHE_ROOTS.client, script: 'test:ci' },
  db: { ...WORKSPACE_TEST_CACHE_ROOTS.db, script: 'test:db:ci' },
});

/** The workspace directory a scope runs in (`db` -> `server`); an unknown name passes through. */
export const workspaceOf = (scope) => TEST_SCOPES[scope]?.workspace ?? scope;

export function workspaceTestGlobs(workspace, options = {}) {
  if (workspace === 'db') return { include: [...DB_TEST_INCLUDE], exclude: ['**/node_modules/**', '../lib/slashdo/**'] };
  if (workspace === 'server') return { include: [...SERVER_TEST_INCLUDE], exclude: [...SERVER_TEST_EXCLUDE, ...browserOwnerExcludes(options), ...nativeServerExcludes(options)] };
  if (workspace === 'client') return { include: [...CLIENT_TEST_INCLUDE], exclude: [...CLIENT_TEST_EXCLUDE, ...clientBrowserExcludes(options)] };
  throw new Error(`Unknown workspace: ${workspace}`);
}

/** The subset of glob syntax the workspace configs use: `**`, `*`, `?`, `{a,b}`. */
export function globToRegExp(glob) {
  let out = '^';
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      const slash = glob[i + 2] === '/';
      out += slash ? '(?:.*/)?' : '.*';
      i += slash ? 2 : 1;
    } else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else if (c === '{') {
      const close = glob.indexOf('}', i);
      out += `(?:${glob.slice(i + 1, close).split(',').map(escapeRegex).join('|')})`;
      i = close;
    } else out += escapeRegex(c);
  }
  return new RegExp(`${out}$`);
}

const escapeRegex = (text) => text.replace(/[.+^$()|[\]\\]/g, '\\$&');

/** Walk from the literal prefix of each include glob; a walk never leaves the repository. */
function walkRoots(include) {
  return [...new Set(include.map((glob) => {
    const literal = glob.split('/').filter((part) => !/[*?{]/.test(part));
    const stop = glob.split('/').findIndex((part) => /[*?{]/.test(part));
    return (stop === -1 ? literal.slice(0, -1) : literal.slice(0, stop)).join('/') || '.';
  }))];
}

/**
 * Every test file the workspace config collects, workspace-relative, sorted.
 * `repoRoot` locates the workspace on disk; `workspaceDir` is the vitest
 * root (`server` or `client`).
 */
export function listWorkspaceTests(workspace, { repoRoot, platform, env } = {}) {
  const { include, exclude } = workspaceTestGlobs(workspace, { platform, env });
  const includes = include.map(globToRegExp);
  const excludes = exclude.map(globToRegExp);
  const workspaceAbs = join(repoRoot, workspaceOf(workspace));
  const found = [];
  const walk = (relDir) => {
    const absDir = relDir === '.' ? workspaceAbs : join(workspaceAbs, ...relDir.split('/'));
    let entries;
    try { entries = readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const rel = relDir === '.' ? entry.name : `${relDir}/${entry.name}`;
      let isDirectory = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        try { isDirectory = statSync(join(absDir, entry.name)).isDirectory(); } catch { continue; }
      }
      if (isDirectory) { walk(rel); continue; }
      if (includes.some((re) => re.test(rel)) && !excludes.some((re) => re.test(rel))) found.push(rel);
    }
  };
  for (const root of walkRoots(include)) walk(root);
  return [...new Set(found)].sort(); // overlapping walk roots (db globs) reach a file twice
}

/** `lib/x.test.js` in `server` -> `server/lib/x.test.js`; `../scripts/x.test.js` -> `scripts/x.test.js`. */
export function toRepoPath(scope, workspaceRel) {
  return posix.normalize(posix.join(workspaceOf(scope), workspaceRel.split(sep).join('/')));
}

/** The inverse of `toRepoPath`. */
export function toWorkspacePath(scope, repoRel) {
  const workspace = workspaceOf(scope);
  const normalized = repoRel.split(sep).join('/');
  return normalized.startsWith(`${workspace}/`) ? normalized.slice(workspace.length + 1) : `../${normalized}`;
}
