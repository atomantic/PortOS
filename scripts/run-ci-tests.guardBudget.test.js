import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { installFakeNpm } from './lib/fakeNpmFixture.js';
import { readCiJobs } from './lib/ciWorkflowJobs.js';

const WORKFLOW = readFileSync(join(import.meta.dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');

describe('always-run guard time budget through the real runner (#16551, #16996)', () => {
  it('fails the run on a guard or a runner check over budget only when enforced in isolated passes', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'portos-guard-budget-'));
    try {
      // Every selected file passes. The standalone guard reports a wall time over the CI
      // budget; the runner's total is long, but only its slow check is over, and one more
      // check is over only by the load time the runner logs for it.
      installFakeNpm(fixture, [
        'const fs = require("fs");',
        'const selection = JSON.parse(fs.readFileSync(process.env.PORTOS_CI_TEST_SELECTION, "utf8"));',
        'const out = process.argv.find(a => a.startsWith("--outputFile.json=")).slice("--outputFile.json=".length);',
        `const repo = ${JSON.stringify(join(import.meta.dirname, '..'))};`,
        'const slow = process.env.FAKE_SLOW_GUARD;',
        'const testResults = selection.include.map(rel => rel.endsWith("repo.guard.test.js")',
        '  ? { name: require("path").resolve(repo, "server", rel), status: "passed", startTime: 0, endTime: 9000, assertionResults: [',
        '    { status: "passed", ancestorTitles: ["slowCheck", "case"], duration: slow === "no-such-file" ? 5 : 4500 },',
        '    { status: "passed", ancestorTitles: ["fastCheck", "case"], duration: 5 }] }',
        '  : { name: require("path").resolve(repo, "server", rel), status: "passed", startTime: 0,',
        '    endTime: rel === slow ? 6500 : 10, assertionResults: [{ status: "passed" }] });',
        'if (process.env.PORTOS_GUARD_LOAD_LOG) process.stdout.write("GUARD_LOAD_LOG\\n");',
        'if (selection.include.some(rel => rel.endsWith("repo.guard.test.js")) && process.env.PORTOS_GUARD_LOAD_LOG) {',
        '  fs.appendFileSync(process.env.PORTOS_GUARD_LOAD_LOG, JSON.stringify({ runner: "server/test/guards/repo.guard.test.js", check: "fastCheck", ms: slow === "no-such-file" ? 1 : 4600 }) + "\\n");',
        '}',
        'fs.writeFileSync(out, JSON.stringify({ testResults }));',
        'fs.writeFileSync(process.env.PORTOS_CI_DIAGNOSTICS_PATH, JSON.stringify({ reason: "passed", errorCount: 0, errors: [] }));',
        'process.stdout.write("RAN " + JSON.stringify(selection.include) + "\\n");',
      ].join('\n'));
      const guard = 'server/lib/apiRouteParity.test.js';
      const guardSelector = 'lib/apiRouteParity.test.js';
      const runner = 'server/test/guards/repo.guard.test.js';
      const scheduled = 'scripts/generate-prompt-stage-call-sites.test.js';
      const other = 'scripts/lib/releaseTitle.test.js';
      const run = (extraEnv) => spawnSync(process.execPath, [join(import.meta.dirname, 'run-ci-tests.js'), 'server'], {
        encoding: 'utf8', timeout: 120000,
        env: { ...process.env, PATH: `${fixture}${delimiter}${process.env.PATH}`, FAKE_SLOW_GUARD: guardSelector,
          CI_TEST_MODE: 'files', CI_TEST_FILES: JSON.stringify([other, guard, runner, scheduled]), CI_TEST_SOURCES: '[]',
          PORTOS_TEST_MEMO: 'off', CI_SHARD: '', CI_GUARD_BUDGET: '', GITHUB_ENV: '', GITHUB_STEP_SUMMARY: '', ...extraEnv },
      });
      const over = `${guard} 6.5s; ${runner} > fastCheck 4.6s; ${runner} > slowCheck 4.5s over the 4.0s per-guard budget.`;
      const ranSets = (stdout) => (stdout.match(/^RAN .*$/gm) ?? []).map((line) => JSON.parse(line.slice(4)).sort());

      const enforced = run({ CI_GUARD_BUDGET: 'enforce' });
      expect(enforced.status).toBe(1);
      expect(enforced.stdout.match(/^GUARD_LOAD_LOG$/gm)).toHaveLength(2);
      expect(enforced.stderr).toContain(`::error title=Guard over its time budget::${over}`);
      expect(enforced.stderr).toContain(`❌ run-ci-tests: Guard over its time budget: ${over}`);
      expect(ranSets(enforced.stdout)).toEqual([[guardSelector, 'test/guards/repo.guard.test.js'], [`../${scheduled}`], [`../${other}`]]);
      const timings = enforced.stdout.split('\n')
        .filter(line => line.startsWith('⏱️ Guard timing '));
      expect(timings.sort()).toEqual([
        `⏱️ Guard timing ${guard} 6500.0ms`,
        `⏱️ Guard timing ${runner} > slowCheck 4500.0ms`,
        `⏱️ Guard timing ${runner} > fastCheck 4605.0ms`,
        `⏱️ Guard timing ${scheduled} 10.0ms`,
      ].sort());

      const slowScheduled = run({ CI_GUARD_BUDGET: 'enforce', FAKE_SLOW_GUARD: `../${scheduled}` });
      expect(slowScheduled.status).toBe(1);
      expect(slowScheduled.stderr).toContain(`❌ run-ci-tests: Guard over its time budget: ${scheduled} 6.5s over the 4.0s per-guard budget.`);

      // An over-budget fixture stays in the normal pass and emits no guard timing.
      const ordinary = run({});
      expect(ordinary.status, ordinary.stderr).toBe(0);
      expect(ranSets(ordinary.stdout)).toEqual([[guardSelector, `../${other}`, `../${scheduled}`, 'test/guards/repo.guard.test.js'].sort()]);
      expect(ordinary.stdout + ordinary.stderr).not.toMatch(/GUARD_LOAD_LOG|Guard over its time budget|Guard timing |Guards, slowest of /);

      const fast = run({ CI_GUARD_BUDGET: 'enforce', FAKE_SLOW_GUARD: 'no-such-file' });
      expect(fast.status, fast.stderr).toBe(0);
      expect(fast.stdout).toContain(`⏱️ Guards, slowest of 3: ${guard} 0.0s; ${runner} > fastCheck 0.0s; ${runner} > slowCheck 0.0s (budget 4.0s).`);
      expect(fast.stdout).toContain(`⏱️ Guards, slowest of 1: ${scheduled} 0.0s (budget 4.0s).`);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  }, 120_000);

  it('enforces it on the scheduled Linux server run and the opt-in manual run only', () => {
    const jobs = readCiJobs();
    const expression = "CI_GUARD_BUDGET: ${{ (github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && inputs.enforce_guard_budget)) && 'enforce' || '' }}";
    expect(WORKFLOW).toMatch(/workflow_dispatch:\n {4}inputs:\n {6}enforce_guard_budget:\n {8}description: [^\n]+\n {8}type: boolean\n {8}default: false/);
    expect(Object.entries(jobs).filter(([, body]) => body.includes('CI_GUARD_BUDGET:')).map(([id]) => id)).toEqual(['server']);
    expect(jobs.server).toContain(expression);
  });
});
