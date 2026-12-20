import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../../lib/http/index.js';
import { request } from '../../lib/testHelper.js';
import forgeBatchRoutes from './forgeBatch.js';

vi.mock('../../services/apps.js', () => ({ getAllApps: vi.fn() }));
vi.mock('../../services/appPullRequests.js', () => ({ listAppPullRequestsCached: vi.fn() }));
vi.mock('../../services/appIssues.js', () => ({ listAppIssuesCached: vi.fn() }));
vi.mock('./pullRequests.js', () => ({
  createActionStateReads: vi.fn(() => ({ tasks: vi.fn(), requests: vi.fn() })),
  listWithActionState: vi.fn(),
}));

import * as appsService from '../../services/apps.js';
import { listAppPullRequestsCached } from '../../services/appPullRequests.js';
import { listAppIssuesCached } from '../../services/appIssues.js';
import { createActionStateReads, listWithActionState } from './pullRequests.js';

const APPS = [
  { id: 'app-a', name: 'Alpha', repoPath: '/a' },
  { id: 'app-b', name: 'Beta', repoPath: '/b' },
  { id: 'app-c', name: 'Gamma' },
];

describe('cross-app forge batch routes', () => {
  let app;

  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use('/api/apps', forgeBatchRoutes);
    vi.clearAllMocks();
    appsService.getAllApps.mockResolvedValue(APPS);
  });

  it('answers issues per app id with the per-app contract and isolates one failing app', async () => {
    listAppIssuesCached.mockImplementation(async (a) => {
      if (a.id === 'app-b') throw new Error('boom');
      if (a.id === 'app-c') return { forge: null, reason: 'no-repo-path', transient: false, issues: [] };
      return { forge: 'github', reason: 'ok', transient: false, issues: [{ number: 1 }] };
    });

    const response = await request(app).get('/api/apps/issues');

    expect(response.status).toBe(200);
    expect(appsService.getAllApps).toHaveBeenCalledWith({ includeArchived: false });
    expect(response.body.results['app-a']).toEqual({
      appId: 'app-a', appName: 'Alpha', forge: 'github', reason: 'ok', transient: false, issues: [{ number: 1 }],
    });
    expect(response.body.results['app-c']).toMatchObject({ forge: null, reason: 'no-repo-path' });
    expect(response.body.errors).toEqual({ 'app-b': 'boom' });
    expect(listAppIssuesCached).toHaveBeenCalledWith(APPS[0], { refresh: false });
  });

  it('passes ?refresh=1 through and limits the batch to ?ids', async () => {
    listAppIssuesCached.mockResolvedValue({ forge: 'github', reason: 'ok', transient: false, issues: [] });

    const response = await request(app).get('/api/apps/issues?ids=app-b&refresh=1');

    expect(Object.keys(response.body.results)).toEqual(['app-b']);
    expect(listAppIssuesCached).toHaveBeenCalledTimes(1);
    expect(listAppIssuesCached).toHaveBeenCalledWith(APPS[1], { refresh: true });
  });

  it('annotates pull requests through one shared CoS read set per batch', async () => {
    listWithActionState.mockImplementation(async (a, { list }) => {
      await list(a);
      return { result: { forge: 'github', reason: 'ok', transient: false, pullRequests: [] } };
    });
    listAppPullRequestsCached.mockResolvedValue({});

    const response = await request(app).get('/api/apps/pull-requests?refresh=true');

    expect(response.status).toBe(200);
    expect(Object.keys(response.body.results)).toEqual(['app-a', 'app-b', 'app-c']);
    expect(createActionStateReads).toHaveBeenCalledTimes(1);
    const readSets = new Set(listWithActionState.mock.calls.map(([, options]) => options.reads));
    expect(readSets.size).toBe(1);
    expect(listAppPullRequestsCached).toHaveBeenCalledWith(APPS[0], { refresh: true });
    // ?refresh must also bypass the remembered pr-reviewer scope, not just the cached list.
    expect(listWithActionState.mock.calls.every(([, options]) => options.refresh === true)).toBe(true);
  });

  it('keeps the remembered pr-reviewer scope on a plain read', async () => {
    listWithActionState.mockResolvedValue({ result: { forge: 'github', reason: 'ok', transient: false, pullRequests: [] } });

    await request(app).get('/api/apps/pull-requests?ids=app-a');

    expect(listWithActionState.mock.calls[0][1].refresh).toBe(false);
  });
});
