/**
 * Analyze test dependency closures and compute floor and recorded keys for the test memo.
 *
 * createTestMemoAnalyzer resolves extracted file facts against an abstract filesystem and
 * computes the workspace base shared by its keys.
 */

import { posix } from 'node:path';
import { FIXTURE_OWNERS, getAlwaysRunTests } from '../ciPlanRules.js';
import { readPinnedDbImage } from '../dbImageParser.js';
import { isGuardTest } from '../guardScanners.js';
import { workspaceOf } from '../workspaceTests.js';
import {
  GUARD_SUFFIX_REASON, JS_EXT, TEST_MEMO_ENV, TEST_MEMO_NEVER, TEST_MEMO_NEVER_ENV, TEST_MEMO_REQUIRED_TOOLS, WORKSPACE_BASE_INPUTS,
  WORKSPACE_SELECTION_MODULES, WORKSPACE_SETUP_ENTRIES,
} from './constants.js';
import { sha256, outsideRepository, fileHash, tree } from './treeHash.js';
import {
  COLLECTION_FIXTURE_TEST, COLLECTION_FIXTURE_SOURCE, knownCollectionFixtureSource, gather, gitReason, closureOf,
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
 * `factsCache` (`createFactsCache`) answers `extractFileFacts` from an
 * earlier run when a file's bytes, the setup's replaced sources and every
 * cross-file constant it looked up are unchanged; null extracts every file.
 */
function resolveDbImage(fs) {
  const raw = fs.read('docker-compose.yml');
  if (!raw) return { image: null, problem: 'missing docker-compose.yml' };
  try {
    return { image: readPinnedDbImage(raw.toString('utf8')), problem: null };
  } catch (error) {
    return { image: null, problem: error.message };
  }
}

export function createTestMemoAnalyzer({ fs, workspaceRel, scope = workspaceRel, env = {}, platform = process.platform, arch = process.arch, nodeVersion = process.versions.node, toolVersion = () => null, requireToolVersions = false, planBeforeClientSetup = false, caseFilter = [], listFiles = null, factsCache = null }) {
  const dbImage = scope === 'db' ? resolveDbImage(fs) : { image: null, problem: null };
  const a = {
    fs,
    factsCache,
    workspaceRel,
    scope,
    dbImageProblem: dbImage.problem,
    toolVersion,
    requireToolVersions,
    clientPackages: planBeforeClientSetup ? lockedPackages(fs, 'client') : null,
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
    environmentLines: environmentLinesFor(env, caseFilter, { nodeVersion, platform, arch, dbImage: dbImage.image }),
    neverEnvReasons: Object.entries(TEST_MEMO_NEVER_ENV)
      .filter(([name]) => Boolean(env[name]))
      .map(([, reason]) => reason),
    testPython: env.PORTOS_TEST_PYTHON,
  };
  return {
    analyzeTest: (testRel, options) => analyzeTest(a, testRel, options),
    workspaceBase: (roots, setupEntries) => workspaceBase(a, roots, setupEntries),
  };
}

function environmentLinesFor(runEnv, runCaseFilter, { nodeVersion, platform, arch, dbImage = null }) {
  return [
    `node ${nodeVersion} ${platform} ${arch}`,
    ...TEST_MEMO_ENV.map((name) => `env ${name} ${runEnv[name] === undefined ? '<unset>' : runEnv[name]}`),
    // Arguments that decide which cases of a file run (a browser profile's name
    // pattern). A green verdict covers only the cases that ran, so the filter is
    // an input; an unfiltered run adds no line and keeps its keys.
    // Version 2 only accepts skips proven to be outside the active filter.
    ...runCaseFilter.map((arg) => `case-filter-v2 ${arg}`),
    ...(dbImage ? [`db-image ${dbImage}`] : []),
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
  if (a.neverEnvReasons.length) {
    return { files: new Set(), directoryInputs: new Set(), packages: new Map(), unresolved: [], recorded: null };
  }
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
  const unresolved = a.dbImageProblem ? [a.dbImageProblem] : [];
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
function verdictReasons(a, testRel, gathered, extra, baseClosure, requireEdges) {
  const reasons = [];
  if (getAlwaysRunTests().includes(testRel)) reasons.push('always-run guard');
  else if (isGuardTest(testRel)) reasons.push(GUARD_SUFFIX_REASON);
  if (TEST_MEMO_NEVER[testRel]) reasons.push(TEST_MEMO_NEVER[testRel]);
  if (a.neverEnvReasons.length) reasons.push(...a.neverEnvReasons);
  if (gathered.never) reasons.push('test-memo: never marker');
  // Set before the analyzer's own findings are appended: these are decisions someone wrote down.
  const declared = reasons.length > 0;
  if (gathered.git) reasons.push(gitReason(gathered));
  if (baseClosure.unresolved.length) reasons.push(`workspace config: ${baseClosure.unresolved[0]}`);
  if (requireEdges) reasons.push(...gathered.unresolvedEdges);
  reasons.push(...gathered.unresolvedInputs, ...extra.problems);
  return { reasons, declared };
}

function verdict(a, testRel, gathered, extra, baseClosure, { requireEdges, readCoverage }) {
  const { reasons, declared } = verdictReasons(a, testRel, gathered, extra, baseClosure, requireEdges);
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
  return {
    // Directory listings (`readdir`/`glob`) inside a served root are accounted for by
    // the instrumented fixture; individual file reads are still checked against `files`.
    ...(readCoverage ? { files, directories: new Set([...baseClosure.directoryInputs, ...gathered.directoryInputs, ...gathered.servedRoots]) } : {}),
    key: sha256([...a.environmentLines, ...lines].join('\n')),
    memoizable: true,
    reasons: [],
    tools: gathered.tools,
  };
}

/**
 * Both keys for one test. `recorded` is the module list a previous green
 * run loaded (repo-relative), or null when none is on record. `served`
 * (`{ roots, files }`, from the same record) is what a real-browser run's
 * fixture served from each root; it narrows the recorded key of a handed
 * root (`servedTree`).
 *
 * The floor verdict is a getter computed on first read: most tests of a warm
 * memo hit their recorded key, and walking a multi-thousand-module closure
 * for them only to discard it cost CI most of its planning time (#17617). The
 * analyzer's caches are pure memoization of working-tree reads, so the
 * order of evaluation cannot change a verdict; a caller that compares
 * against a later re-read (`recordTestMemo`) reads the floor before the
 * run, as the runner's hit check already does for every file it runs.
 *
 * @returns {{ floor: Verdict, recorded: Verdict|null }}
 */
function analyzeTest(a, testRel, { baseClosure, recorded = null, served = null, readCoverage = false }) {
  if (a.neverEnvReasons.length) {
    const reasons = [];
    if (getAlwaysRunTests().includes(testRel)) reasons.push('always-run guard');
    else if (isGuardTest(testRel)) reasons.push(GUARD_SUFFIX_REASON);
    if (TEST_MEMO_NEVER[testRel]) reasons.push(TEST_MEMO_NEVER[testRel]);
    reasons.push(...a.neverEnvReasons);
    const refused = { key: null, memoizable: false, reason: reasons[0], reasons, declared: true };
    return { floor: refused, recorded: recorded === null ? null : refused };
  }
  const fixtures = fixtureInputs(a, testRel);
  let floor = null;
  return {
    get floor() { return (floor ??= verdict(a, testRel, closureOf(a, testRel), fixtures, baseClosure, { requireEdges: true, readCoverage })); },
    recorded: recorded === null ? null : recordedKeyVerdict(a, testRel, recorded, fixtures, baseClosure, served, readCoverage),
  };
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
 * `records` maps a test to the module list its last green run loaded,
 * `served` to the files its real-browser fixture served (`analyzeTest`).
 * `readCoverage` also names the keyed files and directories of a verdict.
 */
export function computeTestMemoKeys(testFiles, { fs, workspace, scope = workspace, env, platform, arch, nodeVersion, toolVersion, caseFilter, listFiles, records = new Map(), served = new Map(), factsCache = null, planBeforeClientSetup = false, readCoverage = false }) {
  const analyzer = createTestMemoAnalyzer({ fs, scope, workspaceRel: workspaceOf(scope), env, platform, arch, nodeVersion, toolVersion, caseFilter, listFiles, factsCache, planBeforeClientSetup });
  const baseClosure = analyzer.workspaceBase(WORKSPACE_BASE_INPUTS[scope] ?? [], WORKSPACE_SETUP_ENTRIES[scope] ?? []);
  const out = new Map();
  for (const test of testFiles) {
    out.set(test, analyzer.analyzeTest(test, { baseClosure, recorded: records.get(test) ?? null, served: served.get(test) ?? null, readCoverage }));
  }
  return out;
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
