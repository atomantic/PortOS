import { beforeEach, describe, expect, it, vi } from 'vitest';

const execGhMock = vi.fn();
const ensureForgeReachableMock = vi.fn();
vi.mock('../github/github.js', () => ({
  execGh: (...args) => execGhMock(...args),
  ensureForgeReachable: (...args) => ensureForgeReachableMock(...args),
}));

const mergePrMock = vi.fn();
vi.mock('../git/prs.js', () => ({
  mergePR: (...args) => mergePrMock(...args),
}));

const resolveForgeForRepoMock = vi.fn();
vi.mock('../forgeAuth.js', () => ({
  resolveForgeForRepo: (...args) => resolveForgeForRepoMock(...args),
}));

const getOriginInfoMock = vi.fn();
vi.mock('../../lib/gitRemote.js', () => ({
  getOriginInfo: (...args) => getOriginInfoMock(...args),
}));

const replaceByMetadataMock = vi.fn();
const getNotificationsMock = vi.fn();
const removeNotificationMock = vi.fn();
vi.mock('../notifications.js', () => ({
  replaceByMetadata: (...args) => replaceByMetadataMock(...args),
  getNotifications: (...args) => getNotificationsMock(...args),
  removeNotification: (...args) => removeNotificationMock(...args),
  NOTIFICATION_TYPES: { AGENT_WARNING: 'agent_warning' },
  PRIORITY_LEVELS: { HIGH: 'high' },
}));

const runModelAbuseScanMock = vi.fn();
vi.mock('../modelAbuseGuard.js', async (importOriginal) => ({
  ...(await importOriginal()),
  runModelAbuseScan: (...args) => runModelAbuseScanMock(...args),
}));

vi.mock('../untrustedContent.js', () => ({
  screenUntrustedContent: async ({ content }) => {
    const screening = await runModelAbuseScanMock({ content });
    return {
      ok: screening.ok && screening.safe === true,
      ...(screening.code ? { code: screening.code } : {}),
      ...(screening.message ? { message: screening.message } : {}),
      screening,
    };
  },
}));

const spawnPrRemediationFollowUpMock = vi.fn();
const PR_REMEDIATION_SPAWN = { QUEUED: 'queued', ALREADY_QUEUED: 'already-queued', FAILED: 'failed' };
vi.mock('../prRemediationFollowUp.js', () => ({
  PR_REMEDIATION_SPAWN,
  spawnPrRemediationFollowUp: (...args) => spawnPrRemediationFollowUpMock(...args),
}));

const apps = new Map();
const getActiveAppsMock = vi.fn(async () => [...apps.values()]);
const getAppByIdMock = vi.fn(async (id) => apps.get(id) || null);
const updateAppMock = vi.fn(async (id, patch) => {
  const next = { ...apps.get(id), ...patch };
  apps.set(id, next);
  return next;
});
vi.mock('../apps.js', () => ({
  getActiveApps: (...args) => getActiveAppsMock(...args),
  getAppById: (...args) => getAppByIdMock(...args),
  updateApp: (...args) => updateAppMock(...args),
}));

import { MAX_CONCURRENT_SWEEP_APPS, sweepPendingApprovals } from './approvalSweep.js';
import {
  MAX_CONCURRENT_PULL_REQUESTS,
  MAX_PENDING_APPROVAL_TICKS,
  processPendingApprovals,
  withdrawClosedPullRequestWarnings,
} from './pullRequestApprovals.js';
import { screenedPullRequestFingerprint } from '../../lib/prReviewContent.js';

const DIFF = [
  'diff --git a/src/example.js b/src/example.js',
  '--- a/src/example.js',
  '+++ b/src/example.js',
  '@@ -1,1 +1,2 @@',
  ' const safe = true;',
  '+const updated = true;',
].join('\n');

function createApp(index, approvedPullRequests = []) {
  return {
    id: `app-${index}`,
    name: `App ${index}`,
    repoPath: `/repos/app-${index}`,
    issueWatcherState: { approvedPullRequests },
  };
}

function pullRequest(number, overrides = {}) {
  return {
    id: `PR_node_${number}`,
    number,
    title: `Pull request ${number}`,
    body: `Body for pull request ${number}`,
    url: `https://github.com/o/r/pull/${number}`,
    state: 'OPEN',
    isDraft: false,
    author: { login: 'contributor' },
    assignees: [],
    labels: [{ name: 'good first issue' }],
    files: [{ path: 'src/example.js' }],
    additions: 1,
    deletions: 0,
    baseRefName: 'main',
    baseRefOid: 'b'.repeat(40),
    commits: [{ messageHeadline: `PR #${number}`, messageBody: '' }],
    headRefName: `contributor/pr-${number}`,
    headRefOid: 'a'.repeat(40),
    isCrossRepository: true,
    maintainerCanModify: false,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    statusCheckRollup: [{ conclusion: 'SUCCESS' }],
    ...overrides,
  };
}

function approvalFor(pr, overrides = {}) {
  return {
    number: pr.number,
    headSha: pr.headRefOid,
    contentFingerprint: screenedPullRequestFingerprint(pr, DIFF),
    authorLogin: pr.author.login,
    url: pr.url,
    ciPolicy: 'required',
    rebaseRequired: false,
    ticks: 0,
    ...overrides,
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createBarrier(expectedCount) {
  let count = 0;
  const gate = deferred();
  return {
    arrive() {
      count += 1;
      if (count >= expectedCount) gate.resolve();
      return gate.promise;
    },
  };
}

beforeEach(() => {
  apps.clear();
  execGhMock.mockReset();
  ensureForgeReachableMock.mockReset();
  ensureForgeReachableMock.mockResolvedValue({ ok: true, status: 'ok' });
  mergePrMock.mockReset();
  mergePrMock.mockResolvedValue({ success: true });
  resolveForgeForRepoMock.mockReset();
  resolveForgeForRepoMock.mockResolvedValue({ cli: 'gh', env: { GH_TOKEN: 'test-token' }, host: 'github.com', owner: 'o', account: 'o' });
  getOriginInfoMock.mockReset();
  getOriginInfoMock.mockImplementation(async (repoPath) => {
    const slug = String(repoPath || '').split('/').pop() || 'r';
    return { hasOrigin: true, host: 'github.com', owner: 'o', repo: slug, fullName: `o/${slug}`, isGithub: true };
  });
  replaceByMetadataMock.mockReset();
  replaceByMetadataMock.mockResolvedValue({ id: 'notification-1' });
  getNotificationsMock.mockReset();
  getNotificationsMock.mockResolvedValue([]);
  removeNotificationMock.mockReset();
  removeNotificationMock.mockResolvedValue(true);
  runModelAbuseScanMock.mockReset();
  runModelAbuseScanMock.mockResolvedValue({
    ok: true,
    safe: true,
    passed: true,
    code: 'security-guard-passed',
    guardId: 'llama-prompt-guard-2-86m',
    model: 'Llama Prompt Guard 2 86M',
    revision: 'a8ded8e697ce7c355e395a0df51f94adb4a2fd27',
    findings: [],
    layers: { deterministic: 'passed', classifier: 'passed', verdict: 'validated' },
    chunkCount: 1,
    minBenignScore: 0.99,
  });
  spawnPrRemediationFollowUpMock.mockReset();
  spawnPrRemediationFollowUpMock.mockResolvedValue({ status: PR_REMEDIATION_SPAWN.QUEUED, task: { id: 'task-1' } });
  getActiveAppsMock.mockClear();
  getAppByIdMock.mockReset();
  getAppByIdMock.mockImplementation(async (id) => apps.get(id) || null);
  updateAppMock.mockClear();
});

describe('approvalSweep bounded concurrency', () => {
  it('filters ineligible apps before resolveContext and sweeps eligible apps concurrently up to MAX_CONCURRENT_SWEEP_APPS', async () => {
    const eligibleCount = MAX_CONCURRENT_SWEEP_APPS + 2;
    for (let i = 1; i <= eligibleCount; i++) {
      const pr = pullRequest(i, { statusCheckRollup: [{ status: 'IN_PROGRESS' }] });
      apps.set(`app-${i}`, createApp(i, [approvalFor(pr)]));
    }
    // Ineligible apps have neither pending approvals nor warning notifications.
    apps.set('app-idle-1', createApp(101, []));
    apps.set('app-idle-2', createApp(102, []));

    let inFlight = 0;
    let peakInFlight = 0;
    const batchBarrier = createBarrier(MAX_CONCURRENT_SWEEP_APPS);
    let arrivedFirstWave = 0;

    getOriginInfoMock.mockImplementation(async (repoPath) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      if (arrivedFirstWave < MAX_CONCURRENT_SWEEP_APPS) {
        arrivedFirstWave += 1;
        // Deadlocks if drainApps reverts to sequential execution.
        await batchBarrier.arrive();
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      const slug = String(repoPath).split('/').pop();
      return { hasOrigin: true, host: 'github.com', owner: 'o', repo: slug, fullName: `o/${slug}`, isGithub: true };
    });

    execGhMock.mockImplementation(async (args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        const number = Number(args[2]);
        return JSON.stringify(pullRequest(number, { statusCheckRollup: [{ status: 'IN_PROGRESS' }] }));
      }
      if (args[0] === 'pr' && args[1] === 'diff') return DIFF;
      return '{}';
    });

    await sweepPendingApprovals();

    expect(peakInFlight).toBe(MAX_CONCURRENT_SWEEP_APPS);
    expect(getOriginInfoMock).toHaveBeenCalledTimes(eligibleCount);
    expect(getOriginInfoMock).not.toHaveBeenCalledWith('/repos/app-101');
    expect(getOriginInfoMock).not.toHaveBeenCalledWith('/repos/app-102');
    for (let i = 1; i <= eligibleCount; i++) {
      expect(apps.get(`app-${i}`).issueWatcherState.approvedPullRequests).toEqual([
        expect.objectContaining({ number: i, ticks: 1 }),
      ]);
    }
  });

  it('isolates per-app errors in resolveContext without aborting sibling apps', async () => {
    const pr1 = pullRequest(1, { statusCheckRollup: [{ status: 'IN_PROGRESS' }] });
    const pr2 = pullRequest(2, { statusCheckRollup: [{ status: 'IN_PROGRESS' }] });
    apps.set('app-1', createApp(1, [approvalFor(pr1)]));
    apps.set('app-2', createApp(2, [approvalFor(pr2)]));

    ensureForgeReachableMock.mockImplementation(async (_caller, opts) => {
      if (opts?.env?.APP_ID === 'app-1') throw new Error('forge transport crashed');
      return { ok: true, status: 'ok' };
    });
    resolveForgeForRepoMock.mockImplementation(async (repoPath) => ({
      cli: 'gh',
      env: { GH_TOKEN: 'test-token', APP_ID: repoPath.endsWith('app-1') ? 'app-1' : 'app-2' },
      host: 'github.com',
      owner: 'o',
      account: 'o',
    }));
    execGhMock.mockImplementation(async (args) => {
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify(pr2);
      if (args[0] === 'pr' && args[1] === 'diff') return DIFF;
      return '{}';
    });

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await sweepPendingApprovals();
    errSpy.mockRestore();

    expect(apps.get('app-1').issueWatcherState.approvedPullRequests).toEqual([expect.objectContaining({ number: 1, ticks: 0 })]);
    expect(apps.get('app-2').issueWatcherState.approvedPullRequests).toEqual([expect.objectContaining({ number: 2, ticks: 1 })]);
  });

  it('checks warning notifications concurrently up to MAX_CONCURRENT_PULL_REQUESTS and isolates per-warning errors', async () => {
    const app = createApp(1, []);
    const ctx = { cwd: app.repoPath, env: {}, host: 'github.com', repoSpec: 'o/app-1', repoFullName: 'o/app-1' };
    const warningCount = MAX_CONCURRENT_PULL_REQUESTS + 2;
    getNotificationsMock.mockResolvedValue(
      Array.from({ length: warningCount }, (_, index) => ({
        id: `warn-${index + 1}`,
        type: 'agent_warning',
        metadata: { appId: app.id, issueWatcherPrNumber: index + 1 },
      }))
    );

    let inFlight = 0;
    let peakInFlight = 0;
    const barrier = createBarrier(MAX_CONCURRENT_PULL_REQUESTS);
    let arrived = 0;

    execGhMock.mockImplementation(async (args) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      if (arrived < MAX_CONCURRENT_PULL_REQUESTS) {
        arrived += 1;
        await barrier.arrive();
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      return JSON.stringify(pullRequest(Number(args[2]), { state: 'CLOSED' }));
    });
    removeNotificationMock.mockImplementation(async (id) => {
      if (id === 'warn-2') throw new Error('disk full');
      return true;
    });

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await withdrawClosedPullRequestWarnings(app, ctx);
    errSpy.mockRestore();

    expect(peakInFlight).toBe(MAX_CONCURRENT_PULL_REQUESTS);
    expect(removeNotificationMock).toHaveBeenCalledTimes(warningCount);
  });

  it('reuses PR metadata fetched for warning checks during the approval loop', async () => {
    const pr7 = pullRequest(7, { statusCheckRollup: [{ status: 'IN_PROGRESS' }] });
    const app = createApp(1, [approvalFor(pr7)]);
    apps.set(app.id, app);
    getNotificationsMock.mockResolvedValue([
      { id: 'warn-7', type: 'agent_warning', metadata: { appId: app.id, issueWatcherPrNumber: 7 } },
    ]);

    let prViewCalls = 0;
    execGhMock.mockImplementation(async (args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        prViewCalls += 1;
        return JSON.stringify(pr7);
      }
      if (args[0] === 'pr' && args[1] === 'diff') return DIFF;
      return '{}';
    });

    const ctx = { cwd: app.repoPath, env: {}, host: 'github.com', repoSpec: 'o/app-1', repoFullName: 'o/app-1' };
    await processPendingApprovals(app, ctx);

    // 1 initial cached read shared by warning + approval, plus 1 fresh read inside
    // assessCurrentPullRequest's compareCurrent() verification.
    expect(prViewCalls).toBe(2);
    expect(removeNotificationMock).not.toHaveBeenCalled();
    expect(apps.get(app.id).issueWatcherState.approvedPullRequests).toEqual([
      expect.objectContaining({ number: 7, ticks: 1 }),
    ]);
  });

  it('fetches readPullRequest and readDiff in parallel, and runs assessCurrentPullRequest and eligibilityFactsStillCurrent in parallel', async () => {
    const pr = pullRequest(7, { statusCheckRollup: [{ status: 'IN_PROGRESS' }] });
    const approval = approvalFor(pr, {
      eligibilityFacts: {
        linkedIssueNumbers: [42],
        openLinkedIssueNumbers: [42],
        openerAssignedIssueNumbers: [42],
        unassignedIssueNumbers: [],
        issueLookupComplete: true,
      },
    });
    const app = createApp(1, [approval]);
    apps.set(app.id, app);

    const viewDiffBarrier = createBarrier(2);
    const assessEligibilityBarrier = createBarrier(2);

    execGhMock.mockImplementation(async (args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        await viewDiffBarrier.arrive();
        return JSON.stringify(pr);
      }
      if (args[0] === 'pr' && args[1] === 'diff') {
        await viewDiffBarrier.arrive();
        return DIFF;
      }
      if (args[0] === 'api' && args.some((arg) => String(arg).endsWith('/issues/42'))) {
        await assessEligibilityBarrier.arrive();
        return JSON.stringify({ number: 42, state: 'open', assignees: [{ login: 'contributor' }] });
      }
      return '{}';
    });

    runModelAbuseScanMock.mockImplementation(async () => {
      await assessEligibilityBarrier.arrive();
      return { ok: true, safe: true, findings: [] };
    });

    const ctx = { cwd: app.repoPath, env: {}, host: 'github.com', repoSpec: 'o/app-1', repoFullName: 'o/app-1' };
    await processPendingApprovals(app, ctx);

    expect(apps.get(app.id).issueWatcherState.approvedPullRequests).toEqual([
      expect.objectContaining({ number: 7, ticks: 1 }),
    ]);
  });

  it('evaluates independent approvals concurrently up to MAX_CONCURRENT_PULL_REQUESTS and preserves deterministic ordering', async () => {
    const prs = [10, 20, 30, 40, 50].map((num) => pullRequest(num, {
      statusCheckRollup: num === 30 || num === 50
        ? [{ conclusion: 'FAILURE' }]
        : [{ status: 'IN_PROGRESS' }],
    }));
    const approvals = prs.map((pr) => approvalFor(pr));
    const app = createApp(1, approvals);
    apps.set(app.id, app);

    let inFlight = 0;
    let peakInFlight = 0;
    const barrier = createBarrier(MAX_CONCURRENT_PULL_REQUESTS);
    let arrived = 0;
    // Reverse completion delays so higher PR numbers finish before lower ones.
    const delayByPr = new Map([[10, 40], [20, 25], [30, 15], [40, 10], [50, 5]]);

    execGhMock.mockImplementation(async (args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        const number = Number(args[2]);
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        if (arrived < MAX_CONCURRENT_PULL_REQUESTS) {
          arrived += 1;
          await barrier.arrive();
        }
        await new Promise((resolve) => setTimeout(resolve, delayByPr.get(number) ?? 5));
        inFlight -= 1;
        return JSON.stringify(prs.find((p) => p.number === number));
      }
      if (args[0] === 'pr' && args[1] === 'diff') return DIFF;
      if (args[0] === 'pr' && args[1] === 'edit') return '';
      return '{}';
    });

    const ctx = { cwd: app.repoPath, env: {}, host: 'github.com', repoSpec: 'o/app-1', repoFullName: 'o/app-1' };
    await processPendingApprovals(app, ctx);

    expect(peakInFlight).toBe(MAX_CONCURRENT_PULL_REQUESTS);
    // Remaining approvals stay in deterministic input order [10, 20, 40].
    expect(apps.get(app.id).issueWatcherState.approvedPullRequests.map((entry) => entry.number)).toEqual([10, 20, 40]);
    // Handbacks recorded for CI failures stay in deterministic input order [30, 50].
    expect(apps.get(app.id).issueWatcherState.prHandbacks.map((entry) => entry.number)).toEqual([30, 50]);
  });

  it('serializes mergePR per app while allowing merges on different apps to run concurrently', async () => {
    const app1Prs = [1, 2, 3].map((num) => pullRequest(num));
    const app2Prs = [4].map((num) => pullRequest(num));
    apps.set('app-1', createApp(1, app1Prs.map((pr) => approvalFor(pr))));
    apps.set('app-2', createApp(2, app2Prs.map((pr) => approvalFor(pr))));

    const allPrs = new Map([...app1Prs, ...app2Prs].map((pr) => [pr.number, pr]));
    execGhMock.mockImplementation(async (args) => {
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify(allPrs.get(Number(args[2])));
      if (args[0] === 'pr' && args[1] === 'diff') return DIFF;
      return '{}';
    });

    const activeByRepo = new Map();
    const peakByRepo = new Map();
    let totalActive = 0;
    let peakTotalActive = 0;
    const crossAppBarrier = createBarrier(2);
    let arrivedCrossApp = 0;

    mergePrMock.mockImplementation(async (repoPath) => {
      const nextRepoActive = (activeByRepo.get(repoPath) || 0) + 1;
      activeByRepo.set(repoPath, nextRepoActive);
      peakByRepo.set(repoPath, Math.max(peakByRepo.get(repoPath) || 0, nextRepoActive));
      totalActive += 1;
      peakTotalActive = Math.max(peakTotalActive, totalActive);

      if (arrivedCrossApp < 2 && (repoPath === '/repos/app-1' || repoPath === '/repos/app-2')) {
        arrivedCrossApp += 1;
        await crossAppBarrier.arrive();
      }
      await new Promise((resolve) => setTimeout(resolve, 15));

      activeByRepo.set(repoPath, activeByRepo.get(repoPath) - 1);
      totalActive -= 1;
      return { success: true };
    });

    await sweepPendingApprovals();

    expect(mergePrMock).toHaveBeenCalledTimes(4);
    expect(peakByRepo.get('/repos/app-1')).toBe(1);
    expect(peakByRepo.get('/repos/app-2')).toBe(1);
    expect(peakTotalActive).toBe(2);
    expect(apps.get('app-1').issueWatcherState.approvedPullRequests).toEqual([]);
    expect(apps.get('app-2').issueWatcherState.approvedPullRequests).toEqual([]);
  });

  it('serializes updatePullRequestBranch per app when multiple approvals require rebase', async () => {
    const prs = [11, 12, 13].map((num) => pullRequest(num));
    const app = createApp(1, prs.map((pr) => approvalFor(pr, { rebaseRequired: true })));
    apps.set(app.id, app);

    let activeUpdateBranch = 0;
    let peakUpdateBranch = 0;

    execGhMock.mockImplementation(async (args) => {
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify(prs.find((p) => p.number === Number(args[2])));
      if (args[0] === 'pr' && args[1] === 'diff') return DIFF;
      if (args[0] === 'api' && args.some((arg) => String(arg).includes('/compare/'))) {
        return JSON.stringify({ behind_by: 1 });
      }
      if (args[0] === 'api' && args.some((arg) => String(arg).includes('/update-branch'))) {
        activeUpdateBranch += 1;
        peakUpdateBranch = Math.max(peakUpdateBranch, activeUpdateBranch);
        await new Promise((resolve) => setTimeout(resolve, 15));
        activeUpdateBranch -= 1;
        return '{}';
      }
      return '{}';
    });

    const ctx = { cwd: app.repoPath, env: {}, host: 'github.com', repoSpec: 'o/app-1', repoFullName: 'o/app-1' };
    await processPendingApprovals(app, ctx);

    expect(peakUpdateBranch).toBe(1);
    expect(apps.get(app.id).issueWatcherState.approvedPullRequests).toEqual([]);
  });

  it('isolates unexpected per-PR errors and preserves the failed approval while advancing sibling PRs', async () => {
    const pr1 = pullRequest(1, { statusCheckRollup: [{ status: 'IN_PROGRESS' }] });
    const pr2 = pullRequest(2, { statusCheckRollup: [{ status: 'IN_PROGRESS' }] });
    const app = createApp(1, [
      approvalFor(pr1, {
        ticks: 2,
        eligibilityFacts: { operatorListedAuthor: true, issueLookupComplete: true },
      }),
      approvalFor(pr2, { ticks: 2 }),
    ]);
    apps.set(app.id, app);

    getAppByIdMock.mockImplementation(async (id, opts) => {
      if (opts?.fresh) throw new Error('transient store failure');
      return apps.get(id) || null;
    });
    execGhMock.mockImplementation(async (args) => {
      if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify(Number(args[2]) === 1 ? pr1 : pr2);
      if (args[0] === 'pr' && args[1] === 'diff') return DIFF;
      return '{}';
    });

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = { cwd: app.repoPath, env: {}, host: 'github.com', repoSpec: 'o/app-1', repoFullName: 'o/app-1' };
    await processPendingApprovals(app, ctx);
    errSpy.mockRestore();

    // PR #1 failed unexpectedly so it is preserved unchanged (ticks: 2); PR #2 advanced normally (ticks: 3).
    expect(apps.get(app.id).issueWatcherState.approvedPullRequests).toEqual([
      expect.objectContaining({ number: 1, ticks: 2 }),
      expect.objectContaining({ number: 2, ticks: 3 }),
    ]);
  });

  it('preserves deterministic drop log ordering when multiple PRs are dropped out of order', async () => {
    const pr1 = pullRequest(1, { headRefOid: 'c'.repeat(40) });
    const pr2 = pullRequest(2, { headRefOid: 'd'.repeat(40) });
    const app = createApp(1, [
      approvalFor(pullRequest(1), { headSha: 'a'.repeat(40) }),
      approvalFor(pullRequest(2), { headSha: 'a'.repeat(40) }),
    ]);
    apps.set(app.id, app);

    execGhMock.mockImplementation(async (args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        const number = Number(args[2]);
        await new Promise((resolve) => setTimeout(resolve, number === 1 ? 30 : 5));
        return JSON.stringify(number === 1 ? pr1 : pr2);
      }
      if (args[0] === 'pr' && args[1] === 'diff') return DIFF;
      return '{}';
    });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ctx = { cwd: app.repoPath, env: {}, host: 'github.com', repoSpec: 'o/app-1', repoFullName: 'o/app-1' };
    await processPendingApprovals(app, ctx);

    const dropLogs = warnSpy.mock.calls.map(([msg]) => msg);
    warnSpy.mockRestore();
    expect(dropLogs).toEqual([
      expect.stringContaining('PR #1'),
      expect.stringContaining('PR #2'),
    ]);
    expect(apps.get(app.id).issueWatcherState.approvedPullRequests).toEqual([]);
  });

  it('achieves bounded parallel speedup on a 10-app x (2 warnings + 4 approvals) workload', async () => {
    const appCount = 10;
    const warningsPerApp = 2;
    const approvalsPerApp = 4;
    const notifications = [];
    const prByKey = new Map();

    for (let appIdx = 1; appIdx <= appCount; appIdx++) {
      const appId = `app-${appIdx}`;
      const approvals = [];
      for (let prIdx = 1; prIdx <= approvalsPerApp; prIdx++) {
        const number = appIdx * 100 + prIdx;
        const pr = pullRequest(number, { statusCheckRollup: [{ status: 'IN_PROGRESS' }] });
        prByKey.set(`${appId}:${number}`, pr);
        approvals.push(approvalFor(pr, { ticks: MAX_PENDING_APPROVAL_TICKS - 2 }));
      }
      for (let wIdx = 1; wIdx <= warningsPerApp; wIdx++) {
        // First warning overlaps with approval #1 (tests cache reuse), second is a separate closed PR.
        const number = wIdx === 1 ? appIdx * 100 + 1 : appIdx * 100 + 50 + wIdx;
        if (!prByKey.has(`${appId}:${number}`)) {
          prByKey.set(`${appId}:${number}`, pullRequest(number, { state: 'CLOSED' }));
        }
        notifications.push({
          id: `warn-${appIdx}-${wIdx}`,
          type: 'agent_warning',
          metadata: { appId, issueWatcherPrNumber: number },
        });
      }
      apps.set(appId, createApp(appIdx, approvals));
    }
    getNotificationsMock.mockResolvedValue(notifications);

    const ioDelayMs = 15;
    let ghCalls = 0;
    let activeGhCalls = 0;
    let peakGhCalls = 0;
    execGhMock.mockImplementation(async (args, _timeout, opts) => {
      ghCalls += 1;
      activeGhCalls += 1;
      peakGhCalls = Math.max(peakGhCalls, activeGhCalls);
      await new Promise((resolve) => setTimeout(resolve, ioDelayMs));
      activeGhCalls -= 1;
      const appId = String(opts?.cwd || '').split('/').pop();
      if (args[0] === 'pr' && args[1] === 'view') {
        return JSON.stringify(prByKey.get(`${appId}:${Number(args[2])}`));
      }
      if (args[0] === 'pr' && args[1] === 'diff') return DIFF;
      return '{}';
    });

    const startedAt = Date.now();
    await sweepPendingApprovals();
    const elapsedMs = Date.now() - startedAt;

    // Per app: 2 warning pr views + (4 approval pr views - 1 cached from warning) + 4 approval pr diffs
    // + 4 * 2 fresh compareCurrent() reads inside assessCurrentPullRequest = 17 gh calls per app (170 total).
    expect(ghCalls).toBe(appCount * (warningsPerApp + approvalsPerApp * 4 - 1));
    expect(peakGhCalls).toBeGreaterThan(1);
    expect(peakGhCalls).toBeLessThanOrEqual(MAX_CONCURRENT_SWEEP_APPS * MAX_CONCURRENT_PULL_REQUESTS * 2);
    expect(elapsedMs).toBeLessThan((ghCalls * ioDelayMs) / 4);
    expect(removeNotificationMock).toHaveBeenCalledTimes(appCount);
  });
});
