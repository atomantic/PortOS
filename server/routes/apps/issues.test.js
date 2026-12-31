import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../../lib/http/index.js';
import { request } from '../../lib/testHelper.js';
import issueRoutes from './issues.js';

vi.mock('../../services/apps.js', () => ({
  getAppById: vi.fn(),
}));
vi.mock('../../services/managedAppRepositories.js', () => ({
  pinAppForkOperation: vi.fn(),
  resolvePinnedForkOperationApp: vi.fn(),
}));
vi.mock('../../services/appIssues.js', () => ({
  listAppIssues: vi.fn(),
}));

import * as appsService from '../../services/apps.js';
import { listAppIssues } from '../../services/appIssues.js';
import { pinAppForkOperation, resolvePinnedForkOperationApp } from '../../services/managedAppRepositories.js';

describe('GET /api/apps/:id/issues', () => {
  let app;

  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use('/api/apps', issueRoutes);
    vi.clearAllMocks();
    appsService.getAppById.mockResolvedValue({ id: 'app-001', name: 'Widget', repoPath: '/repo' });
  });

  it('passes the loaded app to the lister and returns its payload with app identity', async () => {
    listAppIssues.mockResolvedValue({
      forge: 'github',
      fullName: 'acme/widget',
      issues: [{ number: 1, title: 'Bug', labels: [], assignees: [] }],
      reason: 'ok',
      transient: false,
      remedy: null,
    });

    const response = await request(app).get('/api/apps/app-001/issues');

    expect(response.status).toBe(200);
    expect(listAppIssues).toHaveBeenCalledWith({ id: 'app-001', name: 'Widget', repoPath: '/repo' }, { interactive: true });
    expect(response.body).toMatchObject({
      appId: 'app-001',
      appName: 'Widget',
      forge: 'github',
      fullName: 'acme/widget',
      reason: 'ok',
      transient: false,
    });
    expect(response.body.issues).toHaveLength(1);
  });

  it('lists fork and upstream independently while preserving saved upstream authority', async () => {
    const selected = { id: 'app-001', name: 'Widget', repoPath: '/repo', contributionMode: 'upstream' };
    const scoped = { ...selected, contributionMode: 'origin' };
    appsService.getAppById.mockResolvedValue(selected);
    const pin = { contributionModeAtQueue: 'origin' };
    pinAppForkOperation.mockResolvedValue(pin);
    resolvePinnedForkOperationApp.mockResolvedValue(scoped);
    listAppIssues.mockImplementation(async a => ({ fullName: a.contributionMode === 'origin' ? 'acme/fork' : 'acme/upstream', issues: [{ number: 42 }] }));
    const origin = await request(app).get('/api/apps/app-001/fork-issues');
    const upstream = await request(app).get('/api/apps/app-001/upstream-issues');
    expect(origin.body).toMatchObject({ repositoryScope: 'origin', fullName: 'acme/fork' });
    expect(upstream.body).toMatchObject({ repositoryScope: 'upstream', fullName: 'acme/upstream' });
    expect(resolvePinnedForkOperationApp).toHaveBeenCalledWith(selected, pin);
    expect(selected.contributionMode).toBe('upstream');
  });

  it('rejects explicit upstream listing after the contribution policy changes', async () => {
    const response = await request(app).get('/api/apps/app-001/upstream-issues');
    expect(response.status).toBe(409);
    expect(listAppIssues).not.toHaveBeenCalled();
  });

  it('surfaces the transient sentinel verbatim rather than flattening it to an empty list', async () => {
    listAppIssues.mockResolvedValue({
      forge: 'github', fullName: 'acme/widget', issues: [],
      reason: 'gh-unauthenticated', transient: true, remedy: 'run gh auth login',
    });

    const response = await request(app).get('/api/apps/app-001/issues');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ reason: 'gh-unauthenticated', transient: true, remedy: 'run gh auth login' });
  });

  it('404s for an unknown app without calling the forge', async () => {
    appsService.getAppById.mockResolvedValue(null);

    const response = await request(app).get('/api/apps/app-999/issues');

    expect(response.status).toBe(404);
    expect(listAppIssues).not.toHaveBeenCalled();
  });
});
