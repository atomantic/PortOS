import { beforeEach, describe, expect, it, vi } from 'vitest';

const apps = vi.hoisted(() => [{ id: 'app-1', repoPath: '/repo' }, { id: 'app-2', repoPath: '/other' }]);
const mocks = vi.hoisted(() => ({ listMaintenanceRuns: vi.fn(), startMaintenanceRun: vi.fn(), enrichAppsWithQuality: vi.fn(), readLaneIssues: vi.fn() }));
vi.mock('../apps.js', () => ({ getActiveApps: async () => apps }));
vi.mock('../maintenanceRun.js', () => mocks);
vi.mock('../appQuality.js', () => ({ enrichAppsWithQuality: mocks.enrichAppsWithQuality }));
vi.mock('../appLaneHealth.js', () => ({ readLaneIssues: mocks.readLaneIssues }));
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
  });

  describe('after a finding was closed', () => {
    const now = Date.parse('2026-09-09T12:00:00Z');
    const monday = '2026-09-07T09:00:00.000Z';
    const scanned = (category, worstSeverity) => ({ app_id: 'app-1', category, agent_id: `${category}-run`, assessed_at: new Date(monday), slice: null,
      report: { version: 1, category, score: 100, worstSeverity, coverage: 'broad', confidence: 'high', summary: 'Scan.', scannedFiles: 10, totalFiles: 10 } });
    const finding = { number: 1, title: 'Finding', labels: ['security'], createdAt: '2026-09-07T09:30:00Z', closedAt: null, state: 'open', stateReason: null };
    const saved = { ok: true, fetchedAt: '2026-09-07T12:00:00Z', truncated: false, issues: [finding], failedAt: null };
    const belowComposite = (params = {}) => run({ job, params: { qualityAuditBatch: { appId: 'app-1', selection: 'below-composite', ...params } } });

    beforeEach(async () => {
      const { enrichAppsWithQuality } = await vi.importActual('../appQuality.js');
      mocks.enrichAppsWithQuality.mockImplementation((targets, deps) => enrichAppsWithQuality(targets, { now, readFile: async () => null, getPeers: async () => [],
        query: async () => ({ rows: [scanned('security', 7), scanned('privacy', 0)] }), readLaneIssues: deps.readLaneIssues }));
    });

    it('asks the tracker again on Wednesday and starts no audit for the finding that was closed on Tuesday', async () => {
      const tuesday = { ...saved, fetchedAt: '2026-09-09T12:00:00Z', issues: [{ ...finding, state: 'closed', closedAt: '2026-09-08T15:00:00Z', stateReason: 'COMPLETED' }] };
      mocks.readLaneIssues.mockImplementation(async (_app, { fresh }) => (fresh ? tuesday : saved));
      expect(await belowComposite()).toEqual({ dispatched: false, reason: 'No quality checks match the selection' });
      expect(mocks.readLaneIssues).toHaveBeenCalledTimes(1);
      // Still open on Wednesday: the category is picked.
      mocks.readLaneIssues.mockResolvedValue({ ...saved, fetchedAt: '2026-09-09T12:00:00Z' });
      expect(await belowComposite()).toMatchObject({ dispatched: true });
      expect(mocks.startMaintenanceRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ taskTypes: ['security'] }));
    });

    it('leaves a repository out of the low-score selection when the tracker cannot be read, and says so', async () => {
      mocks.readLaneIssues.mockResolvedValue({ ok: false, reason: 'issues', failedAt: '2026-09-09T12:00:00.000Z' });
      expect(await belowComposite()).toEqual({ dispatched: false, reason: 'Could not check the tracker for one or more repositories, so their open findings are not known' });
      // A repository without a tracker still runs.
      mocks.readLaneIssues.mockResolvedValue({ ok: false, reason: 'forge-unavailable', failedAt: null });
      expect(await belowComposite()).toMatchObject({ dispatched: true });
      expect(mocks.startMaintenanceRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ taskTypes: ['security'] }));
    });

    it.each(['all', 'missing', 'security'])('starts the "%s" selection without waiting for the tracker, which it does not use', async selection => {
      expect(await belowComposite({ selection })).toMatchObject({ dispatched: true });
      expect(mocks.readLaneIssues).not.toHaveBeenCalled();
    });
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
