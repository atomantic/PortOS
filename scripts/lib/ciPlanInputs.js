/**
 * Repository inputs of the CI plan builder: the diff, the tracked files and the tests that name a changed file.
 *
 * Builtins only: the planner runs before `npm ci`.
 */

import { execFileSync } from 'node:child_process';
import { readGitObjects, runWorktreeGit } from '../../lib/gitWorktree.js';
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { escapeRegExp } from '../../server/lib/textUtils.js';
import { MODULE_SOURCE_RE } from './moduleGraph.js';
import { TEST_FILE_GLOBS, isExecutable, isTestFile, sourceReferencePattern } from './ciPlanRules.js';
import { selectShellFiles } from './shellcheck.js';
import { resolveVitestHarnessClosures } from './vitestHarness.js';

/** Each changed module's text at the base commit, null for one the change adds. The nearest tests compare it with today's. */
export function collectPreviousTexts(files, { cwd, baseSha }) {
  const modules = files.filter((path) => MODULE_SOURCE_RE.test(path) && !isTestFile(path));
  const objects = readGitObjects(cwd, modules.map((path) => `${baseSha}:${path}`));
  return new Map(modules.map((path) => [path, objects.get(`${baseSha}:${path}`)]));
}

// Git's display output quotes non-ASCII/control characters; trimming also
// changes valid paths. Read raw NUL-delimited paths so selectors stay exact.
const gitPaths = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  .split('\0')
  .filter(Boolean);

const TEST_REFERENCE_GREP_LIMIT = 20;
// Below this many candidate tests, reading them directly is faster than spawning `git grep`.
export const TEST_REFERENCE_GREP_MIN = 32;

const grepTestReferences = (cwd, changedSources) => {
  if (changedSources.length === 0 || changedSources.length > TEST_REFERENCE_GREP_LIMIT) return null;
  const basenames = [...new Set(changedSources.map(basenameOf))];
  if (basenames.some((name) => !name || name.includes('\n'))) return null;
  const grep = runWorktreeGit(cwd, [
    'grep', '-F', '-l', '-z', '--no-textconv', '--no-recurse-submodules',
    ...basenames.flatMap((name) => ['-e', name]), '--', ...TEST_FILE_GLOBS,
  ], { encoding: 'utf8' });
  // Git grep exits 1 on a successful search with no hits. Other failures
  // leave the candidate set unknown, so fall back to the full test list.
  if (grep.error || grep.stderr || (grep.status !== 0 && grep.status !== 1)) return null;
  return new Set(grep.stdout.split('\0').filter(Boolean));
};

const testReferencePaths = (cwd, changedSources) => {
  const hits = grepTestReferences(cwd, changedSources);
  if (hits) {
    return gitPaths(['ls-files', '--stage', '-z', '--', ...TEST_FILE_GLOBS], cwd)
      .flatMap((entry) => {
        const path = entry.slice(entry.indexOf('\t') + 1);
        return !entry.startsWith('100') || hits.has(path) ? [path] : [];
      });
  }
  return gitPaths(['ls-files', '-z', '--', ...TEST_FILE_GLOBS], cwd);
};

const candidateTestPaths = (cwd, changedSources, { testFiles, workingTreeFiles, useGitGrep }) => {
  if (!testFiles) return testReferencePaths(cwd, useGitGrep ? changedSources : []);
  if (!useGitGrep || !workingTreeFiles || testFiles.length <= TEST_REFERENCE_GREP_MIN) return testFiles;
  const hits = grepTestReferences(cwd, changedSources);
  if (!hits) return testFiles;
  const candidates = new Set([...hits, ...workingTreeFiles]);
  return testFiles.filter((path) => candidates.has(path));
};

const WORD_RUN_RE = /[A-Za-z0-9_]+/g;
const wordRuns = (text) => text.match(WORD_RUN_RE) ?? [];

/**
 * Candidate test files, read once. Small CI diffs use one Git grep to find
 * candidates containing any changed basename, then apply the same exact
 * word-boundary checks. Large diffs and local working-tree overrides read all
 * tracked tests, without a repository-wide search per source (#14866).
 * Non-regular tracked entries also need the exact scan: Git grep skips
 * symlinks, but the working-tree reader can follow them.
 *
 * Each test also keeps its set of maximal word runs. Every pattern here is a
 * word-boundary-delimited literal, so each word run of that literal must
 * appear whole in any file it matches — a necessary condition that rejects
 * nearly every file before the regex runs.
 */
const createTestReferenceIndex = (cwd, testPaths) => {
  const byPath = new Map();
  for (const path of testPaths) {
    let text;
    try {
      text = readFileSync(join(cwd, path), 'utf8');
    } catch (err) {
      // Deleted from the working tree, or a submodule gitlink: git grep skips both.
      if (err.code === 'ENOENT' || err.code === 'EISDIR') continue;
      throw err;
    }
    byPath.set(path, { text, words: new Set(wordRuns(text)) });
  }

  const matcher = (pattern, literal) => {
    const regex = new RegExp(pattern);
    const required = wordRuns(literal);
    return ({ text, words }) => required.every((word) => words.has(word)) && regex.test(text);
  };
  const byBasename = new Map();
  const tokenMatchers = new Map();
  return {
    /** Tests naming `sourcePath` by basename (see sourceReferencePattern), in path order. */
    referencing(sourcePath) {
      const name = basenameOf(sourcePath);
      if (!byBasename.has(name)) {
        const matches = matcher(sourceReferencePattern(sourcePath), name);
        byBasename.set(name, [...byPath].filter(([, entry]) => matches(entry)).map(([path]) => path));
      }
      return byBasename.get(name);
    },
    /** Whether the indexed test at `path` names `token` as a whole identifier-delimited token. */
    mentions(path, token) {
      const entry = byPath.get(path);
      if (!entry) return false;
      if (!tokenMatchers.has(token)) {
        tokenMatchers.set(token, matcher(`(^|[^A-Za-z0-9_])${escapeRegExp(token)}([^A-Za-z0-9_]|$)`, token));
      }
      return tokenMatchers.get(token)(entry);
    },
  };
};

const basenameOf = (path) => path.slice(path.lastIndexOf('/') + 1);

/** Basenames carried by more than one present, executable, non-test source. */
const sharedSourceBasenames = (files) => {
  const seen = new Set();
  const shared = new Set();
  for (const path of files) {
    if (!isExecutable(path) || isTestFile(path)) continue;
    const name = basenameOf(path);
    (seen.has(name) ? shared : seen).add(name);
  }
  return shared;
};

/**
 * Keep the basename hits that plausibly mean THIS copy of a shared basename:
 * a test inside the source's directory subtree (it reaches the file as
 * `./name` or `../name`), or one whose text also names the source's parent
 * directory as a token (`cos-runner`, `aiToolkit`, `join(…, 'imageGen', …)`).
 * A test naming only another directory's `index.js` is dropped; one that
 * imports this copy is found through its imports. A repo-root source has no
 * parent to tell copies apart, so it keeps every hit (#11870).
 */
const narrowSharedBasenameHits = (source, hits, index) => {
  const dir = posix.dirname(source);
  if (dir === '.' || hits.length === 0) return hits;
  const parent = basenameOf(dir);
  return hits.filter((path) => path.startsWith(`${dir}/`) || index.mentions(path, parent));
};

/** Find test references without walking the module graph. Local callers can supply their worktree inventory. */
export function collectPathContractTests(changedSources, presentFiles, {
  cwd = process.cwd(), testFiles, workingTreeFiles = null, useGitGrep = true,
} = {}) {
  if (changedSources.length === 0) return {};
  const sharedBasenames = sharedSourceBasenames(presentFiles);
  const index = createTestReferenceIndex(cwd, candidateTestPaths(cwd, changedSources, { testFiles, workingTreeFiles, useGitGrep }));
  return Object.fromEntries(changedSources.map((path) => {
    const hits = index.referencing(path);
    return [path, sharedBasenames.has(basenameOf(path)) ? narrowSharedBasenameHits(path, hits, index) : hits];
  }));
}

/**
 * Every file that changed since the last green run of `main`, or null when git cannot tell. Two-dot: a tree
 * comparison, so the base need not be an ancestor of HEAD and needs no merge base in the shallow clone.
 * --no-renames lists a moved file under both paths.
 */
function changedSinceGreenRun(gatedBaseSha, cwd) {
  try {
    return gitPaths(['diff', '-z', '--name-only', '--no-renames', gatedBaseSha, 'HEAD'], cwd);
  } catch (err) {
    console.warn(`⚠️ No diff against the last green main run (${err.message.split('\n')[0]}); the database job runs`);
    return null;
  }
}

/**
 * What the plan of one tier reads from the checkout. A pull request (`pr`): its diff against `baseSha`, the shell
 * scripts in it and the tests that name a changed file. The other tiers run whole suites; a push to `main` also
 * gets `gatedChangedFiles`, its diff against the last green run, null without one, plus `vitestHarness` when that
 * diff is known so database harness helpers stay gated consistently with pull requests.
 */
export function collectPlanInputs({ ciTier, baseSha, gatedBaseSha, cwd = process.cwd() }) {
  const trackedFiles = gitPaths(['ls-files', '-z'], cwd);
  if (ciTier !== 'pr') {
    const gatedChangedFiles = gatedBaseSha ? changedSinceGreenRun(gatedBaseSha, cwd) : null;
    return {
      changedFiles: [],
      trackedFiles,
      gatedChangedFiles,
      // Push runs gate the database job on `gatedChangedFiles`, so resolve DB harness closures when that diff is known.
      ...(ciTier === 'push' && gatedChangedFiles !== null ? { vitestHarness: resolveVitestHarnessClosures(trackedFiles, { cwd }) } : {}),
    };
  }
  const changedFiles = gitPaths(['diff', '-z', '--name-only', '--diff-filter=ACMRD', `${baseSha}...HEAD`], cwd);
  const present = new Set(trackedFiles);
  return {
    changedFiles,
    trackedFiles,
    // Read once here: only its shebang shows that an extensionless file is a POSIX script.
    shellFiles: selectShellFiles(changedFiles.filter((path) => present.has(path)), { repoRoot: cwd }),
    // By basename, because a mirror test names the client copy only as 'canonPrompt.js', never by its full path (#6363).
    pathContractTests: collectPathContractTests(changedFiles.filter((path) => isExecutable(path) && !isTestFile(path)), trackedFiles, { cwd }),
    // Derived from workspace Vitest config/setup closures so extracted harness helpers never drift from memoization.
    vitestHarness: resolveVitestHarnessClosures(trackedFiles, { cwd }),
  };
}
