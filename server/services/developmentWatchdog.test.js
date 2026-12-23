import { beforeEach, describe, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({ state: null, tasks: [], prs: [], backlog: [], peers: [], updates: [], save: vi.fn(), branch: '', account: 'atomantic', fullName: 'atomantic/example', execOptions: [], prStates: {}, dependencyOpen: false, execGhFailureOn: null, invalidGhJsonOn: null, issueTruncated: false, metadata: vi.fn(), detectCalls: [], stateRefs: [], afterStateRead: null, extraApps: [], userCalls: 0, accountError: null }));
vi.mock('./cos/cosState.js', () => ({ loadState: async () => m.state, saveState: m.save, withStateLock: async fn => fn() }));
vi.mock('./apps.js', () => ({ getActiveApps: async () => [{ id: 'app', name: 'Example', repoPath: '/example' }, ...m.extraApps] }));
vi.mock('./cos/cosClaimOwnershipState.js', () => ({ withClaimOwnershipLock: async fn => fn() }));
vi.mock('./cos/cosTaskStore.js', () => ({ getTaskById: async id => { return structuredClone(m.tasks.find(item => item.id === id) || null); }, getAllTasks: async () => ({ user: { tasks: [] }, cos: { tasks: m.tasks } }), updateTask: async (id, updates, type, options) => {
  m.updates.push({ id, updates, type, options });
  const task = m.tasks.find(item => item.id === id);
  if (!task) return { error: 'Task not found' };
  if (options?.expectedStatus && task.status !== options.expectedStatus) return { statusChanged: true, task };
  Object.assign(task, updates, { metadata: { ...task.metadata, ...updates.metadata } });
  return task;
} }));
vi.mock('./instances.js', () => ({ getPeers: async () => m.peers }));
vi.mock('../lib/workTracker.js', () => ({ resolveAppForgeTarget: async () => ({ tracker: 'github', target: { fullName: m.fullName, repoSpec: `github.com/${m.fullName}`, apiHost: 'github.com' } }) }));
vi.mock('./appPullRequests.js', () => ({ listAppPullRequests: async () => ({ pullRequests: m.prs, transient: false }) }));
vi.mock('./perpetualWork.js', async importOriginal => ({ ...(await importOriginal()), detectActionableWork: async (_type, _app, opts) => { m.detectCalls.push(opts); return { count: m.backlog.length, items: m.backlog }; }, listConfiguredForgeIssues: async () => ({ ok: true, truncated: m.issueTruncated, issues: m.backlog.map(i => ({ number: Number(i.ref), labels: [], assignees: [] })) }) }));
vi.mock('./cos/cosTaskClaimWork.js', () => ({
  resolveClaimWorkMetadata: (...args) => m.metadata(...args),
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

/** A saving scan, whatever the age of the saved receipt. */
const scan = () => {
  if (m.state.developmentWatchdog) m.state.developmentWatchdog.policyKey = null;
  return runDevelopmentWatchdog();
};

beforeEach(() => {
  m.stateRefs = []; m.afterStateRead = null;
  m.state = { config: { persistentMindMaintainer: { enabled: true, appIds: ['app'] }, persistentMindCapabilities: { readPortos: true, createTasks: true } }, agents: {} };
  m.tasks = []; m.prs = []; m.backlog = []; m.peers = []; m.updates = []; m.branch = ''; m.account = 'atomantic'; m.fullName = 'atomantic/example'; m.execOptions = []; m.save.mockClear(); m.prStates = {}; m.dependencyOpen = false; m.execGhFailureOn = null; m.accountFailure = null; m.extraApps = []; m.userCalls = 0; m.accountError = null; m.invalidGhJsonOn = null; m.issueTruncated = false;
  m.detectCalls = [];
  m.metadata.mockReset().mockResolvedValue({ metadata: {} });
});
describe('development watchdog scan', () => {
  it('gives two wakes at once one scan, with open issue and pull request counts and the time of the scan', async () => {
    m.backlog = [{ ref: '42' }]; m.prs = [{ ...orphan, headBranch: 'fix' }];
    const wakes = await Promise.all([readPersistentMindMaintenanceContext(), readPersistentMindMaintenanceContext()]);
    expect(m.userCalls).toBe(1);
    const saved = await readDevelopmentWatchdogSnapshot();
    for (const { sources: { watchdog } } of wakes) {
      expect(watchdog).toMatchObject({ state: 'available', observedAt: saved.checkedAt, receiptId: saved.id,
        apps: [{ appId: 'app', complete: true, issues: { eligible: 1 }, pullRequests: { idle: 1 } }] });
    }
  });
  it('a wake uses an old saved scan with its age and does not wait for the new one', async () => {
    m.backlog = [{ ref: '42' }];
    const old = await scan();
    old.checkedAt = new Date(Date.now() - 90 * 60_000).toISOString();
    let answer; m.metadata.mockReturnValue(new Promise(resolve => { answer = resolve; }));
    m.backlog = [];
    const wake = await readPersistentMindMaintenanceContext({ waitForScan: false });
    expect(wake.sources.watchdog).toMatchObject({ observedAt: old.checkedAt, ageMinutes: 90, apps: [{ issues: { eligible: 1 } }] });
    answer({ metadata: {} });
    const refreshed = await readPersistentMindMaintenanceContext();
    expect(refreshed.sources.watchdog.ageMinutes).toBe(0);
    expect(refreshed.sources.watchdog).toMatchObject({ apps: [], quietApps: ['app'] });
    expect(m.userCalls).toBe(2);
  });
  it('scans again only after the role interval or a change of scope', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-01T07:00:00Z') });
    try {
      const first = await runDevelopmentWatchdog();
      vi.setSystemTime(new Date('2026-06-01T07:59:00Z'));
      m.state.paused = true;
      expect((await runDevelopmentWatchdog()).id).toBe(first.id);
      vi.setSystemTime(new Date('2026-06-01T08:00:00Z'));
      const second = await runDevelopmentWatchdog();
      expect(second.id).not.toBe(first.id);
      m.state.config.persistentMindMaintainer.appIds = ['app', 'other'];
      expect((await runDevelopmentWatchdog()).id).not.toBe(second.id);
    } finally { vi.useRealTimers(); }
  });
  it('saves only the latest result', async () => {
    m.state.developmentWatchdog = { policyKey: 'old', latest: { id: 'b', checkedAt: '2020-01-01T00:00:00.000Z', apps: [] }, history: [{ id: 'a' }, { id: 'b' }] };
    const receipt = await runDevelopmentWatchdog();
    expect(m.state.developmentWatchdog).toEqual({ policyKey: expect.any(String), latest: receipt });
    expect(m.save).toHaveBeenCalledExactlyOnceWith(m.state);
  });
  it('rehearses a saved scope while the live maintainer stays off, without saving', async () => {
    m.state.config.persistentMindMaintainer.enabled = false;
    m.backlog = [{ ref: '42' }];
    const preview = await runDevelopmentWatchdog({ dryRun: true });
    expect(preview).toMatchObject({ dryRun: true, complete: true, apps: [{ appId: 'app', issues: [{ number: 42, disposition: 'eligible' }] }] });
    expect(m.state.config.persistentMindMaintainer.enabled).toBe(false);
    expect(m.save).not.toHaveBeenCalled();
  });
  it('a rehearsal reads again and leaves a fresh saved result in place', async () => {
    const saved = await runDevelopmentWatchdog(); m.save.mockClear();
    m.backlog = [{ ref: '42' }]; m.branch = 'abcdef\trefs/heads/claim/issue-42';
    expect((await runDevelopmentWatchdog({ dryRun: true })).apps[0].issues[0].disposition).toBe('external-claim');
    expect(m.save).not.toHaveBeenCalled();
    expect(await readDevelopmentWatchdogSnapshot()).toBe(saved);
  });
  it('pending CI and blocked owners need no resolution agent', async () => {
    m.prs = [{ number: 5, url: 'https://github.com/atomantic/example/pull/5', headSha: 'abc', labels: [], checks: [{ status: 'PENDING' }], author: 'atomantic', headBranch: 'fix' }];
    let receipt = await scan(); expect(receipt.apps[0].pullRequests[0].disposition).toBe('waiting-for-ci-review');
    m.tasks = [{ id: 'held', status: 'blocked', metadata: { app: 'app', reviewLoopPRUrl: m.prs[0].url, blockedCategory: 'max-spawns' } }];
    receipt = await scan(); expect(receipt.apps[0].pullRequests[0].disposition).toBe('blocked');
  });
  it('an uninspectable app is logged and its receipt row carries a redacted detail', async () => {
    m.accountFailure = 'HTTP 401 bad credentials ghp_abcdefghijklmnopqrstuvwxyz0123456789\nsecond line';
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const receipt = await scan();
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
    const receipt = await scan();
    expect(receipt.apps.map(a => a.appId)).toEqual(['app', 'app2', 'app3']);
    expect(m.userCalls).toBe(1);
  });
  it('a quota wait short-circuits sibling apps, stays off stderr and keeps the receipt incomplete', async () => {
    sharedApps();
    m.accountError = Object.assign(new Error('Waiting for GitHub quota'), { code: 'GITHUB_QUOTA_WAIT', retryAt: 1_900_000_000_000 });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const receipt = await scan();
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
    const receipt = await scan();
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
    const receipt = await scan();
    const calls = spy.mock.calls.length; spy.mockRestore();
    expect(calls).toBe(3); expect(m.userCalls).toBe(3);
    for (const row of receipt.apps) expect(row.blockers).toEqual(['source-unavailable']);
  });
  it('an unreachable peer or the wrong account leaves the result incomplete', async () => {
    m.backlog = [{ ref: '42' }]; m.peers = [{ id: 'peer', fullSync: true }];
    let receipt = await scan(); expect(receipt.complete).toBe(false);
    m.peers = []; m.account = 'other'; receipt = await scan();
    expect(receipt.apps[0].blockers).toContain('required-forge-account-unavailable');
  });
});

const orphan = { number: 5, url: 'https://github.com/atomantic/example/pull/5', headSha: 'abc', labels: [], checks: [], author: 'atomantic', headBranch: 'claim/issue-5', updatedAt: '2020-01-01T00:00:00Z' };
it('reports a trusted PR that nobody has touched for two hours as idle', async () => {
  m.prs = [{ ...orphan, headBranch: 'fix', checks: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] }];
  const receipt = await scan();
  expect(receipt.apps[0].pullRequests[0]).toMatchObject({ number: 5, disposition: 'idle' });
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

  const receipt = await scan();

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

  const receipt = await scan();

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
  const receipt = await scan();
  expect(m.updates).toEqual([]);
  expect(task.status).toBe('pending');
  expect(receipt.apps[0].retiredReviewFollowUps).toEqual([]);
});

it('looks the PR up by its repo-qualified URL, not a bare number', async () => {
  const url = 'https://github.com/atomantic/example/pull/11';
  m.tasks = [{ id: 'sys-rl-ref', status: 'pending', metadata: { app: 'app', reviewLoopFollowUp: true, reviewLoopPRNumber: '11', reviewLoopPRUrl: url } }];
  m.prStates['11'] = { status: 'known', state: 'MERGED' };
  await scan();
  expect(m.stateRefs).toEqual([url]);
});

it('keeps a follow-up whose recorded PR belongs to a different repo', async () => {
  m.tasks = [{ id: 'sys-rl-other-repo', status: 'pending', metadata: { app: 'app', reviewLoopFollowUp: true, reviewLoopPRNumber: '12', reviewLoopPRUrl: 'https://github.com/someone-else/fork/pull/12' } }];
  m.prStates['12'] = { status: 'known', state: 'MERGED' };
  const receipt = await scan();
  expect(m.stateRefs).toEqual([]);
  expect(m.updates).toEqual([]);
  expect(receipt.apps[0].retiredReviewFollowUps).toEqual([]);
});

it('keeps a follow-up that gains a resume target between the scan and the write', async () => {
  const task = { id: 'sys-rl-race', status: 'pending', metadata: { app: 'app', reviewLoopFollowUp: true, reviewLoopPRNumber: '13', reviewLoopPRUrl: 'https://github.com/atomantic/example/pull/13' } };
  m.tasks = [task];
  m.prStates['13'] = { status: 'known', state: 'MERGED' };
  m.afterStateRead = () => { task.metadata = { ...task.metadata, existingBranch: 'claim/issue-13' }; };
  const receipt = await scan();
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

  const receipt = await scan();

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

  const receipt = await scan();

  expect(task.status).toBe('pending');
  expect(m.updates).toEqual([]);
  expect(receipt.apps[0].retiredReviewFollowUps).toEqual([]);
});
it('keeps an explicit live claim PR as unresolved ownership evidence', async () => {
  m.prs = [orphan]; m.dependencyOpen = true;
  const receipt = await scan();
  expect(receipt.apps[0].pullRequests[0]).toMatchObject({ disposition: 'unknown', reason: 'external-claim-owner-unverified' });
});

it.each(['atomantic/PortOS', 'Atomantic/PortOS'])('pins the watchdog forge lookup to upstream for %s', async fullName => {
  m.fullName = fullName;
  m.prs = [{ ...orphan, headBranch: 'fix' }];

  await scan();

  expect(m.execOptions[0]?.forgeAccount).toBe('atomantic');
});

it('treats a slashdo /do:next branch (next/issue-<num>) as a live external claim, not an orphan (#8161)', async () => {
  // Before #8161, issueNumberFromRef (perpetualWork.js, via planIds.extractSlugFromRef)
  // only recognized claim/ and cos/.../ prefixes, so a next/issue-<num> PR fell through
  // every branch of the disposition chain and read as 'eligible'.
  m.prs = [{ ...orphan, headBranch: 'next/issue-5' }]; m.dependencyOpen = true;
  const receipt = await scan();
  expect(receipt.apps[0].pullRequests[0]).toMatchObject({ disposition: 'unknown', reason: 'external-claim-owner-unverified' });
});

it('leaves a PR a Claude Code session is driving (claude/ branch) to that session', async () => {
  m.prs = [{ ...orphan, headBranch: 'claude/project-thread-abc123' }];
  const receipt = await scan();
  expect(receipt.apps[0].pullRequests[0]).toMatchObject({ disposition: 'externally-managed' });
});

it('turns failed or malformed claim reads into unknown evidence instead of aborting the scan', async () => {
  m.prs = [orphan]; m.execGhFailureOn = 'issue';
  let receipt = await scan();
  expect(receipt.apps[0].pullRequests[0]).toMatchObject({ disposition: 'unknown', reason: 'external-claim-owner-unverified' });
  m.prs = [orphan]; m.execGhFailureOn = null; m.invalidGhJsonOn = 'issue';
  receipt = await scan();
  expect(receipt.apps[0].pullRequests[0]).toMatchObject({ disposition: 'unknown', reason: 'external-claim-owner-unverified' });
});

it('reports PR activity as recently active, idle or unknown', async () => {
  m.prs = [{ ...orphan, headBranch: 'fix', updatedAt: new Date(Date.now() - 13 * 60_000).toISOString() }];
  let receipt = await scan();
  expect(receipt.apps[0].pullRequests[0].disposition).toBe('recently-active');
  m.prs[0].updatedAt = new Date(Date.now() - 121 * 60_000).toISOString();
  receipt = await scan();
  expect(receipt.apps[0].pullRequests[0].disposition).toBe('idle');
  for (const updatedAt of [null, 'invalid']) {
    m.prs[0].updatedAt = updatedAt;
    receipt = await scan();
    expect(receipt.apps[0].pullRequests[0].disposition).toBe('unknown');
  }
});

it('uses complete PR and remote branch ownership rather than the legacy first page', async () => {
  m.backlog = [{ ref: '42' }];
  m.prs = [{ ...orphan, number: 99, headBranch: 'cos/work/issue-42/agent', isDraft: true }];
  expect((await scan()).apps[0].issues[0].disposition).toBe('external-claim');
  m.prs = []; m.branch = 'abcdef\trefs/heads/cos/work/issue-42/agent';
  expect((await scan()).apps[0].issues[0].disposition).toBe('external-claim');
});
it('partial issue pagination remains unknown', async () => {
  m.backlog = [{ ref: '42' }]; m.issueTruncated = true;
  const receipt = await scan();
  expect(receipt.complete).toBe(false); expect(receipt.apps[0].blockers).toContain('issue-source-incomplete');
});

const mergedFollowUp = () => ({
  id: 'sys-rl-merged', status: 'pending',
  metadata: {
    app: 'app', reviewLoopFollowUp: true, reviewLoopPRNumber: '5', reviewLoopPRHost: 'github.com',
    reviewLoopPROwner: 'atomantic', reviewLoopPRRepo: 'example', reviewLoopPRUrl: 'https://github.com/atomantic/example/pull/5',
  },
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
    m.tasks = [mergedFollowUp()]; m.prStates['5'] = { status: 'known', state: 'MERGED' };
    Object.assign(m.state.config.persistentMindMaintainer, role);
    Object.assign(m.state.config.persistentMindCapabilities, caps);
    const receipt = await scan();
    // read grant: the app is scanned; create grant: a finished follow-up is closed
    expect(Boolean(receipt.apps?.length && receipt.apps[0].complete)).toBe(want.read);
    expect(m.updates).toHaveLength(want.create ? 1 : 0);
  });
});

describe('development watchdog scan bookkeeping', () => {
  it('an active agent owns its PR even when its task record is gone or already terminal', async () => {
    m.prs = [orphan];
    m.state.agents = { a: { status: 'running', taskId: 'done' } };
    m.tasks = [{ id: 'done', status: 'completed', metadata: { app: 'app', reviewLoopPRUrl: orphan.url } }];
    let receipt = await scan();
    expect(receipt.apps[0].pullRequests[0].disposition).toBe('actively-owned');
    m.tasks = [];
    m.state.agents = { a: { status: 'running', taskId: 'gone', metadata: { taskApp: 'app', reviewLoopMergeTarget: { url: orphan.url, branch: orphan.headBranch } } } };
    receipt = await scan();
    expect(receipt.apps[0].pullRequests[0].disposition).toBe('actively-owned');
    m.tasks = [{ id: 'gone', status: 'completed', metadata: { app: 'app' } }];
    receipt = await scan();
    expect(receipt.apps[0].pullRequests[0].disposition).toBe('actively-owned');
  });

  it('does not treat an active review owner for another PR as this PR\'s owner', async () => {
    m.prs = [{ ...orphan, headBranch: 'fix' }];
    m.state.agents = { a: { status: 'running', taskId: 'gone', metadata: { taskApp: 'app', reviewLoopMergeTarget: { url: 'https://github.com/atomantic/example/pull/6', branch: 'other' } } } };

    const receipt = await scan();

    expect(receipt.apps[0].pullRequests[0].disposition).toBe('idle');
  });

  it('keeps a registered pinned claim from owning unrelated issues', async () => {
    m.backlog = [{ ref: '42' }, { ref: '43' }];
    m.tasks = [{ id: 'claim', status: 'in_progress', metadata: { app: 'app', claimFlow: true, claimTarget: '42', analysisType: 'claim-issue' } }];
    m.state.agents = { a: { id: 'agent', status: 'running', taskId: 'claim', metadata: { taskApp: 'app', taskAnalysisType: 'claim-issue', configClaimFlow: true } } };

    const receipt = await scan();

    expect(receipt.apps[0].issues).toEqual([
      expect.objectContaining({ number: 42, disposition: 'actively-owned', taskId: 'claim' }),
      expect.objectContaining({ number: 43, disposition: 'eligible', taskId: null }),
    ]);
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
    const receipt = await scan();
    expect(receipt.recovery).toEqual([
      { appId: 'app', taskId: 'r1', status: 'pending', sourceAgentId: 'agent-1', sourceTaskId: 'task-1', kind: 'review-follow-up', jobType: 'claim-issue', blockedReason: null },
      { appId: 'app', taskId: 'i1', status: 'completed', sourceAgentId: null, sourceTaskId: 'task-1', kind: 'investigation', jobType: 'claim-issue', blockedReason: null },
      { appId: 'app', taskId: 'c1', status: 'blocked', sourceAgentId: 'agent-1', sourceTaskId: 'task-1', kind: 'recovery', jobType: 'claim-issue', blockedReason: 'max-spawns' },
      { appId: 'app', taskId: 'r2', status: 'pending', sourceAgentId: null, sourceTaskId: null, kind: 'review-follow-up', jobType: 'unknown', blockedReason: null },
    ]);
    expect(receipt.recoveryByApp).toEqual({ app: { total: 4, completed: 1,
      byKind: { 'review-follow-up': 2, investigation: 1, recovery: 1 }, byJobType: { 'claim-issue': 3, unknown: 1 } } });
    expect((await runDevelopmentWatchdog()).id).toBe(receipt.id);
    expect((await scan()).recoveryByApp).toEqual(receipt.recoveryByApp);
  });

  it('counts the working set even when the recovery detail rows are capped', async () => {
    m.tasks = Array.from({ length: 31 }, (_, i) => ({ id: `recovery-${i}`, status: 'completed',
      metadata: { app: 'app', isRecovery: true } }));
    const receipt = await scan();
    expect(receipt.recovery).toHaveLength(30);
    expect(receipt.recoveryRowsTruncated).toBe(true);
    expect(receipt.recoveryByApp.app).toMatchObject({ total: 31, completed: 31 });
  });

  it('retires terminal follow-ups only on a mutating scan with complete peer ownership', async () => {
    m.prStates['5'] = { status: 'known', state: 'MERGED' };
    m.tasks = [mergedFollowUp()];
    await runDevelopmentWatchdog({ dryRun: true });
    m.peers = [{ id: 'peer', fullSync: true }];
    await scan();
    expect(m.updates).toEqual([]);
    expect(m.tasks[0].status).toBe('pending');
  });

  it('keeps when a PR was first observed across scans', async () => {
    m.prs = [{ ...orphan, headBranch: 'fix', checks: [{ status: 'PENDING' }] }];
    const first = await scan();
    first.apps[0].pullRequests[0].firstObservedAt = '2020-01-01T00:00:00.000Z';
    expect((await scan()).apps[0].pullRequests[0].firstObservedAt).toBe('2020-01-01T00:00:00.000Z');
    const prior = m.state.developmentWatchdog.latest;
    delete prior.apps[0].pullRequests[0].firstObservedAt; prior.checkedAt = '2019-01-01T00:00:00.000Z';
    expect((await scan()).apps[0].pullRequests[0].firstObservedAt).toBe('2019-01-01T00:00:00.000Z');
  });

  it('marks an unreadable scope incomplete', async () => {
    m.state.config.persistentMindCapabilities.allowedAppIds = [];
    expect(await scan()).toMatchObject({ complete: false, blockers: ['no-readable-maintainer-scope'] });
  });

  it('reports a granted-out app in a partly readable scope without inspecting it', async () => {
    m.backlog = [{ ref: '42' }];
    m.state.config.persistentMindMaintainer.appIds = ['app', 'other'];
    m.state.config.persistentMindCapabilities.allowedAppIds = ['other'];
    const receipt = await scan();
    expect(receipt.apps.find(app => app.appId === 'app')).toMatchObject({ complete: false, blockers: ['app-unavailable-or-not-granted'] });
  });

  it('leaves a terminal follow-up alone when an agent picks it up after the scan began', async () => {
    m.tasks = [mergedFollowUp()];
    m.prStates = { get 5() {
      m.state.agents = { a: { status: 'running', taskId: 'sys-rl-merged' } };
      return { status: 'known', state: 'MERGED' };
    } };
    const receipt = await scan();
    expect(m.updates).toEqual([]);
    expect(receipt.apps[0].retiredReviewFollowUps).toEqual([]);
  });

  it('reuses the fetched issue list in detectActionableWork and skips detection on truncated listings', async () => {
    m.backlog = [{ ref: '42' }];
    await runDevelopmentWatchdog({ dryRun: true });
    expect(m.detectCalls).toHaveLength(1);
    expect(m.detectCalls[0].prefetchedIssues).toEqual({
      ok: true,
      truncated: false,
      issues: [{ number: 42, labels: [], assignees: [] }],
    });

    m.detectCalls = [];
    m.issueTruncated = true;
    const receipt = await runDevelopmentWatchdog({ dryRun: true });
    expect(receipt.apps[0].blockers).toContain('issue-source-incomplete');
    expect(m.detectCalls).toHaveLength(0);
  });
});
