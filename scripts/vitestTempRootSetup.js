/**
 * Run-wide teardown shared by both workspace configs.
 *
 * Config-load bootstrap
 * redirects temp APIs before Vitest creates its module-transform cache.
 * The server's exclusive capture projects share this single global owner.
 */
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isWorktreeRoot } from '../server/lib/dataRoot.js';
import { treeEntryPath, walkTreeSync } from '../server/lib/walkTree.js';
import { HELD_ENV, acquireLocalTestSlot } from './lib/localTestAdmission.js';
import { OWNER_FILE, isOwnedByAnotherRun, killTestProcessesUnder, waitForVitestWatchdog } from './lib/vitestStaleRunRoots.js';

const CODE_ROOT = fileURLToPath(new URL('../', import.meta.url));

/** Fail the run for something no test reports; `vitestRunDiagnostics.js` records it, so the memo stores nothing. */
function failOutsideTests() {
  process.portosOutsideTestFailure = true;
  process.exitCode = 1;
}

/**
 * Whether a run is narrowed to part of the suite and so skips the admission queue. Focused: explicit file filters, `related`,
 * `--changed`, a test-name pattern, a project selection, an explicitly scoped runner selection, or an unreadable config.
 */
export function isFocusedRun(config, env = process.env) {
  if (env.PORTOS_CI_TEST_SELECTION && env.PORTOS_CI_TEST_FOCUSED === '1') return true;
  if (!config || !Array.isArray(config._cliFilters)) return true;
  const nonEmpty = (value) => (Array.isArray(value) ? value.length > 0 : Boolean(value));
  return config._cliFilters.length > 0 || nonEmpty(config.related) || nonEmpty(config.changed)
    || nonEmpty(config.testNamePattern) || nonEmpty(config.project);
}

const listDataFiles = (dataDir) => (existsSync(dataDir)
  ? walkTreeSync(dataDir).filter(entry => !entry.isDirectory()).map(treeEntryPath) : []);

/**
 * Snapshot the checkout's `data/` and return the check that fails the run for files added since (#25683).
 * server/lib/testDataIsolation.js refuses writes made through the shared primitives; a raw `fs` write only shows up here.
 * Runs only where nothing but the tests writes that tree: a primary checkout's live server changes it while tests run.
 */
function watchDataFiles(codeRoot, env) {
  if (env.GITHUB_ACTIONS !== 'true' && !isWorktreeRoot(codeRoot)) return null;
  const dataDir = join(codeRoot, 'data');
  const before = new Set(listDataFiles(dataDir));
  return () => {
    let added;
    try {
      added = listDataFiles(dataDir).filter(path => !before.has(path)).map(path => relative(codeRoot, path));
    } catch (error) {
      // Vitest only logs a rejected close hook, so an unverified tree must fail the run here.
      console.error(`❌ test data leak guard: failing the run with exit code 1 because data/ could not be listed: ${error.message}`);
      failOutsideTests();
      return;
    }
    if (!added.length) return;
    console.error(`❌ test data leak guard: failing the run with exit code 1 for ${added.length} new ${added.length === 1 ? 'file' : 'files'} in this checkout's data/: ${added.join(', ')}. Give the suite a temp data root (server/lib/mockPathsDataRoot.js), then delete what it left: the next run ignores files that already exist.`);
    failOutsideTests();
  };
}

export async function setup({ vitest }, { codeRoot = CODE_ROOT, env = process.env } = {}) {
  // A nested fixture run shares `data/` with its enclosing run's other suites; only the outermost run can judge it.
  const nested = Boolean(env[HELD_ENV]);
  // Queue behind other worktrees' full runs before any worker starts; focused runs stay immediate.
  const admission = await acquireLocalTestSlot({
    name: `${basename(vitest.config?.root ?? process.cwd())} tests`,
    filtered: isFocusedRun(vitest.config),
    watch: Boolean(vitest.config?.watch),
  });
  // Every local run marks its descendants nested, slot or not: a nested fixture Vitest must never queue behind other worktrees
  // (it has a short spawn deadline) when its focused or timed-out parent took no slot.
  process.env[HELD_ENV] = '1';
  const failOnNewDataFiles = nested ? null : watchDataFiles(codeRoot, env);
  const root = process.env.PORTOS_TEST_TEMP_ROOT;
  // Vitest runs global teardown before closing its worker pool. Its close hook
  // runs after pool.close(), so live runner workers are not mistaken for leaks.
  vitest.onClose(async () => {
    const records = root && process.platform !== 'win32' ? await waitForVitestWatchdog(root) : undefined;
    try {
      cleanupRunTempRoot(root, { reportPath: process.env.PORTOS_TEST_PROCESS_DIAGNOSTICS_PATH, records });
    } finally {
      failOnNewDataFiles?.();
      admission?.release();
    }
  });
}

// Vitest's nanoid transform scratch still exists when global teardown runs.
// Exclude it only inside our owned root; never sweep arbitrary host directories.
const VITEST_INTERNAL_SCRATCH_DIR = /^[A-Za-z0-9_-]{21}$/;

// macOS `xcrun` (spawned by any descendant resolving an Apple toolchain) writes
// its lookup cache to $TMPDIR, which is our owned root. It is toolchain-owned
// output, not fixture data: match the exact cache name only, so a real leaked
// fixture is still reported.
const TOOLCHAIN_CACHE_PREFIXES = new Set([
  'xcrun_db',
  // Linux Chrome/Chromium create `[.]com.google.Chrome.<random>` (or
  // `org.chromium.Chromium.`) scratch directories in $TMPDIR and remove them only
  // on a clean exit; the owned test browsers are terminated, so they linger. They
  // are browser-owned, not fixture data, and surface once a real-Chrome suite runs
  // under this guard on Linux (#10312). Exact browser prefixes only.
  'com.google.Chrome.',
  // Chrome for Testing has its own bundle ID, so its scratch prefix differs.
  'com.google.chrome.for.testing.',
  // Chrome Canary uses a distinct macOS bundle ID from Stable Chrome.
  'com.google.Chrome.canary.',
  // Chrome's component updater stages unpacked downloads in this exact prefix.
  'com.google.Chrome.chrome_chrome_Unpacker_BeginUnzipping.',
  // Component download scratch uses this exact prefix (the underscore precedes
  // the random-name separator; keep it when comparing grouped leak prefixes).
  'com.google.Chrome.chrome_chrome_url_fetcher_.',
  '.com.google.Chrome.',
  'org.chromium.Chromium.',
  '.org.chromium.Chromium.',
]);

// Written by server/lib/mockPathsDataRoot.js: one `<dir>\t<test file>` line per
// root it minted. Read bounded so a runaway file cannot stall teardown.
const OWNERS_FILE = '.leak-owners';
const OWNERS_READ_LIMIT = 256 * 1024;

function readTempRootOwners(root) {
  const owners = new Map();
  let fd;
  try {
    fd = openSync(join(root, OWNERS_FILE), 'r');
    const buffer = Buffer.alloc(OWNERS_READ_LIMIT);
    const text = buffer.toString('utf8', 0, readSync(fd, buffer, 0, OWNERS_READ_LIMIT, 0));
    for (const line of text.split('\n')) {
      const [dir, owner] = line.split('\t');
      if (dir && owner) owners.set(dir, owner);
    }
  } catch { /* diagnostics only; a missing or unreadable sidecar just drops attribution */ }
  if (fd !== undefined) closeSync(fd);
  return owners;
}
const DOTNET_REGISTRATION_CACHE = 'system-commandline-sentinel-files';

function isDotnetRegistrationCache(root, name) {
  // System.CommandLine (also used by Git Credential Manager) writes these
  // registration receipts under TEMP, not under a fixture's own directory:
  // https://github.com/git-ecosystem/git-credential-manager/issues/505
  if (name !== DOTNET_REGISTRATION_CACHE) return false;
  const path = join(root, name);
  try {
    if (!lstatSync(path).isDirectory()) return false;
    const entries = readdirSync(path);
    return entries.every(entry =>
      entry.startsWith('dotnet-suggest-registration-')
      && entry.length > 'dotnet-suggest-registration-'.length
      && lstatSync(join(path, entry)).isFile());
  } catch {
    return false;
  }
}

export function groupLeakPrefix(name) {
  return name.replace(/[0-9a-zA-Z]{6,}$/, '') || name;
}

/** Empty shared containers/zero-byte logs contain no leaked fixture data. */
export function isEffectivelyEmpty(path) {
  let stat;
  try {
    // A leftover fixture can link outside the run root or back into itself.
    // Inspect the link, never its target: following branching cycles can keep
    // this synchronous scan busy indefinitely before cleanup gets a chance.
    stat = lstatSync(path);
  } catch {
    return true;
  }
  if (stat.isFile()) return stat.size === 0;
  if (!stat.isDirectory()) return false;
  let children;
  try {
    children = readdirSync(path);
  } catch {
    return true;
  }
  return children.every((child) => isEffectivelyEmpty(join(path, child)));
}

/** Persist the diagnostics report for an explicit CI path; returns whether it was retained. */
function persistProcessReport(reportPath, report) {
  if (!reportPath) return { retained: false, failed: false };
  try {
    mkdirSync(dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, JSON.stringify(report));
    return { retained: true, failed: false };
  } catch {
    console.error('❌ owned test process evidence could not be persisted');
    return { retained: false, failed: true };
  }
}

const INSPECTION_FAILURE_REASONS = new Set(['timeout', 'unavailable', 'invalid-ancestry']);

/** Terminate leaked test processes and report them; returns settlement status. */
function containRunProcesses(root, { contain, reportPath, records, platform }) {
  // A process a suite failed to tear down would outlive the run (#10840).
  const outcomes = [];
  let total = 0;
  let unsettled = 0;
  let inspected = true;
  let inspectionFailure = null;
  const processes = platform === 'win32' ? 0 : contain(root, {
    records,
    onInspection: (value, failure) => {
      inspected = value;
      if (!value) {
        inspectionFailure = INSPECTION_FAILURE_REASONS.has(failure) ? failure : 'unavailable';
        unsettled++;
      }
    },
    onOutcome: outcome => {
      total++;
      if (outcome.settlement !== 'terminated') unsettled++;
      if (outcomes.length < 64) outcomes.push(outcome);
    },
  });
  if (!total && inspected) return { unsettled, inspected, inspectionFailure };
  const report = {
    version: 1,
    inspected,
    ...(inspectionFailure ? { inspectionFailure } : {}),
    boundary: 'pool-closed',
    total,
    terminated: processes,
    unsettled,
    capped: total > outcomes.length,
    processes: outcomes,
  };
  // Diagnostics are written only for an explicit CI path; local runs rely on stderr.
  const { retained, failed } = persistProcessReport(reportPath, report);
  if (failed) unsettled++;
  const evidence = retained ? 'retained' : 'stderr-only';
  if (!inspected) {
    console.warn(`⚠️ test process inventory failure (${inspectionFailure}): no leaked process confirmed; signal/settlement evidence=${evidence} inspected=false; found=${total} terminated=${processes} unsettled=${unsettled}`);
  } else {
    console.warn(`⚠️ test process leak: signal/settlement evidence=${evidence} inspected=true; found=${total} terminated=${processes} unsettled=${unsettled}`);
  }
  for (const outcome of outcomes) console.warn(`⚠️ owned test process: ${Object.entries(outcome).map(([key, value]) => `${key}=${value}`).join(' ')}`);
  return { unsettled, inspected, inspectionFailure };
}

// Ordered cheapest-first; each decides whether a root entry is not leaked fixture data.
const IGNORED_TEMP_ENTRY_RULES = [
  (_root, name) => name === OWNER_FILE || name === OWNERS_FILE,
  (_root, name) => VITEST_INTERNAL_SCRATCH_DIR.test(name),
  (_root, name) => TOOLCHAIN_CACHE_PREFIXES.has(groupLeakPrefix(name)),
  isDotnetRegistrationCache,
  // A rejected registration cache stays a leak even if the generic empty
  // scan cannot read it; unknown cache contents must fail closed.
  (root, name) => name !== DOTNET_REGISTRATION_CACHE && isEffectivelyEmpty(join(root, name)),
];

function isIgnoredTempEntry(root, name) {
  return IGNORED_TEMP_ENTRY_RULES.some(rule => rule(root, name));
}

/** Warn per leaked-entry group and fail the run when anything leaked. */
function reportLeakedEntries(root, entries) {
  const owners = readTempRootOwners(root);
  const byPrefix = new Map();
  for (const name of entries) {
    const prefix = groupLeakPrefix(name);
    const group = byPrefix.get(prefix) || { count: 0, files: new Set() };
    group.count++;
    if (owners.has(name)) group.files.add(owners.get(name));
    byPrefix.set(prefix, group);
  }
  for (const [prefix, { count, files }] of byPrefix) {
    const by = files.size ? ` (created by ${[...files].join(', ')})` : '';
    console.warn(`⚠️ test temp leak: ${prefix} ×${count}${by}`);
  }
  if (!entries.length) return;
  // On ordinary pull_request runs in ephemeral GitHub runners, warn instead of
  // failing an otherwise-green PR; schedule, push, release and local runs stay
  // fail-closed (docs/TESTING_STRATEGY.md). Both workspace Vitest configs clear
  // this variable in `test.env` so worker unit tests and nested fixtures never inherit it.
  if (process.env.PORTOS_TEMP_LEAK_WARN_ONLY === '1') {
    console.warn(`⚠️ test temp leak guard: ${entries.length} leaked ${entries.length === 1 ? 'entry' : 'entries'} under the run temp root (warn-only on pull_request)`);
    return;
  }
  // This runs in vitest.onClose, after the reporter's exit-code snapshot, and
  // is the only place a run whose every assertion passed is made to fail.
  // Name it so the nonzero exit never reads as unexplained (#12536).
  console.error(`❌ test temp leak guard: failing the run with exit code 1 for ${entries.length} leaked ${entries.length === 1 ? 'entry' : 'entries'} under the run temp root`);
  failOutsideTests();
}

export function cleanupRunTempRoot(root = process.env.PORTOS_TEST_TEMP_ROOT, options = {}) {
  // Only the owner stops processes under a root and removes it.
  if (!root || isOwnedByAnotherRun(root)) return;
  const { contain = killTestProcessesUnder, reportPath, records, platform = process.platform } = options;
  const settlement = containRunProcesses(root, { contain, reportPath, records, platform });
  if (settlement.unsettled) {
    failOutsideTests();
    const detail = settlement.inspected ? '' : ` (process inventory ${settlement.inspectionFailure})`;
    console.error(`❌ owned test process settlement unverified${detail}; retaining run temp root`);
    return;
  }
  let names;
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  reportLeakedEntries(root, names.filter(name => !isIgnoredTempEntry(root, name)));
  try {
    rmSync(root, { recursive: true, force: true });
  } catch (err) {
    // A Windows worker may still hold an open handle. Leave ownership stamped
    // so the next runner can reclaim it once the owner is gone.
    console.warn(`⚠️ could not remove run temp root ${root}: ${err.message}`);
  }
}
