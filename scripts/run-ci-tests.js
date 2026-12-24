#!/usr/bin/env node
// Run the CI test plan for a workspace, with test memo, sharding and guard budgets.

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { formatErrorAnnotation, writeStepOutput } from './lib/githubOutput.js';
import { browserShardSlice } from './lib/browserSuites.js';
import { EXPECT_FFMPEG_ENV, isFfmpegSuite } from './lib/ffmpegSuites.js';
import { browserProfileAcceptedVerdicts, browserTestProfileFiles, BROWSER_FIDELITY_ONLY_FILES } from './lib/browserTestProfiles.js';
import {
  clearVitestDependencies, createToolVersionResolver, currentCommit, findVitestDependenciesFile,
  memoSummaryLine, memoUnrecordedLines, passedTestFiles, planTestMemo, prepareMemoRun, pruneTestMemo, readVitestDependencies, recordTestMemo, seedVitestDependencies, sliceTestCandidates, writeSelectionFile,
} from './lib/testMemoRunner.js';
import { readMemoReads } from './lib/testMemo/readCoverage.js';
import { loadFactsCache, saveFactsCache } from './lib/testMemo/factsCache.js';
import { hasMemoEntries, memoDirs, resolveMemoDir } from './lib/testMemoStore.js';
import { SERVED_FILES_ENV, readServedFiles } from './lib/browserServedFiles.js';
import { clientTestSelectors, listWorkspaceTests, serverTestSelectors, TEST_SCOPES, toRepoPath, workspaceOf } from './lib/workspaceTests.js';
import { CI_GUARD_BUDGET_MS, describeGuardDurations, guardDurations, overBudgetGuards, readGuardLoads } from './lib/guardBudget.js';
import { getAlwaysRunTests, PROMPT_STAGE_GUARD } from './lib/ciPlanRules.js';
import { isClientBrowserSuite } from './lib/importReach.js';
import { statusOfOwnFailures } from './lib/ownFailures.js';
import { browserProfileArgs, spawnNpm, toRunnerPath } from './lib/ciNpmRunner.js';

export { runNpm, toRunnerPath } from './lib/ciNpmRunner.js';

const repoRoot = join(import.meta.dirname, '..');

export function requiresSourceFiles(mode, repoSources) {
  return mode === 'related' && repoSources.length === 0;
}

/**
 * This runner's slice of the job matrix. `CI_SHARD` is `<index>/<count>`
 * (ci.yml); a single shard is no shard, so the one-runner invocation stays
 * identical to a local `npm run test:ci`. The slice is taken by the runner
 * itself (scripts/lib/testMemoSharding.js serverShardSlice), never by Vitest:
 * each shard subtracts a different memo state, and a `--shard` applied after
 * that subtraction could leave a file to no shard at all.
 */
export function parseShard(shard) {
  if (!shard) return null;
  const match = /^(\d+)\/(\d+)$/.exec(shard);
  if (!match) throw new Error(`CI_SHARD must look like <index>/<count>, got "${shard}"`);
  return match[2] === '1' ? null : { index: Number(match[1]), count: Number(match[2]) };
}

let deadlineExpired = false;
// Suites that need the CI numpy venv (ci.yml `tool-selection` step) and fail rather than skip without it.
const NUMPY_PYTHON_SUITES = ['scripts/ml/align_lyrics_ctc.test.js', 'scripts/ml/avatarforcing/avatarforcing.test.js'];
// Cheaper cases that get the venv on full runs only, so no scoped PR builds it for them (#24007, #25652).
const FULL_RUN_NUMPY_SUITES = ['scripts/ml/_minimax_h3_mlx_history.test.js', 'scripts/ml/generate_wan22_cuda.test.js'];

/** The suites whose presence in a run of `mode` asks CI for the numpy venv. */
export const numpyVenvSuites = (mode) => mode === 'full' ? [...NUMPY_PYTHON_SUITES, ...FULL_RUN_NUMPY_SUITES] : NUMPY_PYTHON_SUITES;

/** Every server test file that probes for ffmpeg. */
function ffmpegSuiteInventory() {
  return listWorkspaceTests('server', { repoRoot }).map(file => toRepoPath('server', file))
    .filter(file => isFfmpegSuite(file, repoRoot));
}

const DEADLINE_ENV = 'PORTOS_CI_TEST_DEADLINE_MINUTES';

/**
 * One wall-clock deadline for the whole launcher invocation, read from the
 * environment (#18636). The step timeout alone did not end a hung Windows run
 * and the log was lost; the process that owns the child's pipes can still
 * print the evidence. Returns null when unset or not a positive number.
 *
 * @returns {{ signal: AbortSignal, minutes: number } | null}
 */
export function launcherDeadline(env = process.env) {
  const minutes = Number(env[DEADLINE_ENV]);
  if (!(minutes > 0) || !Number.isFinite(minutes)) return null;
  return { signal: AbortSignal.timeout(Math.round(minutes * 60_000)), minutes };
}

/**
 * Reports the guards in `files` that ran over CI_GUARD_BUDGET_MS: each
 * structural guard runner's checks, and every other guard file whole.
 * A guard with no reading (it crashed, or ran nothing) is left to the test
 * status, which already fails that run.
 */
function guardBudgetStatus(files, results, loads) {
  const watched = new Set(files);
  const timed = guardDurations(results.filter(({ file }) => watched.has(file)), loads);
  for (const [name, ms] of Object.entries(timed)) {
    console.log(`⏱️ Guard timing ${name.replace(/[\r\n]/g, ' ')} ${ms.toFixed(1)}ms`);
  }
  const slowest = Object.entries(timed).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([file, durationMs]) => ({ file, durationMs }));
  if (slowest.length > 0) console.log(`⏱️ Guards, slowest of ${Object.keys(timed).length}: ${describeGuardDurations(slowest)} (budget ${(CI_GUARD_BUDGET_MS / 1000).toFixed(1)}s).`);
  const over = overBudgetGuards(timed);
  if (over.length === 0) return 0;
  const title = 'Guard over its time budget';
  const detail = `${describeGuardDurations(over)} over the ${(CI_GUARD_BUDGET_MS / 1000).toFixed(1)}s per-guard budget. Speed the check up (read the tree through scripts/lib/guardCorpus.js, which lists and reads it once per runner) rather than raising the budget.`;
  console.error(`❌ run-ci-tests: ${title}: ${detail}`);
  console.error(formatErrorAnnotation(title, detail));
  return 1;
}

/**
 * Whether this run will launch the real browser, so CI warms Chrome's install
 * into the page cache only then (#17750). The client shards used to read ~450 MiB
 * on every push, including memo hits and happy-dom-only runs. The cross-workspace
 * browser job (`PORTOS_CI_BROWSER_OWNER=browser`) launches it for any suite it runs.
 */
export function shouldWarmTestChrome({ scope, run, env = process.env }) {
  if (!env.CI || run.length === 0) return false;
  return env.PORTOS_CI_BROWSER_OWNER === 'browser' || (scope === 'client' && run.some(isClientBrowserSuite));
}

// The script is best-effort by contract (never fails the job); a spawn error is ignored the same way.
function warmTestChrome() {
  spawnSync('bash', [join(repoRoot, 'scripts', 'ci-warm-test-chrome.sh')], { stdio: 'inherit' });
}

function parseLauncherInput(cliArgs, env) {
  const preplannedPath = env.PORTOS_CI_PREPLANNED_RUN;
  delete env.PORTOS_CI_PREPLANNED_RUN;
  const checkRemaining = cliArgs.includes('--check-remaining');
  const checkTools = cliArgs.includes('--check-tools');
  const positionalArgs = cliArgs.filter(arg => arg !== '--check-remaining' && arg !== '--check-tools');
  const scope = positionalArgs[0];
  if (positionalArgs.length !== 1 || !Object.hasOwn(TEST_SCOPES, scope) || (checkTools && (scope !== 'server' || checkRemaining))) {
    console.error('Usage: node scripts/run-ci-tests.js <server|client|db> [--check-remaining] or server --check-tools');
    process.exit(2);
  }
  const workspace = workspaceOf(scope);
  const { script } = TEST_SCOPES[scope];

  // Set by ci.yml's Linux server job only; a nested runner a test spawns must not inherit it.
  const enforceGuardBudget = env.CI_GUARD_BUDGET === 'enforce';
  delete env.CI_GUARD_BUDGET;
  const timingsFile = env.PORTOS_CI_TIMINGS_FILE || null;
  delete env.PORTOS_CI_TIMINGS_FILE;
  const expectFfmpeg = env[EXPECT_FFMPEG_ENV] === 'true';
  delete env[EXPECT_FFMPEG_ENV];
  // Only a budgeted pass supplies a load log, even in a nested launcher.
  delete env.PORTOS_GUARD_LOAD_LOG;
  // Same inheritance rule: a nested launcher a test spawns must not arm its own copy. The signal is created
  // once here so every pass and the crash retry spend the same budget.
  const deadline = launcherDeadline(env);
  delete env[DEADLINE_ENV];
  if (deadline) {
    deadline.signal.addEventListener('abort', () => {
      deadlineExpired = true;
      console.error(`⏱️ Test launcher deadline of ${deadline.minutes} minute(s) (${DEADLINE_ENV}) expired; ending the test process tree.`);
    }, { once: true });
  }
  const mode = env.CI_TEST_MODE || 'full';
  const inputFiles = JSON.parse(env.CI_TEST_FILES || '[]');
  // Explicit planner selectors must respect the same browser and DB ownership as
  // workspace discovery and Vitest.
  const profile = env.PORTOS_BROWSER_TEST_PROFILE;
  const profileFiles = profile !== undefined ? browserTestProfileFiles(profile, inputFiles) : inputFiles;
  const repoFiles = scope === 'server' ? serverTestSelectors(profileFiles, env)
    : scope === 'client' ? clientTestSelectors(profileFiles, env)
      : profileFiles;
  const repoSources = JSON.parse(env.CI_TEST_SOURCES || '[]');
  const selectedFiles = repoFiles.map((path) => toRunnerPath(workspace, path));

  if (!['full', 'files', 'related'].includes(mode)) {
    console.error(`Unsupported CI test mode: ${mode}`);
    process.exit(2);
  }

  if (requiresSourceFiles(mode, repoSources)) {
    console.error('CI_TEST_SOURCES must name at least one changed source file in related-test mode.');
    process.exit(2);
  }

  const browserJob = env.PORTOS_CI_BROWSER_OWNER === 'browser';
  const beforeAudioSetup = browserJob && checkRemaining && env.PORTOS_CI_BEFORE_AUDIO_SETUP === '1';
  const supportsPreplannedRun = scope === 'db' && mode !== 'related'
    || browserJob && scope === 'server' && mode === 'files';
  if (preplannedPath && (!supportsPreplannedRun || checkTools)) {
    throw new Error('Preplanned runs require the DB job or the browser files job.');
  }

  let emptySelectionMessage = null;
  if (mode === 'files' && selectedFiles.length === 0) {
    const deferredOnly = profile === 'smoke' && inputFiles.length > 0
      && inputFiles.every(file => BROWSER_FIDELITY_ONLY_FILES.includes(file));
    if (profile !== undefined && !deferredOnly) throw Error('Browser profile selected no executable cases.');
    emptySelectionMessage = `No ${scope} tests selected.${deferredOnly ? ' Fidelity-only inputs require separate evidence.' : ''}`;
  }

  const shardName = env.CI_SHARD;
  const shard = emptySelectionMessage === null ? parseShard(shardName) : null;
  const label = mode === 'full' ? (shard ? `full suite shard ${shardName}` : 'full suite')
    : mode === 'files' ? 'selected tests' : 'related and contract tests';
  return { scope, workspace, script, mode, repoFiles, repoSources, checkTools, checkRemaining, browserJob,
    beforeAudioSetup, preplannedPath, profile, shard, shardName, label, deadline,
    enforceGuardBudget, timingsFile, expectFfmpeg, emptySelectionMessage };
}

function readPreplannedRun(path, selection, toolVersion) {
  const { run, ffmpeg } = JSON.parse(readFileSync(path, 'utf8')) ?? {};
  const { owned } = sliceTestCandidates(selection);
  const allowed = new Set(owned);
  if (!Array.isArray(run) || new Set(run).size !== run.length || run.some(test => !allowed.has(test))
    || (ffmpeg !== undefined && ffmpeg !== null && typeof ffmpeg !== 'string')) {
    throw new Error(`Invalid preplanned ${selection.scope === 'db' ? 'DB' : 'browser'} test selection for this shard.`);
  }
  // Setup can replace ffmpeg. A previous hit can turn into a miss as well as
  // a miss becoming a hit, so replan with the installed version in either case.
  return ffmpeg === undefined || ffmpeg === toolVersion('ffmpeg') ? run : null;
}

function planLauncherMemo({
  scope, mode, repoFiles, repoSources, shard, profile, browserJob, preplannedPath, checkRemaining, beforeAudioSetup,
}, { memoDir, readOnlyMemo, inspectOnly = null }) {
  // PRs may reuse parsed facts within a job. Only trusted runs may update
  // the memo directory that Actions restores and publishes across jobs.
  const scratchFacts = readOnlyMemo && preplannedPath && process.env.RUNNER_TEMP
    ? join(process.env.RUNNER_TEMP, 'portos-facts-cache') : null;
  const factsDir = [scratchFacts, ...memoDirs(memoDir)].filter(Boolean);
  const caseFilter = browserProfileArgs();
  const acceptVerdictsFrom = profile !== undefined ? browserProfileAcceptedVerdicts(profile) : [];
  const toolVersion = createToolVersionResolver({ verifyAudioPair: browserJob });
  const analysisOptions = { scope, repoRoot, memoDir, caseFilter, toolVersion,
    ...(browserJob ? { requireToolVersions: true, freshToolVersion: createToolVersionResolver({ verifyAudioPair: true }) } : {}) };
  const selection = { scope, mode, repoFiles, repoRoot, shard,
    ...(browserJob ? { shardSlice: (files, shard) => browserShardSlice(files, shard, profile) } : {}) };
  let plan;
  const recheck = browserJob && checkRemaining && !beforeAudioSetup;
  if (preplannedPath && (!checkRemaining || recheck)) {
    const run = readPreplannedRun(preplannedPath, selection, toolVersion);
    if (run !== null) {
      console.log(`Using the preplanned selection of ${run.length} ${browserJob ? 'browser' : 'DB'} test files.`);
      plan = checkRemaining ? { run } : prepareMemoRun(run, { ...analysisOptions, memoDir: readOnlyMemo ? null : memoDir });
    }
  }
  let ffmpeg;
  if (!plan) {
    const beforeToolSetup = beforeAudioSetup || scope === 'db' && checkRemaining;
    const provisionableTool = beforeToolSetup && hasMemoEntries(memoDir) ? 'ffmpeg' : undefined;
    plan = planTestMemo({ ...analysisOptions, ...selection, repoSources, acceptVerdictsFrom,
      planBeforeClientSetup: browserJob && checkRemaining,
      provisionableTool, factsCache: memoDir ? loadFactsCache(factsDir, scope) : null,
      inspectOnly });
    if (memoDir) {
      console.log(memoSummaryLine(plan));
      if (process.env.PORTOS_TEST_MEMO_VERBOSE === '1') {
        for (const { test, via, from } of plan.skipped) console.log(`🧠   skipped ${test} (${via} key${from ? `, ${from} verdict` : ''})`);
      }
    }
    if (preplannedPath && beforeToolSetup && (plan.unsettled > 0
      || plan.skipped.some(({ test, via }) => plan.verdicts.get(test)[via].tools?.has('ffmpeg')))) {
      ffmpeg = toolVersion('ffmpeg');
    }
  }
  if (plan.factsCache && (!readOnlyMemo || scratchFacts)) saveFactsCache(factsDir, scope, plan.factsCache);
  if (preplannedPath && checkRemaining) writeFileSync(preplannedPath, JSON.stringify({ run: plan.run, ffmpeg }));
  return { plan, caseFilter };
}

function buildExecutionPasses(runFiles, label, enforceGuardBudget) {
  if (!enforceGuardBudget) return [[runFiles, label, []]];
  // The scheduled run budgets the always-run guard pass and the prompt-stage
  // scan separately. The scan parses the server tree and competes for CPU
  // with the other scanners even when isolated from the broad test shard.
  const alwaysRun = new Set(getAlwaysRunTests());
  const guardRun = runFiles.filter(test => alwaysRun.has(test));
  const promptStageRun = runFiles.includes(PROMPT_STAGE_GUARD) ? [PROMPT_STAGE_GUARD] : [];
  return [
    [guardRun, `${label}: always-run guards`, guardRun],
    [promptStageRun, `${label}: prompt-stage guard`, promptStageRun],
    [runFiles.filter(test => !alwaysRun.has(test) && test !== PROMPT_STAGE_GUARD), label, []],
  ];
}

async function executeTestPasses(passes, {
  scope, workspace, script, mode, shard, deadline, timingsFile,
}, { recordDependencies, caseFilter, runFiles }) {
  const extraArgs = recordDependencies ? ['--experimental.recordDependencies'] : [];
  // What each real-Chromium fixture's Vite server served, for the records written below (#17616).
  let servedDir = null;
  if (extraArgs.length) {
    clearVitestDependencies(repoRoot, scope);
    // Vitest records nothing for a case-filtered run unless each file already has a record to merge into.
    if (caseFilter.length) seedVitestDependencies(repoRoot, scope, runFiles);
    servedDir = mkdtempSync(join(tmpdir(), 'portos-served-files-'));
    process.env[SERVED_FILES_ENV] = servedDir;
  }
  let served = new Map();
  let reads;
  const passed = [];
  const failed = [];
  const timings = new Map();
  let interrupted = false;
  let status = 0;
  // Whether `failed` accounts for the status: a crash, a cancelled run, an error outside every test or a slow guard does not.
  let conclusive = true;
  try {
    for (const [include, passLabel, budgetWatched] of passes) {
      if (interrupted) break;
      if (include.length === 0) continue;
      const selection = writeSelectionFile({ scope, include, exclude: [] });
      // Structural guard runners record the time each check spends loading here.
      const loadLog = budgetWatched.length > 0 ? join(selection.dir, 'guard-loads.jsonl') : null;
      const env = {
        ...process.env,
        PORTOS_CI_TEST_SELECTION: selection.path,
        // Full runs and shards can also materialize include lists for Vitest.
        PORTOS_CI_TEST_FOCUSED: !shard && (mode === 'files' || mode === 'related') ? '1' : '',
        ...(loadLog ? { PORTOS_GUARD_LOAD_LOG: loadLog } : {}),
      };
      const results = [];
      const onResult = (result) => {
        if (result.interrupted) interrupted = true;
        const fileResults = result.fileResults ?? [];
        if (result.status !== 0) {
          failed.push(...fileResults.filter(({ status }) => status === 'failed'));
          conclusive &&= result.runReport?.reason === 'failed' && result.runReport.errorCount === 0;
        }
        if (loadLog) {
          for (const { file, durationMs, checks } of fileResults) {
            results.push({ file: relative(repoRoot, file).split(sep).join('/'), durationMs, checks });
          }
        }
        if (timingsFile) {
          for (const { file, durationMs } of fileResults) {
            if (!Number.isFinite(durationMs) || durationMs < 0) continue;
            const rel = relative(repoRoot, file).split(sep).join('/');
            if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
            timings.set(rel, Math.round(durationMs));
          }
        }
        passed.push(...passedTestFiles(fileResults, {
          repoRoot, caseFilter, status: result.status, runReport: result.runReport,
        }));
      };
      try {
        status = (await spawnNpm(workspace, script, extraArgs, passLabel, { name: scope, onResult, env, signal: deadline?.signal })) || status;
        if (loadLog && guardBudgetStatus(budgetWatched, results, readGuardLoads(loadLog)) !== 0) {
          status = 1;
          conclusive = false;
        }
      } finally {
        rmSync(selection.dir, { recursive: true, force: true });
      }
    }
  } finally {
    delete process.env[SERVED_FILES_ENV];
    if (servedDir) {
      if (scope === 'server') reads = readMemoReads(servedDir);
      served = readServedFiles(servedDir, repoRoot);
      rmSync(servedDir, { recursive: true, force: true });
    }
  }
  return { status, passed, failed, conclusive, served, reads, timings };
}

export function shouldPublishTestMemo({ memoDir, readOnlyMemo, status, written = 0, pruned = null, factsStats = null }) {
  if (!memoDir || readOnlyMemo) return false;
  // Entries come only from files that passed, so a red run still publishes them.
  if (written > 0) return true;
  if (status !== 0) return false;
  const prunedAny = Boolean(pruned && (pruned.removedEntries > 0 || pruned.removedRecords > 0));
  const coldFactsSeeded = Boolean(factsStats && factsStats.hits === 0 && factsStats.misses > 0);
  return prunedAny || coldFactsSeeded;
}

function finalizeTestMemo({ scope, plan, memoDir, readOnlyMemo }, { status, passed, served, reads }) {
  // A run that may save its store bounds it first (the cache save follows a green step).
  const pruneMemo = () => {
    if (!memoDir || readOnlyMemo) return null;
    const pruned = pruneTestMemo({ memoDir, repoRoot, trustedCi: Boolean(process.env.CI) });
    if (pruned) console.log(`🧠 Test memo: pruned ${pruned.removedEntries} entries and ${pruned.removedRecords} records; kept ${pruned.entries} entries and ${pruned.records} records.`);
    return pruned;
  };
  let written = 0;
  let pruned = null;
  if (!memoDir || passed.length === 0) {
    if (status === 0) pruned = pruneMemo();
  } else if (readOnlyMemo) {
    // PR jobs restore trusted memos, but ci.yml never saves their new entries.
    // Avoid expensive post-success closure hashing/writes that cannot be reused
    // and can consume the Windows step deadline after every test already passed.
    console.log('🧠 Test memo: read-only for pull requests; no cache publication.');
    return;
  } else {
    const recorded = recordTestMemo({
      scope, repoRoot, memoDir, plan, passed: [...new Set(passed)],
      dependencies: readVitestDependencies(findVitestDependenciesFile(repoRoot, scope), scope),
      served, reads,
      source: process.env.CI ? 'ci' : 'local', commit: currentCommit(repoRoot),
    });
    written = recorded.written;
    console.log(`🧠 Test memo: recorded ${written} green entries for ${new Set(passed).size} passed files.`);
    // A passed file that stores nothing re-runs on every trusted run; say which and why.
    const refusalLimit = process.env.PORTOS_TEST_MEMO_VERBOSE === '1' ? Infinity : undefined;
    for (const line of memoUnrecordedLines(recorded.unrecorded, refusalLimit)) console.log(line);
    if (status === 0 || written > 0) pruned = pruneMemo();
  }
  const factsStats = plan?.factsCache?.stats?.() ?? null;
  if (shouldPublishTestMemo({ memoDir, readOnlyMemo, status, written, pruned, factsStats })) {
    writeStepOutput('memo-written', 'true');
  }
}

async function main() {
  const input = parseLauncherInput(process.argv.slice(2), process.env);
  const { scope, workspace, script, mode, checkTools, checkRemaining, beforeAudioSetup,
    preplannedPath, shard, shardName, label, deadline, enforceGuardBudget, timingsFile, expectFfmpeg,
    emptySelectionMessage } = input;
  if (emptySelectionMessage !== null) {
    console.log(emptySelectionMessage);
    if (checkRemaining) {
      if (preplannedPath) writeFileSync(preplannedPath, JSON.stringify({ run: [] }));
      writeStepOutput('remaining', '0');
    }
    if (checkTools) {
      writeStepOutput('numpy', 'false');
      writeStepOutput('ffmpeg', 'false');
    }
    process.exitCode = 0;
    return;
  }
  if (checkTools) {
    // Inspect just the tool-gated suites on their actual owning shard, using the
    // same related reach and memo verdicts as the subsequent test step.
    // The venv does not exist yet; these suites are never memoized, so one in reach stays selected.
    const memoDir = resolveMemoDir();
    const numpySuites = numpyVenvSuites(mode);
    const { plan } = planLauncherMemo(input, { memoDir, readOnlyMemo: true, inspectOnly: numpySuites });
    writeStepOutput('numpy', String(numpySuites.some((suite) => plan.run.includes(suite))));
    // Reach, not the memo remainder: a verdict is keyed on the ffmpeg version,
    // unknown until it is installed. Only related reach needs the memo's recorded
    // modules; without them a full or files shard analyzes none of these suites.
    const { plan: reach } = planLauncherMemo(input,
      { memoDir: mode === 'related' ? memoDir : null, readOnlyMemo: true, inspectOnly: ffmpegSuiteInventory() });
    writeStepOutput('ffmpeg', String(reach.slice.length > 0));
    return;
  }
  // process.exitCode, not process.exit(): the runner streams the child's
  // output through this process's own stdout/stderr, and process.exit() can
  // terminate before those writes (and this function's own diagnostic lines)
  // finish flushing. Setting exitCode lets Node drain normally once main()
  // returns.
  const memoDir = resolveMemoDir();
  const readOnlyMemo = process.env.GITHUB_EVENT_NAME === 'pull_request';
  if (mode === 'full' && !memoDir && !shard && !checkRemaining && !preplannedPath && !expectFfmpeg) {
    process.exitCode = await spawnNpm(workspace, script, [], label, { name: scope, signal: deadline?.signal });
    return;
  }

  const { plan, caseFilter } = planLauncherMemo(input, { memoDir, readOnlyMemo });
  const noTestsMessage = `No ${scope} tests left to run${shard ? ' in this shard' : ''}.`;
  if (checkRemaining) {
    console.log(plan.run.length === 0
      ? noTestsMessage
      : `Remaining ${scope} tests${shard ? ` (shard ${shardName})` : ''}: ${plan.run.length}.`);
    writeStepOutput('remaining', String(plan.run.length));
    // Only a potentially empty shard needs a separate check before client setup.
    if (beforeAudioSetup && plan.unsettled > 0 && plan.unsettled === plan.run.length) {
      console.log('Recheck after audio setup: all remaining memo verdicts may depend on ffmpeg.');
      writeStepOutput('recheck', 'true');
    }
    process.exitCode = 0;
    return;
  }

  // Those suites skip themselves without ffmpeg, which would leave the step green with nothing proven.
  const needFfmpeg = expectFfmpeg ? plan.run.filter((file) => isFfmpegSuite(file, repoRoot)) : [];
  if (needFfmpeg.length > 0 && !createToolVersionResolver({ verifyAudioPair: true })('ffmpeg')) {
    const detail = `${needFfmpeg.length} selected test files need ffmpeg and ffprobe (${needFfmpeg.slice(0, 3).join(', ')}) but no matching pair runs. Check the audio tool install step and its selection.`;
    console.error(`❌ run-ci-tests: ${detail}`);
    console.error(formatErrorAnnotation('ffmpeg expected but unavailable', detail));
    process.exitCode = 1;
    return;
  }

  const memo = { scope, plan, memoDir, readOnlyMemo };
  if (plan.run.length === 0) {
    console.log(noTestsMessage);
    finalizeTestMemo(memo, { status: 0, passed: [] });
    process.exitCode = 0;
    return;
  }
  if (shouldWarmTestChrome({ scope, run: plan.run })) warmTestChrome();
  const passes = buildExecutionPasses(plan.run, label, enforceGuardBudget);
  const execution = await executeTestPasses(passes, input, {
    recordDependencies: Boolean(memoDir) && !readOnlyMemo,
    caseFilter,
    runFiles: plan.run,
  });
  const runAgain = (files) => executeTestPasses([[files, `${label}: second run`, []]], input, {
    recordDependencies: false, caseFilter, runFiles: files,
  });
  process.exitCode = await statusOfOwnFailures(execution, {
    scope, repoRoot, signal: deadline?.signal,
    // GitHub's shared runners stall now and then. On your own machine a failure is news right away.
    runAgain: process.env.GITHUB_ACTIONS === 'true' ? runAgain : null,
    // The DB and browser jobs share state or tools with the run that failed, so the base commit proves nothing there.
    compareWithBase: scope !== 'db' && !input.browserJob && process.platform !== 'win32',
  });
  if (timingsFile && process.exitCode === 0 && execution.timings.size > 0) {
    mkdirSync(dirname(timingsFile), { recursive: true });
    const files = [...execution.timings.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([file, ms]) => ({ file, ms }));
    writeFileSync(timingsFile, `${JSON.stringify({ version: 1, scope, shard: shardName || null, files }, null, 2)}\n`);
  }
  finalizeTestMemo(memo, execution);
}

if (isDirectlyInvoked(import.meta.url)) {
  await main();
  // After an expired deadline a detached descendant may still hold a handle (cleanup unverified), which would keep
  // this process alive and the step hanging. Exit once the diagnostics written above have flushed.
  if (deadlineExpired) {
    const code = process.exitCode || 1;
    process.stderr.write('', () => process.stdout.write('', () => process.exit(code)));
  }
}
