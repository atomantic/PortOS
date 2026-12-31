import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  build: vi.fn(), detect: vi.fn(), preflight: vi.fn(), execOptions: vi.fn(),
}));
vi.mock('./cosTaskClaimWork.js', () => ({
  buildClaimWorkTask: mocks.build,
  resolveClaimAuthorFilter: (explicit, metadata) => explicit ?? metadata.issueAuthorFilter,
  resolveClaimWorkMetadata: async () => ({ metadata: { issueAuthorFilter: 'owner', issueExcludeLabels: ['blocked'], issueMinAgeMinutes: 2 } }),
}));
vi.mock('../perpetualWork.js', () => ({ detectGithubIssues: mocks.detect, detectActionableWork: mocks.detect }));
vi.mock('../forgeExecOptions.js', () => ({ resolveForgeExecOptions: mocks.execOptions }));
vi.mock('../appIssues.js', () => ({ prepareAppIssueClaim: mocks.preflight }));
import { buildManualClaimTask } from './manualClaimTask.js';

describe('manual upstream claim selection', () => {
  const app = { id: 'widget', name: 'Widget', repoPath: '/repo', contributionMode: 'upstream', forgeAccount: 'contributor' };
  const workflow = { label: 'Next', settings: {} };
  const pin = { originRepo: 'github.com/acme/widget', upstreamRepo: 'github.com/friend/widget', originId: 1, upstreamId: 2, baseBranch: 'main' };
  const upstream = { repo: 'friend/widget', contributionMode: 'upstream', host: 'github.com', branch: 'main', contributionTargetAtQueue: pin };
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.detect.mockResolvedValue({ actionable: true, candidates: [{ number: 42, contributionTargetAtQueue: pin }] });
    mocks.execOptions.mockResolvedValue({ env: {} });
    mocks.preflight.mockResolvedValue({ issueContext: { number: 42, title: 'Canonical issue', body: 'Upstream contents' }, forgeContext: upstream, dispatchHints: { model: 'medium', effort: 'high' } });
    mocks.build.mockImplementation(async (_app, options) => ({
      target: options.target, tracker: 'github', taskMetadata: { claimServerCheckout: true, ...(options.forgeContext ? { contributionTargetAtQueue: options.forgeContext.contributionTargetAtQueue } : {}) }, prompt: 'pinned',
    }));
  });
  it('selects a server-filtered candidate and rebuilds the prompt with fresh upstream content', async () => {
    const result = await buildManualClaimTask(app, workflow, {});
    expect(mocks.detect).toHaveBeenCalledWith(app, { issueAuthorFilter: 'owner', issueExcludeLabels: ['blocked'], issueMinAgeMinutes: 2, requireComplete: true, env: {} });
    expect(mocks.execOptions).toHaveBeenCalledWith('/repo', { forgeAccount: 'contributor' });
    expect(mocks.preflight).toHaveBeenCalledWith(app, '42', 'github', { includePreflight: true, expectedContributionTarget: pin });
    expect(mocks.build).toHaveBeenLastCalledWith(app, expect.objectContaining({ target: '42', forgeContext: upstream, preverified: true, nonEpic: true, issueContext: { number: 42, title: 'Canonical issue', body: 'Upstream contents' } }));
    expect(result.taskMetadata).toMatchObject({ claimTarget: '42', claimServerCheckout: true, model: 'medium', effort: 'high' });
  });
  it('uses authoritative preflight hints for ordinary next-item claims too, without trusting UI issue body', async () => {
    const localApp = { ...app, contributionMode: 'origin' };
    mocks.detect.mockResolvedValueOnce({ actionable: true, candidates: [{ number: 42, author: 'alice' }] });
    mocks.preflight.mockResolvedValueOnce({ issueContext: { number: 42, title: 'Verified issue', body: 'Trusted only as data' }, dispatchHints: { model: 'light', effort: 'low' } });
    const result = await buildManualClaimTask(localApp, workflow, {});
    expect(mocks.detect).toHaveBeenCalledWith('claim-issue', localApp, expect.objectContaining({ issueAuthorFilter: 'owner', requireComplete: true }));
    expect(result.taskMetadata).toMatchObject({ claimTarget: '42', model: 'light', effort: 'low' });
    const pinned = await buildManualClaimTask(localApp, workflow, { target: '42', issueContext: { body: 'model:ultra' } });
    expect(pinned.taskMetadata).toMatchObject({ model: 'medium', effort: 'high' });
  });

  it('does not enqueue an unbound fallback when detector cannot produce an issue', async () => {
    mocks.detect.mockResolvedValueOnce({ transient: true, reason: 'contribution-target-unverified', remedy: 'Verify upstream' });
    await expect(buildManualClaimTask(app, workflow, {})).rejects.toMatchObject({ code: 'UPSTREAM_CLAIM_UNAVAILABLE', status: 503 });
    expect(mocks.build).not.toHaveBeenCalled();
  });
  it('refuses to decompose an upstream epic', async () => {
    mocks.preflight.mockResolvedValueOnce({ epic: true });
    await expect(buildManualClaimTask(app, workflow, { target: '42' })).rejects.toMatchObject({ code: 'UPSTREAM_EPIC_UNSUPPORTED' });
  });
});
