/**
 * Shard sizing and GitHub output of a CI plan: matrices, per-suite reasons, step outputs and the step summary.
 *
 * Builtins only: the planner runs before `npm ci`.
 */

import { writeStepOutput, writeStepSummary } from './githubOutput.js';
import { selectWorkflowFiles, touchesActionlintTooling } from './actionlint.js';
import { selectShellFiles, touchesShellcheckTooling } from './shellcheck.js';
import { selectPythonFiles, touchesRuffConfig, touchesRuffTooling } from './ruff.js';
import { jsLintSelected } from './serverLintSurface.js';
import { FULL_BROWSER_SHARD_COUNT } from './browserSuites.js';
import { WINDOWS_CONTRACT_TESTS } from './ciPlanRules.js';

// Test files one server runner takes. A pull request fills its plan with the nearest tests up to
// this number; only its own tests can exceed it, and then the suite takes its whole matrix.
export const MAX_TARGETED_TEST_FILES = 125;
// The DB suite runs one file at a time, about a second each, so a pull request takes fewer of them.
export const PR_DB_TEST_FILES = 30;
// A client runner's cold-memo cost is about 0.4s per file including overhead (#16805 measurements),
// so one runner absorbs 400 of them. Fanning out earlier adds runner starts and memo restores.
export const CLIENT_FANOUT_TEST_FILES = 400;

// Parallel runners per test job for a complete suite. Decided here rather than in
// ci.yml because a job-level `if` cannot read the matrix context, so the
// planner emits the matrix for scoped plans too. Sizing rationale:
// docs/internal/GITHUB_ACTIONS.md#full-suite-sharding.
export const FULL_SUITE_SHARDS = { server: 4, client: 6, browser: FULL_BROWSER_SHARD_COUNT };
// Outside the complete matrix the client suite takes three shards: a pull request leaves the
// real-Chromium suites out, and `main` runs only those whose files a merge touched. After an edit
// to widely used client code that is most of them, and two shards took 4 to 5 minutes longer.
export const PR_CLIENT_SHARDS = 3;

/** Matrix values of `count` runners. */
export const shardIndexes = (count) => Array.from({ length: count }, (_, index) => index + 1);

const runnerFanOutCap = (runner) => (runner === 'client' ? CLIENT_FANOUT_TEST_FILES : MAX_TARGETED_TEST_FILES);

/**
 * Runners for the plan's `server` or `client` suite: its matrix for a complete suite or a selection over one
 * runner's cap, else one. The runner slices the selection itself and never hands Vitest `--shard`, so a shard
 * whose slice is empty exits green.
 */
export const runnerShardCount = (runner, plan) => {
  const { mode, files } = plan[runner];
  if (mode !== 'full' && files.length <= runnerFanOutCap(runner)) return 1;
  return runner === 'client' && !plan.native ? PR_CLIENT_SHARDS : FULL_SUITE_SHARDS[runner];
};

/** Why each job runs or does not, for the step summary. */
export function suiteReasonsFor(plan) {
  const full = `full matrix: ${plan.reason}`;
  const suite = (runner, selected) => {
    const { mode, files } = plan[runner];
    if (mode === 'skip') return `skipped: no ${runner}-impacting source changed`;
    if (mode === 'full') return full;
    // A selection spread over several shards says why, so the summary never reads as a full run.
    const shards = runnerShardCount(runner, plan);
    return shards === 1 ? selected
      : `${selected}; ${files.length} selected test files exceed the ${runnerFanOutCap(runner)}-file cap, sharded ${shards} ways`;
  };
  const job = (runs, selected, skipped) => (runs ? (plan.full ? full : selected) : `skipped: ${skipped}`);
  return {
    server: suite('server', 'always-run cross-install and repository guards'),
    client: suite('client', plan.build ? 'client-impacting source changed' : 'client test and contract coverage selected'),
    db: job(plan.db, 'database-risk source changed', 'no database-risk source changed'),
    lint: job(plan.lint.mode !== 'skip', 'changed lintable source', 'no changed source needs linting'),
    hygiene: job(plan.hygiene, 'scanned workspace changed', 'no scanned workspace changed'),
    build: job(plan.build, 'client-impacting source changed', 'no client-impacting source changed'),
    smoke: job(plan.smoke, 'server-impacting source changed', 'no server-impacting source changed'),
    native: plan.native ? full : 'skipped: browser, native and container jobs run on the schedule and for releases (docs/TESTING_STRATEGY.md)',
  };
}

/**
 * The impact job's `plan` output. Jobs read a decision as
 * `fromJSON(needs.impact.outputs.plan).<key>`, so values keep their JSON types:
 * booleans are compared bare (`== 'true'` would never match a boolean after
 * fromJSON) and file lists arrive as arrays, which a step hands to a script
 * with `toJSON(...)`. scripts/ci-test-plan.test.js fails when ci.yml reads a
 * key this object does not have.
 */
export function githubPlanOutput(plan) {
  return {
    full: plan.full,
    // Every job of the full tier: native, container, Node-minimum and real-browser.
    native: plan.native,
    release_version_changed: plan.releaseVersionChanged,
    // Rendered into the step summary's inline code span.
    reason: plan.reason.replace(/[`<>\r\n]+/g, ' '),
    server_mode: plan.server.mode,
    server_files: plan.server.files,
    client_mode: plan.client.mode,
    client_files: plan.client.files,
    skip_client_browser: plan.skipClientBrowser,
    browser_files: plan.browserFiles,
    windows_files: plan.windowsFiles,
    db: plan.db,
    // A pull request names its DB files; every other plan runs the whole DB suite.
    db_mode: plan.dbFiles ? 'files' : 'full',
    db_files: plan.dbFiles ?? [],
    db_live_restore: plan.dbLiveRestore,
    lint_mode: plan.lint.mode,
    lint_files: plan.lint.files,
    js_lint: jsLintSelected(plan),
    workflow_lint: plan.lint.mode === 'full'
      || (plan.lint.mode === 'files' && (selectWorkflowFiles(plan.lint.files).length > 0 || touchesActionlintTooling(plan.lint.files))),
    shell_lint: plan.lint.mode === 'full'
      || (plan.lint.mode === 'files' && (Boolean(plan.shellLint) || selectShellFiles(plan.lint.files).length > 0 || touchesShellcheckTooling(plan.lint.files))),
    python_lint: plan.lint.mode === 'full'
      || (plan.lint.mode === 'files' && (selectPythonFiles(plan.lint.files).length > 0 || touchesRuffConfig(plan.lint.files) || touchesRuffTooling(plan.lint.files))),
    hygiene: plan.hygiene,
    build: plan.build,
    smoke: plan.smoke,
    slashdo: plan.slashdo,
    suite_reasons: plan.suiteReasons,
  };
}

/** The impact job's step summary for one plan; `gatedBaseSha` is a push's last green run, if any. */
export function formatPlanSummary(output, shards, gatedBaseSha) {
  const value = (v) => (typeof v === 'string' ? v : JSON.stringify(v));
  const code = (v) => `\`${value(v)}\``;
  return [
    '### CI impact plan',
    '',
    `- Reason: ${code(output.reason)}`,
    `- Server tests: ${code(output.server_mode)} (shards ${code(shards.server)})`,
    `- Client tests: ${code(output.client_mode)} (shards ${code(shards.client)}${output.skip_client_browser ? ', happy-dom only' : ''})`,
    `- DB tests: ${code(output.db)}${output.db && output.db_mode === 'files' ? ` (${output.db_files.length} files)` : ''}`,
    `- Live pg_dump restore: ${code(output.db_live_restore)}`,
    `- JS lint: ${code(output.js_lint)}${output.lint_mode !== 'skip' ? ` (mode ${code(output.lint_mode)})` : ''}`,
    `- Repository hygiene: ${code(output.hygiene)}`,
    `- Client build: ${code(output.build)}`,
    `- Server smoke: ${code(output.smoke)}`,
    `- Slashdo submodule: ${code(output.slashdo)}`,
    `- Browser, native and container jobs: ${code(output.native)}${output.native ? ` (browser shards ${code(shards.browser)})` : ''}`,
    `- Compared with the last green main run: ${code(gatedBaseSha || 'none')}`,
    `- Suite selection reasons: ${code(output.suite_reasons)}`,
  ].join('\n');
}

export function emitGitHubPlan(plan, { gatedBaseSha } = {}) {
  if (plan.native) {
    const missing = WINDOWS_CONTRACT_TESTS.filter((path) => !plan.windowsFiles.includes(path));
    if (missing.length > 0) throw new Error(`Windows native contract inventory is missing: ${missing.join(', ')}`);
  }
  const output = githubPlanOutput(plan);
  writeStepOutput('plan', JSON.stringify(output));
  // Separate outputs because `strategy.matrix` needs a bare JSON array: each
  // leaf job's matrix is `fromJSON(needs.impact.outputs.<suite>_shards)`.
  const { server, client, browser } = plan.shards;
  writeStepOutput('server_shards', JSON.stringify(server));
  writeStepOutput('client_shards', JSON.stringify(client));
  writeStepOutput('browser_shards', JSON.stringify(browser));
  writeStepOutput('browser_shard_count', String(browser.length));
  writeStepSummary(formatPlanSummary(output, plan.shards, gatedBaseSha));
  console.log(JSON.stringify({
    ...output,
    server_shards: server,
    client_shards: client,
    browser_shards: browser,
    browser_shard_count: browser.length,
    changed_files: plan.changedFiles,
  }, null, 2));
}
