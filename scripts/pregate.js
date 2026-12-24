#!/usr/bin/env node

/**
 * Local pre-push validation: a hidden-content scan and lint of the changed
 * files, so a push takes seconds however many worktrees share the machine.
 *
 * Hosted CI runs the guards and tests on its own runners.
 * `--tests` adds the structural guards and the tests nearest to the change.
 * `--full` opts into the CI plan locally, including selected resource suites.
 * `--guards-only` runs just the structural checks.
 * A passing run requires a stable working tree. Cancellation settles every
 * owned stage process group.
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { buildCiTestPlan } from './ci-test-plan.js';
import { assertNodeVersion } from './checkNodeVersion.js';
import { collectDependencyChanges, collectPathContractTests, collectPreviousTexts } from './lib/ciPlanInputs.js';
import { isKnownByName, isLintSurface, runnerForTest } from './lib/ciPlanRules.js';
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { downgradeFullPlan, focusedLocalPlan } from './lib/pregateFocusedPlan.js';
import { checkPregateDependencies, collectPregateInputs, repoState, worktreeStatus } from './lib/pregateGitState.js';
import { installOwnerCancellation, pregateWorkerEnv } from './lib/pregateProcessGroup.js';
import { createWorkingTreeHasher, finalizePregateVerdict } from './lib/pregateTreeStability.js';
import { announceUncovered, describeBrowserSelection, hygieneAffected, describeStageCommand, planPregateStages, runPregateStages } from './lib/pregateStages.js';
import { selectShellFiles } from './lib/shellcheck.js';

const REPO_ROOT = join(import.meta.dirname, '..');

export const USAGE = `Usage: node scripts/pregate.js [--base <ref>] [--tests | --guards-only | --full] [--skip-lint] [--plan-only]
                              [--skip-db] [--skip-browser] [--skip-build] [--skip-smoke]

Scans the change for hidden content and lints the changed files. Hosted CI runs the guards and tests.

  --tests         also run repository hygiene, structural guards and the tests nearest to the change
  --guards-only   run only always-run and diff-selected structural guards
  --base <ref>    compare against <ref> instead of the remote default branch
  --full          opt into CI-selected broad suites locally
  --skip-lint     skip linting in both client and server workspaces
  --skip-db       leave the portos_test DB suite to CI (reported as not run)
  --skip-browser  leave the cross-workspace and edited client browser suites to CI (reported as not run)
  --skip-build    leave the client build and its bundle pin to CI (reported as not run)
  --skip-smoke    leave the server boot smoke to CI (reported as not run)
  --plan-only     print the plan, stages and selected suites without running them
  -h, --help      display this usage`;

const SKIP_FLAGS = { '--skip-db': 'skipDb', '--skip-browser': 'skipBrowser', '--skip-build': 'skipBuild', '--skip-smoke': 'skipSmoke' };

/** Parse argv before doing any Git inspection or starting a child process. */
export function parseArgs(argv) {
  const options = {
    base: null, tests: false, full: false, skipLint: false, planOnly: false, help: false, guardsOnly: false,
    skipDb: false, skipBrowser: false, skipBuild: false, skipSmoke: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    switch (flag) {
      case '--tests': options.tests = true; break;
      case '--guards-only': options.guardsOnly = true; break;
      case '--base': {
        const value = argv[index + 1];
        if (!value || value.startsWith('-')) throw new Error('--base requires a value.');
        if (options.base === null) options.base = value;
        index += 1;
        break;
      }
      case '--full': options.full = true; break;
      case '--skip-lint': options.skipLint = true; break;
      case '--plan-only': options.planOnly = true; break;
      case '--help':
      case '-h': options.help = true; break;
      default:
        if (SKIP_FLAGS[flag]) { options[SKIP_FLAGS[flag]] = true; break; }
        throw new Error(`Unknown option: ${flag}.`);
    }
  }
  if (options.tests && options.full) throw new Error('--tests cannot be combined with --full, which runs more.');
  if (options.guardsOnly && (options.tests || options.full || options.skipLint || options.skipDb || options.skipBrowser || options.skipBuild || options.skipSmoke)) {
    throw new Error('--guards-only cannot be combined with --tests, --full or --skip-* options.');
  }
  return options;
}

/** Run the CI planner against the changed files and return its raw step outputs; exits 2 when it fails. */
function runCiTestPlan(baseSha, changedFiles) {
  const planned = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', 'ci-test-plan.js')], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    // The planner writes step outputs when Actions' env is present; stripping
    // it keeps a local run from appending to a stale $GITHUB_OUTPUT file.
    env: {
      ...process.env,
      CI_BASE_SHA: baseSha,
      CI_CHANGED_FILES: JSON.stringify(changedFiles),
      CI_FORCE_FULL: 'false',
      GITHUB_OUTPUT: '',
      GITHUB_STEP_SUMMARY: '',
    },
  });
  if (planned.status !== 0) {
    console.error(`❌ ci-test-plan.js failed: ${planned.stderr || planned.error?.message || 'unknown error'}`);
    process.exit(2);
  }
  return JSON.parse(planned.stdout);
}

/** Map the planner's printed plan (githubPlanOutput() keys) into the plan shape the stages consume. */
function pregatePlanFromRaw(raw) {
  return {
    full: raw.full,
    reason: raw.reason,
    server: { mode: raw.server_mode, files: raw.server_files, sources: raw.server_sources },
    client: { mode: raw.client_mode, files: raw.client_files, sources: raw.client_sources },
    lint: { mode: raw.lint_mode, files: raw.lint_files },
    shellLint: Boolean(raw.shell_lint),
    browser: { files: raw.browser_files },
    db: raw.db,
    windows: raw.windows,
    build: raw.build,
    smoke: raw.smoke,
    linuxContainment: raw.linux_containment,
    supercolliderLive: raw.supercollider_live,
    dockerContainmentLive: raw.docker_containment_live,
    macosNative: raw.macos_native,
  };
}

/** The scan always runs; lint covers the changed sources, scripts and workflows that still exist. */
function quickPlan(changedFiles, presentFiles, { shellFiles = null } = {}) {
  const present = new Set(presentFiles);
  const shellSet = shellFiles ? new Set(shellFiles) : null;
  const files = changedFiles.filter((path) => present.has(path) && isLintSurface(path, { shellFiles: shellSet }));
  const shellLint = files.some((path) => (shellSet ? shellSet.has(path) : selectShellFiles([path]).length > 0));
  const idle = { mode: 'skip', files: [], sources: [] };
  return { server: idle, client: idle, browser: { files: [] }, lint: { mode: files.length > 0 ? 'files' : 'skip', files }, shellLint };
}

async function resolveInitialPlan({ options, baseSha, changedFiles, indexFiles, workingTreeFiles }) {
  const changedOnDisk = new Set(workingTreeFiles);
  const trackedFiles = indexFiles.filter(path => !changedOnDisk.has(path) || existsSync(join(REPO_ROOT, path)));
  const presentFiles = [...new Set([...trackedFiles, ...workingTreeFiles.filter(path => existsSync(join(REPO_ROOT, path)))])].sort();
  const presentSet = new Set(presentFiles);
  const shellFiles = selectShellFiles(changedFiles.filter((path) => presentSet.has(path)), { repoRoot: REPO_ROOT });
  if (!options.full && !options.guardsOnly && !options.tests) {
    console.log(`📋 ${changedFiles.length} changed file(s) — hidden-content scan and lint. Hosted CI runs the guards and tests; pass --tests to run the nearest ones here.`);
    return { plan: quickPlan(changedFiles, presentFiles, { shellFiles }), guardPlan: null, downgraded: false, hygiene: false };
  }
  const downgraded = options.tests;
  // The pure planner supplies direct resource risk and suite ownership for the
  // focused summary. The hosted reach/closure/input walks belong to --full.
  let plan;
  let pathContractTests;
  if (options.full) {
    plan = pregatePlanFromRaw(runCiTestPlan(baseSha, changedFiles));
  } else if (options.guardsOnly) {
    plan = { reason: 'structural guards', browser: { files: [] } };
  } else {
    const namedSources = changedFiles.filter(isKnownByName);
    pathContractTests = collectPathContractTests(namedSources, presentFiles, {
      cwd: REPO_ROOT,
      testFiles: namedSources.length ? presentFiles.filter(runnerForTest) : [],
    });
    const { browserFiles, ...summary } = buildCiTestPlan(changedFiles, {
      trackedFiles: presentFiles,
      shellFiles,
      dependencyChanges: collectDependencyChanges(changedFiles, { cwd: REPO_ROOT, baseSha }),
      pathContractTests,
      linuxContainmentInputs: [],
      supercolliderLiveInputs: [],
      dockerContainmentLiveInputs: [],
    });
    plan = { ...summary, browser: { files: browserFiles } };
  }
  console.log(`📋 ${changedFiles.length} changed file(s) — ${plan.reason}.`);

  const guardPlan = downgradeFullPlan(plan, downgraded ? presentFiles : trackedFiles, changedFiles);
  if (options.guardsOnly) plan = { ...guardPlan, lint: { mode: 'skip', files: [] }, shellLint: false };
  if (downgraded) {
    const previousTexts = collectPreviousTexts(changedFiles, { cwd: REPO_ROOT, baseSha });
    plan = await focusedLocalPlan(plan, presentFiles, changedFiles, undefined, { basePlan: { ...guardPlan }, pathContractTests, previousTexts, workingTreeFiles });
    console.log('ℹ️ Local validation: lint, structural guards and focused tests only. Hosted CI owns broad coverage; pass --full for the complete CI plan locally.');
  }

  const clientBrowser = plan.clientBrowser ?? { inClientStage: options.full && plan.client.mode !== 'skip' };
  describeBrowserSelection(plan.browser.files, clientBrowser).forEach((line) => { console.log(line); });

  // Focused runs skip hygiene when the diff touches nothing it scans; --full always runs it.
  const hygiene = !downgraded || hygieneAffected(changedFiles, presentFiles);
  return { plan, guardPlan, downgraded, hygiene };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`❌ pregate: ${error.message}\n\n${USAGE}`);
    process.exit(2);
  }
  if (options.help) {
    console.log(USAGE);
    process.exit(0);
  }

  assertNodeVersion();

  const status = worktreeStatus();
  if (status.conflicts.length > 0) {
    console.error(`❌ Cannot run pregate with unresolved Git conflicts:\n${status.conflicts.map((path) => `  ${path}`).join('\n')}`);
    process.exit(1);
  }

  const repo = repoState(options.base);
  const { baseRef, baseSha, commonDir, head: headSha, indexPath } = repo;
  if (headSha !== status.head) throw new Error('HEAD moved while pregate was planning; rerun on the resulting tree.');
  console.log(`🔎 Planning against ${baseRef} (${baseSha.slice(0, 9)}).`);

  const { changedFiles, trackedFiles: indexFiles, workingTreeFiles } = collectPregateInputs(baseSha, repo.tree, { status });
  if (workingTreeFiles.length > 0) {
    console.log(`📝 Included ${workingTreeFiles.length} uncommitted changed file(s) in this plan.`);
  }
  // A clean status already proves the committed tree. Snapshot dirty input
  // before selection reads so a mid-plan edit also fails the stability check.
  const initiallyClean = workingTreeFiles.length === 0;
  const hashWorkingTree = createWorkingTreeHasher(REPO_ROOT, { indexPath });
  let tree = initiallyClean ? repo.tree : null;
  let initialHashError;
  if (!initiallyClean && !options.planOnly) {
    try {
      tree = hashWorkingTree();
    } catch (error) {
      // Let the hidden-content scan give the more specific diagnostic for
      // unreadable input, such as a nested repo with no checked-out HEAD.
      initialHashError = error.message;
    }
  }

  const { plan, guardPlan, downgraded, hygiene } = await resolveInitialPlan({
    options, baseSha, changedFiles, indexFiles, workingTreeFiles,
  });
  const stagePlanOptions = { options, downgraded, baseSha, guardPlan, hygiene };
  if (options.planOnly) {
    // Prerequisites are probed at run time; here every selected suite is a stage.
    const { uncovered, stages } = planPregateStages(plan, stagePlanOptions);
    announceUncovered(uncovered, downgraded);
    stages.forEach((stage) => {
      console.log(`• ${stage.name}: ${describeStageCommand(stage)}`);
      stage.files?.forEach((file) => { console.log(`    ${file}`); });
    });
    process.exit(0);
  }

  if (!checkPregateDependencies(REPO_ROOT, repo, changedFiles)) {
    if (options.tests || options.full || options.guardsOnly) process.exit(1);
    // Only lint needs the installed tools here, and hosted CI lints with the right ones.
    console.log('⏭️ Lint is left to hosted CI: the installed tools do not match this checkout.');
    plan.lint = { mode: 'skip', files: [] };
    plan.shellLint = false;
  }
  // Initialize the shared stage worker budget from the primary checkout.
  pregateWorkerEnv(process.env, dirname(commonDir));

  const initialStages = planPregateStages(plan, stagePlanOptions);
  const owner = installOwnerCancellation();
  if (tree !== null) console.log(`🌳 Validating working tree ${tree.slice(0, 12)} at HEAD ${headSha.slice(0, 9)}.`);

  const stageRun = await runPregateStages(plan, stagePlanOptions, initialStages, {
    owner, initialHashError, repoRoot: REPO_ROOT, commonDir,
  });
  const { results, uncovered } = stageRun;
  const { failure, exitCode } = finalizePregateVerdict(REPO_ROOT, stageRun, {
    repo, tree, hashWorkingTree, initiallyClean, initialHashError, owner,
  });

  owner.release();
  // Re-raise the caller's signal after all owned groups settle.
  if (owner.signal) process.kill(process.pid, owner.signal);
  if (failure) process.exit(exitCode);

  const ran = results.map((stage) => stage.name).join(', ');
  console.log(`✅ Pregate passed: ${ran}.`);
  if (uncovered.length > 0) {
    console.log(`⚠️ Not run here (${downgraded ? 'hosted CI determines coverage' : 'CI still proves them'}): ${uncovered.map(({ suite, reason }) => `${suite} (${reason})`).join(', ')}.`);
  }
}

if (isDirectlyInvoked(import.meta.url)) {
  main().catch((error) => {
    console.error(`❌ Pregate incomplete: ${error.message}`);
    process.exitCode = 1;
  });
}
