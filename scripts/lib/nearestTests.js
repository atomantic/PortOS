/**
 * The tests nearest to a change: edited ones, those named after a changed file, those that state wording it removes,
 * and those within two imports of it.
 *
 * The pull request check and `npm run pregate -- --tests` run this selection; `main` runs every
 * test. Builtins only: the CI planner runs before `npm ci`.
 */

import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { EXCLUSIVE_TESTS } from '../vitestCiPool.js';
import { BROWSER_SUITES, isClientBrowserSuite } from './browserSuites.js';
import { isGateToolingTest, runnerForTest, TOOLING_OWNER_RE, TOOLING_TESTS } from './ciPlanRules.js';
import { resolveDbTestFiles } from './dbTestFiles.js';
import { moduleSpecifiers, resolveModuleCandidates } from './moduleGraph.js';
import { testsStatingRemovedWording } from './removedWording.js';
import { baseName, factoryMockKeys, specifierKey, suitesWithStaleMocks } from './staleMocks.js';
import { CLIENT_HEAVY_SHARD_OWNERS, SERVER_HEAVY_SHARD_OWNERS } from './testMemoSharding.js';
import { toRepoPath } from './workspaceTests.js';

const REPO_ROOT = join(import.meta.dirname, '../..');

/** Suites one changed source may add through a differently named import or mock, per hop. */
export const RELATED_SUITE_CAP = 25;

/** Suites the second hop may add to one run, across every changed source (#16863). */
export const SECOND_HOP_RUN_CAP = 60;

/** A source reaching more pages than this is shared, so no page's suites are its owners (#25555). */
export const PAGE_OWNER_CAP = 6;

/** When the caps would leave this many suites or fewer unrun in total, run them all (#25555). */
export const OVERFLOW_RUN_LIMIT = 30;

/** Slow suites one run may add per runner because the change is next to them, and real-browser suites because a page changed. */
export const SLOW_SUITE_CAP = 5;

// A second dot marks a test or a fixture (`Film.test.jsx`, `Film.testFixtures.jsx`).
const PAGE_MODULE = /^client\/src\/pages\/[^/.]+\.jsx$/;
const isClientSource = path => path.startsWith('client/src/') && MODULE_FILE.test(path)
  && !/\.(?:test|fixture)\./.test(path) && !path.startsWith('client/src/test/');

// Suites that take five seconds or more, so they are pinned to a shard. An edit or a change to the module they are
// named after always runs one (a page includes the modules that only it uses). Up to SLOW_SUITE_CAP also run for a
// change next to them: to a module they load, or to one that their own module loads.
const SLOW_SUITES = new Set([...Object.keys(SERVER_HEAVY_SHARD_OWNERS), ...Object.keys(CLIENT_HEAVY_SHARD_OWNERS)]);
// The suites that the Vitest pool runs one at a time (nested runners, real git), and those that prove this gate. A
// change next to one is not worth that wait, unless a gate-tooling suite imports the changed tool.
const SERIAL_SUITES = new Set([...TOOLING_TESTS, ...EXCLUSIVE_TESTS.map(path => toRepoPath('server', path))]);
const HEAVY_SUITES = new Set([...SLOW_SUITES, ...SERIAL_SUITES]);
const isSlow = path => SLOW_SUITES.has(path) && !SERIAL_SUITES.has(path);

const MODULE_FILE = /\.[cm]?[jt]sx?$/;
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;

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

/** What the suites named after a module start with: `x.test.js`, and the parts of a suite split as `x.<topic>.test.js`. */
const suiteStem = path => `${path.replace(MODULE_FILE, '')}.`;

/**
 * Order `tests` by how likely a change to `source` is to break them, keeping the incoming
 * order within a tier: suites that factory-mock a module `source` imports, then suites beside
 * it, then the rest. `ownerRank(test)` lets a hop slot its own signal between the two.
 */
async function rankByBreakage(source, tests, importKeys, suiteOf, ownerRank = () => 1) {
  const tiers = new Map();
  await Promise.all(tests.map(async test => {
    const mocks = importKeys.size ? (await suiteOf(test)).mocks : null;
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
 * Text a file must contain to name `target`: its base name, or for a directory index
 * (`dir/index.js`) the directory name or a bare `'.'`/`'..'`, because `import './dir'` never spells "index".
 */
function grepImportNeedles(target) {
  const name = baseName(target);
  if (!name || name.includes('\n')) return null;
  if (name !== 'index') return [name];
  const dir = target.split('/').slice(-2, -1)[0];
  if (dir?.includes('\n')) return null;
  return [name, ...(dir ? [dir] : []), ...BARE_INDEX_NEEDLES];
}

function grepByNeedles(needles, files, { cwd, workingTreeFiles }) {
  if (!files.length) return files;
  const unique = [...new Set(needles)];
  // Past this many names nearly every file matches one, so searching first only adds time.
  if (!unique.length || unique.length > 60 || unique.some(needle => !needle || needle.includes('\n'))) return files;
  const args = unique.flatMap(needle => ['-e', needle]);
  const testOnly = files.every(file => TEST_FILE.test(file));
  const pathspecs = [...new Set(files.map(file => `*${testOnly ? '.test' : ''}${file.slice(file.lastIndexOf('.'))}`))];
  const result = spawnSync('git', ['grep', '-F', '-l', '-z', '--no-textconv', ...args, '--', ...pathspecs], {
    cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error || result.stderr || (result.status !== 0 && result.status !== 1)) return files;
  // The index supplies Git's search inventory. Include dirty paths independently,
  // including untracked files, then retain the planner's own candidate inventory.
  const matches = new Set([...result.stdout.split('\0'), ...workingTreeFiles]);
  return files.filter(file => matches.has(file));
}

function grepCandidates(targets, files, search) {
  const needles = [];
  for (const target of targets) {
    const targetNeedles = grepImportNeedles(target);
    if (!targetNeedles) return files;
    needles.push(...targetNeedles);
  }
  return grepByNeedles(needles, files, search);
}

function grepTextCandidates(changed, files, search) {
  const needles = changed.map(path => path.slice(path.lastIndexOf('/') + 1));
  return grepByNeedles(needles, files, search);
}

// Every quoted relative path. A pattern rather than the tokenizer: the walks below read thousands of
// files, and a path in a comment only widens the result.
const RELATIVE_PATH_RE = /(['"`])(\.{1,2}(?:\/[^'"`\n]*)?)\1/g;

// Root-relative `/src/...` module specifiers inside inline Vite browser fixtures: static `import` statements
// and dynamic `import()` calls, ignoring virtual plugin stubs such as `id.endsWith('/src/...')`.
const VITE_ROOT_IMPORT_RE = /(?<!\.)\bimport(?:\s+[^;'"`()]*?\bfrom\s*|\s*\(\s*|\s*)(['"`])(\/src\/[^'"`\n]+)\1/g;

/** The members of `known` that a client browser suite mounts via Vite root-relative `/src/...` imports. */
function mountedClientTargets(text, known) {
  const matched = new Set();
  for (const { 2: spec } of text.matchAll(VITE_ROOT_IMPORT_RE)) {
    const [rawPath] = spec.split(/[?#]/);
    const normalized = rawPath.replace(/\/+$/, '');
    if (!normalized) continue;
    for (const target of resolveModuleCandidates('client/index.html', `.${normalized}`, known)) {
      if (target.startsWith('client/src/')) matched.add(target);
    }
  }
  return matched;
}

// A folder's path stands for its index module only where it is imported or mocked. `join(here, '..')` means the
// folder: counted as an import, it tied 1,400 suites to `server/index.js` and to every module that file loads.
const IMPORT_BEFORE_RE = /\b(?:from|import|(?:import|importActual|mock|doMock|require)\()\s*$/;
const isFolderOf = (path, target) => baseName(target) === 'index' && baseName(path) !== 'index';

/** The members of `known` that `text`, written in `file`, names by a relative path: an import, a mock or a file it reads. */
const namedModules = (file, text, known) => [...text.matchAll(RELATIVE_PATH_RE)].flatMap(({ index, 2: path }) => (
  resolveModuleCandidates(file, path, known).filter(target => target !== file
    && (!isFolderOf(path, target) || IMPORT_BEFORE_RE.test(text.slice(Math.max(0, index - 30), index))))));

/**
 * Which of `files` name each of `targets` by a relative path.
 *
 * @returns {Map<string, string[]>} target -> sorted, de-duplicated referrers
 */
async function referrersOf(targets, files, readText, prefilter) {
  if (!targets.length) return new Map();
  const referrers = new Map(targets.map(target => [target, new Set()]));
  const known = new Set(targets);
  await scanTexts(prefilter ? prefilter(targets, files) : files, readText, (file, text) => {
    for (const target of namedModules(file, text, known)) referrers.get(target).add(file);
  });
  return new Map([...referrers].map(([target, set]) => [target, [...set].sort()]));
}

/**
 * Which of `files` spell each changed non-module file as a quoted string literal, which is how a
 * test reads it (`readFileSync(join(ROOT, 'package.json'))`) without importing it. A test that
 * spells the full repo-relative path matches, and so does one whose relative path leads to the
 * file from the test's own folder. A bare base name matches only when it cannot be
 * confused with another file: always for a repo-root file (its base name is its path), otherwise
 * only while at most RELATED_SUITE_CAP suites spell it, so a nested `server/package.json`
 * edit is not answered by every suite that mentions `'package.json'`. Tests that spell more
 * of the changed files come first when the cap bites.
 *
 * @returns {Map<string, {byPath: string[], byName: string[]}>} changed file -> ranked, de-duplicated readers
 */
async function textReaders(changed, files, readText, prefilter) {
  const quoted = name => new RegExp(`['"\`](?:\\.{0,2}/)?${RegExp.escape(name)}['"\`]`);
  const spells = new Map();
  for (const path of changed) {
    const byPath = quoted(path);
    const byName = quoted(path.slice(path.lastIndexOf('/') + 1));
    spells.set(path, { byPath, byName, root: !path.includes('/'), full: new Set(), name: new Set() });
  }
  await scanTexts(prefilter ? prefilter(changed, files) : files, readText, (file, text) => {
    const reached = new Set([...text.matchAll(RELATIVE_PATH_RE)].map(([, , path]) => posix.join(posix.dirname(file), path)));
    for (const [path, entry] of spells) {
      if (reached.has(path) || entry.byPath.test(text)) entry.full.add(file);
      else if (entry.byName.test(text)) entry.name.add(file);
    }
  });
  const weight = new Map();
  for (const { full, name } of spells.values()) for (const file of [...full, ...name]) weight.set(file, (weight.get(file) ?? 0) + 1);
  const order = (a, b) => (weight.get(b) - weight.get(a)) || (a < b ? -1 : a > b ? 1 : 0);
  return new Map([...spells].map(([path, { root, full, name }]) => {
    const byName = root || name.size <= RELATED_SUITE_CAP ? [...name] : [];
    return [path, { byPath: [...full].sort(order), byName: byName.sort(order) }];
  }));
}

/**
 * The `suites` next to a change: those that name a changed source, or are named after a module that does. Those next to
 * most of the changed sources go first, up to SLOW_SUITE_CAP per runner.
 */
function slowSuitesNextTo(referrersBySource, suites) {
  const sources = new Map();
  for (const referrers of referrersBySource.values()) {
    // A suite starts with its own stem as well.
    const stems = referrers.map(suiteStem);
    for (const suite of suites) {
      if (stems.some(stem => suite.startsWith(stem))) sources.set(suite, (sources.get(suite) ?? 0) + 1);
    }
  }
  const ranked = [...sources.keys()].sort((a, b) => sources.get(b) - sources.get(a));
  return Object.values(Object.groupBy(ranked, runnerForTest)).flatMap(list => list.slice(0, SLOW_SUITE_CAP));
}

/** For each of `sources`, the pages that import it, directly or through other client modules. */
async function pagesReaching(sources, modules, readText) {
  const known = new Set(modules);
  const importers = new Map();
  await scanTexts(modules, readText, (file, text) => {
    for (const target of namedModules(file, text, known)) {
      if (!importers.has(target)) importers.set(target, []);
      importers.get(target).push(file);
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
 * The edited tests, same-stem siblings, and tests within two import hops of a
 * changed source (#16863), nearest first. Hop one is a test whose
 * relative import, `import()` or `vi.mock` specifier resolves to the source (a
 * route suite mocking the service it fronts); hop two is a test that references
 * a non-test module that does (a prompt-assembly suite reaching a prompt
 * section through the builder that imports it). A changed non-module file
 * (JSON, a shell or PowerShell script, a doc) has no import edge, so a third
 * selector adds suites that spell its path, or an unambiguous name, as a quoted
 * string literal (`textReaders`). `previousTexts` (changed file -> its text before the change) adds, at
 * any distance, the suites that state wording the change removes (`testsStatingRemovedWording`), and puts the
 * suites whose mock lacks a newly imported name ahead of both hops (`suitesWithStaleMocks`). Deeper
 * reach and broader integration coverage remain with `main`, which runs every test.
 *
 * Caps keep the run short: each hop adds at most RELATED_SUITE_CAP
 * suites per changed source (the text selector per changed file, removed wording per run), and the second hop at most
 * SECOND_HOP_RUN_CAP per run, nearest hop first (hop one is never displaced) and never a HEAVY_SUITES
 * member. The slow ones next to the change join between the hops (`slowSuitesNextTo`).
 * When a cap bites, suites most likely to break win (`rankByBreakage`): those that
 * factory-mock a module the changed source imports, then its directory neighbours. Whatever a cap leaves out is
 * counted in `relatedOverflow`, unless everything the caps left out is at most
 * OVERFLOW_RUN_LIMIT suites, which then all join. A client source reaching at most
 * PAGE_OWNER_CAP pages also selects those pages' own `<Page>.*test.*` suites,
 * whatever the import distance and whatever else changed beside it. One reaching a single page is part of that
 * page, so the page's HEAVY_SUITES members join too. Client real-Chromium suites are listed apart in
 * `clientBrowser`: `edited` ones, and `related` ones (same stem, owned by a reached page, or mounting a
 * reached page or page-owned client source via Vite root-relative `/src/...` imports), ranked with
 * same-stem suites first, then suites matching the most targets, then lexicographical path order.
 * `database` adds the Postgres suites. `workingTreeFiles` (dirty and untracked paths) lets `git grep`
 * narrow the files read when no `readText` is given.
 *
 * @returns {Promise<{tests: string[], relatedOverflow: object[], clientBrowser: {edited: string[], related: string[]}}>}
 */
export async function nearestTests(trackedFiles, changedFiles, readText, {
  pathContractTests = {}, previousTexts, workingTreeFiles, database = false, cwd = REPO_ROOT,
} = {}) {
  // Git searches the checkout, so only a caller that reads the checkout too can search before reading.
  const search = !readText && workingTreeFiles ? { cwd, workingTreeFiles } : null;
  readText ??= path => readFile(join(cwd, path), 'utf8').catch(() => null);
  const tracked = new Set(trackedFiles);
  const tests = trackedFiles.filter(path => TEST_FILE.test(path));
  const databaseTests = new Set(resolveDbTestFiles(tests));
  const resourceTests = new Set([...BROWSER_SUITES, ...databaseTests]);
  const unitTests = new Set(tests.filter(path => !resourceTests.has(path) && !/(?:\.(?:db|browser|live)\.test\.|\/db\.test\.)/.test(path)));
  // The Postgres suites run in a job of their own, so they get their own share of every cap.
  const pools = database ? [unitTests, databaseTests] : [unitTests];
  const pool = new Set(pools.flatMap(suites => [...suites]));
  // Suites that spell a changed file's name. A gate-tooling suite names many paths while proving
  // the planner, so it counts only for a tooling file.
  const naming = path => (pathContractTests[path] ?? [])
    .filter(test => pool.has(test) && (isGateToolingTest(test) ? TOOLING_OWNER_RE.test(path) : !HEAVY_SUITES.has(test)));
  const focused = new Set();
  const changedSources = [];
  const changedData = [];
  for (const path of changedFiles) {
    if (pool.has(path)) focused.add(path);
    if (!MODULE_FILE.test(path)) {
      // No import edge can reach it, so every suite that names it joins.
      naming(path).forEach(test => { focused.add(test); });
      if (tracked.has(path) && !Object.hasOwn(pathContractTests, path)) changedData.push(path);
      continue;
    }
    if (/\.test\./.test(path)) continue;
    // A deleted source counts too: whatever still imports it no longer loads.
    changedSources.push(path);
    pool.forEach(test => { if (test.startsWith(suiteStem(path))) focused.add(test); });
  }
  const relatedOverflow = [];
  const capDropped = new Set();
  const testTexts = new Map();
  const readWithTestMemo = path => {
    // Only test files are scanned again by later passes.
    if (!pool.has(path)) return readText(path);
    if (!testTexts.has(path)) testTexts.set(path, readText(path));
    return testTexts.get(path);
  };
  const addCapped = (source, tests, hop, budgets) => pools.forEach((suites, index) => {
    const fresh = tests.filter(test => suites.has(test) && !focused.has(test));
    const take = fresh.slice(0, Math.min(RELATED_SUITE_CAP, budgets?.[index] ?? RELATED_SUITE_CAP));
    take.forEach(test => { focused.add(test); });
    fresh.slice(take.length).forEach(test => { capDropped.add(test); });
    if (fresh.length > take.length) relatedOverflow.push({ source, count: fresh.length - take.length, hop });
    if (budgets) budgets[index] -= take.length;
  });
  const suites = new Map();
  const suiteOf = async test => {
    if (!suites.has(test)) {
      const text = (await readWithTestMemo(test)) ?? '';
      suites.set(test, { text, mocks: factoryMockKeys(text) });
    }
    return suites.get(test);
  };
  const candidateTests = () => [...pool].filter(path => !focused.has(path) && !HEAVY_SUITES.has(path));
  const prefilter = search && ((targets, files) => grepCandidates(targets, files, search));
  const textPrefilter = search && ((targets, files) => grepTextCandidates(targets, files, search));
  // Removed wording and page suites go ahead of the import hops: the importers of a wide change fill the run.
  const changes = previousTexts
    ? await Promise.all(changedSources.map(async source => ({ source, before: previousTexts.get(source), after: await readText(source) })))
    : [];
  if (changes.length) {
    addCapped('removed wording', await testsStatingRemovedWording(changes, visit => scanTexts(candidateTests(), readWithTestMemo, visit)), 'text');
  }
  // Text selector: tests that read a changed non-module file leave no import edge, so they are found by the file's
  // spelled path or name instead (#16866). A path means this file, so those tests go ahead of the import hops (#28680);
  // a bare name is only a hint and goes after them. Planner fixtures can name changed paths without reading them.
  const dataReaders = changedData.length
    ? await textReaders(changedData, candidateTests().filter(test => !isGateToolingTest(test)), readWithTestMemo, textPrefilter)
    : new Map();
  for (const [source, { byPath }] of dataReaders) addCapped(source, byPath, 'text');
  const pageSources = changedSources.filter(isClientSource);
  const reachedPages = pageSources.length
    ? await pagesReaching(pageSources, trackedFiles.filter(isClientSource), readText)
    : [];
  const suiteOfAny = (modules, path) => modules.some(module => path.startsWith(suiteStem(module)));
  const owningPages = reachedPages.filter(pages => pages.length <= PAGE_OWNER_CAP).flat();
  const onlyPages = reachedPages.filter(pages => pages.length === 1).flat();
  pool.forEach(test => { if (suiteOfAny(HEAVY_SUITES.has(test) ? onlyPages : owningPages, test)) focused.add(test); });
  if (changedSources.length) {
    // Direct test references and intermediary modules share one read pass.
    const changed = new Set(changedSources);
    const modules = trackedFiles.filter(path => MODULE_FILE.test(path) && !/\.test\./.test(path) && !changed.has(path));
    const tooling = [...pool].filter(path => isGateToolingTest(path) && !focused.has(path));
    const slow = [...pool].filter(path => isSlow(path) && !focused.has(path));
    const firstHop = await referrersOf(changedSources, [...new Set([...candidateTests(), ...tooling, ...slow, ...modules])], readWithTestMemo, prefilter);
    const directTests = new Map();
    const importerSources = new Map();
    for (const [source, referrers] of firstHop) {
      directTests.set(source, referrers.filter(file => pool.has(file) && !isSlow(file)));
      for (const file of referrers) if (!pool.has(file)) importerSources.set(file, [...(importerSources.get(file) ?? []), source]);
    }

    // Hop two: tests that reference a non-test module importing a changed source.
    const viaImporter = await referrersOf([...importerSources.keys()].sort(), candidateTests(), readWithTestMemo, prefilter);
    // An importer's own suite (same stem) is its owner, so it outranks the rest when a cap bites.
    const secondHop = new Map(changedSources.map(source => [source, new Map()]));
    for (const [importer, tests] of viaImporter) {
      const stem = `${importer.replace(MODULE_FILE, '')}.`;
      for (const source of importerSources.get(importer)) {
        for (const test of tests) secondHop.get(source).set(test, Math.min(secondHop.get(source).get(test) ?? 1, test.startsWith(stem) ? 0 : 1));
      }
    }

    // The likeliest breaks of either hop go first. Past the cap they keep their place in the hops below.
    const reaching = source => [...directTests.get(source), ...secondHop.get(source).keys()];
    const stale = await suitesWithStaleMocks(changes.map(change => ({ ...change, suites: reaching(change.source) })), suiteOf);
    pools.forEach(suites => { stale.filter(test => suites.has(test)).slice(0, RELATED_SUITE_CAP).forEach(test => { focused.add(test); }); });

    const importKeys = new Map(await Promise.all(changedSources.map(async source => [source, await importKeysOf(source, readText)])));
    for (const [source, tests] of directTests) {
      addCapped(source, naming(source).filter(test => !tests.includes(test)), 'name');
      addCapped(source, await rankByBreakage(source, tests, importKeys.get(source), suiteOf), 1);
    }
    slowSuitesNextTo(firstHop, slow).forEach(test => { focused.add(test); });
    const budgets = pools.map(() => SECOND_HOP_RUN_CAP);
    for (const [source, ranked] of secondHop) {
      const byPath = [...ranked.keys()].sort();
      addCapped(source, await rankByBreakage(source, byPath, importKeys.get(source), suiteOf, test => ranked.get(test)), 2, budgets);
    }
  }
  for (const [source, { byName }] of dataReaders) addCapped(source, byName, 'text');
  const unrun = [...capDropped].filter(test => !focused.has(test));
  if (unrun.length <= OVERFLOW_RUN_LIMIT) {
    unrun.forEach(test => { focused.add(test); });
    relatedOverflow.length = 0;
  }
  const clientBrowserSuites = trackedFiles.filter(isClientBrowserSuite);
  const changed = new Set(changedFiles);
  const sameStem = path => changedSources.some(source => path.startsWith(`${source.replace(MODULE_FILE, '')}.`));
  const browserMountTargets = [...new Set(pageSources.flatMap((source, index) => (
    reachedPages[index].length <= PAGE_OWNER_CAP ? [source, ...reachedPages[index]] : []
  )))];
  const candidateBrowserSuites = clientBrowserSuites.filter(path => !changed.has(path));
  const browserMountedMatches = new Map();
  if (browserMountTargets.length && candidateBrowserSuites.length) {
    const targetSet = new Set(browserMountTargets);
    const toScan = prefilter ? prefilter(browserMountTargets, candidateBrowserSuites) : candidateBrowserSuites;
    await scanTexts(toScan, readText, (file, text) => {
      const matched = mountedClientTargets(text, targetSet);
      if (matched.size) browserMountedMatches.set(file, matched);
    });
  }
  const browserRelated = candidateBrowserSuites
    .map(path => {
      const stem = sameStem(path);
      const targets = new Set(browserMountedMatches.get(path));
      for (const page of owningPages) if (path.startsWith(suiteStem(page))) targets.add(page);
      return { path, stem, count: targets.size };
    })
    .filter(({ stem, count }) => stem || count > 0)
    .sort((a, b) => (Number(b.stem) - Number(a.stem)) || (b.count - a.count) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map(({ path }) => path);
  return {
    tests: [...focused],
    relatedOverflow,
    clientBrowser: {
      edited: clientBrowserSuites.filter(path => changed.has(path)),
      related: browserRelated,
    },
  };
}
