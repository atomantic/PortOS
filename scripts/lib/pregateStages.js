/** Plan pregate stages, probe selected prerequisites, and run stages in dependency order. */
import { constants } from 'node:os';
import { FULL_SUITE_SHARDS } from './ciPlanOutput.js';
import { MACOS_NATIVE_TESTS } from './ciPlanRules.js';
import { needsBrowserFidelity } from './browserFidelity.js';
import { ACTIONLINT_VERSION, probeActionlint, selectWorkflowFiles, touchesActionlintTooling } from './actionlint.js';
import { probeShellcheck, selectShellFiles, touchesShellcheckTooling } from './shellcheck.js';
import { RUFF_VERSION, probeRuff, selectPythonFiles, touchesRuffConfig, touchesRuffTooling } from './ruff.js';
import { resolveTestChrome } from './testChrome.js';
import { RELATED_SUITE_CAP, SECOND_HOP_RUN_CAP } from './nearestTests.js';
import { runStage } from './pregateProcessGroup.js';
import { GUARD_AGGREGATE_RUNNERS } from '../vitestCiPool.js';

// Aggregate guards that scan the whole checkout. On macOS, linked worktrees'
// pregates queue these runners for one shared slot instead of overlapping
// their scans (#22766, #22952).
export const SHARED_SLOT_GUARD_RUNNERS = Object.freeze(GUARD_AGGREGATE_RUNNERS.map(file => `server/${file}`));

// Repository hygiene reads these workspaces' sources and the loaders that name
// them; a diff elsewhere cannot change its verdict.
const HYGIENE_ROOT = /^(?:server|client\/src|scripts|autofixer|browser|lib)\//;
const HYGIENE_TEST_PATH = /(?:^|\/)(?:__tests__|__mocks__|test|tests)(?:\/|$)|\.(?:test|spec)\.[^.]+$/;

/**
 * Whether a focused diff can change the hygiene verdict: any changed file under
 * a scanned workspace other than a test that still exists. A deleted test can
 * leave its module unreferenced, so it counts.
 */
export function hygieneAffected(changedFiles, presentFiles) {
  const present = new Set(presentFiles);
  return changedFiles.some((path) => HYGIENE_ROOT.test(path) && (!HYGIENE_TEST_PATH.test(path) || !present.has(path)));
}

// No test names the Python supervisor, and the suites that start it skip on every other platform,
// so the nearest tests cannot stand in for this list.
const MACOS_NATIVE_SOURCE_RE = /^server\/lib\/(?:windowsAgentProcess[^/]*\.js|darwinAgentSupervisor\.py)$/;

/** Whether a focused run should prove the macOS launchd boundary for this diff. */
export const macosNativeAffected = (changedFiles) => changedFiles.some((path) => MACOS_NATIVE_SOURCE_RE.test(path));

/**
 * Suites CI runs that a local run may have to leave to CI, each valued by what
 * the operator can do about it. Reported rather than silently dropped: a
 * pregate that stayed quiet about a DB-risk diff would read as "CI is covered"
 * while the one suite that can destroy real data went unmentioned.
 */
export const UNCOVERED_SUITES = Object.freeze({
  actionlint: `set ACTIONLINT_BIN to a pinned actionlint ${ACTIONLINT_VERSION} binary (the rhysd/actionlint v${ACTIONLINT_VERSION} release, checked against its checksums file) and put shellcheck on PATH; CI runs the same check`,
  shellcheck: 'install shellcheck on PATH (or set SHELLCHECK_BIN); CI runs the same check',
  ruff: `install pinned ruff ${RUFF_VERSION} on PATH (or set RUFF_BIN, e.g. \`pipx install ruff==${RUFF_VERSION}\`); CI runs the same check`,
  db: 'needs a reachable test Postgres: npm run setup:db:test && npm run test:db (never against the real `portos` database)',
  browser: 'needs Chrome, ffmpeg and the client bundler; run `npm run pregate -- --full` once they are installed',
  build: 'npm run build',
  smoke: 'npm run smoke',
  windows: 'CI is the only proof',
  linuxContainment: 'a Linux host with bubblewrap: PORTOS_REQUIRE_LINUX_CONTAINMENT=1 and the test command of the linux-containment job in .github/workflows/ci.yml',
  supercolliderLive: 'a native amd64/arm64 Linux Docker engine: npm run setup:supercollider -- --yes, then PORTOS_SUPERCOLLIDER_LIVE=1 npx --no-install vitest run --configLoader native services/superColliderRender.live.test.js from server/',
  dockerContainmentLive: 'a local Docker engine with Linux containers and npm registry access: PORTOS_DOCKER_CONTAINMENT_LIVE=1 npx --no-install vitest run --configLoader native services/dockerContainment.live.test.js from server/',
  macosNative: 'a Mac: python3 -I server/lib/darwinAgentSupervisor.py --probe && npm test --prefix server -- --run lib/windowsAgentProcess.darwin.test.js',
});

/** The jobs of the full CI tier that have no local runner (`plan.native`), each with the reason. */
const NATIVE_JOBS = Object.entries({
  windows: 'a Windows runner has no local equivalent',
  linuxContainment: 'needs a Linux host with bubblewrap namespaces',
  supercolliderLive: 'needs a native Linux Docker engine on amd64 and arm64',
  dockerContainmentLive: 'needs a real Docker engine and pulls the pinned Node image',
});

/**
 * The command that runs every suite Vitest finds related to `source`, from the workspace
 * that owns it. Root-level sources (scripts/, lib/) run from `server`, whose config globs them.
 */
function relatedCommand(source) {
  const workspace = source.startsWith('client/') ? 'client' : 'server';
  const relative = source.startsWith(`${workspace}/`) ? source.slice(workspace.length + 1) : `../${source}`;
  return `cd ${workspace} && PORTOS_TEST_MEMO=off npx --no-install vitest related --run --configLoader native ${relative}`;
}

/** Remedy when a prerequisite probe ran but failed (timeout, teardown): nothing indicates a missing install. */
const PROBE_FAILED_REMEDY = 'the prerequisite probe itself failed, which does not show anything is missing; rerun `npm run pregate`, and if it repeats diagnose Chrome startup/teardown before reinstalling anything';

/** Does the plan select this suite at all? `browser` is a file list, the rest flags. */
function suiteSelected(plan, suite) {
  return suite === 'browser' ? (plan.browser?.files?.length ?? 0) > 0 : Boolean(plan[suite]);
}

/** Does the plan lint any workflow file or actionlint tooling? A full plan lints them all. */
export function workflowLintSelected(plan) {
  return plan.lint.mode === 'full'
    || (plan.lint.mode === 'files' && (selectWorkflowFiles(plan.lint.files).length > 0 || touchesActionlintTooling(plan.lint.files)));
}

/** Does the plan lint any eligible shell script or shellcheck tooling? A full plan lints them all. */
export function shellLintSelected(plan) {
  return plan.lint.mode === 'full'
    || (plan.lint.mode === 'files' && (Boolean(plan.shellLint) || selectShellFiles(plan.lint.files).length > 0 || touchesShellcheckTooling(plan.lint.files)));
}

/** Does the plan lint any eligible Python file, Ruff config, or Ruff tooling? A full plan lints them all. */
export function pythonLintSelected(plan) {
  return plan.lint.mode === 'full'
    || (plan.lint.mode === 'files' && (selectPythonFiles(plan.lint.files).length > 0 || touchesRuffConfig(plan.lint.files) || touchesRuffTooling(plan.lint.files)));
}

/** The command that runs exactly these client suites from the client workspace. */
function clientSuiteCommand(files) {
  return `cd client && PORTOS_TEST_MEMO=off npx --no-install vitest run --configLoader native ${files.map(file => file.slice('client/'.length)).join(' ')}`;
}

/** Why the edited client browser suites cannot run here, or null. A probe not yet made does not block. */
function clientBrowserBlock(options, prerequisites) {
  if (options.skipBrowser) return 'skipped by --skip-browser';
  return prerequisites.clientBrowser?.ok === false ? `prerequisite missing: ${prerequisites.clientBrowser.reason}` : null;
}

/**
 * Every known CI suite omitted here, with the reason.
 *
 * Pure. A `--skip-*` flag outranks a downgraded full plan, which outranks a
 * failed prerequisite probe (`prerequisites[suite].ok === false`), so the
 * reason names the operator's own choice first. A `--full` run lists the native
 * and container jobs too: none has a local runner.
 */
export function uncoveredSuites(plan, { options = {}, downgraded = false, prerequisites = {}, platform = process.platform } = {}) {
  const flags = { db: options.skipDb, browser: options.skipBrowser, build: options.skipBuild, smoke: options.skipSmoke };
  const uncovered = [];
  for (const suite of ['build', 'smoke', 'browser', 'db']) {
    if (!suiteSelected(plan, suite)) continue;
    let reason = null;
    if (flags[suite]) reason = `skipped by --skip-${suite}`;
    else if (downgraded) reason = 'local focused mode; hosted CI determines coverage (opt in locally with --full)';
    else if (prerequisites[suite]?.ok === false) {
      const { reason: detail, category } = prerequisites[suite];
      const probeOnly = category === 'probe-failed';
      reason = probeOnly ? `probe failed: ${detail}` : `prerequisite missing: ${detail}`;
      // Only the probe-failed category swaps the remedy: a genuinely absent tool keeps its install advice.
      uncovered.push({ suite, reason, ...(category ? { category } : {}), remedy: probeOnly ? PROBE_FAILED_REMEDY : UNCOVERED_SUITES[suite] });
      continue;
    }
    if (reason) uncovered.push({ suite, reason, remedy: UNCOVERED_SUITES[suite] });
  }
  if (workflowLintSelected(plan) && !options.skipLint && prerequisites.actionlint?.ok === false) {
    uncovered.push({ suite: 'actionlint', reason: `prerequisite missing: ${prerequisites.actionlint.reason}`, remedy: UNCOVERED_SUITES.actionlint });
  }
  if (shellLintSelected(plan) && !options.skipLint && prerequisites.shellcheck?.ok === false) {
    uncovered.push({ suite: 'shellcheck', reason: `prerequisite missing: ${prerequisites.shellcheck.reason}`, remedy: UNCOVERED_SUITES.shellcheck });
  }
  if (pythonLintSelected(plan) && !options.skipLint && prerequisites.ruff?.ok === false) {
    uncovered.push({ suite: 'ruff', reason: `prerequisite missing: ${prerequisites.ruff.reason}`, remedy: UNCOVERED_SUITES.ruff });
  }
  const { edited = [], related = [] } = plan.clientBrowser ?? {};
  const blocked = edited.length > 0 ? clientBrowserBlock(options, prerequisites) : null;
  const unrun = [...(blocked ? edited : []), ...related];
  if (unrun.length > 0) {
    const why = blocked ?? 'matched by stem or owning page; only edited client browser suites run locally';
    uncovered.push({ suite: 'client browser suites', reason: `${why}: ${unrun.join(', ')}`,
      remedy: `run \`${clientSuiteCommand(unrun)}\` (needs Chrome); the pull request check runs them` });
  }
  if (plan.native) {
    for (const [suite, reason] of NATIVE_JOBS) uncovered.push({ suite, reason, remedy: UNCOVERED_SUITES[suite] });
  }
  if (suiteSelected(plan, 'macosNative') && platform !== 'darwin') {
    uncovered.push({ suite: 'macosNative', reason: 'requires a real macOS launchd domain', remedy: UNCOVERED_SUITES.macosNative });
  }
  for (const { source, count, hop = 1 } of plan.relatedOverflow ?? []) {
    const byName = hop === 'text' || hop === 'name';
    const reason = byName
      ? `${count} suite(s) reading ${source} as text beyond the ${RELATED_SUITE_CAP}-per-file cap`
      : hop === 2
      ? `${count} suite(s) two imports away from ${source} beyond the ${RELATED_SUITE_CAP}-per-source and ${SECOND_HOP_RUN_CAP}-per-run caps`
      : `${count} suite(s) referencing ${source} beyond the ${RELATED_SUITE_CAP}-suite cap`;
    const remedy = byName
      ? 'run the suites that spell it directly with `server/node_modules/.bin/vitest run --configLoader native <files>`; CI runs them'
      : `run \`${relatedCommand(source)}\` to run the dropped suites that import it (Vitest does not follow a suite that only mocks it); \`main\` runs them all after the merge`;
    uncovered.push({ suite: 'related tests', reason, remedy });
  }
  return uncovered;
}

/**
 * Plan lines for the cross-workspace browser selection CI consumes
 * (`browser_files`). The local stage runs the smoke profile; the `[fidelity]` cases
 * run in hosted CI on nightly, release and dispatched runs, and locally on request.
 */
export function describeBrowserSelection(files, { edited = [], related = [], inClientStage = false } = {}) {
  const client = [...edited, ...related];
  // A CI-planned client stage picks its own browser suites, so "none" would be a claim nobody checked.
  if (files.length === 0 && client.length === 0) {
    return [inClientStage
      ? 'ℹ️ Browser suites: no cross-workspace suite selected; the client tests stage runs any client browser suite it selects.'
      : 'ℹ️ Browser suites: none selected.'];
  }
  const lines = [files.length > 0
    ? `ℹ️ Browser suites: ${files.length} selected (${files.join(', ')}).`
    : 'ℹ️ Browser suites: no cross-workspace suite selected.'];
  if (needsBrowserFidelity(files)) {
    lines.push('ℹ️ Fidelity cases are selected: CI runs them nightly and on the release PR,'
      + ' not on this PR. To check them now, run `node scripts/browser-fidelity.js --pr NUMBER`.');
  }
  if (client.length > 0) lines.push(`ℹ️ Client browser suites: ${client.length} matched (${client.join(', ')}).`);
  return lines;
}

/** Human spelling of a stage's command for plan output. */
export function describeStageCommand(stage) {
  if (stage.command) return [stage.command, ...stage.args].join(' ');
  return stage.npm ? `npm ${stage.npm.join(' ')}` : `node scripts/${stage.script}${stage.args.length ? ` ${stage.args.join(' ')}` : ''}`;
}

/**
 * The ordered stages to run for a plan, each a spawnable command.
 *
 * Pure, so the plan -> stage mapping is testable without spawning anything.
 * The hidden-content scan and import case check always run first, even if lint/tests select no
 * work. Repository hygiene follows them unless `hygiene` is false (a focused diff it cannot affect). In full mode, structural guards precede CI's dependency order:
 * lint, unit tests, the client build and its bundle pin, the boot smoke, the browser suites, and the DB suite
 * last and alone. `skip` holds the suites that stay with CI
 * (see `uncoveredSuites`); `databaseEnv` is the pinned `portos_test`
 * environment from scripts/lib/pregateResources.js.
 */
export function resolvePlanStages(plan, { skipLint = false, baseSha, skip = {}, databaseEnv = {}, guardPlan = null, shareGuardSlot = false, hygiene = true, runClientBrowser = true, platform = process.platform } = {}) {
  const base = baseSha ? { CI_BASE_SHA: baseSha } : {};
  const stages = [{
    name: 'hidden-content scan',
    suite: 'scan',
    script: 'scan-diff-hidden-content.js',
    args: ['--base', baseSha, '--worktree'],
    env: {},
  }, {
    name: 'import case check',
    suite: 'importCase',
    script: 'check-import-case.js',
    args: [...(baseSha ? ['--base', baseSha] : []), '--worktree'],
    env: {},
  }];
  // Slotted on macOS so concurrent worktree pregates queue their 6-thread scans.
  if (hygiene) {
    stages.push({
      name: 'repository hygiene',
      suite: 'hygiene',
      sharedTestSlot: shareGuardSlot,
      script: 'repo-health-audit.js',
      args: ['--section', 'hygiene', '--fail-on', 'unreferenced'],
      env: {},
    });
  }

  const guardedFiles = { server: new Set(), client: new Set() };
  // Single owner of each unit scope's env: guards, scoped runs and every full
  // shard share it, so a re-run can never drift into a different memo key.
  // CI_SHARD is cleared so an inherited value can only slice a stage that
  // sets it below.
  const scopeEnv = { server: { PORTOS_CI_BROWSER_OWNER: 'unit', PORTOS_TEST_QUIET: '1', CI_SHARD: undefined }, client: { CI_SHARD: undefined } };
  if (guardPlan) {
    for (const scope of ['server', 'client']) {
      const selected = plan[scope];
      const files = selected.mode === 'skip' ? [] : guardPlan[scope].files
        .filter(file => selected.mode === 'full' || selected.files.includes(file));
      if (files.length === 0) continue;
      files.forEach(file => guardedFiles[scope].add(file));
      stages.push({
        name: `${scope} structural guards`, suite: scope, guard: true, files,
        sharedTestSlot: shareGuardSlot && files.some(file => SHARED_SLOT_GUARD_RUNNERS.includes(file)),
        script: 'run-ci-tests.js', args: [scope],
        env: { ...scopeEnv[scope], ...base, CI_TEST_MODE: 'files', CI_TEST_FILES: JSON.stringify(files) },
      });
    }
  }

  if (!skipLint && plan.lint.mode !== 'skip') {
    stages.push({
      name: 'client/server lint',
      suite: 'lint',
      script: 'run-ci-lint.js',
      args: [],
      env: { CI_LINT_MODE: plan.lint.mode, CI_LINT_FILES: JSON.stringify(plan.lint.files) },
    });
  }

  if (!skipLint && !skip.actionlint && workflowLintSelected(plan)) {
    stages.push({
      name: 'workflow lint (actionlint)',
      suite: 'actionlint',
      script: 'run-actionlint.js',
      args: [],
      env: { CI_LINT_MODE: plan.lint.mode, CI_LINT_FILES: JSON.stringify(plan.lint.files) },
    });
  }

  if (!skipLint && !skip.shellcheck && shellLintSelected(plan)) {
    stages.push({
      name: 'shell lint (shellcheck)',
      suite: 'shellcheck',
      script: 'run-shellcheck.js',
      args: [],
      env: { CI_LINT_MODE: plan.lint.mode, CI_LINT_FILES: JSON.stringify(plan.lint.files) },
    });
  }

  if (!skipLint && !skip.ruff && pythonLintSelected(plan)) {
    stages.push({
      name: 'python lint (ruff)',
      suite: 'ruff',
      script: 'run-ruff.js',
      args: [],
      env: { CI_LINT_MODE: plan.lint.mode, CI_LINT_FILES: JSON.stringify(plan.lint.files) },
    });
  }

  // Same env the Linux unit jobs set: the registered browser suites belong to
  // the browser stage below, and passing output stays signal-dense.
  ['server', 'client'].forEach((scope) => {
    const scoped = plan[scope];
    if (scoped.mode === 'skip') return;
    // Exact local file plans already ran these guards above. Do not depend on
    // the memo to suppress a second invocation of tree-scanning tests. A full
    // plan keeps its original selection and CI semantics.
    const files = scoped.mode === 'files'
      ? scoped.files.filter(file => !guardedFiles[scope].has(file))
      : scoped.files;
    if (scoped.mode === 'files' && files.length === 0) return;
    const stage = {
      name: `${scope} tests`,
      suite: scope,
      script: 'run-ci-tests.js',
      args: [scope],
      files,
      env: {
        ...scopeEnv[scope],
        CI_TEST_MODE: scoped.mode,
        CI_TEST_FILES: JSON.stringify(files),
        // Same base the planner just used. The import-growth guard fails
        // closed without it; omitting it here would make pregate compare
        // against a different ref than CI.
        ...base,
      },
    };
    // A full plan runs CI's documented shard split one shard at a time so a
    // late failure keeps the earlier shards' official memo entries. Sequential
    // stages also keep one writer per workspace's Vitest dependency record.
    const count = scoped.mode === 'full' ? FULL_SUITE_SHARDS[scope] : 1;
    if (count <= 1) {
      stages.push(stage);
      return;
    }
    for (let index = 1; index <= count; index += 1) {
      stages.push({ ...stage, name: `${stage.name} (shard ${index}/${count})`, env: { ...stage.env, CI_SHARD: `${index}/${count}` } });
    }
  });

  // A real Mac can prove the same launchd boundary as the hosted job. Never
  // use a memoized result or an inherited shard for this live native proof.
  if (plan.macosNative && platform === 'darwin' && !skip.macosNative) {
    stages.push(
      { name: 'macOS launchd probe', suite: 'macosNative', command: 'python3',
        args: ['-I', 'server/lib/darwinAgentSupervisor.py', '--probe'], env: {} },
      { name: 'macOS native supervision tests', suite: 'macosNative',
        npm: ['test', '--prefix', 'server', '--', '--run', ...MACOS_NATIVE_TESTS.map(file => file.slice('server/'.length))],
        args: [], env: { PORTOS_TEST_MEMO: 'off', CI_SHARD: undefined } },
    );
  }

  // The focused client selection never holds a real-Chromium suite; an edited one runs here.
  const editedBrowser = plan.clientBrowser?.edited ?? [];
  if (runClientBrowser && editedBrowser.length > 0) {
    stages.push({
      name: 'edited client browser suites',
      suite: 'clientBrowser',
      script: 'run-ci-tests.js',
      args: ['client'],
      files: editedBrowser,
      env: { CI_TEST_MODE: 'files', CI_TEST_FILES: JSON.stringify(editedBrowser), CI_SHARD: undefined, ...base },
    });
  }

  if (plan.build && !skip.build) {
    stages.push({ name: 'client build', suite: 'build', npm: ['run', 'build', '--prefix', 'client'], args: [], env: {} });
  }

  if (plan.smoke && !skip.smoke) {
    stages.push({ name: 'boot smoke', suite: 'smoke', script: 'smoke-boot.js', args: [], env: {} });
  }

  if (suiteSelected(plan, 'browser') && !skip.browser) {
    stages.push({
      name: 'browser suites',
      suite: 'browser',
      script: 'run-ci-tests.js',
      args: ['server'],
      env: {
        CI_TEST_MODE: 'files',
        CI_TEST_FILES: JSON.stringify(plan.browser.files),
        // The guards fail closed instead of skipping.
        PORTOS_BROWSER_TEST_PROFILE: 'smoke',
        PORTOS_REQUIRE_BROWSER_SUITES: '1',
        PORTOS_TEST_QUIET: '1',
        CI_SHARD: undefined,
        ...base,
      },
    });
  }

  if (plan.db && !skip.db) {
    stages.push(
      { name: 'DB provision (portos_test)', suite: 'db', npm: ['run', 'setup:db:test', '--prefix', 'server'], args: [], env: databaseEnv },
      { name: 'DB suite (portos_test)', suite: 'db', npm: ['run', 'test:db:ci', '--prefix', 'server'], args: [], env: databaseEnv },
    );
  }

  return stages;
}

const formatDuration = (ms) => (ms >= 60_000 ? `${(ms / 60_000).toFixed(1)}m` : `${(ms / 1000).toFixed(1)}s`);

export function announceUncovered(uncovered, focused) {
  const prefix = focused ? 'Hosted CI may also run' : 'CI will also run';
  uncovered.forEach(({ suite, reason, remedy }) => {
    console.log(`ℹ️ ${prefix}: ${suite} — not run here (${reason}); ${remedy}`);
  });
}

/** Probe what the selected resource suites need; a failed probe keeps that suite with CI. */
async function probeResourceSuites(plan, { options, downgraded }, repoRoot) {
  const prerequisites = {};
  let databaseEnv = {};
  const wants = (suite, flag) => suiteSelected(plan, suite) && !flag && !downgraded;
  const wantsDb = wants('db', options.skipDb);
  const wantsBrowser = wants('browser', options.skipBrowser);
  if (!wantsDb && !wantsBrowser) return { prerequisites, databaseEnv };
  // Reaches `pg`, `playwright-core` and server modules: loaded only when needed.
  const resources = await import('./pregateResources.js');
  if (wantsDb) {
    databaseEnv = resources.resolveTestDatabaseStageEnv(repoRoot, process.env);
    prerequisites.db = await resources.probeTestDatabase(databaseEnv, { repoRoot });
    if (prerequisites.db.ok) {
      console.log(`🗄️ Test database ${prerequisites.db.endpoint} ${prerequisites.db.provision ? 'will be provisioned' : 'is reachable'}.`);
    } else {
      console.warn(`⏭️ Test database ${prerequisites.db.endpoint}: ${prerequisites.db.reason}.`);
    }
  }
  if (wantsBrowser) {
    prerequisites.browser = await resources.probeBrowserPrerequisites(plan.browser.files, { repoRoot });
    if (!prerequisites.browser.ok) console.warn(`⏭️ Browser suites: ${prerequisites.browser.reason}.`);
  }
  return { prerequisites, databaseEnv };
}

/**
 * Return the failure line and process exit code, or null when the stage
 * passed. Exit codes are 128 + signal for cancellation and
 * child signals, otherwise the stage status (1 when unavailable).
 */
function stageOutcomeVerdict(name, outcome, duration) {
  if (outcome.interrupted) {
    return {
      failure: outcome.settled
        ? `❌ Pregate incomplete: stage="${name}" cancelled by ${outcome.interrupted}; its process group has exited.`
        : `❌ Pregate incomplete: stage="${name}" cancelled by ${outcome.interrupted}; owned process group settlement unverified (${outcome.reason}).`,
      exitCode: 128 + constants.signals[outcome.interrupted],
    };
  }
  if (outcome.unsettled) {
    return { failure: `❌ ${name} left processes in its group that could not be stopped (${outcome.unsettled}).`, exitCode: 1 };
  }
  if (outcome.error) {
    return { failure: `❌ ${name} could not start: ${outcome.error.message}`, exitCode: 1 };
  }
  if (outcome.signal) {
    return {
      failure: `❌ Pregate incomplete: stage="${name}" owner_pid=${process.pid} child_pid=${outcome.pid} child_signal=${outcome.signal}.`,
      exitCode: constants.signals[outcome.signal] ? 128 + constants.signals[outcome.signal] : 1,
    };
  }
  if (outcome.status !== 0) {
    return {
      failure: `❌ ${name} failed after ${duration} — fix it before pushing (CI would fail the same way).`,
      exitCode: outcome.status ?? 1,
    };
  }
  return null;
}

/** Stages for the suites that stay here, with actions for covered prerequisites. */
export function planPregateStages(plan, { options, downgraded, baseSha, guardPlan, hygiene = true }, prerequisites = {}, databaseEnv = {}) {
  // actionlint, shellcheck and ruff are local tool probes, not resource suites: they need no Chrome or DB.
  const { actionlint = !options.skipLint && !options.guardsOnly && workflowLintSelected(plan) ? probeActionlint() : null } = prerequisites;
  // probeActionlint() already verified `shellcheck --version` on PATH when it succeeded.
  const reusedShellcheck = actionlint?.ok && !process.env.SHELLCHECK_BIN
    ? { ok: true, bin: 'shellcheck', version: actionlint.shellcheckVersion ?? null }
    : null;
  const {
    shellcheck = !options.skipLint && !options.guardsOnly && shellLintSelected(plan)
      ? (reusedShellcheck ?? probeShellcheck())
      : null,
  } = prerequisites;
  const { ruff = !options.skipLint && !options.guardsOnly && pythonLintSelected(plan) ? probeRuff() : null } = prerequisites;
  // A client browser suite skips itself without Chrome, so a missing one must be reported, not passed.
  const { clientBrowser = !options.skipBrowser && plan.clientBrowser?.edited?.length
    ? (resolveTestChrome() ? { ok: true } : { ok: false, reason: 'Chrome not found (set CHROME_PATH)' })
    : null } = prerequisites;
  const probed = { ...prerequisites, actionlint, shellcheck, ruff, clientBrowser };
  const uncovered = uncoveredSuites(plan, { options, downgraded, prerequisites: probed });
  const skip = Object.fromEntries(uncovered.map(({ suite }) => [suite, true]));
  const shareGuardSlot = process.platform === 'darwin' && !process.env.CI;
  // Give the filesystem-heavy aggregate runners their own stage in ordinary
  // local plans; it holds only the ones the plan selected. The existing
  // exact-file split removes them from the later unit stage.
  const localGuardPlan = shareGuardSlot
    ? { server: { files: [...SHARED_SLOT_GUARD_RUNNERS] }, client: { files: [] } }
    : null;
  const stages = resolvePlanStages(plan, { skipLint: options.skipLint, baseSha, skip, databaseEnv,
    guardPlan: options.full ? guardPlan : localGuardPlan, shareGuardSlot, hygiene,
    runClientBrowser: clientBrowserBlock(options, probed) === null });
  if (actionlint?.ok) {
    const stage = stages.find(({ suite }) => suite === 'actionlint');
    if (stage) stage.env.PORTOS_PREGATE_ACTIONLINT_BIN = actionlint.bin;
  }
  if (shellcheck?.ok) {
    const stage = stages.find(({ suite }) => suite === 'shellcheck');
    if (stage) {
      stage.env.PORTOS_PREGATE_SHELLCHECK_BIN = shellcheck.bin;
      stage.env.PORTOS_PREGATE_SHELLCHECK_VERSION = shellcheck.version ?? '';
    }
  }
  if (ruff?.ok) {
    const stage = stages.find(({ suite }) => suite === 'ruff');
    if (stage) stage.env.PORTOS_PREGATE_RUFF_BIN = ruff.bin;
  }
  return { uncovered, actionlint, shellcheck, ruff, stages: options.guardsOnly
    ? stages.filter(stage => stage.suite === 'server' || stage.suite === 'client')
      .map(stage => ({ ...stage, env: { ...stage.env, PORTOS_TEST_MEMO: 'off' } }))
    : stages };
}

const stageResult = (stage) => ({ ...stage, status: 'not-run' });

async function runStageBatch(results, { owner, initialHashError, repoRoot, commonDir }) {
  for (const result of results) {
    if (owner.signal || (initialHashError && result.suite !== 'scan')) break;
    console.log(`▶️ ${result.name}`);
    const started = Date.now();
    const outcome = await runStage(result, owner, repoRoot, commonDir);
    if (!outcome) break;
    const duration = formatDuration(Date.now() - started);
    const verdict = stageOutcomeVerdict(result.name, outcome, duration);
    if (verdict) return verdict;
    result.status = 'passed';
    console.log(`✔️ ${result.name} passed in ${duration}.`);
  }
  return null;
}

export async function runPregateStages(plan, stagePlanOptions, initialStages, runOptions) {
  const { owner, initialHashError, repoRoot } = runOptions;
  const { downgraded } = stagePlanOptions;
  const initialResults = initialStages.stages.map(stageResult);
  const firstDeferred = initialResults.findIndex((result) => !result.guard && result.suite !== 'scan' && result.suite !== 'importCase' && result.suite !== 'hygiene');

  // Even prerequisite probes may start Chrome. Defer them until every early
  // guard has passed, retaining not-run resource stages on an early failure.
  const early = firstDeferred === -1 ? initialResults : initialResults.slice(0, firstDeferred);
  const earlyVerdict = await runStageBatch(early, runOptions);
  if (firstDeferred === -1 || earlyVerdict || owner.signal || initialHashError) {
    return { results: initialResults, uncovered: initialStages.uncovered, verdict: earlyVerdict };
  }

  const { prerequisites, databaseEnv } = await probeResourceSuites(plan, stagePlanOptions, repoRoot);
  const { uncovered, stages } = planPregateStages(plan, stagePlanOptions, {
    ...prerequisites, actionlint: initialStages.actionlint, shellcheck: initialStages.shellcheck, ruff: initialStages.ruff,
  }, databaseEnv);
  announceUncovered(uncovered, downgraded);
  const deferred = stages.slice(firstDeferred).map(stageResult);
  const verdict = await runStageBatch(deferred, runOptions);
  return { results: [...early, ...deferred], uncovered, verdict };
}
