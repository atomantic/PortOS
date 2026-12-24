/** Gather module closures and fold mock, Git and browser use into the memo verdict. */

import { fileHash, localState } from './treeHash.js';
import { TEST_FIXTURE_HELPER_RE } from '../workspaceTests.js';
import { replacedBySetup, factsFor } from './resolveFacts.js';
import { dataTree, foldDataTree, servedFilesFor, addHandedDir } from './servedTrees.js';

/**
 * The git rule and the oversized-tree rule apply to the test itself and to
 * repository tooling under `scripts/`; a product or library module's git use
 * is controlled by the test that calls it.
 */
export const gitRuleApplies = (rel, testRel) => rel === testRel || rel.startsWith('scripts/');

const NESTED_VITEST_CONFIGS = new Set([
  'server/vitest.config.js',
  'server/vitest.config.db.js',
  'client/vitest.config.js',
]);
const NESTED_VITEST_FIXTURE = 'scripts/lib/vitestTempRootFixture.js';
const COS_WORKER_BUDGET = 'scripts/lib/cosWorkerBudget.js';
// Global setup lists data/ only to fail a run that added files there, and a
// failed run records no verdict, so that listing is no input of a green one.
const DATA_LEAK_GUARD = 'scripts/vitestTempRootSetup.js';
export const COLLECTION_FIXTURE_TEST = 'scripts/perf/collectionFixture.db.test.js';
export const COLLECTION_FIXTURE_SOURCE = 'scripts/perf/collectionFixtureSources.js';
// Only this audited implementation maps the Git process and filesystem probes
// completely to the source inventory below. A source edit needs an updated proof.
const COLLECTION_FIXTURE_SOURCE_SHA = '488d63e69cb1be10ecca1146426293ea70ba5a6ca06e83df0088e97520e58b34';
export const knownCollectionFixtureSource = a => fileHash(a, COLLECTION_FIXTURE_SOURCE) === COLLECTION_FIXTURE_SOURCE_SHA;
export const usesCollectionFixtureInventory = (a, testRel, rel) =>
  testRel === COLLECTION_FIXTURE_TEST && rel === COLLECTION_FIXTURE_SOURCE && knownCollectionFixtureSource(a);

/**
 * True when the code `roots` run reaches Chrome: a root, or (when walking)
 * a module it imports or a script it executes, names the browser. JS that
 * is only read as data does not count: a product module that lists a
 * template directory also lists that directory's browser tests, and that
 * must not turn every importer into a real-browser test.
 */
export function reachesChrome(a, roots, walk) {
  const seen = new Set();
  const pending = [...roots];
  while (pending.length) {
    const rel = pending.pop();
    if (seen.has(rel)) continue;
    seen.add(rel);
    const f = factsFor(a, rel);
    if (f.tools.has('chrome')) return true;
    if (walk) for (const dep of f.modules) pending.push(dep);
    for (const side of f.sideModules) if (!f.dataModules.has(side)) pending.push(side);
  }
  return false;
}

/** Fold the facts of `members` (and, when walking, of everything they reach) into one verdict. */
export function gather(a, roots, { walk, testRel = null, stop = null, followMockOnly = true, served = null, stopOnUncertainty = false }) {
  const g = {
    members: new Set(),
    inputs: new Set(),
    absent: new Set(),
    packageVersions: new Map(),
    dataPackages: new Map(),
    trees: new Set(), // directories keyed whole (`dataTree`) or by what a recorded run served (`servedTree`)
    directoryInputs: new Set(),
    servedRoots: new Set(), // the handed directories keyed by `servedTree`
    tools: new Set(),
    unresolvedEdges: [],
    unresolvedInputs: [],
    replacedBy: { fs: null, crypto: null, guard: null }, // the first member that mocks each trusted source
    trusting: [], // members whose contained paths rely on one
    namedTrusts: [],
    mocked: new Set(replacedBySetup(a).modules),
    hasOpenReads: false,
    never: false,
    git: false,
    gitFixture: false,
    gitRefusal: null, // why the test's own `git-fixture` declaration was refused
    gitMember: null, // the first other member that spawns git
  };
  const nestedFixtureSource = a.fs.read(NESTED_VITEST_FIXTURE)?.toString('utf8') ?? '';
  const nestedFixtureConfig = roots.length === 1
    && factsFor(a, roots[0]).modules.has(NESTED_VITEST_FIXTURE)
    && /env\.PORTOS_PREGATE_MAX_WORKERS\s*=\s*['"]1['"]/.test(nestedFixtureSource)
    && /['"]--maxWorkers['"]\s*,\s*['"]1['"]/.test(nestedFixtureSource);
  // A side module (read as text, spawned, loaded natively or as a worker)
  // is never narrowed by the recording: it and its own closure are walked
  // in full even when the roots are a recorded set.
  const stack = [...roots].map((rel) => ({ rel, walkEdges: walk, configEdge: false }));
  const visited = new Map();
  const walked = new Map();
  while (stack.length) {
    const { rel, walkEdges, configEdge: fromConfig } = stack.pop();
    if (stop?.has(rel)) continue;
    // The audited helper has only built-in imports. The exact checkout reads
    // it performs are keyed by fixtureInputs instead of the generic walker.
    if (usesCollectionFixtureInventory(a, testRel, rel)) {
      g.members.add(rel);
      continue;
    }
    const configEdge = fromConfig || NESTED_VITEST_CONFIGS.has(rel);
    const context = configEdge ? 2 : 1;
    const f = factsFor(a, rel);
    // A recorded entry can also be required or spawned outside Vitest. That
    // later visit must walk its imports even if its own facts were folded.
    if (walkEdges && !((walked.get(rel) ?? 0) & context)) {
      walked.set(rel, (walked.get(rel) ?? 0) | context);
      for (const dep of f.modules) if (followMockOnly || !f.mockOnly.has(dep)) stack.push({ rel: dep, walkEdges: true, configEdge });
    }
    if ((visited.get(rel) ?? 0) & context) continue;
    visited.set(rel, (visited.get(rel) ?? 0) | context);
    g.members.add(rel);
    // Both flags are monotonic and each selects a cold related test on its own.
    // A sizing pass can skip the rest of the closure once either is known.
    if (stopOnUncertainty && (f.unresolvedEdges.length > 0 || f.openReads.size > 0)) {
      return { members: g.members, inputs: g.inputs, unresolvedEdges: f.unresolvedEdges, hasOpenReads: f.openReads.size > 0 };
    }
    for (const side of f.sideModules) {
      if (f.dataModules.has(side) && f.unresolvedEdges.length === 0) g.inputs.add(side);
      else stack.push({ rel: side, walkEdges: true, configEdge });
    }
    // The nested fixture pins its child pool to one worker, so this workspace
    // config's host-only budget lookup cannot change the child test result.
    // Keep the source member in the key; only its Git probe is excluded here.
    foldMember(a, g, rel, f, testRel, nestedFixtureConfig && configEdge && rel === COS_WORKER_BUDGET);
  }
  collectRunningMocks(a, g, roots, { walk, stop });
  reportVoidedTrusts(a, g);
  // A real-browser test renders what a dev server, bundler or static server
  // reads for it, none of which the module runner records. Every directory
  // the test file hands to such a tool is therefore an input, whole. Every
  // other test keeps the older reading (a directory passed along is a value).
  if (testRel !== null && g.members.has(testRel) && reachesChrome(a, roots, walk)) addBrowserInputs(a, g, testRel, served);
  for (const [name, version] of g.dataPackages) if (!g.packageVersions.has(name)) g.packageVersions.set(name, version);
  const { members, inputs, absent, packageVersions: packages, tools, trees, servedRoots, unresolvedEdges, unresolvedInputs, hasOpenReads, never, git, gitFixture, gitRefusal, gitMember } = g;
  return { members, inputs, absent, packages, tools, trees, directoryInputs: g.directoryInputs, servedRoots, unresolvedEdges, unresolvedInputs, hasOpenReads, never, git, gitFixture, gitRefusal, gitMember };
}

/** Fold one closure member's own facts into the gathering `g`. */
function foldMember(a, g, rel, f, testRel, nestedConfigPolicy = false) {
  for (const dir of f.directoryInputs) g.directoryInputs.add(dir);
  for (const input of f.inputs) g.inputs.add(input);
  for (const tool of f.tools) g.tools.add(tool);
  const ownsTrees = testRel === null || gitRuleApplies(rel, testRel);
  // Machine-local state (data/, the home directory) is outside every key:
  // the test and repository tooling fail closed on reading it; a product
  // module's runtime data path is redirected or mocked by its tests.
  const localRead = f.localReads.find(read => rel !== DATA_LEAK_GUARD || !localState(read));
  if (localRead !== undefined && ownsTrees) g.unresolvedInputs.push(`${rel}: reads machine-local state (${localRead})`);
  for (const missing of f.absent) g.absent.add(missing);
  for (const [name, version] of f.packages) g.packageVersions.set(name, version);
  for (const reason of f.unresolvedEdges) g.unresolvedEdges.push(`${rel}: ${reason}`);
  for (const reason of f.unresolvedInputs) g.unresolvedInputs.push(`${rel}: ${reason}`);
  // A tree past the limit under a variable path is the whole repository as
  // far as the key can tell. For the test and for repository tooling that
  // fails closed. A library member (`server/lib/testHelper.js` and its
  // source walkers) reads such a tree only when a test calls it, and every
  // test that does is a tree scanner, which carries the guard suffix and is
  // never memoized (`server/test/guards/repo/repo-scan-guards.test.js` enforces the name).
  // A data-read tree the repository listing can enumerate is keyed instead
  // (`dataTree`), under the same membership rule.
  for (const dir of f.oversized) if (ownsTrees) g.unresolvedInputs.push(`${rel}: directory input too large: ${dir}`);
  // A variable path segment nothing bounds can name any file, so the prefix that was keyed is a
  // guess, whichever member reads it: a library module's read lands wherever its caller or its
  // own data says, which no key line follows (#16660). Unlike the two rules above, no caller
  // proves it: such a module resolves the name, or joins it with `pathWithin()`.
  if (f.openReads.size > 0) g.hasOpenReads = true;
  for (const reason of f.openReads) g.unresolvedInputs.push(`${rel}: ${reason}`);
  // A library's explicit guard is part of the read proof. Keep the existing scope for
  // directory-listing and UUID inference, including recorded dynamic imports.
  if (f.trusted) {
    const { fs, crypto, guard } = f.trusted;
    if (guard || (ownsTrees && (fs || crypto))) g.trusting.push({ rel, trusted: { fs: ownsTrees && fs, crypto: ownsTrees && crypto, guard } });
  }
  if (f.trusts.size) g.namedTrusts.push(rel);
  for (const dir of ownsTrees ? f.dataTrees : []) {
    const data = dataTree(a, dir);
    if (data === null) { g.unresolvedInputs.push(`${rel}: directory input too large: ${dir}`); continue; }
    g.directoryInputs.add(dir);
    foldDataTree(g, dir, data);
  }
  if (f.never) g.never = true;
  if (f.git && !nestedConfigPolicy) {
    if (ownsTrees) foldGitUse(g, rel, f, testRel);
    else g.tools.add('git');
  }
}

/**
 * A member the git rule applies to spawns git. The test file's own
 * `test-memo: git-fixture` declaration, where nothing in the file
 * contradicts it (`gitFixture.js`), swaps the refusal for git as a keyed
 * tool: the suite's repositories are its own, so what it runs against is its
 * closure and the git it found. A `scripts/` member's git use is never the
 * test's to declare, and the workspace base has no test.
 */
function foldGitUse(g, rel, f, testRel) {
  if (rel === testRel && f.gitFixture) {
    g.gitFixture = true;
    g.tools.add('git');
    return;
  }
  g.git = true;
  if (rel === testRel) g.gitRefusal = f.gitFixtureProblem;
  else g.gitMember ??= rel;
}

/** The git refusal, saying what a declaring test would need to know: why its declaration fell, or which member it does not cover. */
export function gitReason({ gitFixture, gitRefusal, gitMember }) {
  if (gitRefusal !== null) return `spawns git (git-fixture declaration refused: ${gitRefusal})`;
  return gitFixture && gitMember !== null ? `spawns git (through ${gitMember}, which the test's git-fixture declaration does not cover)` : 'spawns git';
}

/**
 * A mock registered by any member (a helper the test imports) replaces the module for the test too:
 * what a listing, a generated id or the guard returns is then that member's to decide.
 * Only a member that runs registers one: a test file another member lists or reads as text does not.
 */
function collectRunningMocks(a, g, roots, { walk, stop }) {
  const running = [...roots].map((rel) => ({ rel, walkEdges: walk }));
  const ran = new Set();
  const walked = new Set();
  while ((g.trusting.length || g.namedTrusts.length) && running.length) {
    const { rel, walkEdges } = running.pop();
    if (stop?.has(rel) || (ran.has(rel) && (!walkEdges || walked.has(rel)))) continue;
    if (walkEdges) walked.add(rel);
    ran.add(rel);
    const f = factsFor(a, rel);
    for (const target of f.mocked) g.mocked.add(target);
    if (f.replaces) for (const source of Object.keys(g.replacedBy)) if (f.replaces[source]) g.replacedBy[source] ??= rel;
    if (walkEdges) for (const dep of f.modules) running.push({ rel: dep, walkEdges: true });
    for (const side of f.sideModules) if (!f.dataModules.has(side)) running.push({ rel: side, walkEdges: true });
  }
}

const TRUSTED_SOURCE_NAMES = Object.freeze({ fs: 'a directory listing', crypto: 'randomUUID()', guard: 'pathWithin()' });

/** A member that relies on a source another member mocks, or names a read through a constant the test mocks, proves nothing. */
function reportVoidedTrusts(a, g) {
  for (const { rel, trusted } of g.trusting) {
    for (const source of Object.keys(g.replacedBy)) {
      const replacer = g.replacedBy[source];
      if (trusted[source] && replacer !== null && replacer !== rel) g.unresolvedInputs.push(`${rel}: relies on ${TRUSTED_SOURCE_NAMES[source]}, which ${replacer} mocks`);
    }
  }
  // A mock can change the imported constant that named a read.
  for (const rel of g.namedTrusts) {
    for (const target of factsFor(a, rel).trusts) if (g.mocked.has(target)) g.unresolvedInputs.push(`${rel}: names a path through ${target}, which the test mocks`);
  }
}

export function browserFixtureOwners(testRel, members) {
  const owners = [testRel];
  for (const rel of members) if (rel !== testRel && TEST_FIXTURE_HELPER_RE.test(rel)) owners.push(rel);
  return owners;
}

function addBrowserInputs(a, g, testRel, served) {
  const owners = browserFixtureOwners(testRel, g.members);
  const seenDirs = new Set();
  for (const ownerRel of owners) {
    const own = factsFor(a, ownerRel);
    for (const problem of own.handedProblems) g.unresolvedInputs.push(`${ownerRel}: ${problem}`);
    for (const dir of own.handedDirs) {
      if (seenDirs.has(dir)) continue;
      seenDirs.add(dir);
      const problem = addHandedDir(a, dir, own, g, servedFilesFor(a, owners, served, dir));
      if (problem) g.unresolvedInputs.push(`${ownerRel}: ${problem}`);
    }
  }
}

export function closureOf(a, entry, testRel = entry, stop = null, { followMockOnly = true, stopOnUncertainty = false } = {}) {
  return gather(a, [entry], { walk: true, testRel, stop, followMockOnly, stopOnUncertainty });
}
