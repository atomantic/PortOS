import { beforeEach, describe, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({ state: null, tasks: [], prs: [], backlog: [], peers: [], adds: [], updates: [], save: vi.fn(), branch: '', account: 'atomantic', fullName: 'atomantic/example', execOptions: [], nextPrs: null, prReads: 0, prStates: {}, dependencyOpen: false, execGhFailureOn: null, invalidGhJsonOn: null, issueTruncated: false, readiness: { shouldRun: true }, requests: [], duplicate: false, prepare: vi.fn(), record: vi.fn(), execution: vi.fn(), dependencyRunning: false, metadata: vi.fn(), detectCalls: [], stateRefs: [], afterStateRead: null, extraApps: [], userCalls: 0, accountError: null }));
vi.mock('./cos/cosState.js', () => ({ loadState: async () => m.state, saveState: m.save, withStateLock: async fn => fn(), isImprovementEnabled: state => state.config.improvementEnabled }));
vi.mock('./apps.js', () => ({ getActiveApps: async () => [{ id: 'app', name: 'Example', repoPath: '/example' }, ...m.extraApps] }));
vi.mock('./cos/cosClaimOwnershipState.js', () => ({ withClaimOwnershipLock: async fn => fn() }));
vi.mock('./cos/cosTaskStore.js', () => ({ getTaskById: async id => { return structuredClone(m.tasks.find(item => item.id === id) || null); }, getAllTasks: async () => ({ user: { tasks: [] }, cos: { tasks: m.tasks } }), updateTask: async (id, updates, type, options) => {
  m.updates.push({ id, updates, type, options });
  const task = m.tasks.find(item => item.id === id);
  if (!task) return { error: 'Task not found' };
  if (options?.expectedStatus && task.status !== options.expectedStatus) return { statusChanged: true, task };
  Object.assign(task, updates, { metadata: { ...task.metadata, ...updates.metadata } });
  return task;
}, addTask: async task => { if (m.duplicate) return { id: 'existing', duplicate: true }; const result = { ...task, id: 'queued', status: 'pending' }; m.tasks.push(result); m.adds.push(result); return result; } }));
vi.mock('./instances.js', () => ({ getPeers: async () => m.peers }));
vi.mock('../lib/workTracker.js', () => ({ resolveAppForgeTarget: async () => ({ tracker: 'github', target: { fullName: m.fullName, repoSpec: `github.com/${m.fullName}`, apiHost: 'github.com' } }) }));
vi.mock('./appPullRequests.js', () => ({ listAppPullRequests: async () => {
  m.prReads++;
  m.onPrRead?.(m.prReads);
  return { pullRequests: m.prReads > 1 && m.nextPrs ? m.nextPrs : m.prs, transient: false };
} }));
vi.mock('./perpetualWork.js', async importOriginal => ({ ...(await importOriginal()), detectActionableWork: async (_type, _app, opts) => { m.detectCalls.push(opts); return { count: m.backlog.length, items: m.backlog }; }, listConfiguredForgeIssues: async () => ({ ok: true, truncated: m.issueTruncated, issues: m.backlog.map(i => ({ number: Number(i.ref), labels: [], assignees: [] })) }) }));
vi.mock('./cos/cosTaskClaimWork.js', () => ({
  resolveClaimWorkMetadata: (...args) => m.metadata(...args),
}));
vi.mock('./cos/cosTaskGenerator.js', () => ({
  resolveAutonomyBudget: async () => ({ cosAutonomyMode: 'execute', autonomousActionsRemaining: 10 }),
}));
vi.mock('./cos/cosImprovementTasks.js', () => ({
  prepareManagedAppImprovementTask: (...args) => m.prepare(...args),
  recordDeferredPerpetualDispatch: (...args) => m.record(...args),
}));
vi.mock('./taskSchedule.js', () => ({
  loadActiveTypeCheck: async () => () => m.dependencyRunning,
  shouldContinuePerpetualDrain: async (_type, _appId, { hasActiveTask }) => (hasActiveTask('do-replan', 'app')
    ? { shouldRun: false, reason: 'waiting-on-dependencies' } : m.readiness),
  getOnDemandRequests: async () => m.requests,
  recordExecution: (...args) => m.execution(...args),
}));
vi.mock('./github/github.js', () => ({ execGh: async args => {
  if (args[0] === 'api') { m.userCalls++; if (m.accountError) throw m.accountError; if (m.accountFailure) throw new Error(m.accountFailure); return m.account; }
  if (args[0] === m.execGhFailureOn) throw new Error('forge unavailable');
  if (args[0] === m.invalidGhJsonOn) return 'not json';
  return JSON.stringify({ body: '', state: m.dependencyOpen ? 'OPEN' : 'CLOSED', labels: m.dependencyOpen ? [{ name: 'in-progress' }] : [] });
}, getPullRequestState: async ref => { m.stateRefs.push(ref); m.afterStateRead?.(); return m.prStates[String(ref).match(/(\d+)$/)?.[1]] || { status: 'unavailable', state: null }; } }));
vi.mock('./forgeExecOptions.js', () => ({ resolveForgeExecOptions: async (_path, options) => { m.execOptions.push(options); return {}; } }));
vi.mock('./forgeActorTrust.js', () => ({ createGithubActorTrust: async () => ({ isTrusted: async () => true }) }));
vi.mock('../lib/execGit.js', () => ({ execGit: async () => ({ stdout: m.branch }) }));
vi.mock('../lib/peer/peerHttpClient.js', () => ({ peerFetch: async () => { throw new Error('offline'); } }));
vi.mock('./userActions.js', () => ({ listUserActions: async () => [] }));
vi.mock('./reviewQueue.js', () => ({ buildQueue: async () => ({ sources: {}, partial: false, nextCursor: null }) }));
vi.mock('./persistent/persistentMindVisibility.js', () => ({ readPersistentMindVisibility: async () => ({}) }));
vi.mock('./persistent/persistentMindProfile.js', () => ({ resolvePersistentMindProfile: async () => ({}) }));
import { runDevelopmentWatchdog, readDevelopmentWatchdogSnapshot } from './developmentWatchdog.js';
import { readPersistentMindMaintenanceContext } from './persistent/persistentMindMaintenanceContext.js';

beforeEach(() => {
  m.stateRefs = []; m.afterStateRead = null;
  m.state = { config: { improvementEnabled: true, persistentMindMaintainer: { enabled: true, appIds: ['app'] }, persistentMindCapabilities: { readPortos: true, createTasks: true }, maxConcurrentAgents: 3 }, agents: {} };
  m.tasks = []; m.prs = []; m.backlog = []; m.peers = []; m.adds = []; m.updates = []; m.branch = ''; m.account = 'atomantic'; m.fullName = 'atomantic/example'; m.execOptions = []; m.save.mockClear(); m.nextPrs = null; m.prReads = 0; m.onPrRead = null; m.prStates = {}; m.dependencyOpen = false; m.execGhFailureOn = null; m.accountFailure = null; m.extraApps = []; m.userCalls = 0; m.accountError = null; m.invalidGhJsonOn = null; m.issueTruncated = false;
  m.readiness = { shouldRun: true }; m.requests = []; m.duplicate = false; m.dependencyRunning = false; m.detectCalls = [];
  m.metadata.mockReset().mockResolvedValue({ metadata: {} });
  m.prepare.mockReset().mockResolvedValue({
    task: { description: 'Scheduled batch', metadata: { app: 'app', analysisType: 'claim-issue', claimFlow: true, swarmCount: 6, perpetual: true, provider: 'example-cli', model: 'example-model', effort: 'high' } },
    pendingPerpetualDispatch: { taskType: 'claim-issue', appId: 'app', signature: 'backlog' },
  });
  m.record.mockReset(); m.execution.mockReset();
});
describe('development watchdog scan to dispatch', () => {
  it('a mind refresh racing the hourly scan shares admission and does not duplicate a claim', async () => {
    m.backlog = [{ ref: '42' }];
    const [scheduled, wake] = await Promise.all([runDevelopmentWatchdog(), readPersistentMindMaintenanceContext()]);
    expect(m.adds).toHaveLength(1);
    expect(wake.sources.watchdog.receiptId).toBe(scheduled.id);
    expect(wake.sources.watchdog.counts.dispatched).toBe(1);
  });
  it('records empty scans without an agent or inference', async () => {
    const receipt = await runDevelopmentWatchdog({ force: true });
    expect(receipt.complete).toBe(true); expect(receipt.counts).toMatchObject({ dispatched: 0, modelCalls: 0 });
    expect(m.adds).toEqual([]); expect(await readDevelopmentWatchdogSnapshot()).toEqual(receipt);
  });
  it('serializes competing scans and resumes from persisted task ownership', async () => {
    m.backlog = [{ ref: '42' }];
    const results = await Promise.all([runDevelopmentWatchdog({ force: true }), runDevelopmentWatchdog({ force: true })]);
    expect(m.adds).toHaveLength(1); expect(results[1].apps[0].issues[0].disposition).toBe('actively-owned');
    m.state.developmentWatchdog = null;
    await runDevelopmentWatchdog({ force: true }); expect(m.adds).toHaveLength(1);
  });
  it('rehearses a saved scope while the live maintainer stays off and preserves execution gates', async () => {
    m.state.config.persistentMindMaintainer.enabled = false;
    m.backlog = [{ ref: '42' }];
    const preview = await runDevelopmentWatchdog({ dryRun: true });
    expect(preview.decisions[0].outcome).toBe('would-queue');
    m.state.config.persistentMindCapabilities.createTasks = false;
    const held = await runDevelopmentWatchdog({ dryRun: true });
    expect(held.decisions[0]).toMatchObject({ outcome: 'deferred', reason: 'task-grant-or-execution-unavailable' });
    expect(m.state.config.persistentMindMaintainer.enabled).toBe(false);
    expect(m.adds).toEqual([]);
    expect(m.save).not.toHaveBeenCalled();
  });

  it('dry-run is nonmutating even after real scan and external claims do not become agents', async () => {
    await runDevelopmentWatchdog({ force: true }); m.save.mockClear();
    m.backlog = [{ ref: '42' }];
    const preview = await runDevelopmentWatchdog({ dryRun: true });
    expect(preview.decisions[0].outcome).toBe('would-queue'); expect(m.save).not.toHaveBeenCalled();
    m.branch = 'abcdef\trefs/heads/claim/issue-42';
    const receipt = await runDevelopmentWatchdog({ force: true });
    expect(receipt.apps[0].issues[0].disposition).toBe('external-claim'); expect(m.adds).toEqual([]);
  });
  it('pending CI and blocked owners need no resolution agent', async () => {
    m.prs = [{ number: 5, url: 'https://github.com/atomantic/example/pull/5', headSha: 'abc', labels: [], checks: [{ status: 'PENDING' }], author: 'atomantic', headBranch: 'fix' }];
    let receipt = await runDevelopmentWatchdog({ force: true }); expect(receipt.apps[0].pullRequests[0].disposition).toBe('waiting-for-ci-review');
    m.tasks = [{ id: 'held', status: 'blocked', metadata: { app: 'app', reviewLoopPRUrl: m.prs[0].url, blockedCategory: 'max-spawns' } }];
    receipt = await runDevelopmentWatchdog({ force: true }); expect(receipt.apps[0].pullRequests[0].disposition).toBe('blocked'); expect(m.adds).toEqual([]);
  });
  it('an uninspectable app is logged and its receipt row carries a redacted detail', async () => {
    m.accountFailure = 'HTTP 401 bad credentials ghp_abcdefghijklmnopqrstuvwxyz0123456789\nsecond line';
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const receipt = await runDevelopmentWatchdog({ force: true });
    const row = receipt.apps[0]; const logged = spy.mock.calls.map(c => c[0]).join('\n'); spy.mockRestore();
    expect(row).toMatchObject({ complete: false, blockers: ['source-unavailable'] });
    expect(row.detail).toContain('HTTP 401'); expect(row.detail).not.toContain('ghp_abcdef'); expect(row.detail).not.toContain('second line');
    expect(logged).toContain('could not inspect app app: HTTP 401'); expect(logged).not.toContain('ghp_abcdef');
  });
  const sharedApps = () => {
    m.extraApps = [{ id: 'app2', name: 'Two', repoPath: '/two' }, { id: 'app3', name: 'Three', repoPath: '/three' }];
    m.state.config.persistentMindMaintainer.appIds = ['app', 'app2', 'app3'];
  };
  it('resolves the gh login once per credential across apps in a scan', async () => {
    sharedApps();
    const receipt = await runDevelopmentWatchdog({ force: true });
    expect(receipt.apps.map(a => a.appId)).toEqual(['app', 'app2', 'app3']);
    expect(m.userCalls).toBe(1);
  });
  it('a quota wait short-circuits sibling apps, stays off stderr and keeps the receipt incomplete', async () => {
    sharedApps();
    m.accountError = Object.assign(new Error('Waiting for GitHub quota'), { code: 'GITHUB_QUOTA_WAIT', retryAt: 1_900_000_000_000 });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const receipt = await runDevelopmentWatchdog({ force: true });
    const stderr = errSpy.mock.calls.length; const waits = logSpy.mock.calls.filter(c => String(c[0]).includes('Development watchdog deferred'));
    errSpy.mockRestore(); logSpy.mockRestore();
    expect(stderr).toBe(0); expect(waits).toHaveLength(1); expect(m.userCalls).toBe(1);
    expect(receipt.complete).toBe(false);
    for (const row of receipt.apps) expect(row).toMatchObject({ complete: false, blockers: ['gh-rate-limited'], retryAt: 1_900_000_000_000 });
  });
  it('a cancelled gh call stops the scan quietly and keeps the receipt incomplete', async () => {
    sharedApps();
    m.accountError = Object.assign(new Error('gh command cancelled'), { name: 'AbortError' });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const receipt = await runDevelopmentWatchdog({ force: true });
    const stderr = errSpy.mock.calls.length; const stops = logSpy.mock.calls.filter(c => String(c[0]).includes('scan cancelled'));
    errSpy.mockRestore(); logSpy.mockRestore();
    expect(stderr).toBe(0); expect(stops).toHaveLength(1); expect(m.userCalls).toBe(1);
    expect(receipt.complete).toBe(false);
    expect(receipt.apps).toHaveLength(3);
  });
  it('an unexpected gh failure still logs to stderr for each app it hits', async () => {
    sharedApps();
    m.accountFailure = 'HTTP 500 boom';
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const receipt = await runDevelopmentWatchdog({ force: true });
    const calls = spy.mock.calls.length; spy.mockRestore();
    expect(calls).toBe(3); expect(m.userCalls).toBe(3);
    for (const row of receipt.apps) expect(row.blockers).toEqual(['source-unavailable']);
  });
  it('unknown participating peer and wrong account defer work', async () => {
    m.backlog = [{ ref: '42' }]; m.peers = [{ id: 'peer', fullSync: true }];
    let receipt = await runDevelopmentWatchdog({ force: true }); expect(receipt.complete).toBe(false); expect(m.adds).toEqual([]);
    m.peers = []; m.account = 'other'; receipt = await runDevelopmentWatchdog({ force: true });
    expect(receipt.apps[0].blockers).toContain('required-forge-account-unavailable'); expect(m.adds).toEqual([]);
  });
  it('invalidates cadence after revoked scope and disable; pause defers writes', async () => {
    m.backlog = [{ ref: '42' }]; m.state.paused = true;
    expect((await runDevelopmentWatchdog({ force: true })).decisions[0].reason).toBe('authority-changed');
    m.state.config.persistentMindCapabilities.allowedAppIds = [];
    expect((await runDevelopmentWatchdog()).apps[0].complete).toBe(false);
    m.state.config.persistentMindMaintainer.enabled = false;
    expect((await runDevelopmentWatchdog()).blockers).toContain('maintainer-disabled'); expect(m.adds).toEqual([]);
  });
});

const orphan = { number: 5, url: 'https://github.com/atomantic/example/pull/5', headSha: 'abc', labels: [], checks: [], author: 'atomantic', headBranch: 'claim/issue-5', updatedAt: '2020-01-01T00:00:00Z' };
it('observes an idle trusted PR without ever starting a review loop on it', async () => {
  m.prs = [{ ...orphan, headBranch: 'fix', checks: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] }];
  const receipt = await runDevelopmentWatchdog({ force: true });
  expect(receipt.apps[0].pullRequests[0]).toMatchObject({ number: 5, disposition: 'idle' });
  expect(receipt.decisions).toEqual([]);
  expect(receipt.counts.dispatched).toBe(0);
  expect(m.adds).toEqual([]);
});

it('retires a pending review follow-up when the forge confirms its PR is already merged', async () => {
  const task = {
    id: 'sys-rl-merged', status: 'pending',
    metadata: {
      app: 'app', reviewLoopFollowUp: true, reviewLoopPRNumber: '5', reviewLoopPRHost: 'github.com',
      reviewLoopPROwner: 'atomantic', reviewLoopPRRepo: 'example',
      reviewLoopPRUrl: 'https://github.com/atomantic/example/pull/5',
    },
  };
  m.tasks = [task];
  m.prStates['5'] = { status: 'known', state: 'MERGED' };

  const receipt = await runDevelopmentWatchdog({ force: true });

  expect(m.updates).toEqual([expect.objectContaining({
    id: task.id,
    updates: { status: 'completed', metadata: { reviewLoopRetiredReason: 'pull-request-merged-before-follow-up', taskOutcome: { status: 'no-action-needed', reason: 'The assigned review target pull request was merged.' } } },
    type: 'internal', options: { expectedStatus: 'pending', expectedTask: expect.any(Object), suppressDequeue: true },
  })]);
  expect(task.status).toBe('completed');
  expect(receipt.apps[0].retiredReviewFollowUps).toEqual([{
    taskId: task.id, prNumber: 5, prState: 'MERGED', reason: 'pull-request-merged-before-follow-up',
  }]);
});

it('retires a blocked review follow-up when the forge confirms its PR is already terminal', async () => {
  const task = {
    id: 'sys-rl-blocked', status: 'blocked',
    metadata: {
      app: 'app', reviewLoopFollowUp: true, reviewLoopPRNumber: '7', reviewLoopPRHost: 'github.com',
      reviewLoopPROwner: 'atomantic', reviewLoopPRRepo: 'example',
      reviewLoopPRUrl: 'https://github.com/atomantic/example/pull/7',
    },
  };
  m.tasks = [task];
  m.prStates['7'] = { status: 'known', state: 'MERGED' };

  const receipt = await runDevelopmentWatchdog({ force: true });

  expect(m.updates).toEqual([expect.objectContaining({
    id: task.id,
    updates: { status: 'completed', metadata: { reviewLoopRetiredReason: 'pull-request-merged-before-follow-up', taskOutcome: { status: 'no-action-needed', reason: 'The assigned review target pull request was merged.' } } },
    type: 'internal', options: { expectedStatus: 'blocked', expectedTask: expect.any(Object), suppressDequeue: true },
  })]);
  expect(task.status).toBe('completed');
  expect(receipt.apps[0].retiredReviewFollowUps).toEqual([{
    taskId: task.id, prNumber: 7, prState: 'MERGED', reason: 'pull-request-merged-before-follow-up',
  }]);
});

it.each([
  ['existingBranch', { existingBranch: 'claim/issue-9' }],
  ['resumeWorktreePath', { resumeWorktreePath: '/tmp/example-worktree' }],
  ['operator hold', { reviewLoopLeaveOpen: true }],
  ['read-only', { readOnly: true }],
])('keeps a merged-PR follow-up that carries %s', async (_label, extra) => {
  const task = {
    id: 'sys-rl-kept', status: 'pending',
    metadata: {
      app: 'app', reviewLoopFollowUp: true, reviewLoopPRNumber: '9', reviewLoopPRHost: 'github.com',
      reviewLoopPROwner: 'atomantic', reviewLoopPRRepo: 'example',
      reviewLoopPRUrl: 'https://github.com/atomantic/example/pull/9', ...extra,
    },
  };
  m.tasks = [task];
  m.prStates['9'] = { status: 'known', state: 'MERGED' };
  const receipt = await runDevelopmentWatchdog({ force: true });
  expect(m.updates).toEqual([]);
  expect(task.status).toBe('pending');
  expect(receipt.apps[0].retiredReviewFollowUps).toEqual([]);
});

it('looks the PR up by its repo-qualified URL, not a bare number', async () => {
  const url = 'https://github.com/atomantic/example/pull/11';
  m.tasks = [{ id: 'sys-rl-ref', status: 'pending', metadata: { app: 'app', reviewLoopFollowUp: true, reviewLoopPRNumber: '11', reviewLoopPRUrl: url } }];
  m.prStates['11'] = { status: 'known', state: 'MERGED' };
  await runDevelopmentWatchdog({ force: true });
  expect(m.stateRefs).toEqual([url]);
});

it('keeps a follow-up whose recorded PR belongs to a different repo', async () => {
  m.tasks = [{ id: 'sys-rl-other-repo', status: 'pending', metadata: { app: 'app', reviewLoopFollowUp: true, reviewLoopPRNumber: '12', reviewLoopPRUrl: 'https://github.com/someone-else/fork/pull/12' } }];
  m.prStates['12'] = { status: 'known', state: 'MERGED' };
  const receipt = await runDevelopmentWatchdog({ force: true });
  expect(m.stateRefs).toEqual([]);
  expect(m.updates).toEqual([]);
  expect(receipt.apps[0].retiredReviewFollowUps).toEqual([]);
});

it('keeps a follow-up that gains a resume target between the scan and the write', async () => {
  const task = { id: 'sys-rl-race', status: 'pending', metadata: { app: 'app', reviewLoopFollowUp: true, reviewLoopPRNumber: '13', reviewLoopPRUrl: 'https://github.com/atomantic/example/pull/13' } };
  m.tasks = [task];
  m.prStates['13'] = { status: 'known', state: 'MERGED' };
  m.afterStateRead = () => { task.metadata = { ...task.metadata, existingBranch: 'claim/issue-13' }; };
  const receipt = await runDevelopmentWatchdog({ force: true });
  expect(m.updates).toEqual([]);
  expect(task.status).toBe('pending');
  expect(receipt.apps[0].retiredReviewFollowUps).toEqual([]);
});

it('keeps a blocked follow-up when its PR is still open', async () => {
  const task = {
    id: 'sys-rl-still-open', status: 'blocked',
    metadata: {
      app: 'app', reviewLoopFollowUp: true, reviewLoopPRNumber: '8', reviewLoopPRHost: 'github.com',
      reviewLoopPROwner: 'atomantic', reviewLoopPRRepo: 'example',
      reviewLoopPRUrl: 'https://github.com/atomantic/example/pull/8',
    },
  };
  m.tasks = [task];
  m.prStates['8'] = { status: 'known', state: 'OPEN' };

  const receipt = await runDevelopmentWatchdog({ force: true });

  expect(task.status).toBe('blocked');
  expect(m.updates).toEqual([]);
  expect(receipt.apps[0].retiredReviewFollowUps).toEqual([]);
});

it('keeps a pending review follow-up when the PR state is unavailable', async () => {
  const task = {
    id: 'sys-rl-unavailable', status: 'pending',
    metadata: {
      app: 'app', reviewLoopFollowUp: true, reviewLoopPRNumber: 6, reviewLoopPRHost: 'github.com',
      reviewLoopPROwner: 'atomantic', reviewLoopPRRepo: 'example',
      reviewLoopPRUrl: 'https://github.com/atomantic/example/pull/6',
    },
  };
  m.tasks = [task];

  const receipt = await runDevelopmentWatchdog({ force: true });

  expect(task.status).toBe('pending');
  expect(m.updates).toEqual([]);
  expect(receipt.apps[0].retiredReviewFollowUps).toEqual([]);
});
it('keeps an explicit live claim PR as unresolved ownership evidence', async () => {
  m.prs = [orphan]; m.dependencyOpen = true;
  const receipt = await runDevelopmentWatchdog({ force: true });
  expect(receipt.apps[0].pullRequests[0]).toMatchObject({ disposition: 'unknown', reason: 'external-claim-owner-unverified' });
  expect(receipt.counts.ownedSkips).toBe(0);
  expect(m.adds).toEqual([]);
});

it.each(['atomantic/PortOS', 'Atomantic/PortOS'])('pins the watchdog forge lookup to upstream for %s', async fullName => {
  m.fullName = fullName;
  m.prs = [{ ...orphan, headBranch: 'fix' }];

  await runDevelopmentWatchdog({ force: true });

  expect(m.execOptions[0]?.forgeAccount).toBe('atomantic');
});

it('treats a slashdo /do:next branch (next/issue-<num>) as a live external claim, not an orphan (#8161)', async () => {
  // Before #8161, issueNumberFromRef (perpetualWork.js, via planIds.extractSlugFromRef)
  // only recognized claim/ and cos/.../ prefixes, so a next/issue-<num> PR fell through
  // every branch of the disposition chain and read as 'eligible' — dispatching a
  // coordinator onto a branch a live /do:next run was still pushing to.
  m.prs = [{ ...orphan, headBranch: 'next/issue-5' }]; m.dependencyOpen = true;
  const receipt = await runDevelopmentWatchdog({ force: true });
  expect(receipt.apps[0].pullRequests[0]).toMatchObject({ disposition: 'unknown', reason: 'external-claim-owner-unverified' });
  expect(m.adds).toEqual([]);
});

it('leaves a PR a Claude Code session is driving (claude/ branch) to that session', async () => {
  m.prs = [{ ...orphan, headBranch: 'claude/project-thread-abc123' }];
  const receipt = await runDevelopmentWatchdog({ force: true });
  expect(receipt.apps[0].pullRequests[0]).toMatchObject({ disposition: 'externally-managed' });
  expect(m.adds).toEqual([]);
});

it('turns failed or malformed claim reads into unknown evidence instead of aborting the scan', async () => {
  m.prs = [orphan]; m.execGhFailureOn = 'issue';
  let receipt = await runDevelopmentWatchdog({ force: true });
  expect(receipt.apps[0].pullRequests[0]).toMatchObject({ disposition: 'unknown', reason: 'external-claim-owner-unverified' });
  m.prs = [orphan]; m.execGhFailureOn = null; m.invalidGhJsonOn = 'issue';
  receipt = await runDevelopmentWatchdog({ force: true });
  expect(receipt.apps[0].pullRequests[0]).toMatchObject({ disposition: 'unknown', reason: 'external-claim-owner-unverified' });
  expect(m.adds).toEqual([]);
});

it('reports PR activity as recently active, idle or unknown without dispatching', async () => {
  m.prs = [{ ...orphan, headBranch: 'fix', updatedAt: new Date(Date.now() - 13 * 60_000).toISOString() }];
  let receipt = await runDevelopmentWatchdog({ force: true });
  expect(receipt.apps[0].pullRequests[0].disposition).toBe('recently-active');
  expect(receipt.counts.deferred).toBe(1);
  m.prs[0].updatedAt = new Date(Date.now() - 121 * 60_000).toISOString();
  receipt = await runDevelopmentWatchdog({ force: true });
  expect(receipt.apps[0].pullRequests[0].disposition).toBe('idle');
  for (const updatedAt of [null, 'invalid']) {
    m.prs[0].updatedAt = updatedAt;
    receipt = await runDevelopmentWatchdog({ force: true });
    expect(receipt.apps[0].pullRequests[0].disposition).toBe('unknown');
  }
  expect(m.adds).toEqual([]);
});

it('uses complete PR and remote branch ownership rather than the legacy first page', async () => {
  m.backlog = [{ ref: '42' }];
  m.prs = [{ ...orphan, number: 99, headBranch: 'cos/work/issue-42/agent', isDraft: true }];
  expect((await runDevelopmentWatchdog({ force: true })).apps[0].issues[0].disposition).toBe('external-claim');
  m.prs = []; m.branch = 'abcdef\trefs/heads/cos/work/issue-42/agent';
  expect((await runDevelopmentWatchdog({ force: true })).apps[0].issues[0].disposition).toBe('external-claim');
  expect(m.adds).toEqual([]);
});
it('partial issue pagination remains unknown and cannot dispatch', async () => {
  m.backlog = [{ ref: '42' }]; m.issueTruncated = true;
  const receipt = await runDevelopmentWatchdog({ force: true });
  expect(receipt.complete).toBe(false); expect(receipt.apps[0].blockers).toContain('issue-source-incomplete');
  expect(m.adds).toEqual([]);
});

// Regression: pinned manual claims disabled the swarm and lost the scheduled drain.
it('hands a backlog to one unpinned scheduled batch and records only its admission', async () => {
  m.backlog = [{ ref: '42' }, { ref: '43' }, { ref: '44' }];
  const receipt = await runDevelopmentWatchdog({ force: true });
  expect(m.adds).toHaveLength(1);
  expect(m.adds[0].metadata).toMatchObject({ app: 'app', analysisType: 'claim-issue', swarmCount: 6,
    perpetual: true, provider: 'example-cli', model: 'example-model', effort: 'high', developmentWatchdog: true });
  expect(m.adds[0].metadata.claimTarget).toBeUndefined();
  expect(m.prepare).toHaveBeenCalledWith('claim-issue', expect.objectContaining({ id: 'app' }), expect.any(Object));
  expect(m.metadata).toHaveBeenCalledWith(expect.objectContaining({ id: 'app' }), 'claim-issue');
  expect(receipt.decisions).toEqual([expect.objectContaining({ kind: 'issue', number: null, outcome: 'queued' })]);
  expect(receipt.apps[0].issues.every(issue => issue.taskId === null)).toBe(true);
  expect(m.record).toHaveBeenCalledWith({ taskType: 'claim-issue', appId: 'app', signature: 'backlog' }, expect.any(Object));
  expect(m.execution).toHaveBeenCalledWith('task:claim-issue', 'app');
});

it('leaves scheduled brakes intact and does not spend dispatches on rejected work', async () => {
  m.backlog = [{ ref: '42' }];
  m.readiness = { shouldRun: false, reason: 'perpetual-parked' };
  expect((await runDevelopmentWatchdog({ force: true })).decisions[0].reason).toBe('perpetual-parked');
  expect(m.prepare).not.toHaveBeenCalled();
  m.readiness = { shouldRun: true };
  m.duplicate = true;
  expect((await runDevelopmentWatchdog({ force: true })).decisions[0].outcome).toBe('already-owned');
  expect(m.record).not.toHaveBeenCalled(); expect(m.execution).not.toHaveBeenCalled();
  m.duplicate = false;
  m.prepare.mockResolvedValue({ task: null, pendingPerpetualDispatch: null, skip: { gate: 'perpetual-work', reason: null, cli: null, remedy: null, detail: null } });
  expect((await runDevelopmentWatchdog({ force: true })).decisions[0].reason).toBe('claim-schedule-no-work');
  expect(m.adds).toEqual([]); expect(m.record).not.toHaveBeenCalled();
});

it('creates no batch while the task it runs after is still running', async () => {
  m.backlog = [{ ref: '42' }];
  m.dependencyRunning = true;
  const receipt = await runDevelopmentWatchdog({ force: true });
  expect(receipt.decisions[0].reason).toBe('waiting-on-dependencies');
  expect(m.adds).toEqual([]);
  expect(m.prepare).not.toHaveBeenCalled();
});

it('defers to a queued schedule request or an existing pinned claim', async () => {
  m.backlog = [{ ref: '42' }, { ref: '43' }];
  m.requests = [{ appId: 'app', taskType: 'claim-issue' }];
  expect((await runDevelopmentWatchdog({ force: true })).decisions[0].reason).toBe('claim-already-requested');
  m.requests = [];
  m.tasks = [{ id: 'pinned', status: 'in_progress', metadata: { app: 'app', claimFlow: true, claimTarget: '42' } }];
  expect((await runDevelopmentWatchdog({ force: true })).decisions[0]).toMatchObject({ outcome: 'already-owned', taskId: 'pinned' });
  expect(m.prepare).not.toHaveBeenCalled(); expect(m.adds).toEqual([]);
});

it('withholds batches after Improve is disabled or grants are revoked during preparation', async () => {
  m.backlog = [{ ref: '42' }];
  m.state.config.improvementEnabled = false;
  expect((await runDevelopmentWatchdog({ force: true })).decisions[0].reason).toBe('improvement-disabled');
  m.state.config.improvementEnabled = true;
  m.prepare.mockImplementation(async () => {
    m.state.config.persistentMindCapabilities.createTasks = false;
    return { task: { metadata: { app: 'app', claimFlow: true } } };
  });
  expect((await runDevelopmentWatchdog({ force: true })).decisions[0].reason).toBe('authority-changed');
  expect(m.adds).toEqual([]); expect(m.record).not.toHaveBeenCalled();
});

describe('development watchdog authorization grants', () => {
  it.each([
    ['all granted', {}, {}, { read: true, create: true }],
    ['role disabled', { enabled: false }, {}, { read: false, create: false }],
    ['readPortos false', {}, { readPortos: false }, { read: false, create: false }],
    ['createTasks false (read only)', {}, { createTasks: false }, { read: true, create: false }],
    ['app outside role.appIds', { appIds: ['other'] }, {}, { read: false, create: false }],
    ['app outside allowedAppIds', {}, { allowedAppIds: ['other'] }, { read: false, create: false }],
  ])('%s', async (_name, role, caps, want) => {
    m.backlog = [{ ref: '42' }];
    Object.assign(m.state.config.persistentMindMaintainer, role);
    Object.assign(m.state.config.persistentMindCapabilities, caps);
    const receipt = await runDevelopmentWatchdog({ force: true });
    // read grant: the app is scanned; create grant: work is queued
    expect(Boolean(receipt.apps?.length && receipt.apps[0].complete)).toBe(want.read);
    expect(m.adds).toHaveLength(want.create ? 1 : 0);
  });
});

describe('development watchdog scan bookkeeping', () => {
  const mergedFollowUp = () => ({
    id: 'sys-rl-merged', status: 'pending',
    metadata: {
      app: 'app', reviewLoopFollowUp: true, reviewLoopPRNumber: '5', reviewLoopPRHost: 'github.com',
      reviewLoopPROwner: 'atomantic', reviewLoopPRRepo: 'example', reviewLoopPRUrl: 'https://github.com/atomantic/example/pull/5',
    },
  });

  it('counts paused agents and pending tasks against free slots before dispatching', async () => {
    m.backlog = [{ ref: '42' }];
    m.state.agents = { a: { status: 'paused', taskId: 'x' }, b: { status: 'running', taskId: 'y' } };
    m.tasks = [{ id: 'p', status: 'pending', metadata: { app: 'other' } }];
    const receipt = await runDevelopmentWatchdog({ force: true });
    expect(receipt.availableSlots).toBe(0);
    expect(receipt.decisions).toEqual([expect.objectContaining({ kind: 'issue', outcome: 'capacity-full' })]);
    expect(receipt.counts.deferred).toBe(1);
    expect(m.adds).toEqual([]);
  });

  it('caps dispatch at the per-project limit and spends one global slot per queued item', async () => {
    m.backlog = [{ ref: '42' }];
    Object.assign(m.state.config, { maxConcurrentAgents: 5, maxConcurrentAgentsPerProject: 1 });
    m.tasks = [{ id: 'p', status: 'pending', metadata: { app: 'app' } }];
    let receipt = await runDevelopmentWatchdog({ force: true });
    expect(receipt.availableSlots).toBe(4);
    expect(receipt.decisions[0].outcome).toBe('capacity-full');
    m.tasks = []; delete m.state.config.maxConcurrentAgentsPerProject; m.state.config.maxConcurrentAgents = 3;
    receipt = await runDevelopmentWatchdog({ force: true });
    expect(receipt.decisions[0].outcome).toBe('queued');
    expect(receipt.availableSlots).toBe(2);
  });

  it('a dry run spends a slot per would-queue item and never plans a PR', async () => {
    m.state.config.maxConcurrentAgents = 1;
    m.prs = [{ ...orphan, headBranch: 'fix' }]; m.backlog = [{ ref: '42' }];
    let receipt = await runDevelopmentWatchdog({ dryRun: true });
    expect(receipt.decisions.map(d => [d.kind, d.outcome])).toEqual([['issue', 'would-queue']]);
    expect(receipt.availableSlots).toBe(0);
    receipt = await runDevelopmentWatchdog({ force: true });
    expect(receipt.decisions.map(d => [d.kind, d.outcome])).toEqual([['issue', 'queued']]);
  });

  it('records a dispatch that throws as a deferred, source-unavailable decision', async () => {
    m.backlog = [{ ref: '42' }];
    m.prepare.mockRejectedValue(new Error('boom'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const receipt = await runDevelopmentWatchdog({ force: true });
    spy.mockRestore();
    expect(receipt.decisions[0]).toMatchObject({ outcome: 'deferred', reason: 'dispatch-source-unavailable' });
  });

  it('an active agent owns its PR even when its task record is gone or already terminal', async () => {
    m.prs = [orphan];
    m.state.agents = { a: { status: 'running', taskId: 'done' } };
    m.tasks = [{ id: 'done', status: 'completed', metadata: { app: 'app', reviewLoopPRUrl: orphan.url } }];
    let receipt = await runDevelopmentWatchdog({ force: true });
    expect(receipt.apps[0].pullRequests[0].disposition).toBe('actively-owned');
    m.tasks = [];
    m.state.agents = { a: { status: 'running', taskId: 'gone', metadata: { taskApp: 'app', reviewLoopMergeTarget: { url: orphan.url, branch: orphan.headBranch } } } };
    receipt = await runDevelopmentWatchdog({ force: true });
    expect(receipt.apps[0].pullRequests[0].disposition).toBe('actively-owned');
    m.tasks = [{ id: 'gone', status: 'completed', metadata: { app: 'app' } }];
    receipt = await runDevelopmentWatchdog({ force: true });
    expect(receipt.apps[0].pullRequests[0].disposition).toBe('actively-owned');
    expect(m.adds).toEqual([]);
  });

  it('does not treat an active review owner for another PR as this PR\'s owner', async () => {
    m.prs = [{ ...orphan, headBranch: 'fix' }];
    m.state.agents = { a: { status: 'running', taskId: 'gone', metadata: { taskApp: 'app', reviewLoopMergeTarget: { url: 'https://github.com/atomantic/example/pull/6', branch: 'other' } } } };

    const receipt = await runDevelopmentWatchdog({ force: true });

    expect(receipt.apps[0].pullRequests[0].disposition).toBe('idle');
  });

  it('keeps a registered pinned claim from owning unrelated issues', async () => {
    m.backlog = [{ ref: '42' }, { ref: '43' }];
    m.tasks = [{ id: 'claim', status: 'in_progress', metadata: { app: 'app', claimFlow: true, claimTarget: '42', analysisType: 'claim-issue' } }];
    m.state.agents = { a: { id: 'agent', status: 'running', taskId: 'claim', metadata: { taskApp: 'app', taskAnalysisType: 'claim-issue', configClaimFlow: true } } };

    const receipt = await runDevelopmentWatchdog({ force: true });

    expect(receipt.apps[0].issues).toEqual([
      expect.objectContaining({ number: 42, disposition: 'actively-owned', taskId: 'claim' }),
      expect.objectContaining({ number: 43, disposition: 'eligible', taskId: null }),
    ]);
  });

  it('rechecks issue evidence that changes after the scan starts', async () => {
    m.backlog = [{ ref: '42' }];
    m.onPrRead = count => {
      if (count === 1) m.tasks = [{ id: 'claim', status: 'in_progress', metadata: { app: 'app', claimFlow: true, claimTarget: '42', analysisType: 'claim-issue' } }];
    };

    const receipt = await runDevelopmentWatchdog({ force: true });

    expect(receipt.decisions[0]).toMatchObject({ outcome: 'deferred', reason: 'evidence-changed' });
    expect(m.adds).toEqual([]);
  });

  it('lists readable recovery work by kind', async () => {
    m.tasks = [
      { id: 'r1', status: 'pending', metadata: { app: 'app', reviewLoopFollowUp: true, sourceAgentId: 'agent-1', sourceTaskId: 'task-1' } },
      { id: 'i1', status: 'completed', metadata: { app: 'app', isInvestigation: 'true', affectedTasks: ['task-1'] } },
      { id: 'c1', status: 'blocked', metadata: { taskApp: 'app', isRecovery: true, blockedCategory: 'max-spawns',
        recoveryOrigin: { parentAgentId: 'agent-1', parentTaskId: 'task-1' } } },
      { id: 'task-1', status: 'completed', metadata: { app: 'app', analysisType: 'claim-issue', diagnostics: { exitCode: 1 } } },
      { id: 'r2', status: 'pending', metadata: { app: 'app', reviewLoopFollowUp: 'true' } },
      { id: 'o1', status: 'pending', metadata: { app: 'elsewhere', sourceAgentId: 'agent-2' } },
      { id: 'n1', status: 'pending', metadata: { app: 'app', isInvestigation: 'false', sourceAgentId: 'agent-2' } },
    ];
    m.tasks.push(m.tasks[0]);
    const receipt = await runDevelopmentWatchdog({ force: true });
    expect(receipt.recovery).toEqual([
      { appId: 'app', taskId: 'r1', status: 'pending', sourceAgentId: 'agent-1', sourceTaskId: 'task-1', kind: 'review-follow-up', jobType: 'claim-issue', blockedReason: null },
      { appId: 'app', taskId: 'i1', status: 'completed', sourceAgentId: null, sourceTaskId: 'task-1', kind: 'investigation', jobType: 'claim-issue', blockedReason: null },
      { appId: 'app', taskId: 'c1', status: 'blocked', sourceAgentId: 'agent-1', sourceTaskId: 'task-1', kind: 'recovery', jobType: 'claim-issue', blockedReason: 'max-spawns' },
      { appId: 'app', taskId: 'r2', status: 'pending', sourceAgentId: null, sourceTaskId: null, kind: 'review-follow-up', jobType: 'unknown', blockedReason: null },
    ]);
    expect(receipt.recoveryByApp).toEqual({ app: { total: 4, completed: 1,
      byKind: { 'review-follow-up': 2, investigation: 1, recovery: 1 }, byJobType: { 'claim-issue': 3, unknown: 1 } } });
    expect((await runDevelopmentWatchdog()).id).toBe(receipt.id);
    expect((await runDevelopmentWatchdog({ force: true })).recoveryByApp).toEqual(receipt.recoveryByApp);
  });

  it('counts the working set even when the recovery detail rows are capped', async () => {
    m.tasks = Array.from({ length: 31 }, (_, i) => ({ id: `recovery-${i}`, status: 'completed',
      metadata: { app: 'app', isRecovery: true } }));
    const receipt = await runDevelopmentWatchdog({ force: true });
    expect(receipt.recovery).toHaveLength(30);
    expect(receipt.recoveryRowsTruncated).toBe(true);
    expect(receipt.recoveryByApp.app).toMatchObject({ total: 31, completed: 31 });
  });

  it('retires terminal follow-ups only on a mutating scan with complete peer ownership', async () => {
    m.prStates['5'] = { status: 'known', state: 'MERGED' };
    m.tasks = [mergedFollowUp()];
    await runDevelopmentWatchdog({ dryRun: true });
    m.peers = [{ id: 'peer', fullSync: true }];
    await runDevelopmentWatchdog({ force: true });
    expect(m.updates).toEqual([]);
    expect(m.tasks[0].status).toBe('pending');
  });

  it('records no decisions while participating peer ownership is unknown', async () => {
    m.backlog = [{ ref: '42' }]; m.peers = [{ id: 'peer', fullSync: true }];
    const receipt = await runDevelopmentWatchdog({ force: true });
    expect(receipt.decisions).toEqual([]);
    expect(receipt.apps[0].complete).toBe(true);
  });

  it('keeps when a PR was first observed across scans', async () => {
    m.prs = [{ ...orphan, headBranch: 'fix', checks: [{ status: 'PENDING' }] }];
    const first = await runDevelopmentWatchdog({ force: true });
    first.apps[0].pullRequests[0].firstObservedAt = '2020-01-01T00:00:00.000Z';
    expect((await runDevelopmentWatchdog({ force: true })).apps[0].pullRequests[0].firstObservedAt).toBe('2020-01-01T00:00:00.000Z');
    const prior = m.state.developmentWatchdog.latest;
    delete prior.apps[0].pullRequests[0].firstObservedAt; prior.checkedAt = '2019-01-01T00:00:00.000Z';
    expect((await runDevelopmentWatchdog({ force: true })).apps[0].pullRequests[0].firstObservedAt).toBe('2019-01-01T00:00:00.000Z');
  });

  it('counts owned skips and prevented duplicate admissions', async () => {
    m.backlog = [{ ref: '42' }]; m.branch = 'abcdef\trefs/heads/claim/issue-42';
    expect((await runDevelopmentWatchdog({ force: true })).counts.ownedSkips).toBe(1);
    m.branch = ''; m.duplicate = true;
    expect((await runDevelopmentWatchdog({ force: true })).counts.duplicateAdmissionsPrevented).toBe(1);
  });

  it('marks an unreadable scope incomplete and still persists a disabled scan over a prior receipt', async () => {
    m.state.config.persistentMindCapabilities.allowedAppIds = [];
    const scoped = await runDevelopmentWatchdog({ force: true });
    expect(scoped).toMatchObject({ complete: false, blockers: ['no-readable-maintainer-scope'] });
    m.state.config.persistentMindMaintainer.enabled = false;
    const disabled = await runDevelopmentWatchdog({ force: true });
    expect(await readDevelopmentWatchdogSnapshot()).toBe(disabled);
  });

  it('reports a granted-out app in a partly readable scope without inspecting it', async () => {
    m.backlog = [{ ref: '42' }];
    m.state.config.persistentMindMaintainer.appIds = ['app', 'other'];
    m.state.config.persistentMindCapabilities.allowedAppIds = ['other'];
    const receipt = await runDevelopmentWatchdog({ force: true });
    expect(receipt.apps.find(app => app.appId === 'app')).toMatchObject({ complete: false, blockers: ['app-unavailable-or-not-granted'] });
    expect(receipt.decisions).toEqual([]);
  });

  it('leaves a terminal follow-up alone when an agent picks it up after the scan began', async () => {
    m.tasks = [mergedFollowUp()];
    m.prStates = { get 5() {
      m.state.agents = { a: { status: 'running', taskId: 'sys-rl-merged' } };
      return { status: 'known', state: 'MERGED' };
    } };
    const receipt = await runDevelopmentWatchdog({ force: true });
    expect(m.updates).toEqual([]);
    expect(receipt.apps[0].retiredReviewFollowUps).toEqual([]);
  });

  it('defers a dispatch when agents fill the slots after the scan measured capacity', async () => {
    m.backlog = [{ ref: '42' }];
    m.metadata.mockImplementation(async () => {
      m.state.agents = { a: { status: 'running' }, b: { status: 'running' }, c: { status: 'queued' } };
      return { metadata: {} };
    });
    const receipt = await runDevelopmentWatchdog({ force: true });
    expect(receipt.decisions[0]).toMatchObject({ outcome: 'deferred', reason: 'capacity-changed' });
    expect(m.adds).toEqual([]);
  });

  it('bounds receipt history to the latest 24 scans', async () => {
    for (let i = 0; i < 26; i++) await runDevelopmentWatchdog({ force: true });
    expect(m.state.developmentWatchdog.history).toHaveLength(24);
    expect(m.state.developmentWatchdog.history.at(-1)).toBe(m.state.developmentWatchdog.latest);
  });

  it('reuses the fetched issue list in detectActionableWork and skips detection on truncated listings', async () => {
    m.backlog = [{ ref: '42' }];
    await runDevelopmentWatchdog({ force: true, dryRun: true });
    expect(m.detectCalls).toHaveLength(1);
    expect(m.detectCalls[0].prefetchedIssues).toEqual({
      ok: true,
      truncated: false,
      issues: [{ number: 42, labels: [], assignees: [] }],
    });

    m.detectCalls = [];
    m.issueTruncated = true;
    const receipt = await runDevelopmentWatchdog({ force: true, dryRun: true });
    expect(receipt.apps[0].blockers).toContain('issue-source-incomplete');
    expect(m.detectCalls).toHaveLength(0);
  });
});
