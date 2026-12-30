/**
 * Proposal, preview and approval of a required-check migration. Only the edges
 * are doubled (gh, app registry, git origin, forge credentials, audit log):
 * the real verifier and the real notification store (in a temp data root) run.
 */
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/fileUtils.js', async (original) => makePathsProxy(await original(), {
  dataRoot: () => lazyTempDataRoot('ci-migration-review-'),
}));
vi.mock('./apps.js', () => ({ getAppById: vi.fn() }));
vi.mock('../lib/gitRemote.js', () => ({ getOriginInfo: vi.fn() }));
vi.mock('./forgeExecOptions.js', () => ({ resolveForgeExecOptions: vi.fn() }));
vi.mock('./github/github.js', () => ({ execGh: vi.fn() }));
vi.mock('../lib/securityAuditLog.js', () => ({ logSecurityEvent: vi.fn() }));

const { PATHS } = await import('../lib/fileUtils.js');
const { getAppById } = await import('./apps.js');
const { getOriginInfo } = await import('../lib/gitRemote.js');
const { resolveForgeExecOptions } = await import('./forgeExecOptions.js');
const { execGh } = await import('./github/github.js');
const { logSecurityEvent } = await import('../lib/securityAuditLog.js');
const { addNotification, getNotifications, invalidateCache, completeNotificationActions, NOTIFICATION_TYPES } = await import('./notifications.js');
const { approveRequiredCiMigration, getRequiredCiMigrationPreview, proposeRequiredCiMigration } = await import('./requiredCiMigrationReview.js');

const ENV = 'PORTOS_GITHUB_RULESET_MIGRATION_REPOS';
const repo = 'example/workflow';
const root = `repos/${repo}`;
const head = 'a'.repeat(40);
const baseHead = 'b'.repeat(40);
const input = { appId: 'example-app', pullNumber: 7, head, rulesetId: 25, remove: 'Legacy build', add: ['backend', 'admin'] };
const reviewsPath = `${root}/pulls/7/reviews?per_page=100`;
const classicPath = `${root}/branches/main/protection/required_status_checks`;

// Same shape as the passing fixture in github/requiredCiMigration.test.js.
function forge() {
  const actions = 15368;
  const repository = { id: 11, full_name: repo, default_branch: 'main' };
  const pr = { number: 7, state: 'open', draft: false, base: { ref: 'main', sha: baseHead, repo: repository },
    head: { sha: head, repo: repository }, changed_files: 1 };
  const rule = { type: 'required_status_checks', parameters: {
    required_status_checks: [{ context: 'Legacy build', integration_id: actions }],
  } };
  const ruleset = { id: 25, source_type: 'Repository', source: repo, target: 'branch', name: 'main', enforcement: 'active',
    bypass_actors: [], conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } }, rules: [rule],
    updated_at: '2026-12-05T20:00:00Z' };
  const makeCheck = (name, id, sha) => ({
    name, id, head_sha: sha, app: { id: actions }, status: 'completed', conclusion: 'success', check_suite: { id: 55 },
  });
  const run = { id: 81, path: '.github/workflows/ci.yml', event: 'pull_request', run_attempt: 1, head_sha: head,
    status: 'completed', conclusion: 'success', check_suite_id: 55, pull_requests: [pr] };
  const results = {
    [`${root}/pulls/7`]: pr,
    [`${root}/rules/branches/main?per_page=100`]: [{ ...rule, ruleset_id: 25, ruleset_source_type: 'Repository' }],
    [`${root}/pulls/7/files?per_page=100`]: [{ filename: run.path, status: 'modified' }],
    [`${root}/commits/${head}/check-runs?filter=latest&per_page=100`]:
      { total_count: 2, check_runs: [makeCheck('backend', 3, head), makeCheck('admin', 4, head)] },
    [`${root}/commits/${baseHead}/check-runs?filter=latest&per_page=100`]:
      { total_count: 2, check_runs: [makeCheck('backend', 5, baseHead), makeCheck('admin', 6, baseHead)] },
    [`${root}/actions/runs?event=pull_request&head_sha=${head}&per_page=100`]: { total_count: 1, workflow_runs: [run] },
    [`${root}/rulesets/25`]: ruleset,
    [classicPath]: { contexts: [] },
    [reviewsPath]: [],
  };
  // `failures` is keyed by "METHOD path" and stands in for a non-zero gh exit.
  const failures = {};
  const puts = [];
  execGh.mockImplementation(async (args, _timeout, options) => {
    const [, , , , method, path] = args;
    if (failures[`${method} ${path}`]) throw failures[`${method} ${path}`];
    if (!Object.hasOwn(results, path)) throw new Error(`Unexpected call ${path}`);
    if (method === 'PUT') {
      puts.push(JSON.parse(options.input));
      Object.assign(ruleset, puts.at(-1));
    }
    return JSON.stringify(results[path]);
  });
  return { results, failures, puts, run, ruleset };
}

const ghError = (ghStderr) => Object.assign(new Error('gh failed'), { ghStderr });
const review = (login, state) => ({ user: { login }, state });
const records = () => getNotifications({ type: NOTIFICATION_TYPES.REQUIRED_CI_MIGRATION, includeHidden: true });
const complete = (id) => completeNotificationActions(entry => entry.id === id);

/** A queued proposal plus the revision the reviewer would be shown. */
async function proposed() {
  const { notificationId } = await proposeRequiredCiMigration(input);
  const [{ metadata: { revision } }] = await records();
  return { notificationId, revision };
}

const stale = { status: 409, code: 'CI_CHECK_MIGRATION_STALE' };
let originalEnv;
let github;

beforeEach(() => {
  originalEnv = process.env[ENV];
  process.env[ENV] = repo;
  vi.clearAllMocks();
  rmSync(join(PATHS.data, 'notifications.json'), { force: true });
  invalidateCache();
  getAppById.mockResolvedValue({ id: 'example-app', repoPath: '/example/repo', forgeAccount: 'example-account' });
  getOriginInfo.mockResolvedValue({ host: 'github.com', fullName: 'Example/Workflow' });
  resolveForgeExecOptions.mockResolvedValue({ cwd: '/example/repo', env: { GH_TOKEN: 'example-token' } });
  github = forge();
});

afterEach(() => {
  if (originalEnv === undefined) delete process.env[ENV];
  else process.env[ENV] = originalEnv;
});

afterAll(() => cleanupTempDataRoots());

describe('repository eligibility', () => {
  it.each([
    ['an unknown app', () => getAppById.mockResolvedValue(null)],
    ['an app without a checkout', () => getAppById.mockResolvedValue({ id: 'example-app' })],
    ['an archived app', () => getAppById.mockResolvedValue({ repoPath: '/example/repo', archived: true })],
    ['a repository without an origin', () => getOriginInfo.mockResolvedValue(null)],
    ['a non-GitHub host', () => getOriginInfo.mockResolvedValue({ host: 'gitlab.com', fullName: repo })],
    ['a lookalike host', () => getOriginInfo.mockResolvedValue({ host: 'github.com.example.org', fullName: repo })],
    ['a "." owner', () => getOriginInfo.mockResolvedValue({ host: 'github.com', fullName: './workflow' })],
    ['a ".." repository', () => getOriginInfo.mockResolvedValue({ host: 'github.com', fullName: 'example/..' })],
    ['extra path segments', () => getOriginInfo.mockResolvedValue({ host: 'github.com', fullName: 'example/workflow/extra' })],
  ])('refuses %s before contacting GitHub', async (_label, arrange) => {
    arrange();
    await expect(proposeRequiredCiMigration(input)).rejects.toMatchObject({ status: 422, code: 'CI_CHECK_REPO_UNSUPPORTED' });
    expect(execGh).not.toHaveBeenCalled();
  });

  it('accepts the SSH alias and calls gh against github.com with the app account', async () => {
    getOriginInfo.mockResolvedValue({ host: 'SSH.GitHub.com', fullName: repo });
    await proposeRequiredCiMigration(input);
    expect(resolveForgeExecOptions).toHaveBeenCalledWith('/example/repo', { forgeAccount: 'example-account' });
    expect(execGh).toHaveBeenCalledWith(
      ['api', '--hostname', 'github.com', '--method', 'GET', `${root}/pulls/7`],
      15_000, { cwd: '/example/repo', env: { GH_TOKEN: 'example-token' } },
    );
  });
});

describe('host opt-in', () => {
  it('allows propose and preview without it but refuses apply before contacting GitHub', async () => {
    delete process.env[ENV];
    const { notificationId, revision } = await proposed();
    await expect(getRequiredCiMigrationPreview(notificationId)).resolves.toMatchObject({ revision, applyEnabled: false });
    execGh.mockClear();
    await expect(approveRequiredCiMigration(notificationId, revision))
      .rejects.toMatchObject({ status: 403, code: 'CI_CHECK_MIGRATION_NOT_ENABLED' });
    expect(execGh).not.toHaveBeenCalled();
  });

  it('reports an opted-in repository as applicable', async () => {
    const { notificationId } = await proposed();
    await expect(getRequiredCiMigrationPreview(notificationId)).resolves.toMatchObject({ applyEnabled: true });
  });
});

describe('forge failures', () => {
  it('passes the unprotected-branch 404 through to the verifier', async () => {
    github.failures[`GET ${classicPath}`] = ghError('gh: Branch not protected (HTTP 404)');
    await expect(proposeRequiredCiMigration(input)).resolves.toMatchObject({ queued: true });
  });

  it('turns any other read failure into a 502 without the CLI text', async () => {
    github.failures[`GET ${classicPath}`] = ghError('gh: Not Found (HTTP 404) secret-cli-detail');
    const error = await proposeRequiredCiMigration(input).catch(err => err);
    expect(error).toMatchObject({ status: 502, code: 'CI_CHECK_MIGRATION_FORGE' });
    expect(JSON.stringify([error.message, error.context, String(error.cause)])).not.toContain('secret-cli-detail');
    expect(await records()).toEqual([]);
  });

  it('sanitises a failed update, even one reporting a pass-through message, and records nothing', async () => {
    const { notificationId, revision } = await proposed();
    github.failures[`PUT ${root}/rulesets/25`] = ghError('gh: Branch not protected (HTTP 404)');
    const error = await approveRequiredCiMigration(notificationId, revision).catch(err => err);
    expect(error).toMatchObject({ status: 502, code: 'CI_CHECK_MIGRATION_FORGE' });
    const exposed = JSON.stringify([error.message, error.context, String(error.cause)]);
    expect(exposed).not.toContain('Branch not protected');
    expect(exposed).not.toContain('backend');
    expect(logSecurityEvent).not.toHaveBeenCalled();
    expect((await records())[0].actionCompleted).toBeUndefined();
  });
});

describe('proposal notification', () => {
  it('reuses the pending one for unchanged evidence, including concurrent submissions', async () => {
    const [first, second] = await Promise.all([proposeRequiredCiMigration(input), proposeRequiredCiMigration(input)]);
    const third = await proposeRequiredCiMigration(input);
    expect([second.notificationId, third.notificationId]).toEqual([first.notificationId, first.notificationId]);
    const [only, ...rest] = await records();
    expect(rest).toEqual([]);
    expect(only.metadata).toMatchObject({ input, revision: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(first.reviewPath).toBe(`/review/${encodeURIComponent(`ci-rules:${only.metadata.revision}`)}`);
    expect(github.puts).toEqual([]);
  });

  it('replaces the pending one when the evidence changes', async () => {
    const first = await proposed();
    github.run.run_attempt = 2;
    const second = await proposed();
    expect(second.revision).not.toBe(first.revision);
    expect((await records()).map(entry => entry.id)).toEqual([second.notificationId]);
  });

  it('does not reuse a completed one', async () => {
    const first = await proposed();
    await complete(first.notificationId);
    const second = await proposeRequiredCiMigration(input);
    expect(second.notificationId).not.toBe(first.notificationId);
  });
});

describe('stale proposals', () => {
  it('rejects an unknown or completed proposal without contacting GitHub', async () => {
    const { notificationId, revision } = await proposed();
    await complete(notificationId);
    execGh.mockClear();
    for (const id of ['00000000-0000-4000-8000-000000000000', notificationId]) {
      await expect(getRequiredCiMigrationPreview(id)).rejects.toMatchObject(stale);
      await expect(approveRequiredCiMigration(id, revision)).rejects.toMatchObject(stale);
    }
    expect(execGh).not.toHaveBeenCalled();
  });

  it('rejects a revision the proposal does not carry without contacting GitHub', async () => {
    const { notificationId } = await proposed();
    execGh.mockClear();
    await expect(approveRequiredCiMigration(notificationId, 'c'.repeat(64))).rejects.toMatchObject(stale);
    expect(execGh).not.toHaveBeenCalled();
  });

  it('rejects preview and apply once the live evidence differs from the proposal', async () => {
    const { notificationId, revision } = await proposed();
    github.run.run_attempt = 2;
    await expect(getRequiredCiMigrationPreview(notificationId)).rejects.toMatchObject(stale);
    await expect(approveRequiredCiMigration(notificationId, revision)).rejects.toMatchObject(stale);
    expect(github.puts).toEqual([]);
  });
});

describe('approval', () => {
  it('writes once, then audits and completes only the approved proposal', async () => {
    const { notificationId, revision } = await proposed();
    const other = await addNotification({
      type: NOTIFICATION_TYPES.REQUIRED_CI_MIGRATION, title: 'Another proposal', metadata: { ciMigrationKey: 'other' },
    });
    const [first, second] = await Promise.allSettled([
      approveRequiredCiMigration(notificationId, revision),
      approveRequiredCiMigration(notificationId, revision),
    ]);
    expect(first).toEqual({ status: 'fulfilled', value: { applied: true } });
    expect(second.reason).toMatchObject(stale);
    expect(github.puts).toHaveLength(1);
    expect(logSecurityEvent.mock.calls).toEqual([['ci-check-migration.applied',
      { repository: repo, rulesetId: 25, pullNumber: 7, head, revision }]]);
    const completed = Object.fromEntries((await records()).map(entry => [entry.id, entry.actionCompleted === true]));
    expect(completed).toEqual({ [notificationId]: true, [other.id]: false });
  });

  it.each([
    ['the reply is not a list', { message: 'example' }],
    ['the page is full', Array.from({ length: 100 }, (_, i) => review(`reviewer-${i}`, 'APPROVED'))],
  ])('fails closed when %s', async (_label, reviews) => {
    const { notificationId, revision } = await proposed();
    github.results[reviewsPath] = reviews;
    await expect(approveRequiredCiMigration(notificationId, revision)).rejects.toMatchObject(stale);
    expect(github.puts).toEqual([]);
  });

  it('accepts 99 reviews', async () => {
    const { notificationId, revision } = await proposed();
    github.results[reviewsPath] = Array.from({ length: 99 }, (_, i) => review(`reviewer-${i}`, 'APPROVED'));
    await expect(approveRequiredCiMigration(notificationId, revision)).resolves.toEqual({ applied: true });
  });

  it.each([
    ['a change request', [review('one', 'CHANGES_REQUESTED')]],
    ['a later change request', [review('one', 'APPROVED'), review('one', 'CHANGES_REQUESTED')]],
    ['a change request followed by a comment', [review('one', 'CHANGES_REQUESTED'), review('one', 'COMMENTED')]],
    ['another reviewer approving', [review('one', 'CHANGES_REQUESTED'), review('two', 'APPROVED')]],
  ])('is blocked by %s', async (_label, reviews) => {
    const { notificationId, revision } = await proposed();
    github.results[reviewsPath] = reviews;
    await expect(approveRequiredCiMigration(notificationId, revision))
      .rejects.toMatchObject({ status: 409, code: 'CI_CHECK_MIGRATION_REVIEW_BLOCKED' });
    expect(github.puts).toEqual([]);
    expect(logSecurityEvent).not.toHaveBeenCalled();
    expect((await records())[0].actionCompleted).toBeUndefined();
  });

  it.each(['APPROVED', 'DISMISSED'])('lets a later %s review by the same reviewer clear the block', async (state) => {
    const { notificationId, revision } = await proposed();
    github.results[reviewsPath] = [review('one', 'CHANGES_REQUESTED'), review('one', state)];
    await expect(approveRequiredCiMigration(notificationId, revision)).resolves.toEqual({ applied: true });
  });
});
