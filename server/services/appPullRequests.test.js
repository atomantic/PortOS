import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./github/github.js', () => ({
  execGh: vi.fn(),
  ensureForgeReachable: vi.fn(),
}));
const resolveForgeForRepoMock = vi.fn(async () => ({ cli: 'gh', env: process.env, account: null }));
vi.mock('./forgeAuth.js', () => ({
  resolveForgeForRepo: (...args) => resolveForgeForRepoMock(...args),
}));
vi.mock('./gitlab.js', () => ({
  execGlabJson: vi.fn(),
}));
vi.mock('../lib/workTracker.js', () => ({
  resolveAppForgeTarget: vi.fn(),
}));

vi.mock('./managedAppRepositories.js', () => ({ resolveAppContributionTarget: vi.fn() }));
import { resolveAppContributionTarget } from './managedAppRepositories.js';
import { execGh, ensureForgeReachable } from './github/github.js';
import { execGlabJson } from './gitlab.js';
import { resolveAppForgeTarget } from '../lib/workTracker.js';
import { listAppPullRequests } from './appPullRequests.js';

const APP = { id: 'app-001', name: 'Widget', repoPath: '/repo', workTracker: 'auto' };

beforeEach(() => {
  vi.clearAllMocks();
  resolveForgeForRepoMock.mockResolvedValue({ cli: 'gh', env: process.env, account: null });
  ensureForgeReachable.mockResolvedValue({ ok: true });
  resolveAppForgeTarget.mockResolvedValue({
    tracker: 'github',
    target: { forge: 'github', fullName: 'acme/widget', repoSpec: 'github.com/acme/widget', apiHost: 'github.com' },
  });
});

describe('listAppPullRequests', () => {
  it('stamps the scope that was actually listed for contribution apps instead of relying on current nav metadata', async () => {
    const origin = { forge: 'github', fullName: 'acme/fork', repoSpec: 'github.com/acme/fork', apiHost: 'github.com' };
    const upstream = { forge: 'github', fullName: 'acme/upstream', repoSpec: 'github.com/acme/upstream', apiHost: 'github.com' };
    resolveAppContributionTarget.mockResolvedValue({ origin, upstream });
    execGh.mockResolvedValue('[]');
    const selected = { ...APP, contributionMode: 'upstream' };
    expect(await listAppPullRequests(selected)).toMatchObject({ repositoryScope: 'origin', fullName: origin.fullName });
    expect(await listAppPullRequests(selected, { repositoryScope: 'upstream' })).toMatchObject({ repositoryScope: 'upstream', fullName: upstream.fullName });
    expect(execGh.mock.calls[0][0]).toContain(origin.repoSpec);
    expect(execGh.mock.calls.at(-1)[0]).toContain(upstream.repoSpec);
    expect(await listAppPullRequests(APP)).not.toHaveProperty('repositoryScope');
  });

  it.each([
    ['GITHUB_QUOTA_WAIT', 'gh-rate-limited'],
    ['GH_BACKOFF_ACTIVE', 'fetch-failed'],
  ])('a mid-flight %s is a handled wait: no stderr, reason %s (#24301)', async (code, reason) => {
    execGh.mockRejectedValue(Object.assign(new Error('gh is waiting'), { code }));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const result = await listAppPullRequests(APP);
    expect(result).toMatchObject({ reason, transient: true, pullRequests: [] });
    if (code === 'GITHUB_QUOTA_WAIT') expect(result.remedy).toMatch(/quota/i);
    expect(err).not.toHaveBeenCalled();
    expect(out).toHaveBeenCalledWith(expect.stringContaining('app-pull-requests'));
    err.mockRestore();
    out.mockRestore();
  });

  it('a cancelled gh call (shutdown AbortError) logs on stdout, not stderr (#24301)', async () => {
    execGh.mockRejectedValue(new DOMException('gh command cancelled', 'AbortError'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    await expect(listAppPullRequests(APP)).resolves.toMatchObject({ reason: 'fetch-failed', transient: true });
    expect(err).not.toHaveBeenCalled();
    expect(out).toHaveBeenCalledWith(expect.stringContaining('🛑'));
    err.mockRestore();
    out.mockRestore();
  });

  it('normalizes GitHub review, merge, branch, label, and check state', async () => {
    execGh.mockResolvedValue(JSON.stringify([{
      number: 17,
      title: 'Fix the save path',
      url: 'https://github.com/acme/widget/pull/17',
      author: { login: 'alice' },
      createdAt: '2026-08-01T00:00:00Z',
      updatedAt: '2026-08-02T00:00:00Z',
      isDraft: false,
      headRefName: 'fix/save-path',
      baseRefName: 'main',
      reviewDecision: 'CHANGES_REQUESTED',
      mergeStateStatus: 'DIRTY',
      mergeable: 'CONFLICTING',
      labels: [{ name: 'bug' }],
      statusCheckRollup: [
        { name: 'unit', conclusion: 'SUCCESS', detailsUrl: 'https://ci.example/unit' },
        { name: 'lint', status: 'IN_PROGRESS' },
      ],
    }]));

    const result = await listAppPullRequests(APP);

    expect(ensureForgeReachable).toHaveBeenCalledWith('app-pull-requests', { hostname: 'github.com' });
    expect(execGh).toHaveBeenCalledWith(
      expect.arrayContaining([
        'pr', 'list', '--repo', 'github.com/acme/widget', '--state', 'open', '--limit', '200',
      ]),
      undefined,
      expect.objectContaining({ cwd: '/repo', env: expect.anything() }),
    );
    expect(result).toMatchObject({
      forge: 'github',
      tracker: 'github',
      fullName: 'acme/widget',
      reason: 'ok',
      transient: false,
      pullRequests: [{
        number: 17,
        title: 'Fix the save path',
        author: 'alice',
        headBranch: 'fix/save-path',
        baseBranch: 'main',
        reviewDecision: 'CHANGES_REQUESTED',
        mergeStateStatus: 'DIRTY',
        mergeable: 'CONFLICTING',
        labels: ['bug'],
        checks: [
          { name: 'unit', status: 'SUCCESS', url: 'https://ci.example/unit' },
          { name: 'lint', status: 'IN_PROGRESS', url: null },
        ],
      }],
    });
  });

  it('surfaces where a fork PR\'s head branch lives, so a worktree can attach to it (#6064)', async () => {
    // A cross-repository head has no `origin/<headRefName>`; without these
    // coordinates every "work on this PR's branch" action fails at workspace
    // prep, which is every external contribution.
    execGh.mockResolvedValue(JSON.stringify([{
      number: 21,
      title: 'Contributed fix',
      url: 'https://github.com/acme/widget/pull/21',
      author: { login: 'contributor' },
      headRefName: 'contributor/fix-thing',
      baseRefName: 'main',
      isCrossRepository: true,
      maintainerCanModify: true,
      headRepository: { name: 'widget', nameWithOwner: 'contributor/widget' },
      headRepositoryOwner: { login: 'contributor' },
    }]));

    const result = await listAppPullRequests(APP);

    expect(execGh.mock.calls[0][0].join(' ')).toContain('isCrossRepository');
    expect(result.pullRequests[0]).toMatchObject({
      isCrossRepository: true,
      maintainerCanModify: true,
      // Composed from the PR's OWN origin, so a GitHub Enterprise fork resolves
      // to that host rather than github.com.
      forkHead: { remoteUrl: 'https://github.com/contributor/widget.git', ownerLogin: 'contributor' },
    });
  });

  it('leaves fork coordinates null for a same-repo head, which origin already resolves', async () => {
    execGh.mockResolvedValue(JSON.stringify([{
      number: 22,
      title: 'In-repo fix',
      url: 'https://github.com/acme/widget/pull/22',
      headRefName: 'fix/in-repo',
      isCrossRepository: false,
      maintainerCanModify: false,
      headRepository: { name: 'widget', nameWithOwner: 'acme/widget' },
      headRepositoryOwner: { login: 'acme' },
    }]));

    const result = await listAppPullRequests(APP);

    expect(result.pullRequests[0]).toMatchObject({ isCrossRepository: false, forkHead: null });
  });

  it('reports an unanswered head relationship as null, never as false', async () => {
    // An older `gh`, or a partial read: `resolvePullRequestWriteAccess` reads
    // this row and must land on UNKNOWN rather than on "this head is ours".
    execGh.mockResolvedValue(JSON.stringify([{
      number: 23, title: 'Old gh', url: 'https://github.com/acme/widget/pull/23', headRefName: 'x',
    }]));

    const result = await listAppPullRequests(APP);

    expect(result.pullRequests[0]).toMatchObject({
      isCrossRepository: null, maintainerCanModify: null, forkHead: null,
    });
  });

  it('keeps an answered empty GitHub list distinct from a failed read', async () => {
    execGh.mockResolvedValue('[]');

    const result = await listAppPullRequests(APP);

    expect(result).toMatchObject({ pullRequests: [], reason: 'no-open-pull-requests', transient: false });
  });

  it('does not turn a malformed nonempty GitHub response into an empty success', async () => {
    execGh.mockResolvedValue(JSON.stringify([null, { title: 'missing number' }]));

    const result = await listAppPullRequests(APP);

    expect(result).toMatchObject({
      pullRequests: [],
      reason: 'unreadable-response',
      transient: true,
    });
  });

  it('returns a transient sentinel when the forge cannot be reached', async () => {
    ensureForgeReachable.mockResolvedValue({
      ok: false,
      status: 'unauthenticated',
      remedy: 'run gh auth login',
    });

    const result = await listAppPullRequests(APP);

    expect(execGh).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      pullRequests: [],
      reason: 'gh-unauthenticated',
      transient: true,
      remedy: 'run gh auth login',
    });
  });

  it('passes the app-pinned forge account token and repo cwd to gh and reachability check', async () => {
    resolveForgeForRepoMock.mockResolvedValue({
      cli: 'gh',
      env: { ...process.env, GH_TOKEN: 'other-user-token' },
      account: 'other-user',
    });
    execGh.mockResolvedValue('[]');
    await listAppPullRequests({ ...APP, forgeAccount: 'other-user' });

    expect(resolveForgeForRepoMock).toHaveBeenCalledWith('/repo', { forgeAccount: 'other-user' });
    expect(ensureForgeReachable).toHaveBeenCalledWith('app-pull-requests', {
      hostname: 'github.com',
      env: expect.objectContaining({ GH_TOKEN: 'other-user-token' }),
    });
    expect(execGh).toHaveBeenCalledWith(
      expect.arrayContaining(['pr', 'list', '--repo', 'github.com/acme/widget']),
      undefined,
      expect.objectContaining({
        cwd: '/repo',
        env: expect.objectContaining({ GH_TOKEN: 'other-user-token' }),
      }),
    );
  });

  it('normalizes GitLab merge-request and pipeline state from the repo cwd', async () => {
    resolveAppForgeTarget.mockResolvedValue({
      tracker: 'plan',
      target: { forge: 'gitlab', fullName: 'group/widget', repoSpec: null, apiHost: null },
    });
    execGlabJson.mockResolvedValue({
      reason: 'ok',
      rows: [{
        iid: 8,
        title: 'Improve the editor',
        web_url: 'https://gitlab.example/group/widget/-/merge_requests/8',
        author: { username: 'bob' },
        created_at: '2026-08-03T00:00:00Z',
        updated_at: '2026-08-04T00:00:00Z',
        draft: true,
        sha: 'b'.repeat(40),
        source_branch: 'feat/editor',
        target_branch: 'main',
        approved: true,
        detailed_merge_status: 'mergeable',
        merge_status: 'can_be_merged',
        labels: ['enhancement'],
        head_pipeline: { status: 'success', web_url: 'https://gitlab.example/group/widget/-/pipelines/4' },
      }],
    });

    const result = await listAppPullRequests(APP);

    expect(execGlabJson).toHaveBeenCalledWith(['mr', 'list', '--per-page', '100'], '/repo');
    expect(result).toMatchObject({
      forge: 'gitlab',
      tracker: 'plan',
      pullRequests: [{
        number: 8,
        state: 'open',
        author: 'bob',
        isDraft: true,
        headSha: 'b'.repeat(40),
        headBranch: 'feat/editor',
        baseBranch: 'main',
        reviewDecision: 'APPROVED',
        mergeStateStatus: 'mergeable',
        mergeable: 'can_be_merged',
        checks: [{ name: 'Pipeline', status: 'SUCCESS', url: 'https://gitlab.example/group/widget/-/pipelines/4' }],
      }],
    });
  });

  it('returns a non-transient unsupported-forge sentinel without invoking a CLI', async () => {
    resolveAppForgeTarget.mockResolvedValue({ tracker: 'plan', target: null });

    const result = await listAppPullRequests(APP);

    expect(execGh).not.toHaveBeenCalled();
    expect(execGlabJson).not.toHaveBeenCalled();
    expect(result).toMatchObject({ tracker: 'plan', pullRequests: [], reason: 'unsupported-forge', transient: false });
  });
});

it('defers at the pagination boundary and rejects mixed malformed ownership rows', async () => {
  execGh.mockResolvedValue(JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ number: i + 1 }))));
  expect(await listAppPullRequests(APP)).toMatchObject({ transient: true, reason: 'incomplete-page', pullRequests: [] });
  execGh.mockResolvedValue(JSON.stringify([{ number: 1 }, { broken: true }]));
  expect(await listAppPullRequests(APP)).toMatchObject({ transient: true, reason: 'unreadable-response' });
});
