/** Run a pull request's failing tests on its base commit too, so a break that is already on `main` fails nobody else's check. */

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, relative, sep } from 'node:path';
import { runWorktreeGit } from '../../lib/gitWorktree.js';
import { vitestEntry } from './ciNpmRunner.js';
import { DEPENDENCY_MANIFEST_RE } from './ciPlanDependencies.js';
import { formatWarningAnnotation } from './githubOutput.js';
import { fileResultsFromReport, writeSelectionFile } from './testMemoVitestDeps.js';
import { workspaceOf } from './workspaceTests.js';

const BASE_RUN_TIMEOUT_MS = 5 * 60_000;
const LISTED_LIMIT = 20;
const MODULE_DIRS = ['node_modules', 'server/node_modules', 'client/node_modules'];

const git = (cwd, ...args) => runWorktreeGit(cwd, args, { encoding: 'utf8' });

/** One file's result in words that two checkouts share: no checkout path, and no stack frames, whose line numbers move. */
function comparable({ file, failures, skipped }, root) {
  const words = message => message.split('\n').filter(line => !/^\s+at /.test(line)).join('\n').replaceAll(root, '').trim();
  return {
    file: relative(root, file).split(sep).join('/'),
    skipped,
    failures: failures.map(({ name, message }) => ({ name, message: words(message) })),
  };
}

/**
 * Splits failed files into the pull request's own failures and those the base commit has too: the same test failing in the
 * same words. A rule that lists one more offender than on the base commit therefore stays the pull request's own.
 */
export function splitFailures(failed, baseResults) {
  const onBase = new Map(baseResults.map(result => [result.file, result]));
  const own = [];
  const inherited = [];
  for (const { file, failures, skipped } of failed) {
    const base = onBase.get(file);
    const known = new Map(base?.failures.map(({ name, message }) => [name, message]));
    for (const { name, message } of failures) {
      const failure = `${file}: ${name || 'the file does not load'}`;
      if (known.get(name) === message) inherited.push(failure);
      else own.push(known.has(name) ? `${failure} (fails on main too, but not with this message)` : failure);
    }
    // Vitest reports a failed setup hook only through the tests it kept from running.
    if (failures.length === 0 || (base && skipped.some(name => !base.skipped.includes(name)))) own.push(`${file}: a setup hook failed`);
  }
  return { own, inherited };
}

/** What `files` do on the base commit, in a temporary worktree with this checkout's packages, or null when that could not run. */
async function runOnBase(baseSha, files, { scope, repoRoot, env, signal }) {
  const parent = realpathSync(mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), 'portos-base-')));
  const tree = join(parent, 'tree');
  const selection = writeSelectionFile({ scope, include: files, exclude: [] });
  try {
    if (git(repoRoot, 'worktree', 'add', '--detach', '--quiet', tree, baseSha).status !== 0) return null;
    for (const dir of MODULE_DIRS) {
      if (existsSync(join(repoRoot, dir))) symlinkSync(join(repoRoot, dir), join(tree, dir), 'dir');
    }
    const cwd = join(tree, workspaceOf(scope));
    const report = join(parent, 'report.json');
    await new Promise((resolve) => {
      const child = spawn(process.execPath, [vitestEntry(cwd), 'run', '--configLoader', 'native', '--reporter=json', `--outputFile.json=${report}`], {
        cwd, stdio: 'ignore', timeout: BASE_RUN_TIMEOUT_MS, signal,
        // What `npm run` and `runNpm` gave the run that failed; the diagnostics folder belongs to that run alone.
        env: {
          ...env, PATH: `${join(cwd, 'node_modules', '.bin')}${delimiter}${env.PATH}`, PORTOS_CI_DIAGNOSTICS_DIR: undefined,
          PORTOS_CI_TEST_SELECTION: selection.path, PORTOS_CI_TEST_FOCUSED: '1',
        },
      });
      child.once('error', resolve);
      child.once('close', resolve);
    });
    return existsSync(report) ? fileResultsFromReport(report).map(result => comparable(result, tree)) : null;
  } finally {
    git(repoRoot, 'worktree', 'remove', '--force', tree);
    rmSync(parent, { recursive: true, force: true });
    rmSync(selection.dir, { recursive: true, force: true });
  }
}

const listed = failures => failures.slice(0, LISTED_LIMIT).map(failure => `   ${failure.replace(/\s+/g, ' ')}`)
  .concat(failures.length > LISTED_LIMIT ? [`   and ${failures.length - LISTED_LIMIT} more`] : []).join('\n');
const count = failures => `${failures.length} test failure${failures.length === 1 ? '' : 's'}`;

/**
 * The exit status a pull request's failed test run deserves: 0 when its base commit fails the same tests in the same words,
 * and otherwise `status`, as after any doubt. A test file the pull request changes is always its own. So is every failure
 * when it changes a dependency manifest, because the base commit needs other packages. That also covers a release, which
 * raises the version in `package.json` and must not ship with a failing test, whoever broke it.
 */
export async function statusOfOwnFailures({ status, failed, conclusive }, { scope, repoRoot, env = process.env, signal }) {
  const baseSha = env.CI_BASE_SHA;
  if (status === 0 || !baseSha || !conclusive || failed.length === 0) return status;
  const diff = git(repoRoot, 'diff', '--name-only', '--no-renames', '-z', baseSha, 'HEAD');
  const changed = diff.stdout.split('\0').filter(Boolean);
  if (diff.status !== 0 || changed.some(path => DEPENDENCY_MANIFEST_RE.test(path))) return status;

  const results = failed.map(result => comparable(result, repoRoot));
  const files = results.map(({ file }) => file).filter(file => !changed.includes(file));
  if (files.length === 0) return status;
  const base = `main (${baseSha.slice(0, 11)})`;
  console.log(`🔎 Running ${files.length} failing test file${files.length === 1 ? '' : 's'} on ${base} to see what this pull request broke itself.`);
  const baseResults = await runOnBase(baseSha, files, { scope, repoRoot, env, signal });
  if (!baseResults) {
    console.log(`The tests could not run on ${base}, so every failure counts.`);
    return status;
  }

  const { own, inherited } = splitFailures(results, baseResults);
  if (own.length === 0) {
    console.log(`✅ ${base} has the same ${count(inherited)}, so this pull request passes:\n${listed(inherited)}`);
    console.log(formatWarningAnnotation('Already broken on main', `${count(inherited)} not counted, because ${base} has the same:\n${listed(inherited)}`));
    return 0;
  }
  console.log(`❌ This pull request caused ${count(own)}:\n${listed(own)}`);
  if (inherited.length > 0) console.log(`Leave the other ${count(inherited)} alone, because ${base} has the same:\n${listed(inherited)}`);
  return status;
}
