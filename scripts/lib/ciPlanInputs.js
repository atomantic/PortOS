/**
 * Repository inputs around the pure CI plan builder: the diff, tracked files, manifest verdicts, contract-test references and graph closures.
 *
 * Split out of `scripts/ci-test-plan.js` (#16998), which re-exports the
 * public names. Every module-graph closure reads the shared graph in
 * `moduleGraph.js`. Builtins only: the planner runs before `npm ci`.
 */

import { execFileSync } from 'child_process';
import { runWorktreeGit } from '../../lib/gitWorktree.js';
import { existsSync, readFileSync } from 'fs';
import { join, posix } from 'path';
import { escapeRegExp } from '../../server/lib/textUtils.js';
import { MODULE_SOURCE_RE, createModuleGraph } from './moduleGraph.js';
import { resolveDbTestFiles } from './dbTestFiles.js';
import {
  clientBrowserSuiteReach, clientRunnerTestPredicate, isClientBrowserSuite,
  measureRepoImportReach, serverRunnerTestPredicate,
} from './importReach.js';
import { BROWSER_SERVED_SHARED_INPUTS } from './browserServedFiles.js';
import {
  DOCKER_CONTAINMENT_LIVE_ENTRIES, LINUX_CONTAINMENT_ENTRIES, SUPERCOLLIDER_LIVE_ENTRIES, TEST_FILE_GLOBS,
  browserSuitesIn, fullTriggersFor, isDocumentationOnly, isExecutable, isGeneratedData, isRouteOnlyAppDiff,
  isServerRunnerFile, isSharedClientDependency, isTestFile, sourceReferencePattern, tracedSources, uniqueSorted,
} from './ciPlanRules.js';
import { DELETION_RE } from './ciPlanRiskRules.js';
import { DEPENDENCY_MANIFEST_RE, classifyDependencyChange } from './ciPlanDependencies.js';

/**
 * Repository-relative static import closure of `entries` over `graph`, or
 * null when a member cannot be read, a relative edge resolves to no file, or
 * an entry exists in `cwd` outside the graph (untracked) — the caller then
 * runs the gated job rather than trusting a partial walk. Every entry is an
 * input even when absent, so deleting or renaming one still runs the job
 * that names it.
 */
const staticClosureOf = (entries, graph, cwd) => {
  const present = entries.filter((entry) => existsSync(join(cwd, entry)));
  if (present.some((entry) => !graph.known.has(entry))) return null;
  const closure = graph.closure(present, graph.staticDependencies);
  return closure && uniqueSorted([...entries, ...closure]);
};

/** The module graph over the tracked files of `cwd`. */
const trackedModuleGraph = (cwd) => createModuleGraph(gitPaths(['ls-files', '-z'], cwd),
  (path) => readFileSync(join(cwd, path), 'utf8'));

/** Lightweight dependency comparison shared by hosted planning and local pregate.
 * Read failures produce conservative verdicts; no installs or imports execute.
 */
export function collectDependencyChanges(files, { cwd, baseSha }) {
  const readAtBase = (path) => {
    if (!baseSha) return null;
    try {
      return execFileSync('git', ['show', `${baseSha}:${path}`], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
    } catch {
      return null;
    }
  };
  const readInTree = (path) => {
    try {
      return readFileSync(join(cwd, path), 'utf8');
    } catch {
      return null;
    }
  };
  return Object.fromEntries(files.filter((path) => DEPENDENCY_MANIFEST_RE.test(path))
    .map((path) => [path, classifyDependencyChange(path, readAtBase(path), readInTree(path))]));
}

/** Static closure of the linux-containment tests and their Vitest harness. */
export const collectLinuxContainmentInputs = (cwd, graph = trackedModuleGraph(cwd)) => staticClosureOf(LINUX_CONTAINMENT_ENTRIES, graph, cwd);

/** Static closure of the SuperCollider live suite, its setup script and their Vitest harness. */
export const collectSuperColliderLiveInputs = (cwd, graph = trackedModuleGraph(cwd)) => staticClosureOf(SUPERCOLLIDER_LIVE_ENTRIES, graph, cwd);

/** Static closure of the Docker containment live suite and its Vitest harness. */
export const collectDockerContainmentLiveInputs = (cwd, graph = trackedModuleGraph(cwd)) => staticClosureOf(DOCKER_CONTAINMENT_LIVE_ENTRIES, graph, cwd);

// Git's display output quotes non-ASCII/control characters; trimming also
// changes valid paths. Read raw NUL-delimited paths so selectors stay exact.
const gitPaths = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  .split('\0')
  .filter(Boolean);

const TEST_REFERENCE_GREP_LIMIT = 20;
const testReferencePaths = (cwd, changedSources) => {
  if (changedSources.length > 0 && changedSources.length <= TEST_REFERENCE_GREP_LIMIT) {
    const basenames = new Set(changedSources.map(basenameOf));
    const grep = runWorktreeGit(cwd, [
      'grep', '-F', '-l', '-z', '--no-textconv', '--no-recurse-submodules',
      ...[...basenames].flatMap((name) => ['-e', name]), '--', ...TEST_FILE_GLOBS,
    ], { encoding: 'utf8' });
    // Git grep exits 1 on a successful search with no hits. Other failures
    // leave the candidate set unknown, so fall back to the tracked-file scan.
    if (!grep.error && !grep.stderr && (grep.status === 0 || grep.status === 1)) {
      const hits = new Set(grep.stdout.split('\0'));
      return gitPaths(['ls-files', '--stage', '-z', '--', ...TEST_FILE_GLOBS], cwd)
        .flatMap((entry) => {
          const path = entry.slice(entry.indexOf('\t') + 1);
          return !entry.startsWith('100') || hits.has(path) ? [path] : [];
        });
    }
  }
  return gitPaths(['ls-files', '-z', '--', ...TEST_FILE_GLOBS], cwd);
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
 * A test naming only another directory's `index.js` is dropped; Vitest's
 * import graph still selects every real importer. A repo-root source has no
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
  cwd = process.cwd(), testFiles, useGitGrep = true,
} = {}) {
  if (changedSources.length === 0) return {};
  const sharedBasenames = sharedSourceBasenames(presentFiles);
  const index = createTestReferenceIndex(cwd, testFiles ?? testReferencePaths(cwd, useGitGrep ? changedSources : []));
  return Object.fromEntries(changedSources.map((path) => {
    const hits = index.referencing(path);
    return [path, sharedBasenames.has(basenameOf(path)) ? narrowSharedBasenameHits(path, hits, index) : hits];
  }));
}

// Start from every browser source, including lazy-loaded pages, then follow
// relative static imports and re-exports across directory boundaries. Unresolved
// edges must widen CI rather than disappearing from a negative graph walk.
function collectClientDependencies(graph) {
  const entries = graph.files.filter((path) => path.startsWith('client/src/')
    && MODULE_SOURCE_RE.test(path) && !isTestFile(path));
  return graph.closure(entries, graph.staticDependencies)?.filter((path) => path.startsWith('server/lib/')) ?? null;
}

// Project DB and browser consumers without importing test code or Vitest (the
// planner runs before npm installation). Deferred literals participate; unreadable,
// unresolved and computed imports retain conservative prerequisite coverage.
/**
 * Per-test shared-client-dependency closure, equal to filtering
 * graph.closure([test], graph.testDependencies) for each test but traversing every
 * node once: discover the forward graph, then walk reverse edges from each
 * shared file and from each inconclusive/throwing node (a test reaching one is null).
 */
const collectSharedDependenciesPerTest = (graph, tests, isShared) => {
  const reverse = new Map();
  const bad = [];
  const seen = new Set();
  const pending = [...tests];
  for (let i = 0; i < pending.length; i++) {
    const file = pending[i];
    if (seen.has(file)) continue;
    seen.add(file);
    if (!MODULE_SOURCE_RE.test(file)) continue;
    let edges;
    try {
      edges = graph.testDependencies(file);
    } catch {
      bad.push(file);
      continue;
    }
    if (edges.inconclusive) bad.push(file);
    for (const dep of edges.dependencies) {
      if (!reverse.has(dep)) reverse.set(dep, []);
      reverse.get(dep).push(file);
      pending.push(dep);
    }
  }
  const reachersOf = (starts) => {
    const reached = new Set(starts);
    const queue = [...starts];
    for (let i = 0; i < queue.length; i++) {
      for (const parent of reverse.get(queue[i]) ?? []) {
        if (!reached.has(parent)) { reached.add(parent); queue.push(parent); }
      }
    }
    return reached;
  };
  const inconclusive = reachersOf(bad);
  const sharedFor = new Map(tests.map((test) => [test, []]));
  for (const shared of [...seen].filter(isShared).sort()) {
    for (const node of reachersOf([shared])) sharedFor.get(node)?.push(shared);
  }
  return Object.fromEntries(tests.map((test) => [test, inconclusive.has(test) ? null : sharedFor.get(test)]));
};

// Union of the suites' own closures, each pruned at what that suite mocks out
// (#17896); null when any one of them is uncertain.
const collectSuiteDependencies = (graph, suites) => {
  const members = new Set();
  for (const suite of suites) {
    const closure = graph.suiteClosure(suite);
    if (closure === null) return null;
    closure.forEach((file) => members.add(file));
  }
  return [...members].sort();
};

// Workspace filters for `importEdges(graph, filter)` so server reach skips
// `client/` and client reach skips non-shared `server/` subtrees and
// `scripts/migrations/` (#21766). Module-level references keep `importEdges`
// cache hits across `clientReach` and `clientBrowserReach` on the same graph.
const isServerReachFile = (path) => !path.startsWith('client/');
const isClientReachFile = (path) => path.startsWith('client/')
  || path.startsWith('server/lib/')
  || path.startsWith('lib/')
  || (path.startsWith('scripts/') && !path.startsWith('scripts/migrations/'));

const isClientBrowserSharedInput = (path) => BROWSER_SERVED_SHARED_INPUTS.client.some(
  (input) => path === input || path.startsWith(`${input}/`),
);

// Matches `selectEarlySuitePlan()` in `scripts/ci-test-plan.js`: when any of
// these hold, `buildSuitePlan` returns before consulting path-contract tests,
// dependency closures or import-reach walks, so collecting them is wasted work.
const isEarlyExitDiff = (changed, { forceFull, appRouteOnly, dependencyChanges }) => {
  if (forceFull) return true;
  if (changed.includes('client/src/App.jsx') && !appRouteOnly) return true;
  if (fullTriggersFor(changed, dependencyChanges).fullTriggers.length > 0) return true;
  return changed.every((path) => isDocumentationOnly(path) || isGeneratedData(path));
};

/**
 * Collect the repository-derived inputs that surround the pure plan builder.
 *
 * CI leaves `changedFiles` unset and keeps deriving its diff from baseSha. A
 * local caller may supply the complete committed + working-tree path list; in
 * that mode files present but not yet tracked are plan inputs too, while paths
 * deleted from the working tree are deliberately absent from trackedFiles.
 *
 * `gatedBaseSha` (forced-full runs only) is a commit whose tree passed a
 * complete CI run; the path-gated jobs are then decided from the tree diff
 * against it. A diff that git cannot produce leaves `gatedChangedFiles` null,
 * which runs every gated job.
 *
 * `ciTier: 'pr'` skips the walks a pull request's plan never reads: the database
 * and browser suites' closures, and the reach of sources it does not trace.
 */
export function collectPlanInputs({ baseSha, forceFull = false, changedFiles, gatedBaseSha, ciTier = null, cwd = process.cwd(), onModuleGraph = null }) {
  const hasChangedFilesOverride = changedFiles !== undefined;
  const collectedChangedFiles = forceFull
    ? []
    : hasChangedFilesOverride
      ? changedFiles
      : gitPaths(['diff', '-z', '--name-only', '--diff-filter=ACMRD', `${baseSha}...HEAD`], cwd);
  const trackedFiles = gitPaths(['ls-files', '-z'], cwd);
  const presentFiles = hasChangedFilesOverride
    ? uniqueSorted([
      ...trackedFiles,
      ...collectedChangedFiles.filter((path) => existsSync(join(cwd, path))),
    ]).filter((path) => existsSync(join(cwd, path)))
    : trackedFiles;

  // Present, non-ignored untracked sources are real local imports: without them
  // a tracked importer of a not-yet-staged module looks unresolved and the
  // dependency walk fails closed to a full plan. Local override mode only —
  // committed CI inputs stay tracked-only.
  const untrackedFiles = hasChangedFilesOverride
    ? gitPaths(['ls-files', '-z', '--others', '--exclude-standard'], cwd).filter((path) => existsSync(join(cwd, path)))
    : [];

  let appDiff = null;
  if (!forceFull && collectedChangedFiles.includes('client/src/App.jsx')) {
    const committedDiff = execFileSync(
      'git', ['diff', '--unified=0', `${baseSha}...HEAD`, '--', 'client/src/App.jsx'],
      { cwd, encoding: 'utf8' },
    );
    const workingTreeDiff = hasChangedFilesOverride
      ? execFileSync('git', ['diff', '--unified=0', 'HEAD', '--', 'client/src/App.jsx'], { cwd, encoding: 'utf8' })
      : '';
    appDiff = `${committedDiff}${workingTreeDiff}`;
  }

  const dependencyChanges = collectDependencyChanges(collectedChangedFiles, { cwd, baseSha });

  // Two-dot: a tree comparison, so the base need not be an ancestor of HEAD
  // and needs no merge base in the shallow clone. --no-renames lists a renamed
  // file under both paths, so a renamed job entry point still selects its job.
  let gatedChangedFiles = null;
  let gatedDependencyChanges = {};
  if (forceFull && gatedBaseSha) {
    try {
      gatedChangedFiles = gitPaths(['diff', '-z', '--name-only', '--no-renames', gatedBaseSha, 'HEAD'], cwd);
      gatedDependencyChanges = collectDependencyChanges(gatedChangedFiles, { cwd, baseSha: gatedBaseSha });
    } catch (err) {
      console.warn(`⚠️ No diff against the last green main run (${err.message.split('\n')[0]}); every native job runs`);
      gatedChangedFiles = null;
    }
  }

  const dependencyFiles = hasChangedFilesOverride ? uniqueSorted([...presentFiles, ...untrackedFiles]) : presentFiles;
  let moduleGraph;
  const getGraph = () => (moduleGraph ??= createModuleGraph(dependencyFiles, (path) => readFileSync(join(cwd, path), 'utf8')));

  const normalizedChanged = collectedChangedFiles.filter(Boolean);
  const earlyExit = isEarlyExitDiff(normalizedChanged, {
    forceFull, appRouteOnly: isRouteOnlyAppDiff(appDiff), dependencyChanges,
  });

  let pathContractTests = {};
  let clientDependencies = [];
  let clientTestDependencies = {};
  let dbDependencies = [];
  let dbLiveRestoreInputs = [];
  let deletingSources = [];
  let browserDependencies = {};
  let serverReach = null;
  let clientReach = null;
  let clientBrowserReach = null;

  if (!earlyExit) {
    // Every changed executable, non-test source — not only python scripts — gets
    // a basename lookup: looking up tracked test files that name its filename finds
    // the text-reading contract tests (mirror parity, navManifest.js's 20+ client
    // reads) that no import edge or feature-directory match can reach. Basename
    // matching is deliberate: a mirror test names the client copy only as e.g.
    // 'canonPrompt.js', never by its full path. Under-selection is the bug this
    // closes (issue #6363), but over-selection is not free: every hit is an
    // explicit selector, and a broad selection fans the runner out across shards.
    // A basename several tracked sources share (42 `index.js`) is narrowed by
    // narrowSharedBasenameHits (#11870).
    const changedSources = collectedChangedFiles.filter((path) => isExecutable(path) && !isTestFile(path));
    pathContractTests = collectPathContractTests(changedSources, presentFiles, { cwd, useGitGrep: true });

    const graph = getGraph();
    clientDependencies = collectedChangedFiles.some((path) => path.startsWith('server/lib/')
      && isExecutable(path) && !isTestFile(path))
      ? collectClientDependencies(graph)
      : [];

    // Include test fixtures and literal deferred imports, unlike the production
    // projection. Keep uncertainty per test so one unresolved/computed fixture
    // retains its consumer without widening every resolved test.
    clientTestDependencies = collectedChangedFiles.some((path) => isSharedClientDependency(path)
      && isExecutable(path) && !isTestFile(path))
      ? collectSharedDependenciesPerTest(graph, dependencyFiles.filter((path) => path.startsWith('client/src/')
        && isTestFile(path)), isSharedClientDependency)
      : {};

    const relatedServerSources = collectedChangedFiles.filter((path) => isServerRunnerFile(path)
      && MODULE_SOURCE_RE.test(path) && !isTestFile(path));
    const hasRelatedServerSource = relatedServerSources.length > 0;
    if (ciTier === 'pr') {
      deletingSources = relatedServerSources.filter((path) => existsSync(join(cwd, path))
        && DELETION_RE.test(readFileSync(join(cwd, path), 'utf8')));
    }
    const plansSuiteClosures = hasRelatedServerSource && ciTier !== 'pr';
    dbDependencies = plansSuiteClosures
      ? collectSuiteDependencies(graph, resolveDbTestFiles(dependencyFiles))
      : [];
    dbLiveRestoreInputs = hasRelatedServerSource
      ? graph.suiteClosure('server/services/backupDatabaseDump.restore.live.test.js')
      : [];
    browserDependencies = plansSuiteClosures
      ? Object.fromEntries(browserSuitesIn(presentFiles).map((suite) => [suite,
        graph.suiteClosure(suite)]))
      : {};

    // `vitest related` follows dynamic imports too; measure that fan-out per
    // changed source so the selection size is attributable and a broad related
    // walk fans its runner out (fansOut). A failed walk only loses the
    // measurement: the runner then stays on its explicit-selector cap.
    const measureReach = (runner, sources, isTest, filter) => {
      if (sources.length === 0) return null;
      try {
        return measureRepoImportReach({ graph, sources, isTest, filter });
      } catch (err) {
        console.warn(`⚠️ Dynamic-aware ${runner} reach not measured: ${err.message}`);
        return null;
      }
    };
    serverReach = measureReach('server', tracedSources(relatedServerSources, ciTier, deletingSources), serverRunnerTestPredicate(), isServerReachFile);
    // The client runner's related sources (buildSuitePlan's isClientSource): any
    // client source, plus a shared server/lib module the browser bundle imports.
    const clientDependencySet = new Set(clientDependencies ?? []);
    clientReach = measureReach('client', tracedSources(collectedChangedFiles, ciTier, deletingSources).filter((path) => MODULE_SOURCE_RE.test(path)
      && !isTestFile(path) && (path.startsWith('client/') || clientDependencySet.has(path))),
    clientRunnerTestPredicate(), isClientReachFile);
    // Real-Chromium client suites cost tens of seconds each, so a handful of them
    // fans the client runner out where the file count alone would not (#17616).
    // Only a client file, a shared client/test dependency, or a served shared
    // input can reach one; server-only diffs skip the edge walk (#21766).
    const reachesClientBrowser = ciTier !== 'pr' && collectedChangedFiles.some((path) => path.startsWith('client/')
      || clientDependencySet.has(path)
      || isClientBrowserSharedInput(path)
      || Object.entries(clientTestDependencies).some(
        ([test, deps]) => isClientBrowserSuite(test) && (deps === null || deps.includes(path)),
      ));
    if (reachesClientBrowser) {
      try {
        clientBrowserReach = clientBrowserSuiteReach({ graph, changedFiles: collectedChangedFiles,
          sharedInputs: BROWSER_SERVED_SHARED_INPUTS.client, read: (path) => readFileSync(join(cwd, path), 'utf8'),
          filter: isClientReachFile });
      } catch (err) {
        console.warn(`⚠️ Client browser-suite reach not measured: ${err.message}`);
      }
    }
  }

  // A forced-full run with no gated diff runs every gated job, so it skips the walks.
  // Doc-only and generated-data-only diffs cannot reach any gated module closure.
  const walkGates = !forceFull || gatedChangedFiles !== null;
  const gateFiles = forceFull ? (gatedChangedFiles ?? []) : normalizedChanged;
  const gateInputsEmpty = gateFiles.every((path) => isDocumentationOnly(path) || isGeneratedData(path));
  const linuxContainmentInputs = !walkGates ? null : gateInputsEmpty ? [] : collectLinuxContainmentInputs(cwd, getGraph());
  const supercolliderLiveInputs = !walkGates ? null : gateInputsEmpty ? [] : collectSuperColliderLiveInputs(cwd, getGraph());
  const dockerContainmentLiveInputs = !walkGates ? null : gateInputsEmpty ? [] : collectDockerContainmentLiveInputs(cwd, getGraph());

  if (onModuleGraph && moduleGraph) onModuleGraph(moduleGraph);

  return { changedFiles: collectedChangedFiles, trackedFiles: presentFiles, appDiff, pathContractTests,
    clientDependencies, clientTestDependencies, dbDependencies, dbLiveRestoreInputs, deletingSources, browserDependencies, dependencyChanges,
    linuxContainmentInputs, supercolliderLiveInputs, dockerContainmentLiveInputs, serverReach, clientReach, clientBrowserReach,
    gatedChangedFiles, gatedDependencyChanges };
}
