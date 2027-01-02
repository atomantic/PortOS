import { beforeEach, describe, expect, it, vi } from 'vitest';

const apps = vi.hoisted(() => [{ id: 'app-1', repoPath: '/repo' }, { id: 'app-2', repoPath: '/other' }]);
const mocks = vi.hoisted(() => ({ listMaintenanceRuns: vi.fn(), startMaintenanceRun: vi.fn(), enrichAppsWithQuality: vi.fn() }));
vi.mock('../apps.js', () => ({ getActiveApps: async () => apps }));
vi.mock('../maintenanceRun.js', () => mocks);
vi.mock('../appQuality.js', () => ({ enrichAppsWithQuality: mocks.enrichAppsWithQuality }));
vi.mock('../appLaneHealth.js', () => ({ readLaneIssues: vi.fn() }));
vi.mock('../appQualitySchedule.js', () => ({ inapplicableAuditReasons: vi.fn() }));

import { run } from './qualityAuditBatch.js';

const job = { providerId: 'codex', model: 'gpt-5', effort: 'high' };
const categories = [
  { id: 'security', score: 65, coverage: 'broad' },
  { id: 'privacy', score: 90, coverage: 'broad' },
  { id: 'api-contract', score: null },
  { id: 'accessibility', score: 60, applicable: false },
];

describe('scheduled quality batch', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.listMaintenanceRuns.mockResolvedValue([]);
    mocks.startMaintenanceRun.mockResolvedValue({});
    mocks.enrichAppsWithQuality.mockImplementation(async targets => targets.map(app => ({ ...app, quality: { score: 78, categories } })));
  });

  it.each([
    ['all', ['security', 'privacy', 'api-contract']],
    ['missing', ['api-contract']],
    ['below-composite', ['security']],
    ['accessibility', ['accessibility']],
  ])('evaluates %s at dispatch and passes the saved delivery options', async (selection, taskTypes) => {
    expect(await run({ job, params: { qualityAuditBatch: { appId: 'app-1', selection, mode: 'fix', auditDepth: 'quick', prCompletion: 'draft' } } })).toMatchObject({ dispatched: true });
    expect(mocks.startMaintenanceRun).toHaveBeenCalledExactlyOnceWith({
      appId: 'app-1', taskTypes, ...job, mode: 'fix', auditDepth: 'quick', prCompletion: 'draft',
      claimBetweenAudits: false, explicitCheck: selection === 'accessibility', exclusive: true,
    });
    // A category whose findings are closed is healthy again and must not be picked for a low score.
    expect(mocks.enrichAppsWithQuality.mock.lastCall[1]).toHaveProperty('readLaneIssues');
  });

  it.each([
    [1, 'Started 1 quality batch'],
    [2, 'Started 2 quality batches'],
  ])('summarizes %i started batch(es) with correct pluralization', async (count, summary) => {
    mocks.startMaintenanceRun.mockResolvedValue({});
    const targets = count === 1 ? [apps[0]] : apps;
    mocks.enrichAppsWithQuality.mockImplementation(async selected => selected.map(app => ({ ...app, quality: { score: 78, categories } })));
    expect(await run({ job, params: { qualityAuditBatch: { appId: count === 1 ? 'app-1' : 'all' } } })).toMatchObject({ dispatched: true, summary });
    expect(mocks.startMaintenanceRun).toHaveBeenCalledTimes(targets.length);
  });

  it('skips active batches and selects the remaining repositories', async () => {
    mocks.listMaintenanceRuns.mockResolvedValue([{ appId: 'app-1', status: 'running' }]);
    expect(await run({ job, params: { qualityAuditBatch: { appId: 'all' } } })).toMatchObject({ dispatched: true });
    expect(mocks.startMaintenanceRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      appId: 'app-2', auditDepth: 'deep', mode: 'file-issues', exclusive: true,
    }));
  });

  it('names why no batch started, and which did not when some did', async () => {
    const start = selection => run({ job, params: { qualityAuditBatch: { appId: selection } } });
    mocks.startMaintenanceRun.mockRejectedValue(new Error('Provider "codex" is switched off.'));
    expect(await start('all')).toEqual({ dispatched: false, reason: 'Could not start 2 quality batches: Provider "codex" is switched off' });
    mocks.startMaintenanceRun.mockResolvedValueOnce({});
    expect(await start('all')).toEqual({ dispatched: true, summary: 'Started 1 quality batch; 1 could not start: Provider "codex" is switched off.' });
  });

  it('names how many repositories were left out for want of evidence', async () => {
    mocks.enrichAppsWithQuality.mockResolvedValue([{ ...apps[0], quality: { score: 78, categories } }, { ...apps[1], quality: { unavailable: true } }]);
    expect(await run({ job, params: { qualityAuditBatch: { appId: 'all' } } })).toEqual({ dispatched: true, summary: 'Started 1 quality batch; quality evidence unavailable for 1 repository' });
  });

  it('does not dispatch when evidence or provider selection is unavailable', async () => {
    mocks.enrichAppsWithQuality.mockResolvedValue([{ ...apps[0], quality: { unavailable: true, categories } }]);
    expect(await run({ job, params: { qualityAuditBatch: { appId: 'app-1' } } })).toMatchObject({ dispatched: false, reason: expect.stringContaining('unavailable') });
    expect(await run({ job: {}, params: { qualityAuditBatch: { appId: 'app-1' } } })).toMatchObject({ dispatched: false });
    expect(mocks.startMaintenanceRun).not.toHaveBeenCalled();
  });
});
