/**
 * Analyze test dependency closures and compute floor keys, recorded keys, and related-selection
 * reach for the test memo.
 *
 * createTestMemoAnalyzer resolves extracted file facts against an abstract filesystem and
 * computes the workspace base shared by its keys.
 */

import { posix } from 'node:path';
import { FIXTURE_OWNERS, getAlwaysRunTests } from '../ciPlanRules.js';
import { isGuardTest } from '../guardScanners.js';
import {
  GUARD_SUFFIX_REASON, JS_EXT, TEST_MEMO_ENV, TEST_MEMO_NEVER, TEST_MEMO_REQUIRED_TOOLS, WORKSPACE_BASE_INPUTS,
  WORKSPACE_SELECTION_MODULES, WORKSPACE_SETUP_ENTRIES,
} from './constants.js';
import { sha256, outsideRepository, fileHash, moduleDigest, tree } from './treeHash.js';
import { factsFor } from './resolveFacts.js';
import { dataTree, servedFilesFor, addHandedDir } from './servedTrees.js';
import {
  gitRuleApplies, COLLECTION_FIXTURE_TEST, COLLECTION_FIXTURE_SOURCE, knownCollectionFixtureSource,
  usesCollectionFixtureInventory, reachesChrome, gather, gitReason, browserFixtureOwners, closureOf,
} from './closure.js';

function lockedPackages(fs, workspace) {
  if (fs.kind(`${workspace}/node_modules`) !== null) return null;
  try {
    const lock = JSON.parse(fs.read(`${workspace}/package-lock.json`)?.toString('utf8'));
    return lock.lockfileVersion === 3 && lock.packages?.[''] ? lock.packages : null;
  } catch {
    return null;
  }
}

/**
 * The analyzer over an abstract filesystem (`read(rel) -> Buffer|null`,
 * `kind(rel) -> 'file'|'dir'|null`, `list(rel) -> string[]`), so the whole
 * thing is unit-testable from an in-memory tree.
 *
 * `listFiles` returns every working-tree file git does not ignore
 * (repo-relative posix paths), or null when it cannot say. It is asked at
 * most once per analyzer and only lets a directory input past
 * `DIRECTORY_INPUT_LIMIT` be keyed instead of failing closed (`listedTree`).
 *
 * `acceptVerdictsFrom` lists other run settings (`{ label, env, caseFilter }`,
 * `env` overriding this run's values) whose green verdict also proves this
 * run's cases. Each memoizable verdict then carries `acceptedKeys`: the key
 * those settings would compute for the same inputs, differing only in the
 * environment lines. They are lookup keys only; entries are written under
 * `key` alone. The caller owns the claim that the other run's cases include
 * this run's (`browserProfileAcceptedVerdicts`).
 *
 * `factsCache` (`createFactsCache`) answers `extractFileFacts` from an
 * earlier run when a file's bytes, the setup's replaced sources and every
 * cross-file constant it looked up are unchanged; null extracts every file.
 */
export function createTestMemoAnalyzer({ fs, workspaceRel, env = {}, platform = process.platform, arch = process.arch, nodeVersion = process.versions.node, toolVersion = () => null, requireToolVersions = false, planBeforeClientSetup = false, planBeforeServerSetup = false, caseFilter = [], acceptVerdictsFrom = [], listFiles = null, factsCache = null }) {
  const host = { nodeVersion, platform, arch };
  const a = {
    fs,
    factsCache,
    workspaceRel,
    toolVersion,
    requireToolVersions,
    clientPackages: planBeforeClientSetup ? lockedPackages(fs, 'client') : null,
    serverPackages: planBeforeServerSetup ? lockedPackages(fs, 'server') : null,
    listFiles,
    hashes: new Map(),
    facts: new Map(),
    trees: new Map(),
    listedTrees: new Map(),
    dataTrees: new Map(),
    packages: new Map(),
    exportedLiterals: new Map(), // module -> its literal exports (`literalExports`)
    exportedPaths: new Map(), // module -> its complete path exports (`export const X = join(__dirname, ...)`)
    byName: null,
    listing: undefined, // undefined until first asked; null when git cannot list the tree
    setupMembers: (entry) => closureOf(a, entry, null, null, { followMockOnly: false }).members,
    setupReplaced: null,
    environmentLines: environmentLinesFor(env, caseFilter, host),
    testPython: env.PORTOS_TEST_PYTHON,
    // Node, platform and arch stay this run's: only the env and case filter may differ.
    acceptedEnvironments: acceptVerdictsFrom.map(({ label, env: overrides, caseFilter: otherFilter }) => (
      { label, lines: environmentLinesFor({ ...env, ...overrides }, otherFilter, host) })),
  };
  return {
    analyzeTest: (testRel, options) => analyzeTest(a, testRel, options),
    relatedSelectionInfo: (testRel, options) => relatedSelectionInfo(a, testRel, options),
    closureOf: (entry, testRel, stop, options) => closureOf(a, entry, testRel, stop, options),
    fileHash: (rel) => fileHash(a, rel),
    moduleDigest: (rel) => moduleDigest(a, rel),
    workspaceBase: (roots, setupEntries) => workspaceBase(a, roots, setupEntries),
    factsFor: (rel) => factsFor(a, rel),
  };
}

function environmentLinesFor(runEnv, runCaseFilter, { nodeVersion, platform, arch }) {
  return [
    `node ${nodeVersion} ${platform} ${arch}`,
    ...TEST_MEMO_ENV.map((name) => `env ${name} ${runEnv[name] === undefined ? '<unset>' : runEnv[name]}`),
    // Arguments that decide which cases of a file run (a browser profile's name
    // pattern). A green verdict covers only the cases that ran, so the filter is
    // an input; an unfiltered run adds no line and keeps its keys.
    // Version 2 only accepts skips proven to be outside the active filter.
    ...runCaseFilter.map((arg) => `case-filter-v2 ${arg}`),
  ];
}

// ---------------------------------------------------------------------------
// Keys.
// ---------------------------------------------------------------------------

function snapshotInputs(a, testRel) {
  const base = posix.basename(testRel);
  const dir = posix.dirname(testRel);
  return [`${dir}/__snapshots__/${base}.snap`, `${dir}/__snapshots__/${base.replace(/\.(?:test|spec)\.[jt]sx?$/, '')}.snap`]
    .filter((rel) => a.fs.kind(rel) === 'file');
}

function fixtureInputs(a, testRel) {
  const inputs = new Set();
  const problems = [];
  for (const owner of FIXTURE_OWNERS) {
    if (!owner.tests.includes(testRel)) continue;
    const files = tree(a, owner.dir, owner.fileRe);
    if (files === null) problems.push(`fixture directory too large: ${owner.dir}`);
    else for (const file of files) inputs.add(file);
  }
  const lines = [];
  if (testRel === COLLECTION_FIXTURE_TEST) {
    const snapshot = knownCollectionFixtureSource(a) ? a.fs.collectionFixtureSources?.() : null;
    if (!snapshot) problems.push('cannot verify the collection fixture source inventory');
    else {
      inputs.add(COLLECTION_FIXTURE_SOURCE);
      for (const { file } of snapshot.entries) inputs.add(file);
      // File contents use the ordinary input hashes. Include the distinct
      // staged identity and current file mode without embedding checkout paths.
      const index = snapshot.entries.map(({ file, indexMode, oid, mode }) => [file, indexMode, oid, mode]);
      lines.push(`collection fixture index ${sha256(JSON.stringify([snapshot.version, index]))}`);
    }
  }
  return { inputs, problems, lines };
}

/**
 * The workspace-level inputs every key shares: the Vitest config closure and
 * manifest. The walk skips `WORKSPACE_SELECTION_MODULES` and the targets of
 * a bare `vi.mock`/`vi.doMock`/`vi.unmock` registration: setup's global
 * `vi.mock('./services/instances.js', …)` loads instances.js only when a
 * test imports it, and then it is in that test's own closure (a non-literal
 * edge fails the floor key closed) or record. `recorded` is the same walk stopped at the setup entries the
 * config reaches (`WORKSPACE_SETUP_ENTRIES`), for a recorded key whose
 * module list names every one of `recorded.entries`. It keeps the full
 * walk's `unresolved`, so a setup-phase problem fails both keys closed.
 */
function workspaceBase(a, roots, setupEntries = []) {
  const full = walkWorkspaceBase(a, roots, []);
  const entries = setupEntries.filter((rel) => full.files.has(rel));
  if (!entries.length) return { ...full, recorded: null };
  const narrowed = walkWorkspaceBase(a, roots, entries);
  return { ...full, recorded: { ...narrowed, unresolved: full.unresolved, entries } };
}

function walkWorkspaceBase(a, roots, setupStops) {
  const stop = new Set([...WORKSPACE_SELECTION_MODULES, ...setupStops]);
  const files = new Set();
  const packageVersions = new Map();
  const directoryInputs = new Set();
  const unresolved = [];
  for (const root of roots) {
    if (stop.has(root)) continue;
    if (a.fs.kind(root) !== 'file') { unresolved.push(`missing workspace input ${root}`); continue; }
    if (!JS_EXT.test(root)) { files.add(root); continue; }
    const closure = closureOf(a, root, null, stop, { followMockOnly: false });
    for (const dir of closure.directoryInputs) directoryInputs.add(dir);
    for (const rel of closure.members) files.add(rel);
    for (const rel of closure.inputs) files.add(rel);
    for (const [name, version] of closure.packages) packageVersions.set(name, version);
    unresolved.push(...closure.unresolvedEdges, ...closure.unresolvedInputs);
  }
  return { files, directoryInputs, packages: packageVersions, unresolved };
}

/** Why a test is not memoizable, in order; `declared` when the first reasons are a decision someone wrote down. */
function verdictReasons(testRel, gathered, extra, baseClosure, requireEdges) {
  const reasons = [];
  if (getAlwaysRunTests().includes(testRel)) reasons.push('always-run guard');
  else if (isGuardTest(testRel)) reasons.push(GUARD_SUFFIX_REASON);
  if (TEST_MEMO_NEVER[testRel]) reasons.push(TEST_MEMO_NEVER[testRel]);
  if (gathered.never) reasons.push('test-memo: never marker');
  // Set before the analyzer's own findings are appended: these three are a decision someone wrote down.
  const declared = reasons.length > 0;
  if (gathered.git) reasons.push(gitReason(gathered));
  if (baseClosure.unresolved.length) reasons.push(`workspace config: ${baseClosure.unresolved[0]}`);
  if (requireEdges) reasons.push(...gathered.unresolvedEdges);
  reasons.push(...gathered.unresolvedInputs, ...extra.problems);
  return { reasons, declared };
}

function verdict(a, testRel, gathered, extra, baseClosure, { requireEdges, readCoverage }) {
  const { reasons, declared } = verdictReasons(testRel, gathered, extra, baseClosure, requireEdges);
  if (reasons.length) return { key: null, memoizable: false, reason: reasons[0], reasons, declared };
  const lines = [...extra.lines];
  // Suites that key the same tree from inside it hash the same file set, and an
  // entry names one test: without this line they would overwrite each other's entry.
  if (gathered.trees.size) lines.push(`test ${testRel}`);
  // A served-narrowed key never equals the whole-tree key of the same inputs.
  for (const dir of [...(gathered.servedRoots ?? [])].sort()) lines.push(`served ${dir}`);
  const files = new Set([...gathered.members, ...gathered.inputs, ...extra.inputs, ...snapshotInputs(a, testRel), ...baseClosure.files]);
  for (const rel of [...files].sort()) {
    const digest = fileHash(a, rel);
    if (digest === null) return { key: null, memoizable: false, reason: `unreadable input ${rel}`, reasons: [`unreadable input ${rel}`] };
    lines.push(`file ${rel} ${digest}`);
  }
  for (const rel of [...gathered.absent].sort()) lines.push(`absent ${rel}`);
  const versions = new Map([...baseClosure.packages, ...gathered.packages]);
  for (const name of [...versions.keys()].sort()) lines.push(`pkg ${name} ${versions.get(name)}`);
  if (gathered.tools.has('python')) lines.push(`env PORTOS_TEST_PYTHON ${a.testPython ?? '<unset>'}`);
  const unavailableTools = [];
  for (const tool of [...gathered.tools].sort()) {
    const version = a.toolVersion(tool);
    // Reaching a product module does not prove that the suite exercised its Git path.
    if (!version && (tool !== 'git' || gathered.gitFixture)) unavailableTools.push(tool);
    lines.push(`tool ${tool} ${version ?? 'absent'}`);
  }
  // A required tool the runner could not identify is never keyed as `absent`: the suite ran against something.
  if (unavailableTools.length && (a.requireToolVersions || unavailableTools.some((tool) => TEST_MEMO_REQUIRED_TOOLS.includes(tool)))) {
    const reason = `unverified tool: ${unavailableTools.join(', ')}`;
    return { key: null, memoizable: false, reason, reasons: [reason], tools: gathered.tools, unavailableTools };
  }
  const keyWith = (head) => sha256([...head, ...lines].join('\n'));
  return {
    // Directory listings (`readdir`/`glob`) inside a served root are accounted for by
    // the instrumented fixture; individual file reads are still checked against `files`.
    ...(readCoverage ? { files, directories: new Set([...baseClosure.directoryInputs, ...gathered.directoryInputs, ...gathered.servedRoots]) } : {}),
    key: keyWith(a.environmentLines),
    acceptedKeys: a.acceptedEnvironments.map(({ label, lines: head }) => ({ label, key: keyWith(head) })),
    memoizable: true,
    reasons: [],
    tools: gathered.tools,
  };
}

const NARROW = 0;
const DATA = 1;
const FULL = 2;

/**
 * What can change a recorded test's outcome, for related selection: the
 * test, every module its green run loaded, the names those modules import,
 * and their non-JS inputs. A module the run did not load is reached by
 * name only: under unchanged recorded code it was mocked away or on an
 * untaken path. A literal `import()` edge is followed only from the test
 * itself and below a member whose bytes no longer match the record's
 * digest: a lazy edge gained since the run is in such a member, so its
 * whole closure counts, as it does for an unrecorded test. Side modules
 * keep their whole closure because the module runner never records them.
 * An unresolved edge fails closed in a stale member or below a side module
 * that executes (spawned, `require()`d, run as a worker); JS only read as
 * data (`dataModules`: read as text, or listed by a directory read) counts
 * by its own bytes, and with its closure (which cannot fail closed, the
 * trust the recorded key gives it) only when the reader has a non-literal
 * import that could evaluate it. Only a record whose members all still exist gets here (the
 * recorded key fails closed on a missing one).
 *
 * A handed directory the record's served files vouch for counts by those
 * files (`servedTree`), so an edit to a page the fixture never served does
 * not select it; any other handed directory counts whole.
 *
 * @param {{ modules: string[], digests: string[], served?: { roots: string[], files: string[] }|null }} record
 * @returns {{ reach: Set<string>, failClosed: string|null }}
 */
function recordedReach(a, testRel, record) {
  const recordedDigest = new Map(record.modules.map((rel, index) => [rel, record.digests[index]]));
  const reach = new Set();
  // The directories a real-browser test (or its fixture helpers) hands to a tool (`gather`); a problem there already failed the recorded key.
  const recordedMembers = [testRel, ...record.modules];
  if (reachesChrome(a, recordedMembers, false)) {
    const owners = browserFixtureOwners(testRel, recordedMembers);
    const seenDirs = new Set();
    for (const ownerRel of owners) {
      const own = factsFor(a, ownerRel);
      for (const dir of own.handedDirs) {
        if (seenDirs.has(dir)) continue;
        seenDirs.add(dir);
        addHandedDir(a, dir, own, { inputs: reach, absent: new Set(), dataPackages: new Map() }, servedFilesFor(a, owners, record.served, dir));
      }
    }
  }
  const walked = new Map(); // rel -> highest mode walked; a wider later visit re-walks it
  const stack = [testRel, ...record.modules].map((rel) => ({ rel, mode: NARROW }));
  let failClosed = null;
  while (stack.length) {
    const next = stack.pop();
    const { rel } = next;
    reach.add(rel);
    if (fileHash(a, rel) === null || usesCollectionFixtureInventory(a, testRel, rel)) continue;
    const stale = recordedDigest.has(rel) && moduleDigest(a, rel) !== recordedDigest.get(rel);
    const mode = stale ? FULL : next.mode;
    // Reached only through unchanged recorded code yet absent from the record:
    // the green run never loaded it (mocked away or on an untaken path), so
    // nothing below it can change the outcome. Its own name stays in reach.
    if (mode === NARROW && !recordedDigest.has(rel) && rel !== testRel) continue;
    if ((walked.get(rel) ?? -1) >= mode) continue;
    walked.set(rel, mode);
    const f = factsFor(a, rel);
    for (const input of f.inputs) reach.add(input);
    if (gitRuleApplies(rel, testRel)) for (const dir of f.dataTrees) for (const file of dataTree(a, dir)?.files ?? []) reach.add(file);
    if (mode === FULL && f.unresolvedEdges.length && failClosed === null) failClosed = `${rel}: ${f.unresolvedEdges[0]}`;
    const lazy = mode !== NARROW || rel === testRel;
    for (const dep of f.modules) if (lazy || !f.lazyModules.has(dep)) stack.push({ rel: dep, mode });
    for (const side of f.sideModules) {
      // Read as data by a module with only literal edges: just those bytes count.
      // A reader with a non-literal import may evaluate what it read (a data: URL), so the closure counts.
      if (f.dataModules.has(side) && f.unresolvedEdges.length === 0) reach.add(side);
      else stack.push({ rel: side, mode: mode === DATA || f.dataModules.has(side) ? DATA : FULL });
    }
  }
  return { reach, failClosed };
}

/**
 * Both keys for one test. `recorded` is the module list a previous green
 * run loaded (repo-relative), or null when none is on record. `digests`
 * (aligned with `recorded`, from a v2 record) also narrows related
 * selection to `recordedReach` when the recorded key is memoizable — the
 * gate the record was written under, so selection never trusts a record
 * the memo itself would not. `served` (`{ roots, files }`, from the same
 * record) is what a real-browser run's fixture served from each root; it
 * narrows the recorded key and reach of a handed root (`servedTree`).
 *
 * The recorded verdict and the narrowing are computed first and eagerly.
 * The floor verdict and the static closure (`closure`, `inputs`,
 * `edgesResolved`, `hasOpenReads`) are getters computed on first read:
 * most tests of a warm memo hit their recorded key or are left out by
 * their narrowed reach, and walking a multi-thousand-module closure for
 * them only to discard it cost CI most of its planning time (#17617). The
 * analyzer's caches are pure memoization of working-tree reads, so the
 * order of evaluation cannot change a verdict; a caller that compares
 * against a later re-read (`recordTestMemo`) reads the floor before the
 * run, as the runner's hit check already does for every file it runs.
 *
 * @returns {{ floor: Verdict, recorded: Verdict|null, closure: Set<string>, inputs: Set<string>, edgesResolved: boolean, hasOpenReads: boolean, narrowed: object|null }}
 */
function analyzeTest(a, testRel, { baseClosure, recorded = null, digests = null, served = null, readCoverage = false }) {
  const fixtures = fixtureInputs(a, testRel);
  const recordedVerdict = recorded === null ? null : recordedKeyVerdict(a, testRel, recorded, fixtures, baseClosure, served, readCoverage);
  const narrowed = recordedVerdict?.memoizable && Array.isArray(digests) && digests.length === recorded.length
    ? recordedReach(a, testRel, { modules: recorded, digests, served })
    : null;
  let closure = null;
  let floor = null;
  const walked = () => (closure ??= closureOf(a, testRel));
  return {
    get floor() { return (floor ??= verdict(a, testRel, walked(), fixtures, baseClosure, { requireEdges: true, readCoverage })); },
    recorded: recordedVerdict,
    get closure() { return walked().members; },
    get inputs() { return walked().inputs; },
    get edgesResolved() { return walked().unresolvedEdges.length === 0; },
    get hasOpenReads() { return walked().hasOpenReads; },
    narrowed,
  };
}

/** Selection facts without constructing memo keys or the workspace floor. */
function relatedSelectionInfo(a, testRel, { stopOnUncertainty }) {
  const { members, inputs, unresolvedEdges, hasOpenReads } = closureOf(a, testRel, testRel, null, { stopOnUncertainty });
  return { closure: members, inputs, edgesResolved: unresolvedEdges.length === 0, hasOpenReads };
}

function recordedKeyVerdict(a, testRel, recorded, fixtures, baseClosure, served, readCoverage) {
  const outside = recorded.find(outsideRepository);
  if (outside !== undefined) return { key: null, memoizable: false, reason: `loaded a module outside the repository: ${outside}`, reasons: [] };
  const gathered = gather(a, new Set([testRel, ...recorded]), { walk: false, testRel, served });
  // A record missing a setup entry (a per-file environment pragma, a
  // Vitest that stopped recording them) keeps the full static base.
  const base = baseClosure.recorded?.entries.every((rel) => gathered.members.has(rel)) ? baseClosure.recorded : baseClosure;
  return verdict(a, testRel, gathered, fixtures, base, { requireEdges: false, readCoverage });
}

/**
 * Keys for `testFiles` (repo-relative posix paths) in one workspace.
 * `records` maps a test to the module list its last green run loaded.
 * `digests` maps a test to that record's per-module digests (a v2 record),
 * which lets related selection narrow it. `served` maps a test to the files
 * its real-browser fixture served (`analyzeTest`).
 */
export function computeTestMemoKeys(testFiles, { fs, workspace, env, platform, arch, nodeVersion, toolVersion, caseFilter, listFiles, records = new Map(), digests = new Map(), served = new Map(), factsCache = null, planBeforeClientSetup = false }) {
  const analyzer = createTestMemoAnalyzer({ fs, workspaceRel: workspace, env, platform, arch, nodeVersion, toolVersion, caseFilter, listFiles, factsCache, planBeforeClientSetup });
  const baseClosure = analyzer.workspaceBase(WORKSPACE_BASE_INPUTS[workspace] ?? [], WORKSPACE_SETUP_ENTRIES[workspace] ?? []);
  const out = new Map();
  for (const test of testFiles) {
    out.set(test, analyzer.analyzeTest(test, { baseClosure, recorded: records.get(test) ?? null, digests: digests.get(test) ?? null, served: served.get(test) ?? null }));
  }
  return out;
}

/**
 * Tests related to `sources` under closure-based selection. A test with a
 * narrowing record (`analyzeTest`'s `narrowed`) is related when a source is
 * in its `recordedReach`, or when that walk failed closed. Any other test is
 * related when a source is in its static+dynamic module closure or among the
 * non-JS inputs it reaches (a JSON or CSS import, a fixture), or when its
 * closure has unresolved edges or unbounded reads (it may reach anything).
 */
export function createRelatedTestMatcher(sources) {
  const changed = new Set(sources);
  const collectionChanged = sources.some((rel) => rel.startsWith('server/') || rel.startsWith('lib/'));
  const reaches = (set) => {
    if (changed.size <= set.size) {
      for (const rel of changed) {
        if (set.has(rel)) return true;
      }
      return false;
    }
    for (const rel of set) {
      if (changed.has(rel)) return true;
    }
    return false;
  };
  return (test, info) => (test === COLLECTION_FIXTURE_TEST && collectionChanged)
    || (info.narrowed
      ? info.narrowed.failClosed !== null || reaches(info.narrowed.reach)
      : !info.edgesResolved || info.hasOpenReads || reaches(info.closure) || reaches(info.inputs));
}

export function relatedTests(keys, sources) {
  const matches = createRelatedTestMatcher(sources);
  return [...keys.entries()].filter(([test, info]) => matches(test, info)).map(([test]) => test);
}

/** A disk-backed `fs` for `createTestMemoAnalyzer`, rooted at `repoRoot`. */
export function createDiskFs(repoRoot, nodeFs, nodePath, { collectionFixtureSources } = {}) {
  const abs = (rel) => nodePath.join(repoRoot, ...rel.split('/').filter(Boolean));
  const stat = (rel) => {
    try { return nodeFs.statSync(abs(rel)); } catch { return null; }
  };
  return {
    read(rel) {
      const s = stat(rel);
      if (!s || !s.isFile()) return null;
      try { return nodeFs.readFileSync(abs(rel)); } catch { return null; }
    },
    kind(rel) {
      const s = stat(rel);
      return !s ? null : s.isDirectory() ? 'dir' : s.isFile() ? 'file' : null;
    },
    list(rel) {
      try { return nodeFs.readdirSync(abs(rel)); } catch { return []; }
    },
    collectionFixtureSources,
  };
}
