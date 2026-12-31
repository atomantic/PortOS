import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { request } from '../../lib/testHelper.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import upstreamRoutes from './upstreamContributions.js';

vi.mock('../../lib/execGit.js', () => ({ execGit: vi.fn().mockResolvedValue({ stdout: 'portos\n' }) }));
vi.mock('../../services/apps.js', () => ({ getAppById: vi.fn() }));
vi.mock('../../services/managedAppRepositories.js', () => ({ resolveAppContributionTarget: vi.fn(), configuredRuntimeBranch: vi.fn().mockResolvedValue(null), isBranchName: name => typeof name === 'string' && name.length > 0 }));
vi.mock('../../services/forgeExecOptions.js', () => ({ resolveForgeExecOptions: vi.fn() }));
vi.mock('../../services/github/github.js', () => ({ execGh: vi.fn() }));

import { getAppById } from '../../services/apps.js';
import { resolveAppContributionTarget } from '../../services/managedAppRepositories.js';
import { resolveForgeExecOptions } from '../../services/forgeExecOptions.js';
import { execGh } from '../../services/github/github.js';

const origin = { fullName: 'example-owner/widget-fork', repositoryId: 12, repoSpec: 'github.com/example-owner/widget-fork', branch: 'main' };
const upstream = { owner: 'example-upstream', repo: 'widget', fullName: 'example-upstream/widget', repositoryId: 34, repoSpec: 'github.com/example-upstream/widget',
  webHost: 'github.com', apiHost: 'github.com', branch: 'main' };
const repoIdentity = ({ fullName, repositoryId }) => ({ nameWithOwner: fullName, databaseId: repositoryId });
const headSha = 'a'.repeat(40);
const pr = (number, extra = {}) => ({
  number, title: 'Fix widget', state: 'OPEN', isDraft: false, updatedAt: '2026-10-01T12:00:00Z',
  reviewDecision: 'CHANGES_REQUESTED', headRefName: 'fix-widget', headRefOid: headSha, baseRefName: 'main',
  headRepository: repoIdentity(origin), baseRepository: repoIdentity(upstream),
  commits: { nodes: [{ commit: { oid: headSha, statusCheckRollup: { state: 'FAILURE' } } }] },
  ...extra,
});
const response = (nodes, pageInfo = { hasNextPage: true, endCursor: 'next+c==' }, repository = repoIdentity(upstream)) =>
  JSON.stringify({ data: { repository: { ...repository, pullRequests: { nodes, pageInfo } } } });

describe('upstream contribution list route', () => {
  let app;
  beforeEach(() => {
    vi.clearAllMocks();
    app = express();
    app.use('/api/apps', upstreamRoutes);
    app.use(errorMiddleware);
    getAppById.mockResolvedValue({ id: 'widget', contributionMode: 'upstream', repoPath: '/repo/widget', forgeAccount: 'example' });
    resolveAppContributionTarget.mockResolvedValue({ origin, upstream });
    resolveForgeExecOptions.mockResolvedValue({ cwd: '/repo/widget', env: {} });
  });

  it('returns only the exact fork and exact upstream base, with current check and review state', async () => {
    execGh.mockResolvedValue(response([
      pr(1), pr(2, { state: 'MERGED' }), pr(3, { state: 'CLOSED' }), pr(4, { isDraft: true }),
      pr(5, { headRepository: { nameWithOwner: 'example-owner/other', databaseId: 99 } }),
      pr(6, { headRepository: { ...repoIdentity(origin), databaseId: 99 } }),
      pr(7, { baseRepository: { ...repoIdentity(upstream), databaseId: 99 } }),
      pr(8, { headRepository: null }),
      pr(9, { baseRepository: repoIdentity(origin) }),
      pr(10, { commits: { nodes: [{ commit: { oid: 'b'.repeat(40), statusCheckRollup: { state: 'SUCCESS' } } }] } }),
    ]));
    const result = await request(app).get('/api/apps/widget/upstream-contributions');
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ enabled: true, origin: origin.fullName, upstream: upstream.fullName, nextCursor: 'next+c==' });
    expect(result.body.contributions.map(row => row.number)).toEqual([1, 2, 3, 4, 10]);
    expect(result.body.contributions[0]).toMatchObject({ url: 'https://github.com/example-upstream/widget/pull/1',
      reviewDecision: 'CHANGES_REQUESTED', checkState: 'FAILURE', headBranch: 'fix-widget', headSha, baseBranch: 'main', followUpEligible: true });
    expect(result.body.contributions.slice(1, 4).every(row => !row.followUpEligible)).toBe(true);
    expect(result.body.contributions[4].checkState).toBeNull();
    expect(resolveForgeExecOptions).toHaveBeenCalledWith('/repo/widget', { forgeAccount: 'example' });
    expect(execGh).toHaveBeenCalledWith(expect.arrayContaining(['api', 'graphql', '--hostname', 'github.com',
      'owner=example-upstream', 'repo=widget', 'first=50']), 60000, expect.objectContaining({ cwd: '/repo/widget' }));
  });

  it('preserves an empty intermediate page, cursor, and a non-default upstream target branch', async () => {
    execGh.mockResolvedValueOnce(response([])).mockResolvedValueOnce(response([pr(4, { baseRefName: 'release' })], { hasNextPage: false, endCursor: null }));
    expect((await request(app).get('/api/apps/widget/upstream-contributions')).body).toMatchObject({ contributions: [], nextCursor: 'next+c==' });
    const result = await request(app).get('/api/apps/widget/upstream-contributions?cursor=next%2Bc%3D%3D');
    expect(result.body).toMatchObject({ contributions: [{ number: 4, baseBranch: 'release', followUpEligible: false }], nextCursor: null });
    expect(execGh.mock.calls[1][0]).toContain('after=next+c==');
  });

  it('offers follow-up for comment-only feedback without reading comment bodies', async () => {
    execGh.mockResolvedValue(response([pr(11, { reviewDecision: null, commits: { nodes: [] },
      comments: { totalCount: 2 }, reviewThreads: { totalCount: 0 } })]));
    const result = await request(app).get('/api/apps/widget/upstream-contributions');
    expect(result.body.contributions[0]).toMatchObject({ hasFeedback: true, followUpEligible: true, checkState: null });
    const query = execGh.mock.calls[0][0].find(arg => arg.startsWith('query='));
    expect(query).toContain('comments { totalCount }');
    expect(query).not.toContain('body');
  });

  it('makes no forge calls when disabled or query tries to override the repository', async () => {
    resolveAppContributionTarget.mockResolvedValue(null);
    expect((await request(app).get('/api/apps/widget/upstream-contributions')).body).toEqual({ enabled: false, contributions: [], nextCursor: null });
    expect(execGh).not.toHaveBeenCalled();
    expect((await request(app).get('/api/apps/widget/upstream-contributions?repository=other')).status).toBe(400);
    expect(execGh).not.toHaveBeenCalled();
  });

  it('does not mistake incorrect repository or failed list for zero contributions', async () => {
    for (const raw of [response([], undefined, repoIdentity(origin)), JSON.stringify({ errors: [{ message: 'Unavailable' }] }), 'invalid json']) {
      execGh.mockResolvedValueOnce(raw);
      const result = await request(app).get('/api/apps/widget/upstream-contributions');
      expect(result.status).toBe(502);
    }
  });
});
