import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLIENT_FANOUT_TEST_FILES, MAX_TARGETED_TEST_FILES, emitGitHubPlan, formatPlanSummary, githubPlanOutput } from './ciPlanOutput.js';
import { buildCiTestPlan } from '../ci-test-plan.js';
import { BROWSER_SUITES } from './browserSuites.js';
import { WINDOWS_CONTRACT_TESTS } from './ciPlanRules.js';

const testFiles = (prefix, count) => Array.from({ length: count }, (_, i) => `${prefix}/case${String(i).padStart(3, '0')}.test.js`);
/** The plan of a pull request that edits exactly these tests. */
const editing = (tests) => buildCiTestPlan(tests, { trackedFiles: tests });

describe('runners per suite', () => {
  it.each([
    ['push', { server: [1, 2, 3, 4], client: [1, 2, 3], browser: [1] }],
    ['full', { server: [1, 2, 3, 4], client: [1, 2, 3, 4, 5, 6], browser: [1, 2, 3, 4, 5, 6, 7] }],
  ])('gives the %s tier a matrix per suite', (ciTier, shards) => {
    expect(buildCiTestPlan([], { ciTier, trackedFiles: BROWSER_SUITES }).shards).toEqual(shards);
  });

  it('gives a pull request one runner per suite until its own tests exceed what one takes', () => {
    const atCap = editing([...testFiles('server/lib', MAX_TARGETED_TEST_FILES), ...testFiles('client/src', CLIENT_FANOUT_TEST_FILES)]);
    expect(atCap.shards).toEqual({ server: [1], client: [1], browser: [1] });
    expect(atCap.suiteReasons.server).not.toMatch(/sharded/);

    const server = editing(testFiles('server/lib', MAX_TARGETED_TEST_FILES + 1));
    expect(server.shards).toEqual({ server: [1, 2, 3, 4], client: [1], browser: [1] });
    expect(server.server.files).toHaveLength(MAX_TARGETED_TEST_FILES + 1);
    expect(server.suiteReasons.server).toContain('126 selected test files exceed the 125-file cap, sharded 4 ways');

    const client = editing(testFiles('client/src', CLIENT_FANOUT_TEST_FILES + 1));
    expect(client.shards).toEqual({ server: [1], client: [1, 2, 3], browser: [1] });
    expect(client.suiteReasons.client).toContain('401 selected test files exceed the 400-file cap, sharded 3 ways');
  });
});

describe('emitGitHubPlan', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubEnv('GITHUB_OUTPUT', '');
    vi.stubEnv('GITHUB_STEP_SUMMARY', '');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('writes the plan, the shard matrices and the step summary through the GitHub command files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-plan-emit-'));
    const [output, summary] = ['output', 'summary'].map((name) => join(dir, name));
    vi.stubEnv('GITHUB_OUTPUT', output);
    vi.stubEnv('GITHUB_STEP_SUMMARY', summary);
    try {
      const plan = buildCiTestPlan(['docs/README.md']);
      emitGitHubPlan(plan, { gatedBaseSha: 'a'.repeat(40) });
      const lines = readFileSync(output, 'utf8').trim().split('\n');
      const outputs = Object.fromEntries(lines.map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
      expect(Object.keys(outputs)).toEqual(['plan', 'server_shards', 'client_shards', 'browser_shards', 'browser_shard_count']);
      expect(JSON.parse(outputs.plan)).toEqual(githubPlanOutput(plan));
      expect(JSON.parse(outputs.plan)).toMatchObject({ full: false, native: false, lint_files: [], browser_files: [] });
      expect([outputs.server_shards, outputs.browser_shards, outputs.browser_shard_count]).toEqual(['[1]', '[1]', '1']);

      const text = readFileSync(summary, 'utf8');
      expect(text).toBe(`${formatPlanSummary(githubPlanOutput(plan), plan.shards, 'a'.repeat(40))}\n`);
      expect(text).toMatch(/^### CI impact plan\n\n- Reason: `documentation-only change`\n/);
      expect(text).toContain('- Browser, native and container jobs: `false`');
      expect(text).toContain(`- Compared with the last green main run: \`${'a'.repeat(40)}\``);
      expect(formatPlanSummary(githubPlanOutput(plan), plan.shards)).toContain('last green main run: `none`');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails a complete plan that would leave the Windows job without one of its registered tests', () => {
    const emit = (ciTier, trackedFiles) => () => emitGitHubPlan(buildCiTestPlan([], { ciTier, trackedFiles }));
    const [renamed, ...others] = WINDOWS_CONTRACT_TESTS;
    expect(emit('full', others)).toThrow(`Windows native contract inventory is missing: ${renamed}`);
    expect(emit('full', WINDOWS_CONTRACT_TESTS)).not.toThrow();
    // A push starts no Windows job.
    expect(emit('push', others)).not.toThrow();
  });
});

describe('githubPlanOutput linter tooling predicates', () => {
  it.each([
    ['scripts/lib/actionlint.js', { workflow_lint: true, shell_lint: false, python_lint: false }],
    ['scripts/install-actionlint.js', { workflow_lint: true, shell_lint: false, python_lint: false }],
    ['scripts/run-actionlint.js', { workflow_lint: true, shell_lint: false, python_lint: false }],
    ['scripts/fixtures/actionlint/runner-context-in-job-env.yml', { workflow_lint: true, shell_lint: false, python_lint: false }],
    ['scripts/lib/shellcheck.js', { workflow_lint: false, shell_lint: true, python_lint: false }],
    ['scripts/lib/compositeActions.js', { workflow_lint: false, shell_lint: true, python_lint: false }],
    ['scripts/run-shellcheck.js', { workflow_lint: false, shell_lint: true, python_lint: false }],
    ['scripts/fixtures/shellcheck/unquoted-expansion.sh', { workflow_lint: false, shell_lint: true, python_lint: false }],
    ['scripts/fixtures/shellcheck/unquoted-composite-action.yml', { workflow_lint: false, shell_lint: true, python_lint: false }],
    ['scripts/lib/ruff.js', { workflow_lint: false, shell_lint: false, python_lint: true }],
    ['scripts/install-ruff.js', { workflow_lint: false, shell_lint: false, python_lint: true }],
    ['scripts/run-ruff.js', { workflow_lint: false, shell_lint: false, python_lint: true }],
    ['scripts/fixtures/ruff/undefined-name.py', { workflow_lint: false, shell_lint: false, python_lint: true }],
  ])('enables only the matching linter flag in PR files mode when %s changes', (file, expectedFlags) => {
    const plan = buildCiTestPlan([file], { trackedFiles: [file] });
    expect(githubPlanOutput(plan)).toMatchObject({
      full: false,
      lint_mode: 'files',
      lint_files: [file],
      ...expectedFlags,
    });
  });
});
