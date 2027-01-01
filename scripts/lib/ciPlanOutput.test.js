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
      expect(JSON.parse(outputs.plan)).toMatchObject({ full: false, native: false, js_lint: false, lint_files: [], browser_files: [] });
      expect([outputs.server_shards, outputs.browser_shards, outputs.browser_shard_count]).toEqual(['[1]', '[1]', '1']);

      const text = readFileSync(summary, 'utf8');
      expect(text).toBe(`${formatPlanSummary(githubPlanOutput(plan), plan.shards, 'a'.repeat(40))}\n`);
      expect(text).toMatch(/^### CI impact plan\n\n- Reason: `documentation-only change`\n/);
      expect(text).toContain('- JS lint: `false`');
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
    ['scripts/lib/actionlint.js', { js_lint: true, workflow_lint: true, shell_lint: false, python_lint: false }],
    ['scripts/lib/ciToolArchive.js', { js_lint: true, workflow_lint: true, shell_lint: false, python_lint: true }],
    ['scripts/install-actionlint.js', { js_lint: true, workflow_lint: true, shell_lint: false, python_lint: false }],
    ['scripts/run-actionlint.js', { js_lint: true, workflow_lint: true, shell_lint: false, python_lint: false }],
    ['scripts/fixtures/actionlint/runner-context-in-job-env.yml', { js_lint: false, workflow_lint: true, shell_lint: false, python_lint: false }],
    ['scripts/lib/shellcheck.js', { js_lint: true, workflow_lint: false, shell_lint: true, python_lint: false }],
    ['scripts/lib/compositeActions.js', { js_lint: true, workflow_lint: false, shell_lint: true, python_lint: false }],
    ['scripts/run-shellcheck.js', { js_lint: true, workflow_lint: false, shell_lint: true, python_lint: false }],
    ['scripts/fixtures/shellcheck/unquoted-expansion.sh', { js_lint: false, workflow_lint: false, shell_lint: true, python_lint: false }],
    ['scripts/fixtures/shellcheck/unquoted-composite-action.yml', { js_lint: false, workflow_lint: false, shell_lint: true, python_lint: false }],
    ['scripts/lib/ruff.js', { js_lint: true, workflow_lint: false, shell_lint: false, python_lint: true }],
    ['scripts/install-ruff.js', { js_lint: true, workflow_lint: false, shell_lint: false, python_lint: true }],
    ['scripts/run-ruff.js', { js_lint: true, workflow_lint: false, shell_lint: false, python_lint: true }],
    ['scripts/fixtures/ruff/undefined-name.py', { js_lint: false, workflow_lint: false, shell_lint: false, python_lint: true }],
    ['.github/workflows/release.yml', { js_lint: false, workflow_lint: true, shell_lint: false, python_lint: false }],
    ['scripts/db.sh', { js_lint: false, workflow_lint: false, shell_lint: true, python_lint: false }],
    ['server/lib/darwinAgentSupervisor.py', { js_lint: false, workflow_lint: false, shell_lint: false, python_lint: true }],
    ['scripts/fixtures/biome/runtime-lint.mjs', { js_lint: true, workflow_lint: false, shell_lint: false, python_lint: false }],
    ['scripts/check-ui-copy.js', { js_lint: true, workflow_lint: false, shell_lint: false, python_lint: false }],
    ['server/lib/ui/copyGlossary.js', { js_lint: true, workflow_lint: false, shell_lint: false, python_lint: false }],
  ])('enables only the matching linter flags in PR files mode when %s changes', (file, expectedFlags) => {
    const plan = buildCiTestPlan([file], { trackedFiles: [file] });
    const output = githubPlanOutput(plan);
    expect(output).toMatchObject({
      full: false,
      lint_mode: 'files',
      lint_files: [file],
      ...expectedFlags,
    });
    expect(formatPlanSummary(output, plan.shards)).toContain(`- JS lint: \`${expectedFlags.js_lint}\` (mode \`files\`)`);
  });

  it.each([
    ['ruff.toml', { js_lint: false, python_lint: true }],
    ['biome.rules.jsonc', { js_lint: true, python_lint: false }],
    ['client/biome.jsonc', { js_lint: true, python_lint: false }],
    ['server/biome.jsonc', { js_lint: true, python_lint: false }],
    ['lint-no-file-url-to-path-import-meta.grit', { js_lint: true, python_lint: false }],
  ])('evaluates js_lint for lint config %s in files mode and keeps Biome configs enabled in PR plans', (file, expectedFlags) => {
    const basePlan = buildCiTestPlan(['docs/README.md']);
    expect(githubPlanOutput({ ...basePlan, lint: { mode: 'files', files: [file] } })).toMatchObject({
      lint_mode: 'files',
      lint_files: [file],
      ...expectedFlags,
    });
    const prPlan = buildCiTestPlan([file], { trackedFiles: [file] });
    expect(githubPlanOutput(prPlan).js_lint).toBe(true);
  });

  it('keeps js_lint false for extensionless shell scripts and true in full mode', () => {
    const shellPlan = buildCiTestPlan(['scripts/my-tool'], {
      trackedFiles: ['scripts/my-tool'],
      shellFiles: ['scripts/my-tool'],
    });
    expect(githubPlanOutput(shellPlan)).toMatchObject({
      lint_mode: 'files',
      lint_files: ['scripts/my-tool'],
      js_lint: false,
      shell_lint: true,
    });

    const fullPlan = buildCiTestPlan([], { ciTier: 'full', trackedFiles: BROWSER_SUITES });
    expect(githubPlanOutput(fullPlan)).toMatchObject({
      lint_mode: 'full',
      js_lint: true,
    });
    expect(formatPlanSummary(githubPlanOutput(fullPlan), fullPlan.shards)).toContain('- JS lint: `true` (mode `full`)');
  });
});
