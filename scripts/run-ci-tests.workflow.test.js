import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readCiJobs } from './lib/ciWorkflowJobs.js';
import { workflowJobs } from './lib/workflowJobs.js';

const WORKFLOW = readFileSync(join(import.meta.dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');

describe('ci.yml shard wiring', () => {
  // Composite actions expanded: these contracts hold for the steps GitHub runs.
  const CI_JOBS = readCiJobs();

  const runners = Object.entries(CI_JOBS).filter(([, body]) => /(?:run|watch)-ci-tests\.js/.test(body));

  it('uses one shard selection and only restores the CTC NumPy cache on pull requests', () => {
    const steps = workflowJobs(WORKFLOW).server.split(/^ {6}- name: /m).slice(1);
    const ctc = steps.filter(step => /^(Check tool-gated test selection|(?:Restore|Cache) CTC numpy virtualenv|Provide numpy for the CTC Viterbi tests)\n/.test(step));
    expect(ctc).toHaveLength(4);
    const [select, restore, cache, install] = ctc;
    expect(select).toContain('id: tool-selection\n');
    expect(select).toContain('run: node scripts/run-ci-tests.js server --check-tools');
    // The check plans against the restored memo under the test step's keyed environment.
    const names = steps.map(step => step.split('\n')[0]);
    expect(names.indexOf('Restore the test memo')).toBeLessThan(names.indexOf('Check tool-gated test selection'));
    const testStep = steps.find(step => step.startsWith('Run server tests\n'));
    for (const name of ['PORTOS_TEST_MEMO_DIR', 'CI_EXPECT_SLASHDO_SUBMODULE', 'PORTOS_TEST_QUIET']) {
      const line = testStep.split('\n').find(text => text.trim().startsWith(`${name}:`));
      expect(line, name).toBeTruthy();
      expect(select).toContain(line);
    }
    for (const step of [restore, cache, install]) expect(step).toContain("if: steps.tool-selection.outputs.numpy == 'true'");
    // ffmpeg installs only where the selection reaches a suite that needs it, and before that suite runs.
    const ffmpeg = steps.find(step => step.startsWith('Install audio verification tools\n'));
    expect(ffmpeg).toContain("if: steps.tool-selection.outputs.ffmpeg == 'true'");
    expect(ffmpeg).toContain('uses: ./.github/actions/db-tools');
    expect(ffmpeg).toContain("include-postgres: 'false'");
    expect(ffmpeg).not.toContain('continue-on-error');
    expect(names.indexOf('Install audio verification tools')).toBeLessThan(names.indexOf('Run server tests'));
    expect(testStep).toContain("CI_EXPECT_FFMPEG: 'true'");
    expect(workflowJobs(WORKFLOW).database).toContain("CI_EXPECT_FFMPEG: 'true'");
    expect(restore).toContain("&& (github.event_name == 'pull_request' || github.ref != format('refs/heads/{0}', github.event.repository.default_branch))");
    expect(restore).toContain('uses: actions/cache/restore@');
    expect(cache).toContain("&& github.event_name != 'pull_request' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)");
    expect(cache).toContain('uses: actions/cache@');
    expect(restore.split('with:\n')[1].trim()).toBe(cache.split('with:\n')[1].trim());
    expect(cache).toContain("hashFiles('scripts/ml/requirements/requirements-lyric-align.lock.txt', 'scripts/ml/requirements/requirements-wan22-cuda-linux.lock.txt')");
    expect(cache).not.toContain('requirements-acestep-mlx.txt');
    expect(install).toContain('steps.ctc-venv-restore.outputs.cache-hit || steps.ctc-venv-cache.outputs.cache-hit');
    expect(install).toContain("-I -c 'import numpy, PIL'");
    expect(install).toContain('CI_EXPECT_NUMPY_PYTHON=true');
    // Both packages install from hashed lock stanzas, never a bare name or pin.
    expect(install).toContain('stanza numpy scripts/ml/requirements/requirements-lyric-align.lock.txt');
    expect(install).toContain('stanza pillow scripts/ml/requirements/requirements-wan22-cuda-linux.lock.txt');
    expect(install.match(/pip install/g)).toHaveLength(1);
    expect(install).toContain('--require-hashes --no-deps --only-binary :all: -r');
    expect(install).not.toContain('pip install --quiet "$pin"');
  });

  it('builds the primary unit matrices from the planner and hands each slice to the runner', () => {
    expect(runners.map(([id]) => id).sort()).toEqual(['browser', 'client', 'database', 'server', 'windows-server']);
    // Browser ownership has its own balanced canonical partition below.
    for (const [id, body] of runners.filter(([id]) => id === 'server' || id === 'client')) {
      // The fan-out is decided by the impact job, never hardcoded here: a
      // scoped plan must collapse to one runner, and a job-level `if` cannot
      // read `matrix` to skip the extra shards itself.
      expect(body, id).toMatch(/shard: \$\{\{ fromJSON\(needs\.impact\.outputs\.\w+_shards\) \}\}/);
      expect(body, id).toContain('CI_SHARD: ${{ matrix.shard }}/${{ strategy.job-total }}');
      // Shards race to save one immutable cache entry; without the shard in
      // the key the winner's 1/n of the transform artifacts is all that persists.
      expect(body, id).toMatch(/key: vitest-\w+-\$\{\{ runner\.os \}\}-\$\{\{ hashFiles\((?:(?!\}\}).)+\) \}\}-\$\{\{ (?:(?!\}\}).)*hashFiles\((?:(?!\}\}).)+\) \}\}-\$\{\{ matrix\.shard \}\}of\$\{\{ strategy\.job-total \}\}/);
    }
  });

  it('runs one Windows job when the planner selects native contracts', () => {
    const job = CI_JOBS['windows-server'];
    expect(job).toContain('if: fromJSON(needs.impact.outputs.plan).windows\n');
    expect(job).not.toMatch(/^ {4}strategy:/m);
    expect(job).toContain('CI_TEST_MODE: files');
    expect(job).toContain('CI_TEST_FILES: ${{ toJSON(fromJSON(needs.impact.outputs.plan).windows_files) }}');
    expect(job).toContain('CI_SHARD: 1/1');
  });

  it('memoizes the serial database job through the db scope', () => {
    const body = workflowJobs(WORKFLOW).database;
    const steps = body.split(/^ {6}- name: /m).slice(1);
    const names = steps.map(step => step.split('\n')[0]);
    expect(names).toEqual([
      'Seed the checkout from the cached repository',
      'Restore the test memo', 'Check remaining DB tests', 'Restore server Vitest transforms', 'Provision test database (portos_test)',
      'Install PostgreSQL client and audio verification tools', 'Restore a real pg_dump into a scratch database',
      'Run DB-backed tests (portos_test)', 'Some tests passed only when run again', 'Save the test memo',
    ]);
    const [, memo, plan, cache, provision, tools, restore, run, , save] = steps;
    expect(memo).toContain('uses: ./.github/actions/test-memo');
    expect(memo).toContain('partition: db');
    expect(CI_JOBS.database).toMatch(/key: test-memo-[^\n]*-db-\$\{\{ github\.run_id \}\}/);
    expect(plan).toContain('id: db-plan');
    expect(plan).toContain('run: node scripts/run-ci-tests.js db --check-remaining\n');
    expect(run).toContain('run: node scripts/run-ci-tests.js db\n');
    for (const step of [plan, run]) {
      expect(step).toContain('CI_TEST_MODE: ${{ fromJSON(needs.impact.outputs.plan).db_mode }}');
      expect(step).toContain('CI_TEST_FILES: ${{ toJSON(fromJSON(needs.impact.outputs.plan).db_files) }}');
      expect(step).toContain('PGDATABASE: portos_test');
      expect(step).toContain('PORTOS_TEST_MEMO_DIR: ${{ runner.temp }}/portos-test-memo');
      expect(step).toContain('PORTOS_CI_PREPLANNED_RUN: ${{ runner.temp }}/portos-db-run.json');
    }
    const liveRestore = 'fromJSON(needs.impact.outputs.plan).db_live_restore';
    const remaining = 'fromJSON(steps.db-plan.outputs.remaining) > 0';
    const remainingTests = `if: ${remaining}\n`;
    const dbGate = `${remaining} || ${liveRestore}\n`;
    const cacheAction = 'uses: ./.github/actions/vitest-cache';
    expect(cache).toContain(cacheAction);
    expect(body.indexOf(cacheAction)).toBe(body.lastIndexOf(cacheAction));
    expect(cache).toContain(`if: ${dbGate}`);
    expect(provision).toContain(remainingTests);
    expect(provision).not.toContain(liveRestore);
    expect(tools).toContain(`if: ${dbGate}`);
    expect(run).toContain(remainingTests);
    expect(run).not.toContain(liveRestore);
    expect(restore).toContain(`if: ${liveRestore}\n`);
    expect(save).toContain('key: ${{ steps.test-memo.outputs.key }}');
    expect(save).toContain("if: steps.db-tests.outcome == 'success' && steps.db-tests.outputs.memo-written == 'true'");
    expect(save).toContain('uses: ./.github/actions/save-test-memo');
    expect(CI_JOBS.database).toMatch(/if: github\.event_name != 'pull_request' && github\.ref == format\('refs\/heads\/\{0\}', github\.event\.repository\.default_branch\)\n(?: +#[^\n]*\n)* +continue-on-error: true\n +uses: actions\/cache\/save@/);
  });

  it('runs the planner-selected browser suites on their own job with prerequisites required (#10312)', () => {
    const body = CI_JOBS.browser;
    expect(body).toContain('if: fromJSON(needs.impact.outputs.plan).browser\n');
    const start = body.indexOf('- name: Run cross-workspace browser suites');
    expect(start).toBeGreaterThan(0);
    const step = body.slice(start, body.indexOf('- name:', start + 1));
    expect(body).toContain('name: Browser suites (${{ matrix.shard }}/${{ needs.impact.outputs.browser_shard_count }})');
    expect(body).toContain('shard: ${{ fromJSON(needs.impact.outputs.browser_shards) }}');
    expect(body).toContain('fail-fast: false');
    expect(step).toContain('CI_TEST_MODE: files');
    expect(step).toContain('CI_SHARD: ${{ matrix.shard }}/${{ needs.impact.outputs.browser_shard_count }}');
    expect(step).toContain('PORTOS_CI_BROWSER_OWNER: browser');
    expect(body).toContain('-browser-${{ matrix.shard }}of${{ needs.impact.outputs.browser_shard_count }}');
    expect(body).toContain('name: animatic-capture-diagnostics-${{ matrix.shard }}of${{ needs.impact.outputs.browser_shard_count }}');
    expect(step).toContain('CI_TEST_FILES: ${{ toJSON(fromJSON(needs.impact.outputs.plan).browser_files) }}');
    expect(step).toContain("PORTOS_REQUIRE_BROWSER_SUITES: '1'");
    // The client workspace must be installed before the suites bundle it.
    expect(body.indexOf('npm ci --prefix client')).toBeGreaterThan(0);
    expect(body.indexOf('npm ci --prefix client')).toBeLessThan(start);
    // Restore the test memo and check remaining suites before paying for db-tools or setup-client.
    const memoIndex = body.indexOf('- name: Restore the test memo');
    const planIndex = body.indexOf('- name: Check remaining browser suites');
    const toolsIndex = body.indexOf('- name: Install audio verification tools');
    const recheckIndex = body.indexOf('- name: Recheck browser suites after audio setup');
    const cacheIndex = body.indexOf('uses: ./.github/actions/vitest-cache');
    const clientIndex = body.indexOf('uses: ./.github/actions/setup-client');
    expect(memoIndex).toBeGreaterThan(0);
    expect(memoIndex).toBeLessThan(planIndex);
    expect(planIndex).toBeLessThan(toolsIndex);
    expect(toolsIndex).toBeLessThan(recheckIndex);
    expect(recheckIndex).toBeLessThan(cacheIndex);
    expect(cacheIndex).toBeLessThan(clientIndex);
    expect(clientIndex).toBeLessThan(start);
    const planStep = body.slice(planIndex, toolsIndex);
    expect(planStep).toContain('id: browser-plan');
    expect(planStep).toContain('run: node scripts/run-ci-tests.js server --check-remaining');
    expect(planStep).toContain("PORTOS_CI_BEFORE_AUDIO_SETUP: '1'");
    expect(body.slice(toolsIndex, recheckIndex)).toContain('if: fromJSON(steps.browser-plan.outputs.remaining) > 0');
    const recheckStep = body.slice(recheckIndex, cacheIndex);
    expect(recheckStep).toContain("if: steps.browser-plan.outputs.recheck == 'true'");
    expect(recheckStep).toContain('run: node scripts/run-ci-tests.js server --check-remaining');
    expect(step).toContain('PORTOS_CI_PREPLANNED_RUN: ${{ runner.temp }}/portos-browser-run.json');
    for (const name of ['PORTOS_TEST_MEMO_DIR', 'PORTOS_CI_PREPLANNED_RUN', 'CI_TEST_MODE', 'CI_SHARD', 'PORTOS_CI_BROWSER_OWNER',
      'CI_TEST_FILES', 'PORTOS_REQUIRE_BROWSER_SUITES', 'PORTOS_TEST_QUIET']) {
      const envLine = step.match(new RegExp(`^ +${name}: .+$`, 'm'))?.[0];
      expect(envLine).toBeDefined();
      expect(planStep).toContain(envLine);
      expect(recheckStep).toContain(envLine);
    }
    const gate = 'if: fromJSON(steps.browser-recheck.outputs.remaining || steps.browser-plan.outputs.remaining) > 0';
    for (const jobStep of [body.slice(cacheIndex, clientIndex), body.slice(clientIndex, start)]) {
      expect(jobStep.split('\n')[1].trim()).toBe(gate);
    }
    expect(step).toContain(gate);
  });

  it('pre-filters memo-covered browser shards in the impact job and keeps the shard count and memo lineages whole (#24522)', () => {
    const impact = CI_JOBS.impact;
    const step = (name) => {
      const start = impact.indexOf(`- name: ${name}\n`);
      expect(start, name).toBeGreaterThan(0);
      return impact.slice(start, impact.indexOf('\n      - name:', start + 1));
    };
    const names = ['Decide the browser shard pre-filter', 'Use Node.js 26.x for the browser memo keys', 'Restore the merged browser test memo',
      'Install audio verification tools for the memo check', 'Prune browser shards the memo covers'];
    const positions = ['Select affected test surfaces', ...names, 'Check server entry-point syntax'].map((name) => impact.indexOf(`- name: ${name}\n`));
    expect(positions.every((position) => position > 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));

    // Non-browser, one-shard browser and cold-timing runs skip every pre-filter step.
    const decide = step(names[0]);
    expect(decide).toContain('fromJSON(steps.plan.outputs.plan).browser && fromJSON(steps.plan.outputs.browser_shards)[1] != null');
    expect(decide).toContain("!(github.event_name == 'workflow_dispatch' && contains(fromJSON('[\"cold-smoke\",\"cold-full\"]'), inputs.browser_timing))");
    for (const name of names.slice(1)) expect(step(name), name).toContain("steps.browser-prefilter.outputs.run == 'true'");

    // Same Node line as the browser job (the memo key carries it); the memo is only read.
    const node = step(names[1]);
    expect(node).toContain('uses: actions/setup-node@');
    expect(node).toContain('node-version: 26.x');
    expect(node).toContain('package-manager-cache: false');
    const memo = step(names[2]);
    expect(memo).toContain('uses: actions/cache/restore@');
    expect(memo).toContain('key: test-memo-${{ runner.os }}-${{ runner.arch }}-browser-merged-${{ github.run_id }}');
    expect(memo).toContain('restore-keys: test-memo-${{ runner.os }}-${{ runner.arch }}-browser-merged-');
    // The only cache save left in the job is the APT writer, which the tools step below switches off.
    expect(impact.match(/uses: actions\/cache\/save@/g)).toHaveLength(1);
    expect(impact).toContain("if: inputs.save-cache == 'true' && github.event_name != 'pull_request' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch) && steps.apt-restore.outputs.cache-hit != 'true'");

    // Tools and planning only run once a memo restored; a failure of any step keeps every shard.
    const tools = step(names[3]);
    expect(tools).toContain("steps.browser-memo.outputs.cache-matched-key != ''");
    expect(tools).toContain("include-postgres: 'false'");
    expect(tools).toContain("save-cache: 'false'");
    const prune = step(names[4]);
    expect(prune).toContain("steps.browser-memo.outputs.cache-matched-key != ''");
    expect(prune).toContain('run: node scripts/ci-test-plan.js --prune-browser-shards');
    for (const name of names.slice(1)) expect(step(name), name).toContain('continue-on-error: true');

    // The planning env is the browser test step's keyed environment and profile, plus the Full CI Gate eligibility.
    const test = CI_JOBS.browser.slice(CI_JOBS.browser.indexOf('- name: Run cross-workspace browser suites'));
    for (const name of ['PORTOS_TEST_MEMO_DIR', 'PORTOS_CI_BROWSER_OWNER', 'PORTOS_REQUIRE_BROWSER_SUITES', 'PORTOS_TEST_QUIET']) {
      expect(prune).toContain(test.match(new RegExp(`^ +${name}: .+$`, 'm'))[0].trim());
    }
    const profile = (text, plan) => text.match(/^ +PORTOS_BROWSER_TEST_PROFILE: (.+)$/m)[1].replaceAll(plan, 'PLAN');
    expect(profile(prune, 'steps.plan.outputs.plan')).toBe(profile(CI_JOBS.browser, 'needs.impact.outputs.plan'));
    const eligibility = CI_JOBS['full-gate'].match(/^ +if: \$\{\{ !cancelled\(\) && needs\.impact\.result == 'success' && (.+?) && !\(github\.event_name == 'workflow_dispatch'/m)[1];
    expect(prune.match(/CI_FULL_GATE_ELIGIBLE: \$\{\{ (.+) \}\}$/m)[1].replaceAll('steps.plan.outputs.plan', 'needs.impact.outputs.plan')).toBe(eligibility);

    // The pruned outputs win; the planner's are the fallback, and the shard count is never pruned.
    expect(impact).toContain('plan: ${{ steps.browser-prune.outputs.plan || steps.plan.outputs.plan }}');
    expect(impact).toContain('browser_shards: ${{ steps.browser-prune.outputs.browser_shards || steps.plan.outputs.browser_shards }}');
    expect(impact).toContain('browser_shard_count: ${{ steps.plan.outputs.browser_shard_count }}');
  });

  it('writes the APT cache from the first browser shard that runs and merges every shard lineage (#24522)', () => {
    expect(CI_JOBS.browser).toContain('save-cache: ${{ matrix.shard == fromJSON(needs.impact.outputs.browser_shards)[0] }}');
    expect(CI_JOBS.browser).not.toContain('matrix.shard == 1');
    const publish = CI_JOBS['publish-merged-memo-browser'];
    expect(publish).toContain('shard-count: ${{ needs.impact.outputs.browser_shard_count }}');
    expect(publish).not.toContain('needs.impact.outputs.browser_shards');
  });

  it('uploads every failed synthetic template comparison without including arbitrary diagnostics', () => {
    const body = CI_JOBS.browser;
    const start = body.indexOf('- name: Retain synthetic template parity pixels and media state');
    expect(start).toBeGreaterThan(0);
    const step = body.slice(start, body.indexOf('- name:', start + 1));
    expect(step).toContain('if: failure()');
    expect(step).toContain('name: template-parity-diagnostics-${{ matrix.shard }}of${{ needs.impact.outputs.browser_shard_count }}');
    for (const file of ['native.png', 'engine.png', 'parity.json']) {
      expect(step).toContain('${{ runner.temp }}/portos-ci-diagnostics/portos-vitest-*/template-parity/case-*/' + file);
    }
    expect(step).toContain('retention-days: 7');
    expect(step).not.toContain('/**');
  });

  it('deduplicates only Linux browser ownership and uses full coverage for version-bump PRs', () => {
    const jobs = CI_JOBS;
    expect(jobs.server).toContain('PORTOS_CI_BROWSER_OWNER: unit');
    expect(jobs['windows-server']).not.toContain('PORTOS_CI_BROWSER_OWNER');
    expect(jobs.browser).toContain("github.event_name == 'pull_request' && !fromJSON(needs.impact.outputs.plan).release_version_changed && inputs.full != true && 'smoke' || 'full'");
    expect(jobs.database).not.toContain('Run cross-workspace browser suites');
    expect(jobs.gate).toContain('CI_GATE_RESULT_BROWSER: ${{ needs.browser.result }}');
    expect(jobs['full-gate']).toContain("(github.event_name != 'pull_request' || fromJSON(needs.impact.outputs.plan).release_version_changed || inputs.full == true)");
    expect(jobs.gate).toContain('CI_GATE_RESULT_LINUX_CONTAINMENT:');
    expect(jobs.gate).toContain('CI_GATE_RESULT_WINDOWS_SERVER:');
  });

  it('runs smoke boot on the first server shard alone', () => {
    expect(CI_JOBS.server).toMatch(/- name: Smoke-boot server\n {8}if: .*&& matrix\.shard == 1\n/);
  });

  it('builds the client once inside the combined Lint & build job and requires its result', () => {
    const lint = CI_JOBS.lint;
    expect(CI_JOBS['client-build']).toBeUndefined();
    expect(CI_JOBS.client).toContain("if: fromJSON(needs.impact.outputs.plan).client_mode != 'skip'\n");
    for (const [id, body] of runners) expect(body, id).not.toContain('npm run build --prefix client');
    expect(lint).toContain('needs: impact\n');
    expect(lint).toContain("if: fromJSON(needs.impact.outputs.plan).lint_mode != 'skip' || fromJSON(needs.impact.outputs.plan).build\n");
    expect(lint).not.toMatch(/strategy:|matrix\.shard/);
    expect(lint).toMatch(/uses: \.\/\.github\/actions\/setup-client\n[\s\S]*- name: Build client\n {8}if: fromJSON\(needs\.impact\.outputs\.plan\)\.build\n {8}run: npm run build --prefix client\n/);
    expect(CI_JOBS.gate).toMatch(/needs: \[[^\]]*\blint\b/);
    expect(CI_JOBS.gate).toContain('CI_GATE_RESULT_LINT: ${{ needs.lint.result }}');
  });

  it('keeps client lint out of the sharded test jobs entirely', () => {
    // Lint used to be a shard-1 step on the client job, running in front of the
    // slowest shard's tests. Its own job runs it in parallel and keeps a
    // lint-only diff from starting a test job; the `lint` job's own comment
    // says why it cannot simply move to a different shard. Both halves are
    // pinned here: no runner job invokes the linter, and lint is not a matrix.
    const jobs = CI_JOBS;
    for (const [id, body] of runners) expect(body, id).not.toContain('run-ci-lint.js');
    expect(jobs.lint).toBeTruthy();
    expect(jobs.lint).toContain('run: node scripts/run-ci-lint.js');
    expect(jobs.lint).not.toContain('strategy:');
    // No `matrix.shard` at all: lint is not a matrix, so a cache key, a step
    // name, above all a shard-pinned `if:` naming it is the regression.
    expect(jobs.lint).not.toMatch(/matrix\.shard/);
    // A scoped plan emits `client_shards: [1]`, so a later-shard pin would skip
    // lint on every impact-scoped pull request. Its gate is the plan's lint mode.
    expect(jobs.lint).toContain("if: fromJSON(needs.impact.outputs.plan).lint_mode != 'skip'");
    // The aggregate gate is the single required check, so a job it does not
    // observe can fail without blocking a merge.
    expect(jobs.gate).toContain('CI_GATE_RESULT_LINT: ${{ needs.lint.result }}');
    expect(jobs.gate).toMatch(/needs: \[[^\]]*\blint\b/);
  });
});

describe('launcher wall-clock deadline (#18636)', () => {
  it('sets the variable on the four launcher test steps below their step or job limit', () => {
    const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const jobs = workflowJobs(workflow);
    const steps = [['server', 'node scripts/run-ci-tests.js server\n'], ['client', 'node scripts/run-ci-tests.js client\n'],
      ['database', 'node scripts/run-ci-tests.js db\n'], ['windows-server', 'node scripts/watch-ci-tests.js server\n']];
    for (const [id, command] of steps) {
      const job = jobs[id];
      expect(job, id).toBeTruthy();
      const end = job.indexOf(`run: ${command}`) + command.length;
      const start = job.lastIndexOf('      - name:', end);
      const step = job.slice(start, end);
      const deadline = Number(step.match(/PORTOS_CI_TEST_DEADLINE_MINUTES:\s*(\d+)/)?.[1]);
      const stepMinutes = Number(step.match(/timeout-minutes:\s*(\d+)/)?.[1]);
      const limit = stepMinutes || Number(job.match(/^ {4}timeout-minutes:\s*(\d+)/m)?.[1]);
      expect(deadline, id).toBeGreaterThan(0);
      expect(deadline, id).toBeLessThan(limit);
    }
  });
});
