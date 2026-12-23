/**
 * Focused local pregate selection: structural guards, edited tests and nearby
 * suites discovered from imports or file literals. The CLI owns stage execution.
 */

import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXCLUSIVE_TESTS } from '../vitestCiPool.js';
import { BROWSER_SUITES } from './browserSuites.js';
import { getAlwaysRunTests, isGateToolingTest, structuralTestsFor, TOOLING_TESTS } from './ciPlanRules.js';
import { resolveDbTestFiles } from './dbTestFiles.js';
import { guardRunnerFor, isGuardTest } from './guardScanners.js';
import { isClientBrowserSuite } from './importReach.js';
import { moduleSpecifiers, resolveModuleCandidates } from './moduleGraph.js';
import { toRepoPath } from './workspaceTests.js';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

/**
 * Replace a full-suite plan with the always-run guards.
 *
 * A full plan is CI's answer to "this diff could break anything", which is
 * correct there and unusable here — the complete suite is far longer than
 * anyone runs before a push, so the honest local default is the subset that
 * catches always-run and diff-selected structural guards, plus a line saying
 * what was dropped. The resource flags stay as the planner set them so the
 * summary can still name what CI will run; `--full` opts back in.
 */
export function downgradeFullPlan(plan, trackedFiles, changedFiles = []) {
  const tracked = new Set(trackedFiles);
  const structuralGuards = structuralTestsFor(changedFiles, tracked);
  const serverStructuralGuards = structuralGuards.filter((path) => !path.startsWith('client/'));
  const clientStructuralGuards = structuralGuards.filter((path) => path.startsWith('client/'));
  // Client tree guards join the local gate by their suffix, the same name the
  // planner selects them by, so there is no second list (guards under hooks/ included).
  // Selected like CI (ciPlanRules): only when the plan is full or a client source changed.
  const touchesClient = plan.full || changedFiles.some((path) => /^client\/src\/.*\.jsx?$/.test(path));
  const clientGuards = touchesClient
    ? trackedFiles.filter((path) => path.startsWith('client/src/') && isGuardTest(path))
    : [];
  return {
    ...plan,
    full: false,
    server: {
      mode: 'files',
      files: [...new Set([...getAlwaysRunTests(trackedFiles).filter((path) => tracked.has(path)), ...serverStructuralGuards])],
      sources: [],
    },
    client: {
      mode: clientGuards.length > 0 || clientStructuralGuards.length > 0 ? 'files' : 'skip',
      files: [...new Set([...clientGuards, ...clientStructuralGuards])],
      sources: [],
    },
    // A scoped plan already lints only its changed files; only a full plan lints everything.
    lint: plan.full ? { mode: 'full', files: [] } : plan.lint,
  };
}

/** Suites one changed source may add through a differently named import or mock, per hop. */
export const RELATED_SUITE_CAP = 25;

/** Suites the second hop may add to one run, across every changed source (#16863). */
export const SECOND_HOP_RUN_CAP = 60;

/** A change reaching more pages than this is shared, so no page's suites are its owners (#25555). */
export const PAGE_OWNER_CAP = 6;

/** When the caps would leave this many suites or fewer unrun in total, run them all (#25555). */
export const OVERFLOW_RUN_LIMIT = 30;

const PAGE_MODULE = /^client\/src\/pages\/[^/]+\.jsx$/;
const isClientSource = path => path.startsWith('client/src/') && MODULE_FILE.test(path)
  && !/\.(?:test|fixture)\./.test(path) && !path.startsWith('client/src/test/');

// Suites that cost tens of seconds each (nested runners, real git, the planner's own matrix):
// the Vitest pool already runs them one at a time, and the planner selects the tooling ones
// for a diff under their owner paths. A transitive edge is too weak a reason to pay for them here.
const HEAVY_SUITES = new Set([...TOOLING_TESTS, ...EXCLUSIVE_TESTS.map(path => toRepoPath('server', path))]);

const MODULE_FILE = /\.[cm]?[jt]sx?$/;
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;
const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const baseName = path => path.slice(path.lastIndexOf('/') + 1).replace(MODULE_FILE, '');

// Overlap file reads without queuing an open for every file in the checkout.
const FOCUSED_READ_LIMIT = 32;

async function scanTexts(files, readText, visit) {
  let next = 0;
  const workers = Array.from({ length: Math.min(files.length, FOCUSED_READ_LIMIT) }, async () => {
    while (next < files.length) {
      const file = files[next++];
      const text = await readText(file);
      if (text != null) visit(file, text);
    }
  });
  await Promise.all(workers);
}

// A factory mock replaces a module wholesale, so a suite that does it for a module the
// changed source imports fails at load when the source starts importing a new name
// (an exhaustive factory; a passthrough one is excluded below).
const FACTORY_MOCK_RE = /\bvi\.(?:mock|doMock)\(\s*(['"`])([^'"`]+)\1\s*,/g;

/** Identity of a specifier for matching a mock to an import: base name when relative, else the package path. */
const specifierKey = spec => spec.startsWith('.') ? baseName(spec.split(/[?#]/)[0]) : spec;

// A factory that spreads the real module (`importOriginal`/`importActual`) keeps every export, so a
// new import name cannot break it. The factory body is read as the text up to the next mock call
// of any shape (`vi.mock(import(...))` and template specifiers included).
const PASSTHROUGH_RE = /\bimport(?:Original|Actual)\b/;
const ANY_MOCK_RE = /\bvi\.(?:mock|doMock)\(/g;

function factoryMockKeys(text) {
  const starts = [...text.matchAll(ANY_MOCK_RE)].map(match => match.index);
  const keys = new Set();
  for (const call of text.matchAll(FACTORY_MOCK_RE)) {
    const body = text.slice(call.index, starts.find(start => start > call.index));
    if (!PASSTHROUGH_RE.test(body)) keys.add(specifierKey(call[2]));
  }
  return keys;
}

/** The keys of every static import `source` spells; empty when it cannot be read or tokenized. */
async function importKeysOf(source, readText) {
  try {
    const text = await readText(source);
    return text == null ? new Set() : new Set(moduleSpecifiers(text, source).statics.map(specifierKey));
  } catch {
    return new Set();
  }
}

const dirOf = path => path.slice(0, path.lastIndexOf('/'));

/**
 * Order `tests` by how likely a change to `source` is to break them, keeping the incoming
 * order within a tier: suites that factory-mock a module `source` imports, then suites beside
 * it, then the rest. `ownerRank(test)` lets a hop slot its own signal between the two.
 */
async function rankByBreakage(source, tests, importKeys, readText, ownerRank = () => 1) {
  const tiers = new Map();
  await Promise.all(tests.map(async test => {
    const mocks = importKeys.size ? factoryMockKeys((await readText(test)) ?? '') : null;
    const mocking = mocks && [...mocks].some(key => importKeys.has(key));
    tiers.set(test, [mocking ? 0 : 1, ownerRank(test), dirOf(test) === dirOf(source) ? 0 : 1]);
  }));
  const compare = (a, b) => {
    const [ta, tb] = [tiers.get(a), tiers.get(b)];
    return ta[0] - tb[0] || ta[1] - tb[1] || ta[2] - tb[2];
  };
  return [...tests].sort(compare);
}

const BARE_INDEX_NEEDLES = ["'.'", '"."', '`.`', "'..'", '".."', '`..`'];

/**
 * Text a file must contain to import `target`: its base name, or for a directory
 * index (`dir/index.js`) the directory name or a bare `'.'`/`'..'` specifier,
 * because `import './dir'` never spells "index".
 */
function importNeedles(target) {
  const name = baseName(target);
  if (name !== 'index') return [escapeRegExp(name)];
  const dir = target.split('/').slice(-2, -1)[0];
  return [escapeRegExp(name), ...(dir ? [escapeRegExp(dir)] : []), '[\'"`]\\.{1,2}[\'"`]'];
}

function grepImportNeedles(target) {
  const name = baseName(target);
  if (!name || name.includes('\n')) return null;
  if (name !== 'index') return [name];
  const dir = target.split('/').slice(-2, -1)[0];
  if (dir?.includes('\n')) return null;
  return [name, ...(dir ? [dir] : []), ...BARE_INDEX_NEEDLES];
}

function grepByNeedles(needles, files, workingTreeFiles) {
  if (!files.length) return files;
  const unique = [...new Set(needles)];
  if (!unique.length || unique.some(needle => !needle || needle.includes('\n'))) return files;
  const args = unique.flatMap(needle => ['-e', needle]);
  const testOnly = files.every(file => TEST_FILE.test(file));
  const pathspecs = [...new Set(files.map(file => `*${testOnly ? '.test' : ''}${file.slice(file.lastIndexOf('.'))}`))];
  const result = spawnSync('git', ['grep', '-F', '-l', '-z', '--no-textconv', ...args, '--', ...pathspecs], {
    cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error || result.stderr || (result.status !== 0 && result.status !== 1)) return files;
  // The index supplies Git's search inventory. Include dirty paths independently,
  // including untracked files, then retain the planner's own candidate inventory.
  const matches = new Set([...result.stdout.split('\0'), ...workingTreeFiles]);
  return files.filter(file => matches.has(file));
}

function grepCandidates(targets, files, workingTreeFiles) {
  const needles = [];
  for (const target of targets) {
    const targetNeedles = grepImportNeedles(target);
    if (!targetNeedles) return files;
    needles.push(...targetNeedles);
  }
  return grepByNeedles(needles, files, workingTreeFiles);
}

function grepTextCandidates(changed, files, workingTreeFiles) {
  const needles = changed.map(path => path.slice(path.lastIndexOf('/') + 1));
  return grepByNeedles(needles, files, workingTreeFiles);
}

/**
 * Which of `files` reference each of `targets` through a relative import,
 * `import()` or `vi.mock` specifier that resolves to it, read through the
 * shared module graph's extractor and resolver (`scripts/lib/moduleGraph.js`).
 * A file the tokenizer cannot read counts as a referrer of every target it
 * spells, so an unknown edge set widens the local run instead of hiding a suite.
 *
 * @returns {Map<string, string[]>} target -> sorted, de-duplicated referrers
 */
async function referrersOf(targets, files, readText, prefilter) {
  if (!targets.length) return new Map();
  const referrers = new Map(targets.map(target => [target, new Set()]));
  const known = new Set(targets);
  // Cheap prefilter: a resolved specifier always spells one of the target's needles.
  const needles = new Map(targets.map(target => [target, new RegExp(importNeedles(target).join('|'))]));
  const spelled = new RegExp([...new Set(targets.flatMap(importNeedles))].join('|'));
  await scanTexts(prefilter ? prefilter(targets, files) : files, readText, (file, text) => {
    if (!spelled.test(text)) return;
    let specs;
    try {
      specs = moduleSpecifiers(text, file);
    } catch {
      for (const [target, needle] of needles) if (target !== file && needle.test(text)) referrers.get(target).add(file);
      return;
    }
    for (const spec of [...specs.statics, ...specs.deferred, ...specs.mocked]) {
      for (const target of resolveModuleCandidates(file, spec, known)) {
        if (target !== file) referrers.get(target).add(file);
      }
    }
  });
  return new Map([...referrers].map(([target, set]) => [target, [...set].sort()]));
}

/**
 * Which of `files` spell each changed non-module file as a quoted string literal, which is how a
 * test reads it (`readFileSync(join(ROOT, 'package.json'))`) without importing it. A test that
 * spells the full repo-relative path matches. A bare base name matches only when it cannot be
 * confused with another file: always for a repo-root file (its base name is its path), otherwise
 * only while at most RELATED_SUITE_CAP suites spell it, so a nested `server/package.json`
 * edit is not answered by every suite that mentions `'package.json'`. Tests that spell the
 * full path or more of the changed files come first when the cap bites.
 *
 * @returns {Map<string, string[]>} changed file -> ranked, de-duplicated readers
 */
async function textReaders(changed, files, readText, prefilter) {
  const quoted = name => new RegExp(`['"\`](?:\\.{0,2}/)?${escapeRegExp(name)}['"\`]`);
  const spells = new Map();
  for (const path of changed) {
    const byPath = quoted(path);
    const byName = quoted(path.slice(path.lastIndexOf('/') + 1));
    spells.set(path, { byPath, byName, root: !path.includes('/'), full: new Set(), name: new Set() });
  }
  await scanTexts(prefilter ? prefilter(changed, files) : files, readText, (file, text) => {
    for (const entry of spells.values()) {
      if (entry.byPath.test(text)) entry.full.add(file);
      else if (entry.byName.test(text)) entry.name.add(file);
    }
  });
  const weight = new Map();
  for (const { full, name } of spells.values()) for (const file of [...full, ...name]) weight.set(file, (weight.get(file) ?? 0) + 1);
  const order = (a, b) => (weight.get(b) - weight.get(a)) || (a < b ? -1 : a > b ? 1 : 0);
  return new Map([...spells].map(([path, { root, full, name }]) => {
    const byName = root || name.size <= RELATED_SUITE_CAP ? [...name] : [];
    return [path, [...[...full].sort(order), ...byName.sort(order)]];
  }));
}

// The walk to a page is many edges deep, so it reads specifiers with a pattern rather than the
// tokenizer: one pass over the client tree, and a specifier in a comment only widens the result.
const RELATIVE_SPECIFIER_RE = /(?:\bfrom|\bimport)\s*\(?\s*(['"`])(\.[^'"`\n]*)\1/g;

/** For each of `sources`, the pages that import it, directly or through other client modules. */
async function pagesReaching(sources, modules, readText) {
  const known = new Set(modules);
  const importers = new Map();
  await scanTexts(modules, readText, (file, text) => {
    for (const [, , spec] of text.matchAll(RELATIVE_SPECIFIER_RE)) {
      for (const target of resolveModuleCandidates(file, spec, known)) {
        if (!importers.has(target)) importers.set(target, []);
        importers.get(target).push(file);
      }
    }
  });
  return sources.map(source => {
    const reached = new Set([source]);
    // A Set iterates entries added during the loop, so this walks the whole upward closure.
    for (const path of reached) importers.get(path)?.forEach(file => { reached.add(file); });
    return [...reached].filter(path => PAGE_MODULE.test(path));
  });
}

/**
 * Local selection owns the edited tests, same-stem siblings, and tests within
 * two import hops of a changed source (#16863). Hop one is a test whose
 * relative import, `import()` or `vi.mock` specifier resolves to the source (a
 * route suite mocking the service it fronts); hop two is a test that references
 * a non-test module that does (a prompt-assembly suite reaching a prompt
 * section through the builder that imports it). A changed non-module file
 * (JSON, a shell or PowerShell script, a doc) has no import edge, so a third
 * selector adds suites that spell its path, or an unambiguous name, as a quoted
 * string literal (`textReaders`). Deeper reach and broader integration coverage
 * remain with hosted CI, which walks the whole graph.
 *
 * Caps keep the local gate short: each hop adds at most RELATED_SUITE_CAP
 * suites per changed source (the text selector per changed file), and the second hop at most SECOND_HOP_RUN_CAP per
 * run, nearest hop first (hop one is never displaced) and never a HEAVY_SUITES
 * member. When a cap bites, suites most likely to break win (`rankByBreakage`): those that
 * factory-mock a module the changed source imports, then its directory neighbours. Whatever a cap leaves out is recorded in `relatedOverflow` and
 * reported as skipped, unless everything the caps left out is at most
 * OVERFLOW_RUN_LIMIT suites, which then all run. A client change reaching at most
 * PAGE_OWNER_CAP pages also selects those pages' own `<Page>.*test.*` suites,
 * whatever the import distance. Client real-Chromium suites are listed apart in
 * `clientBrowser`: `edited` ones run here, `related` ones (same stem, or owned by a
 * reached page) are only reported. A supplied basePlan is the caller-owned copy to augment.
 */
export async function focusedLocalPlan(plan, trackedFiles, changedFiles, readText = readRepoText, {
  basePlan, pathContractTests = {}, workingTreeFiles,
} = {}) {
  const local = basePlan ?? downgradeFullPlan(plan, trackedFiles, changedFiles);
  const tracked = new Set(trackedFiles);
  const tests = trackedFiles.filter(path => TEST_FILE.test(path));
  const contracts = Object.values(pathContractTests).flat();
  const resourceTests = new Set([...BROWSER_SUITES, ...resolveDbTestFiles(tests)]);
  const isUnitTest = path => !resourceTests.has(path) && !/(?:\.(?:db|browser|live)\.test\.|\/db\.test\.)/.test(path);
  const unitTests = new Set(tests.filter(isUnitTest));
  // Keep the Python planner's exact matches in the local run too. Resource
  // suites remain the responsibility of the stage that owns them.
  const focused = new Set(contracts.filter(isUnitTest));
  const changedSources = [];
  const changedData = [];
  for (const path of changedFiles) {
    if (unitTests.has(path)) focused.add(path);
    if (!MODULE_FILE.test(path)) {
      if (tracked.has(path) && !Object.hasOwn(pathContractTests, path)) changedData.push(path);
      continue;
    }
    if (/\.test\./.test(path)) continue;
    if (tracked.has(path)) changedSources.push(path);
    const stem = path.replace(MODULE_FILE, '');
    for (const suffix of ['.test.js', '.test.jsx', '.test.ts', '.test.tsx', '.test.mjs', '.test.cjs']) {
      const test = `${stem}${suffix}`;
      if (unitTests.has(test)) focused.add(test);
    }
  }
  const relatedOverflow = [];
  const capDropped = new Set();
  const testTexts = new Map();
  const readWithTestMemo = path => {
    // Only test files are scanned again by later passes.
    if (!unitTests.has(path)) return readText(path);
    if (!testTexts.has(path)) testTexts.set(path, readText(path));
    return testTexts.get(path);
  };
  const addCapped = (source, tests, hop, budget = RELATED_SUITE_CAP) => {
    const fresh = tests.filter(test => !focused.has(test));
    const take = fresh.slice(0, Math.min(RELATED_SUITE_CAP, budget));
    take.forEach(test => { focused.add(test); });
    fresh.slice(take.length).forEach(test => { capDropped.add(test); });
    if (fresh.length > take.length) relatedOverflow.push({ source, count: fresh.length - take.length, hop });
    return take.length;
  };
  const candidateTests = () => [...unitTests].filter(path => !focused.has(path));
  const prefilter = readText === readRepoText && workingTreeFiles
    ? (targets, files) => grepCandidates(targets, files, workingTreeFiles)
    : null;
  const textPrefilter = readText === readRepoText && workingTreeFiles
    ? (targets, files) => grepTextCandidates(targets, files, workingTreeFiles)
    : null;
  if (changedSources.length) {
    // Direct test references and intermediary modules share one read pass.
    const changed = new Set(changedSources);
    const modules = trackedFiles.filter(path => MODULE_FILE.test(path) && !/\.test\./.test(path) && !changed.has(path));
    const firstHop = await referrersOf(changedSources, [...candidateTests(), ...modules], readWithTestMemo, prefilter);
    const importerSources = new Map();
    const importKeys = new Map(await Promise.all(changedSources.map(async source => [source, await importKeysOf(source, readText)])));
    for (const [source, referrers] of firstHop) {
      const tests = [];
      for (const file of referrers) {
        if (unitTests.has(file)) tests.push(file);
        else importerSources.set(file, [...(importerSources.get(file) ?? []), source]);
      }
      addCapped(source, await rankByBreakage(source, tests, importKeys.get(source), readWithTestMemo), 1);
    }

    // Hop two: tests that reference a non-test module importing a changed source.
    const viaImporter = await referrersOf([...importerSources.keys()].sort(), candidateTests().filter(test => !HEAVY_SUITES.has(test)), readWithTestMemo, prefilter);
    // An importer's own suite (same stem) is its owner, so it outranks the rest when a cap bites.
    const secondHop = new Map(changedSources.map(source => [source, new Map()]));
    for (const [importer, tests] of viaImporter) {
      const stem = `${importer.replace(MODULE_FILE, '')}.`;
      for (const source of importerSources.get(importer)) {
        for (const test of tests) secondHop.get(source).set(test, Math.min(secondHop.get(source).get(test) ?? 1, test.startsWith(stem) ? 0 : 1));
      }
    }
    let budget = SECOND_HOP_RUN_CAP;
    for (const [source, ranked] of secondHop) {
      const byPath = [...ranked.keys()].sort();
      const ordered = await rankByBreakage(source, byPath, importKeys.get(source), readWithTestMemo, test => ranked.get(test));
      budget -= addCapped(source, ordered, 2, budget);
    }
  }
  // Text selector: tests that read a changed non-module file leave no import edge, so they are
  // found by the file's spelled path or name instead (#16866). Runs after the import hops, so a
  // suite selected for an import never counts against it. Planner fixtures
  // can name changed paths without reading them.
  if (changedData.length) {
    const candidates = candidateTests().filter(test => !HEAVY_SUITES.has(test) && !isGateToolingTest(test));
    const found = await textReaders(changedData, candidates, readWithTestMemo, textPrefilter);
    for (const [source, tests] of found) addCapped(source, tests, 'text');
  }
  const pageSources = changedSources.filter(isClientSource);
  const reachedPages = pageSources.length
    ? await pagesReaching(pageSources, trackedFiles.filter(isClientSource), readText)
    : [];
  const suiteOfAny = (pages, path) => pages.some(page => path.startsWith(`${page.replace(MODULE_FILE, '')}.`));
  // Unit suites cost a run, so the cap covers the whole change; browser suites are only listed,
  // so each component keeps its owning page even beside a widely shared one.
  const allPages = [...new Set(reachedPages.flat())];
  const runPages = allPages.length <= PAGE_OWNER_CAP ? allPages : [];
  unitTests.forEach(test => { if (suiteOfAny(runPages, test)) focused.add(test); });
  const owningPages = reachedPages.filter(pages => pages.length <= PAGE_OWNER_CAP).flat();
  const unrun = [...capDropped].filter(test => !focused.has(test));
  if (unrun.length <= OVERFLOW_RUN_LIMIT) {
    unrun.forEach(test => { focused.add(test); });
    relatedOverflow.length = 0;
  }
  const clientBrowserSuites = trackedFiles.filter(isClientBrowserSuite);
  const changed = new Set(changedFiles);
  const sameStem = path => changedSources.some(source => path.startsWith(`${source.replace(MODULE_FILE, '')}.`));
  local.clientBrowser = {
    edited: clientBrowserSuites.filter(path => changed.has(path)),
    related: clientBrowserSuites.filter(path => !changed.has(path) && (sameStem(path) || suiteOfAny(owningPages, path))),
  };
  // A structural guard check runs only inside its runner (#16996): the Vitest configs
  // exclude its directory, so a changed or source-reading check selects the runner.
  const runnable = [...focused].map(path => guardRunnerFor(path) ?? path).filter(path => tracked.has(path));
  for (const scope of ['server', 'client']) {
    const files = [...new Set([...local[scope].files, ...runnable.filter(path => scope === 'client' ? path.startsWith('client/') : !path.startsWith('client/'))])];
    local[scope] = { mode: files.length ? 'files' : 'skip', files, sources: [] };
  }
  local.relatedOverflow = relatedOverflow;
  return local;
}

async function readRepoText(path) {
  try {
    return await readFile(join(REPO_ROOT, path), 'utf8');
  } catch {
    return null;
  }
}
