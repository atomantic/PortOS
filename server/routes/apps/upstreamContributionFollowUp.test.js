import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { request } from '../../lib/testHelper.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import followUpRoutes from './upstreamContributionFollowUp.js';

vi.mock('../../services/apps.js', () => ({ getAppById: vi.fn() }));
vi.mock('../../services/upstreamContributionFollowUp.js', () => ({ queueContributionFollowUp: vi.fn() }));
import { getAppById } from '../../services/apps.js';
import { queueContributionFollowUp } from '../../services/upstreamContributionFollowUp.js';

const sha = 'a'.repeat(40);
const selection = { headSha: sha, headBranch: 'fix', baseBranch: 'main', originRepo: 'github.com/contributor/widget', upstreamRepo: 'github.com/maintainer/widget', originRepositoryId: 1, upstreamRepositoryId: 2 };
const record = { id: 'fixture', contributionMode: 'upstream', repoPath: '/fixture/repo' };
const path = '/api/apps/fixture/upstream-contributions/17/follow-up';

describe('explicit upstream contribution follow-up route', () => {
  let app;
  beforeEach(() => {
    vi.resetAllMocks();
    app = express();
    app.use(express.json());
    app.use('/api/apps', followUpRoutes);
    app.use(errorMiddleware);
    getAppById.mockResolvedValue(record);
    queueContributionFollowUp.mockResolvedValue({ task: { id: 'task-fixture' }, duplicate: false, started: true, queueReason: null });
  });

  it('passes only the managed app, PR number and exact visible SHA to the server', async () => {
    const result = await request(app).post(path).send(selection);
    expect(result.status).toBe(202);
    expect(result.body).toMatchObject({ task: { id: 'task-fixture' }, started: true });
    expect(queueContributionFollowUp).toHaveBeenCalledWith(record, 17, selection);
  });

  it.each([{}, { headSha: 'bad' }, { ...selection, repo: 'other/project' }, { ...selection, headBranch: null }])(
    'rejects malformed or extra target inputs', async body => {
      expect((await request(app).post(path).send(body)).status).toBe(400);
      expect(queueContributionFollowUp).not.toHaveBeenCalled();
    },
  );

  it('reports the existing queued owner without starting another task', async () => {
    queueContributionFollowUp.mockResolvedValue({ duplicate: true, task: { id: 'task-owner' }, started: false });
    const result = await request(app).post(path).send(selection);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ duplicate: true, task: { id: 'task-owner' }, started: false });
  });
});
