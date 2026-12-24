/**
 * Vitest worker caps for GitHub Actions and local runs.
 *
 * Standard Linux runners for public
 * repositories are 4 vCPU / 16GB; uncapped forks oversubscribe those cores
 * during transform and swap.
 * Local runs are bounded by the CoS "max concurrent agents" setting
 * (scripts/lib/cosWorkerBudget.js): cores / agents, never above the proven cap,
 * so several concurrent worktree gates share one host budget (#9773). Lower the
 * setting in the app to lighten host load; no env var is needed. A focused file
 * run is evidence for that file only. See CONTRIBUTING.md#testing.
 * `PORTOS_PREGATE_MAX_WORKERS` remains an internal handoff (pregate stage env,
 * browser-fidelity's single worker); it can only LOWER a workspace's cap.
 *
 * fileParallelism stays at Vitest's default (true): four workers stay busy on
 * independent files. The DB suite already serializes files because those
 * tests share one Postgres.
 *
 * `PORTOS_CI_MAX_WORKERS` (CI only) lowers the cap for one job, e.g. Windows.
 *
 * Vitest 5 exposes `maxWorkers` only — there is no `minWorkers` / `minThreads`.
 */
import { readFileSync } from 'node:fs';
import { cosWorkerBudget } from './lib/cosWorkerBudget.js';

export function vitestCiPool({ maxWorkers = 4 } = {}) {
  if (process.env.CI) {
    // The Windows server job lowers the cap (#10114): one process per test file
    // exhausts Windows process-creation resources on the runner (0xC0000142).
    // Like the pregate budget, it can only lower the proven cap.
    const raw = process.env.PORTOS_CI_MAX_WORKERS;
    const ci = /^[1-9]\d*$/.test(raw ?? '') ? Number(raw) : null;
    return { maxWorkers: ci === null ? maxWorkers : Math.min(maxWorkers, ci) };
  }
  const raw = process.env.PORTOS_PREGATE_MAX_WORKERS;
  // An explicit handoff (pregate stage env, fidelity's single worker) wins;
  // otherwise the CoS max-concurrent-agents setting sets the host budget.
  const pregate = /^[1-9]\d*$/.test(raw ?? '') ? Number(raw) : cosWorkerBudget({ maxWorkers });
  return { maxWorkers: Math.min(maxWorkers, pregate) };
}

// Keep these public Chrome/ffmpeg contracts in the full/CI runner, but give
// their captures a quiet group after parallel unit work (#9394).
export const EXCLUSIVE_CAPTURE_TESTS = [
  // Real HiDPI WebGL capture shares the same constrained Chromium/GPU budget.
  // Parallel hosted runs timed out in both capture and startup (#13748).
  'routes/catalogGreyboxViewer.browser.test.js',
  // Poster readout captures real Chrome pixels under the same quiet policy.
  'services/codeAnimation/poster.realBrowser.test.js',
  // The 96-frame ASCII export also shares capture and encoder resources.
  'services/codeAnimation/export.realBrowser.test.js',
  // Exact SVG-filter screenshots hit the 30s CI budget alongside parallel tests.
  'lib/film/filmLook.browser.test.js',
  'lib/film/filmLookGpu.browser.test.js',
  // Save-frame pixel parity uses the same exact SVG film look and two-second
  // paused-video settle contract; keep unrelated browser work out of its budget.
  'services/musicVideo/animaticCapture.browser.test.js',
  'services/musicVideo/animaticCaptureOverlays.browser.test.js',
  'services/htmlComposition/index.test.js',
  'services/musicVideo/composition/documentRender.browser.test.js',
  'services/musicVideo/composition/documentRenderTemplates.browser.test.js',
  'services/musicVideo/composition/documentRenderAudioTimeline.browser.test.js',
  'services/musicVideo/composition/documentRenderEffects.browser.test.js',
  'services/musicVideo/composition/documentRenderGeneration.browser.test.js',
  'services/musicVideo/composition/documentFilmLook.browser.test.js',
  'services/musicVideo/composition/documentVignette.browser.test.js',
  'services/musicVideo/documentTemplates/layered/engine.controls.browser.test.js',
  'services/musicVideo/documentTemplates/layered/engine.overlay.browser.test.js',
  'services/musicVideo/documentTemplates/shared/lyricType.browser.test.js',
  'services/musicVideo/documentTemplates/shared/toonWorld.browser.test.js',
  'services/musicVideo/overlayTextService.browser.test.js',
  'routes/musicVideoProductionReview.browser.test.js',
  'routes/musicVideoRichAuthoring.browser.test.js',
];

// Whole-tree guard runners, relative to server/. pregateStages shares these on
// one macOS slot; keep them here as the single list.
export const GUARD_AGGREGATE_RUNNERS = Object.freeze([
  'test/guards/modules.guard.test.js',
  'test/guards/repo.guard.test.js',
  'test/guards/runtime.guard.test.js',
]);

// Cutover's real subprocess proof has a four-second test budget. A retained
// concurrent-run failure spent 3.746 seconds on startup/module import alone
// (#9368). Isolate that resource-sensitive contract without changing its
// deadline, process-incarnation checks, or fail-closed negative controls.
// Resource-heavy contracts that pass on a quiet worker and time out when an
// unbounded local run spends their budget on CPU contention (#10356). They run
// one at a time after the parallel group. Isolation does not raise their
// timeouts or drop their assertions.
export const EXCLUSIVE_TESTS = [
  ...EXCLUSIVE_CAPTURE_TESTS,
  // The peer receipt boundary rebuilds and relays >10,000 real files. Keep
  // other server fixture I/O out of its existing 30-second budget.
  'services/peer/peerUsage.test.js',
  'services/databaseMaintenanceCutover.test.js',
  // The generated shell/curl ownership proof retains its native process
  // deadlines; run it after parallel fixture work instead of sharing that load.
  'routes/cosAgentRoutes.ownershipResponse.test.js',
  'services/creativeDirector/videoAssembly.test.js',
  'services/musicVideo/publishKit.test.js',
  'services/musicVideo/sharingCopy.test.js',
  'scripts/run-local-code-review.test.js',
  'lib/workTracker.trackerInstructions.test.js',
  // The planner's real-tree walks and nested CLI runs need the quiet worker.
  '../scripts/ci-test-plan.test.js',
  // Whole-tree scans compete for filesystem and CPU time with ordinary suites.
  // Let each aggregate guard keep its existing deadlines on the quiet worker.
  ...GUARD_AGGREGATE_RUNNERS,
  // The real dependency walk and nested launcher lifecycle keep their deadlines
  // after parallel work has drained (#22730).
  '../scripts/lib/testMemo.disk.test.js',
  '../scripts/run-ci-tests.selection.test.js',
  '../scripts/run-ci-tests.admission.test.js',
  '../scripts/run-ci-tests.memoShards.test.js',
  '../scripts/run-ci-tests.guardBudget.test.js',
  '../scripts/run-ci-tests.ctcAndTimings.test.js',
  '../scripts/lib/testMemoRunner.vitestRecord.test.js',
  '../scripts/run-ci-tests.launcherIntegration.test.js',
  // The 24-hour OpenCode fixture drains async work between provider polls.
  'services/agent/agentTuiSpawning.test.js',
  // Three real nested runners need quiet startup, with owned cancellation.
  '../scripts/workspaceCaches.test.js',
  // Real nested launchers and Git subprocess workflows exceeded their existing
  // Windows deadlines in the parallel group; retain deadlines on a quiet worker.
  'services/git.sharedRecovery.test.js',
];

// These entries missed deadlines only on loaded developer machines (#10356,
// #22730, #22825). A hosted Linux runner leaves three of its four cores idle
// while they run alone, so there they join the parallel group (#26154). The
// guard budget pass (`PORTOS_GUARD_LOAD_LOG`) times each guard, so it keeps the
// full list. A suite that misses a hosted deadline goes back on the hosted list:
// exempt it here; do not raise its deadline.
// Exempt on hosted Linux: in CI run 51496182956 this suite's run temp root
// disappeared while a child process of the suite used it. The cause is not
// proven (#26269).
const HOSTED_EXCLUSIVE_SCRIPTS = ['../scripts/run-ci-tests.ctcAndTimings.test.js'];
const isLocalLoadTest = file => GUARD_AGGREGATE_RUNNERS.includes(file)
  || (file.startsWith('../scripts/') && !HOSTED_EXCLUSIVE_SCRIPTS.includes(file));

/** The files that run one at a time on this host. */
export function exclusiveTestsFor(env = process.env, platform = process.platform) {
  const hosted = env.CI && platform === 'linux' && !env.PORTOS_GUARD_LOAD_LOG;
  return hosted ? EXCLUSIVE_TESTS.filter(file => !isLocalLoadTest(file)) : EXCLUSIVE_TESTS;
}

/**
 * The runner's explicit file selection, when `scripts/run-ci-tests.js` wrote
 * one. `PORTOS_CI_TEST_SELECTION` names a JSON file
 * `{ include: string[]|null, exclude: string[] }` of workspace-relative posix
 * paths: `include` replaces the config's globs (null keeps them), `exclude`
 * is appended. A file rather than CLI selectors because a closure-selected
 * related set or a memo-trimmed full run can name thousands of files, past
 * the Windows command-line limit. A malformed file throws: a selection the
 * config cannot read must never silently widen to the whole suite.
 */
export function vitestRunnerSelection(env = process.env) {
  const path = env.PORTOS_CI_TEST_SELECTION;
  if (!path) return { include: null, exclude: [] };
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  const list = (value, name) => {
    if (!Array.isArray(value) || !value.every(entry => typeof entry === 'string' && entry.length > 0)) {
      throw new Error(`PORTOS_CI_TEST_SELECTION ${name} must be a list of workspace-relative paths`);
    }
    return value;
  };
  return {
    include: parsed.include === null || parsed.include === undefined ? null : list(parsed.include, 'include'),
    exclude: parsed.exclude === undefined ? [] : list(parsed.exclude, 'exclude'),
  };
}

/** `test` with the runner selection applied to its include/exclude globs. */
export function applyRunnerSelection(test, selection) {
  const applied = { ...test, include: selection.include ?? test.include };
  // Leave an absent `exclude` absent: setting it to [] would drop Vitest's own defaults.
  if (test.exclude !== undefined || selection.exclude.length > 0) applied.exclude = [...(test.exclude ?? []), ...selection.exclude];
  return applied;
}

export function vitestCaptureProjects(test, { cacheDir, selection = { include: null, exclude: [] }, exclusiveTests = exclusiveTestsFor() } = {}) {
  const { include, exclude, ...shared } = test;
  // An explicit selection narrows the capture group too; its fixed include
  // would otherwise run every exclusive suite on every scoped plan.
  const captureInclude = selection.include === null
    ? exclusiveTests : exclusiveTests.filter(file => selection.include.includes(file));
  // Vite concatenates inherited include arrays: extending the broad root
  // glob would also run EVERY unit file in the capture project. Copy shared
  // worker settings explicitly and leave run-wide ownership at the root.
  delete shared.coverage;
  delete shared.globalSetup;
  return [
    {
      extends: false,
      // These projects also opt out of Vite config inheritance.
      cacheDir,
      test: {
        ...shared,
        name: 'parallel',
        include,
        exclude: [...exclude, ...exclusiveTests],
        // Isolated order-0 files are scheduled after explicitly ordered
        // groups when Vitest has only one worker. Keep ordinary work first.
        sequence: { groupOrder: 1 },
      },
    },
    {
      extends: false,
      // These projects also opt out of Vite config inheritance.
      cacheDir,
      test: {
        ...shared,
        name: 'capture',
        include: captureInclude,
        exclude,
        fileParallelism: false,
        sequence: { groupOrder: 2 },
      },
    },
  ];
}
