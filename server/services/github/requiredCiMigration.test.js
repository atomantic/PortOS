import { describe, it, expect, vi } from 'vitest';
import { applyVerifiedRequiredCiMigration, isRequiredCiMigrationEnabled, verifyRequiredCiMigration } from './requiredCiMigration.js';

const repo = 'example/workflow';
const root = `repos/${repo}`;
const head = 'a'.repeat(40);
const baseHead = 'b'.repeat(40);
const integrationId = 15368;
const input = {
  repository: repo, pullNumber: 7, head, rulesetId: 25, remove: 'Legacy build', add: ['backend', 'admin'],
};
const required = context => ({ context, integration_id: integrationId });

function fixture() {
  const repository = { id: 11, full_name: repo, default_branch: 'main' };
  const pr = { number: 7, state: 'open', draft: false, base: { ref: 'main', sha: baseHead, repo: repository },
    head: { sha: head, repo: repository }, changed_files: 1 };
  const rule = { type: 'required_status_checks', parameters: {
    strict_required_status_checks_policy: true, do_not_enforce_on_create: false,
    required_status_checks: [required('Legacy build'), required('Security scan')],
  } };
  const ruleset = { id: 25, source_type: 'Repository', source: repo, target: 'branch', name: 'main', enforcement: 'active',
    bypass_actors: [{ actor_id: 1, actor_type: 'RepositoryRole', bypass_mode: 'pull_request' }],
    conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } }, rules: [{ type: 'deletion' }, rule],
    updated_at: '2026-12-05T20:00:00Z' };
  const rules = [{ ...rule, ruleset_id: 25, ruleset_source_type: 'Repository' }];
  const makeCheck = (name, id, sha) => ({
    name, id, head_sha: sha, app: { id: integrationId }, status: 'completed', conclusion: 'success', check_suite: { id: 55 },
  });
  const checks = { total_count: 2, check_runs: [makeCheck('backend', 3, head), makeCheck('admin', 4, head)] };
  const baseChecks = { total_count: 2, check_runs: [makeCheck('backend', 5, baseHead), makeCheck('admin', 6, baseHead)] };
  const run = { id: 81, path: '.github/workflows/ci.yml', event: 'pull_request', run_attempt: 1, head_sha: head,
    status: 'completed', conclusion: 'success', check_suite_id: 55, pull_requests: [pr] };
  const files = [{ filename: run.path, status: 'modified' }];
  const classic = { contexts: [] };
  const results = {
    [`${root}/pulls/7`]: pr,
    [`${root}/rules/branches/main?per_page=100`]: rules,
    [`${root}/pulls/7/files?per_page=100`]: files,
    [`${root}/commits/${head}/check-runs?filter=latest&per_page=100`]: checks,
    [`${root}/commits/${baseHead}/check-runs?filter=latest&per_page=100`]: baseChecks,
    [`${root}/actions/runs?event=pull_request&head_sha=${head}&per_page=100`]: { total_count: 1, workflow_runs: [run] },
    [`${root}/rulesets/25`]: ruleset,
    [`${root}/branches/main/protection/required_status_checks`]: classic,
  };
  const api = vi.fn(async (path, { method, body } = {}) => {
    if (!Object.hasOwn(results, path)) throw new Error(`Unexpected call ${path}`);
    if (method === 'PUT') Object.assign(ruleset, body);
    return structuredClone(results[path]);
  });
  return { api, pr, ruleset, rules, checks, run, files, baseChecks, classic };
}

describe('required CI migration', () => {
  it('requires an explicit exact repository opt-in, not a wildcard', () => {
    expect(isRequiredCiMigrationEnabled('example/project', '')).toBe(false);
    expect(isRequiredCiMigrationEnabled('example/project', 'example/*,example/project-other')).toBe(false);
    expect(isRequiredCiMigrationEnabled('example/project', 'other/project, Example/Project ')).toBe(true);
  });

  it('only replaces the selected check after read-only proposal and revalidation', async () => {
    const { api, ruleset } = fixture();
    const before = structuredClone(ruleset);
    const verified = await verifyRequiredCiMigration(api, input);
    expect(verified.preview).toMatchObject({ repository: repo, baseHead, head, runId: 81, replacements: [
      { name: 'backend', id: 3 }, { name: 'admin', id: 4 },
    ] });
    expect(api.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(false);
    await expect(applyVerifiedRequiredCiMigration(api, verified)).resolves.toEqual({ applied: true });
    before.rules[1].parameters.required_status_checks = [required('backend'), required('admin'), required('Security scan')];
    expect(ruleset).toEqual(before);
  });

  it.each([
    ['failed replacement', f => { f.checks.check_runs[0].conclusion = 'failure'; }],
    ['skipped replacement', f => { f.checks.check_runs[0].conclusion = 'skipped'; }],
    ['wrong integration', f => { f.checks.check_runs[0].app.id = 999; }],
    ['another commit', f => { f.checks.check_runs[0].head_sha = baseHead; }],
    ['still present', f => { f.checks.check_runs.push({ name: input.remove }); f.checks.total_count++; }],
    ['failed or cancelled workflow suite', f => { f.run.conclusion = 'cancelled'; }],
    ['old PR workflow run', f => { f.run.pull_requests[0] = { ...f.pr, number: 8 }; }],
    ['no matching workflow', f => { f.files[0].filename = 'README.md'; }],
    ['head moved', f => { f.pr.head.sha = baseHead; }],
    ['fork PR', f => { f.pr.head.repo = { id: 999 }; }],
    ['inactive ruleset', f => { f.ruleset.enforcement = 'evaluate'; }],
    ['branch policy mismatch', f => { f.rules[0].ruleset_id = 800; }],
    ['inherited ruleset', f => { f.ruleset.source_type = 'Organization'; }],
    ['new writable rule field', f => { f.ruleset.future = {}; }],
    ['multi-branch rule', f => { f.ruleset.conditions.ref_name.include.push('refs/heads/extra'); }],
    ['classic also requires old', f => { f.classic.contexts.push(input.remove); }],
    ['not yet reporting on main', f => { f.baseChecks.check_runs[0].conclusion = 'skipped'; }],
    ['incomplete status evidence', f => { f.checks.total_count = 101; }],
  ])('fails closed on %s', async (_label, change) => {
    const context = fixture();
    change(context);
    await expect(verifyRequiredCiMigration(context.api, input)).rejects.toMatchObject({ status: 409 });
    expect(context.api.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(false);
  });

  it.each([
    ['PR moved', f => { f.pr.head.sha = baseHead; }],
    ['other rule changed', f => { f.ruleset.rules.push({ type: 'non_fast_forward' }); }],
  ])('does not write after %s', async (_label, change) => {
    const context = fixture();
    const verified = await verifyRequiredCiMigration(context.api, input);
    change(context);
    await expect(applyVerifiedRequiredCiMigration(context.api, verified)).rejects.toMatchObject({ status: 409 });
    expect(context.api.mock.calls.some(([, options]) => options?.method === 'PUT')).toBe(false);
  });
});
