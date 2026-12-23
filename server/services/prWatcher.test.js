import { describe, it, expect, vi, beforeEach } from 'vitest';
import { registerLateBoundService } from '../lib/lateBoundServices.js';

registerLateBoundService('agentWorktreeCleanup', () => import('./agent/agentWorktreeCleanup.js'));
registerLateBoundService('agentReleasedCompletion', () => import('./agent/agentReleasedCompletion.js'));

// ─── mocks (must precede the import under test) ──────────────────────────────

const execGhMock = vi.fn();
const ensureForgeReachableMock = vi.fn(async () => ({ ok: true, status: 'ok', detail: null, remedy: null }));
vi.mock('./github/github.js', () => ({
  execGh: (...args) => execGhMock(...args),
  ensureForgeReachable: (...args) => ensureForgeReachableMock(...args),
}));

// The per-repo gh credential overlay (#7540). Mocked rather than real so the
// suite asserts what execGh RECEIVED without spawning git/gh probes.
const PINNED_ENV = { GH_TOKEN: 'token-for-other-account' };
const resolveForgeExecOptionsMock = vi.fn(async (repoPath) => ({
  cwd: repoPath || undefined,
  env: PINNED_ENV,
  customEnv: PINNED_ENV,
}));
vi.mock('./forgeExecOptions.js', () => ({
  resolveForgeExecOptions: (...args) => resolveForgeExecOptionsMock(...args),
}));

const screenMock = vi.fn();
const fingerprintMock = vi.fn();
vi.mock('./untrustedContent.js', () => ({
  screenUntrustedContent: (...args) => screenMock(...args),
  getContributionAssessmentFingerprint: (...args) => fingerprintMock(...args),
}));
// Records any spawn of the merged-tree guard so the merge path can prove it
// never runs `pregate.js --guards-only --merged-with` (#14184).
const pregateSpawns = vi.hoisted(() => []);
vi.mock('../lib/childProcess.js', async importOriginal => {
  const real = await importOriginal();
  const { promisify } = await import('node:util');
  const record = (file, args) => {
    if ([file, ...(Array.isArray(args) ? args : [])].some(arg => String(arg).includes('pregate.js'))) pregateSpawns.push(args);
  };
  return { ...real,
    spawn: (file, ...rest) => { record(file, rest[0]); return real.spawn(file, ...rest); },
    execFile: Object.assign((file, ...rest) => { record(file, rest[0]); return real.execFile(file, ...rest); },
      { [promisify.custom]: (file, ...rest) => { record(file, rest[0]); return promisify(real.execFile)(file, ...rest); } }),
  };
});
const mergePrMock = vi.fn();
vi.mock('./git/prs.js', () => ({
  mergePR: (...args) => mergePrMock(...args),
}));

const addNotificationMock = vi.fn();
let warnings;
vi.mock('./notifications.js', () => ({
  replaceByMetadata: async (field, value, note, matchesLegacy) => {
    warnings = warnings.filter(n => n.type !== note.type || (n.metadata?.[field] !== value && !matchesLegacy(n)));
    warnings.push(note);
    return addNotificationMock(note);
  },
  removeByMetadata: async (field, value, filter) => {
    warnings = warnings.filter(n => n.metadata?.[field] !== value || !filter(n));
  },
  NOTIFICATION_TYPES: { AGENT_WARNING: 'agent_warning' },
  PRIORITY_LEVELS: { HIGH: 'high' },
}));

const retireCheckoutMock = vi.fn();
vi.mock('./heldCheckoutRecovery.js', () => ({
  retirePendingMergeCheckout: (...args) => retireCheckoutMock(...args),
}));

const finishReleasedCompletionMock = vi.fn();
vi.mock('./agent/agentReleasedCompletion.js', () => ({
  finishReleasedCompletion: async agentId => finishReleasedCompletionMock(agentId),
}));

const spawnReviewLoopFollowUpMock = vi.fn();
vi.mock('./agent/agentWorktreeCleanup.js', () => ({
  spawnReviewLoopFollowUp: (...args) => spawnReviewLoopFollowUpMock(...args),
}));

const mockApps = new Map();
vi.mock('./apps.js', () => ({
  getActiveApps: vi.fn(async () => [...mockApps.values()]),
  getAppById: vi.fn(async (id) => mockApps.get(id) || null),
  updateApp: vi.fn(async (id, patch) => {
    const cur = mockApps.get(id) || { id };
    const next = { ...cur, ...patch };
    mockApps.set(id, next);
    return next;
  }),
}));

const tasksById = vi.hoisted(() => new Map());
const recoveryAgents = vi.hoisted(() => ({ value: [] }));
vi.mock('./cos/cosClaimOwnershipState.js', () => ({ readClaimOwnershipAgents: async () => recoveryAgents.value }));
vi.mock('./codeReview.js', () => ({ resolveReviewLoopOptions: async metadata => ({
  reviewers: metadata.reviewers || [], usernames: metadata.usernames || [], optionalReviewers: [], reviewerMaxRounds: {},
}) }));
vi.mock('./cos/cosTaskStore.js', () => ({
  getTaskById: async (id) => tasksById.get(id) ?? null,
}));

const getOriginInfoMock = vi.fn();
vi.mock('../lib/gitRemote.js', () => ({
  getOriginInfo: (...args) => getOriginInfoMock(...args),
}));

import { __resetForgeNoAccessLog } from '../lib/forgeAccessErrors.js';
import {
  formatPullRequestsForPrompt,
  readPrWatcherState,
  readPendingMergePrs,
  queuePendingMerge,
  isPendingMergeReady,
  processPendingMergePrs,
  nudgeLocalPendingMergePrs,
  setHandoffFollowUpGate,
  clearPendingMergeAssessmentHolds,
  sweepPendingMergePrs,
  MAX_PENDING_MERGE_TICKS,
  checkPullRequests,
  getSelfLogin,
  __resetSelfLoginCache,
} from './prWatcher.js';

const pr = (number, login, extra = {}) => ({
  number,
  title: `PR ${number}`,
  authorLogin: login,
  url: `https://github.com/o/r/pull/${number}`,
  createdAt: '2026-06-05T00:00:00Z',
  isDraft: false,
  headRefName: `feat/${number}`,
  ...extra,
});

beforeEach(() => {
  warnings = [];
  retireCheckoutMock.mockReset();
  execGhMock.mockReset();
  screenMock.mockReset().mockResolvedValue({ ok: true, screening: { safe: true } });
  fingerprintMock.mockReset().mockResolvedValue('policy-1');
  ensureForgeReachableMock.mockReset();
  ensureForgeReachableMock.mockResolvedValue({ ok: true, status: 'ok', detail: null, remedy: null });
  mergePrMock.mockReset();
  pregateSpawns.length = 0;
  addNotificationMock.mockReset();
  finishReleasedCompletionMock.mockReset();
  spawnReviewLoopFollowUpMock.mockReset();
  addNotificationMock.mockResolvedValue({ id: 'notification-1' });
  spawnReviewLoopFollowUpMock.mockResolvedValue({ id: 'follow-up-1' });
  getOriginInfoMock.mockReset();
  mockApps.clear();
  tasksById.clear();
  recoveryAgents.value = [];
  __resetSelfLoginCache();
});

describe('readPrWatcherState', () => {
  it('tolerates missing / malformed state', () => {
    expect(readPrWatcherState(undefined)).toEqual({});
    expect(readPrWatcherState({})).toEqual({});
    expect(readPrWatcherState({ prWatcherState: null })).toEqual({});
    expect(readPrWatcherState({ prWatcherState: [1, 2] })).toEqual({});
    expect(readPrWatcherState({ prWatcherState: { lastSeenPrNumber: 7 } })).toEqual({ lastSeenPrNumber: 7 });
  });
});

const pendingMerge = (overrides = {}) => ({
  prUrl: 'https://github.com/o/r/pull/88',
  prNumber: 88,
  prBranch: 'cos/task-88',
  sourceAgentId: 'agent-88',
  sourceTask: {
    id: 'task-88',
    priority: 'MEDIUM',
    description: 'Automated task',
    metadata: { app: 'app1' }
  },
  ticks: 0,
  ...overrides,
});

const pendingApp = (entries = [pendingMerge()]) => ({
  id: 'app1',
  repoPath: '/repos/app1',
  // Pinned so the merge path proves it carries the account down (#7540) — an
  // owner-match alone picks the wrong account for an org repo.
  forgeAccount: 'other-account',
  pendingMergePrs: entries
});


function installPendingEvidence() {
  const evidence = {
    pr: {
      number: 88, title: 'Fix example', body: 'Closes #101', headRefOid: 'a'.repeat(40),
      author: { login: 'contributor' }, commits: [{ messageHeadline: 'Complete commit', messageBody: '' }],
      state: 'OPEN', mergeStateStatus: 'CLEAN', statusCheckRollup: [{ conclusion: 'SUCCESS' }],
    },
    issue: { number: 101, state: 'open', title: 'Example requirement', body: 'Preserve private access.', assignees: [] },
    diff: 'diff --git a/example.js b/example.js\n+const safe = true;',
  };
  execGhMock.mockImplementation(async (args) => {
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ ...evidence.pr, number: Number(args[2]) });
    if (args[0] === 'pr' && args[1] === 'diff') return evidence.diff;
    if (args[0] === 'api' && args.includes('repos/o/r/issues/101')) return JSON.stringify(evidence.issue);
    throw new Error('Unexpected forge read');
  });
  return evidence;
}

describe('merge-only PR watcher', () => {
  beforeEach(() => {
    getOriginInfoMock.mockResolvedValue({ hasOrigin: true, isGithub: true, host: 'github.com', fullName: 'o/r' });
  });

  it('queues a valid pending merge once without resetting its elapsed tick budget', async () => {
    mockApps.set('app1', pendingApp([pendingMerge({ ticks: 4 })]));

    const queued = await queuePendingMerge('app1', pendingMerge());

    expect(queued).toBe(true);
    expect(readPendingMergePrs(mockApps.get('app1'))).toHaveLength(1);
    expect(readPendingMergePrs(mockApps.get('app1'))[0].ticks).toBe(4);
  });

  it('recognizes only a clean OPEN PR with completed green checks as merge-ready', () => {
    expect(isPendingMergeReady({
      state: 'OPEN', mergeStateStatus: 'CLEAN', statusCheckRollup: [{ conclusion: 'SUCCESS' }]
    })).toBe(true);
    expect(isPendingMergeReady({
      state: 'OPEN', mergeStateStatus: 'CLEAN', statusCheckRollup: []
    })).toBe(false);
    expect(isPendingMergeReady({
      state: 'OPEN', mergeStateStatus: 'CLEAN', statusCheckRollup: [{ status: 'IN_PROGRESS' }]
    })).toBe(false);
  });

  it('merges a green pending PR without spawning a follow-up agent', async () => {
    const app = pendingApp();
    mockApps.set(app.id, app);
    installPendingEvidence();
    mergePrMock.mockResolvedValue({ success: true });

    const result = await processPendingMergePrs(app);

    expect(result).toMatchObject({ ok: true, checked: 1, merged: 1, escalated: 0 });
    expect(mergePrMock).toHaveBeenCalledWith('/repos/app1', 88, { forgeAccount: 'other-account', expectedHeadSha: 'a'.repeat(40) });
    expect(spawnReviewLoopFollowUpMock).not.toHaveBeenCalled();
    expect(readPendingMergePrs(mockApps.get('app1'))).toEqual([]);
    expect(execGhMock).toHaveBeenCalledWith([
      'pr', 'view', '88', '--repo', 'github.com/o/r',
      '--json', 'number,title,body,commits,headRefOid,author,state,isDraft,baseRefName,baseRefOid,mergeable,mergeStateStatus,statusCheckRollup'
    ], undefined, { cwd: '/repos/app1', env: PINNED_ENV, backoffKey: 'github.com/o/r' });
  });

  it.each([
    ['unavailable', { ok: false }],
    ['malformed', {}],
    ['uncertain', { ok: false, screening: { safe: false, layers: { securityModel: 'uncertain' } } }],
    ['incompatible', { ok: false, screening: { safe: false, layers: { securityModel: 'incompatible' } } }],
  ])('retains a ready PR when the contribution assessment is %s', async (_name, response) => {
    const app = pendingApp();
    mockApps.set(app.id, app);
    installPendingEvidence();
    screenMock.mockResolvedValue(response);
    expect(await processPendingMergePrs(app)).toMatchObject({ merged: 0 });
    expect(mergePrMock).not.toHaveBeenCalled();
    expect(readPendingMergePrs(mockApps.get(app.id))[0].ticks).toBe(1);
  });

  describe('overlapping sweeps and queue snapshots', () => {
    // A ready PR whose assessment is unavailable stays queued and is charged a tick.
    const keepQueued = () => { installPendingEvidence(); screenMock.mockResolvedValue({ ok: false }); };
    const bound = (receiptId, n) => ({
      headSha: String(n).repeat(40), repository: 'github.com/o/r', agentId: `agent-${n}`, taskId: `task-${n}`,
      receiptId, prCompletion: 'merge-on-green',
    });

    it('runs the timer sweep over the whole queue and charges ticks after a narrow nudge', async () => {
      const local = pendingMerge({ prNumber: 88, prBranch: 'cos/local', handoff: bound('receipt-a', 1) });
      const remote = pendingMerge({ prNumber: 89, prBranch: 'cos/remote' });
      const app = pendingApp([local, remote]);
      mockApps.set(app.id, app);
      keepQueued();
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      const read = execGhMock.getMockImplementation();
      let first = true;
      execGhMock.mockImplementation(async (...args) => {
        if (first) { first = false; await gate; }
        return read(...args);
      });

      setHandoffFollowUpGate(async () => null);
      const nudge = nudgeLocalPendingMergePrs(app.id, {
        getBranches: async () => [{ name: 'cos/local' }], listWorktrees: async () => [],
      });
      await vi.waitFor(() => expect(execGhMock).toHaveBeenCalledOnce());
      const timer = processPendingMergePrs(mockApps.get(app.id));
      release();
      await nudge;
      expect(await timer).toMatchObject({ checked: 2 });
      expect(readPendingMergePrs(mockApps.get(app.id)).map(entry => [entry.prNumber, entry.ticks])).toEqual([[88, 0], [89, 1]]);
    });

    it('sweeps the fresh queue, not the caller snapshot taken before earlier apps ran', async () => {
      mockApps.set('app1', pendingApp());
      keepQueued();
      const stale = pendingApp([]);
      expect(await processPendingMergePrs(stale)).toMatchObject({ checked: 1 });
      expect(readPendingMergePrs(mockApps.get('app1'))[0].ticks).toBe(1);
    });

    it('matches nudged receipts by receiptId regardless of handoff key order', async () => {
      const handoff = bound('receipt-a', 1);
      const app = pendingApp([pendingMerge({ prBranch: 'cos/local', handoff })]);
      mockApps.set(app.id, app);
      keepQueued();
      const reordered = Object.fromEntries(Object.entries(handoff).reverse());
      const result = await processPendingMergePrs(mockApps.get(app.id), { spendTicks: false, receipts: [reordered.receiptId] });
      expect(result).toMatchObject({ checked: 1 });
    });
  });

  describe('a withheld contribution assessment', () => {
    const modelRequired = { ok: false, code: 'untrusted-content-model-required', message: 'No eligible API provider has a default model.' };
    const head = 'a'.repeat(40);
    const handoff = (headSha = head) => ({
      headSha, repository: 'github.com/o/r', agentId: 'agent-88', taskId: 'task-88',
      receiptId: 'receipt-88', prCompletion: 'merge-on-green',
    });
    const armOwner = () => {
      tasksById.set('task-88', { id: 'task-88', status: 'completed', metadata: { prCompletion: 'merge-on-green' } });
    };
    const sweep = async (app) => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      try { return { result: await processPendingMergePrs(app), lines: logged.mock.calls.map(call => String(call[0])) }; }
      finally { logged.mockRestore(); }
    };

    it('names the assessment code in the log line, attention, and the deadline notification', async () => {
      const app = pendingApp([pendingMerge({ ticks: MAX_PENDING_MERGE_TICKS - 1, handoff: handoff() })]);
      mockApps.set(app.id, app);
      armOwner();
      installPendingEvidence();
      screenMock.mockResolvedValue(modelRequired);
      const { lines } = await sweep(app);
      const kept = readPendingMergePrs(mockApps.get(app.id))[0];
      expect(lines.some(line => line.includes('Deterministic merge failed for PR #88') && line.includes('untrusted-content-model-required')
        && !line.includes('assessment was unavailable or withheld'))).toBe(true);
      expect(kept.attention).toContain('untrusted-content-model-required');
      expect(addNotificationMock).toHaveBeenCalledWith(expect.objectContaining({
        description: expect.stringContaining('untrusted-content-model-required'),
      }));
    });

    it('reports a thrown assessment as security-action-assessment-error without logging the error text', async () => {
      const app = pendingApp();
      mockApps.set(app.id, app);
      installPendingEvidence();
      screenMock.mockRejectedValue(new Error('contribution body must stay out of the log'));
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { lines } = await sweep(app);
      warned.mockRestore();
      expect(lines.some(line => line.includes('security-action-assessment-error'))).toBe(true);
      expect(lines.some(line => line.includes('contribution body must stay out of the log'))).toBe(false);
      expect(warned.mock.calls.some(call => String(call[0]).includes('contribution body must stay out of the log'))).toBe(false);
    });

    it('is not re-assessed, and takes no admission lease, while the head and policy are unchanged', async () => {
      const app = pendingApp([pendingMerge({ handoff: handoff() })]);
      mockApps.set(app.id, app);
      armOwner();
      installPendingEvidence();
      screenMock.mockResolvedValue(modelRequired);
      await sweep(app);
      expect(screenMock).toHaveBeenCalledTimes(1);
      expect(readPendingMergePrs(mockApps.get(app.id))[0].assessmentWithheld).toMatchObject({ headSha: head, policy: 'policy-1' });

      const held = await processPendingMergePrs(mockApps.get(app.id));
      expect(held.waiting || 0).toBe(0);
      expect(screenMock).toHaveBeenCalledTimes(1);
      expect(readPendingMergePrs(mockApps.get(app.id))[0].ticks).toBe(2);
    });

    it('re-arms a bound entry when the policy is saved again without a fingerprint change', async () => {
      const app = pendingApp([pendingMerge({ ticks: MAX_PENDING_MERGE_TICKS - 1, handoff: handoff() })]);
      mockApps.set(app.id, app);
      armOwner();
      installPendingEvidence();
      screenMock.mockResolvedValue(modelRequired);
      await sweep(app);
      const withheld = readPendingMergePrs(mockApps.get(app.id))[0];
      expect(withheld.assessmentWithheld).toMatchObject({ headSha: head, policy: 'policy-1', code: expect.stringContaining('untrusted-content-model-required') });
      expect(withheld.attention).toContain('untrusted-content-model-required');
      await clearPendingMergeAssessmentHolds();
      const cleared = readPendingMergePrs(mockApps.get(app.id))[0];
      expect(cleared.assessmentWithheld).toBeUndefined();
      expect(cleared.attention).toBeUndefined();
      expect(cleared.handoff.headSha).toBe(head);
      screenMock.mockResolvedValue({ ok: true, screening: { safe: true } });
      mergePrMock.mockResolvedValue({ success: true });
      expect(await processPendingMergePrs(mockApps.get(app.id))).toMatchObject({ merged: 1 });
      expect(screenMock).toHaveBeenCalledTimes(2);
    });

    it('does not persist a hold when a policy save overlaps the assessment', async () => {
      const app = pendingApp([pendingMerge({ handoff: handoff() })]);
      mockApps.set(app.id, app);
      armOwner();
      installPendingEvidence();
      screenMock.mockImplementation(async () => {
        await clearPendingMergeAssessmentHolds();
        return modelRequired;
      });
      await sweep(app);
      expect(readPendingMergePrs(mockApps.get(app.id))[0].assessmentWithheld).toBeUndefined();
      screenMock.mockResolvedValue({ ok: true, screening: { safe: true } });
      mergePrMock.mockResolvedValue({ success: true });
      expect(await processPendingMergePrs(mockApps.get(app.id))).toMatchObject({ merged: 1 });
      expect(screenMock).toHaveBeenCalledTimes(2);
    });

    it('keeps an unrelated attention when a policy save clears the assessment hold', async () => {
      const app = pendingApp([pendingMerge({
        handoff: handoff(),
        attention: 'forge-unreadable',
        assessmentWithheld: { headSha: head, code: 'untrusted-content-model-required', policy: 'policy-1', reason: 'untrusted-content-model-required' },
      })]);
      mockApps.set(app.id, app);
      await clearPendingMergeAssessmentHolds();
      const kept = readPendingMergePrs(mockApps.get(app.id))[0];
      expect(kept.assessmentWithheld).toBeUndefined();
      expect(kept.attention).toBe('forge-unreadable');
    });

    it('re-arms a bound entry when the handed-off head moves', async () => {
      const app = pendingApp([pendingMerge({ handoff: handoff() })]);
      mockApps.set(app.id, app);
      armOwner();
      const evidence = installPendingEvidence();
      screenMock.mockResolvedValue(modelRequired);
      await sweep(app);
      const nextHead = 'b'.repeat(40);
      const stored = readPendingMergePrs(mockApps.get(app.id))[0];
      expect(stored.assessmentWithheld.headSha).toBe(head);
      mockApps.set(app.id, { ...mockApps.get(app.id), pendingMergePrs: [{ ...stored, handoff: handoff(nextHead) }] });
      evidence.pr.headRefOid = nextHead;
      screenMock.mockResolvedValue({ ok: true, screening: { safe: true } });
      mergePrMock.mockResolvedValue({ success: true });
      expect(await processPendingMergePrs(mockApps.get(app.id))).toMatchObject({ merged: 1 });
      expect(screenMock).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['a changed policy', () => fingerprintMock.mockResolvedValue('policy-2'), () => {}],
      ['a new head', () => {}, (e) => { e.pr.headRefOid = 'b'.repeat(40); }],
    ])('is assessed again after %s', async (_name, changePolicy, changeEvidence) => {
      const app = pendingApp();
      mockApps.set(app.id, app);
      const evidence = installPendingEvidence();
      screenMock.mockResolvedValue(modelRequired);
      await sweep(app);
      changePolicy();
      changeEvidence(evidence);
      screenMock.mockResolvedValue({ ok: true, screening: { safe: true } });
      mergePrMock.mockResolvedValue({ success: true });
      expect(await processPendingMergePrs(mockApps.get(app.id))).toMatchObject({ merged: 1 });
      expect(screenMock).toHaveBeenCalledTimes(2);
    });

    it('does not cache a transport failure that can heal without a change', async () => {
      const app = pendingApp();
      mockApps.set(app.id, app);
      installPendingEvidence();
      screenMock.mockResolvedValue({ ok: false, code: 'untrusted-content-reasoner-failed' });
      await sweep(app);
      expect(readPendingMergePrs(mockApps.get(app.id))[0].assessmentWithheld).toBeUndefined();
    });
  });

  it.each([
    ['head', (e) => { e.pr.headRefOid = 'b'.repeat(40); }],
    ['title', (e) => { e.pr.title = 'Rewritten title'; }],
    ['body', (e) => { e.pr.body = 'Rewritten description'; }],
    ['intent', (e) => { e.issue.body = 'Changed requirement'; }],
    ['CI', (e) => { e.pr.statusCheckRollup = [{ status: 'IN_PROGRESS' }]; }],
  ])('withholds a queued merge when %s changes during inference', async (_name, mutate) => {
    const app = pendingApp();
    mockApps.set(app.id, app);
    const evidence = installPendingEvidence();
    screenMock.mockImplementation(async () => {
      mutate(evidence);
      return { ok: true, screening: { safe: true } };
    });
    expect(await processPendingMergePrs(app)).toMatchObject({ merged: 0 });
    expect(mergePrMock).not.toHaveBeenCalled();
    expect(readPendingMergePrs(mockApps.get(app.id))).toHaveLength(1);
  });

  it('screens complete commit tails and linked intent using the owning forge account', async () => {
    const app = pendingApp();
    mockApps.set(app.id, app);
    const evidence = installPendingEvidence();
    evidence.pr.commits[0].messageBody = 'x'.repeat(100_001) + 'TAIL';
    mergePrMock.mockResolvedValue({ success: true });
    expect(await processPendingMergePrs(app)).toMatchObject({ merged: 1 });
    expect(screenMock).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining('TAIL'),
    }));
    expect(screenMock.mock.calls[0][0].content).toContain('Preserve private access.');
    for (const [, , options] of execGhMock.mock.calls) {
      expect(options).toMatchObject({ cwd: app.repoPath, env: PINNED_ENV });
    }
  });

  it.each(['commits', 'linked issues'])('refuses oversized complete %s before inference', async (surface) => {
    const app = pendingApp();
    mockApps.set(app.id, app);
    const evidence = installPendingEvidence();
    if (surface === 'commits') evidence.pr.commits[0].messageBody = 'x'.repeat(2_000_001);
    else evidence.issue.body = 'x'.repeat(65_537);
    expect(await processPendingMergePrs(app)).toMatchObject({ merged: 0 });
    expect(screenMock).not.toHaveBeenCalled();
    expect(mergePrMock).not.toHaveBeenCalled();
  });

  it('notifies and retires an unavailable assessment at the queue deadline', async () => {
    const app = pendingApp([pendingMerge({ ticks: MAX_PENDING_MERGE_TICKS - 1 })]);
    mockApps.set(app.id, app);
    installPendingEvidence();
    screenMock.mockRejectedValue(new Error('Provider unavailable'));
    expect(await processPendingMergePrs(app)).toMatchObject({ merged: 0, timedOut: 1 });
    expect(addNotificationMock).toHaveBeenCalledWith(expect.objectContaining({
      description: expect.stringContaining('security-action-assessment-error'),
    }));
    expect(readPendingMergePrs(mockApps.get(app.id))).toEqual([]);
  });

  it.each([
    ['validation-failed', { state: 'OPEN', mergeStateStatus: 'CLEAN', statusCheckRollup: [{ conclusion: 'FAILURE' }] }],
    ['merge-conflict', { state: 'OPEN', mergeStateStatus: 'DIRTY', statusCheckRollup: [{ conclusion: 'SUCCESS' }] }],
  ])('escalates %s to the existing merge-only follow-up', async (_reason, prView) => {
    const app = pendingApp();
    mockApps.set(app.id, app);
    execGhMock.mockResolvedValueOnce(JSON.stringify(prView));

    const result = await processPendingMergePrs(app);

    expect(result).toMatchObject({ ok: true, escalated: 1, merged: 0 });
    expect(spawnReviewLoopFollowUpMock).toHaveBeenCalledWith(expect.objectContaining({
      prUrl: 'https://github.com/o/r/pull/88',
      prBranch: 'cos/task-88',
      sourceWorkspace: '/repos/app1',
      prCompletion: 'merge-on-green',
      reviewers: []
    }));
    expect(mergePrMock).not.toHaveBeenCalled();
    expect(readPendingMergePrs(mockApps.get('app1'))).toEqual([]);
  });

  it('joins an overlapping sweep of the same app instead of escalating its entry twice', async () => {
    const app = pendingApp();
    mockApps.set(app.id, app);
    execGhMock.mockResolvedValue(JSON.stringify({ state: 'OPEN', mergeStateStatus: 'CLEAN', statusCheckRollup: [{ conclusion: 'FAILURE' }] }));

    const [timer, generator] = await Promise.all([processPendingMergePrs(app), processPendingMergePrs(app)]);

    expect(timer).toBe(generator);
    expect(spawnReviewLoopFollowUpMock).toHaveBeenCalledTimes(1);
  });

  it('retains the receipt while its owner is active and records a blocked retry once across sweeps', async () => {
    const app = pendingApp();
    mockApps.set(app.id, app);
    execGhMock.mockResolvedValue(JSON.stringify({ state: 'OPEN', mergeStateStatus: 'DIRTY' }));
    spawnReviewLoopFollowUpMock.mockResolvedValueOnce({ id: 'sys-rl-owner', deferred: true });
    expect(await processPendingMergePrs(app)).toMatchObject({ escalated: 0, waiting: 1 });
    expect(readPendingMergePrs(mockApps.get(app.id))).toHaveLength(1);
    spawnReviewLoopFollowUpMock.mockResolvedValueOnce({ id: 'sys-rl-owner', blocked: 'retry budget exhausted' });
    await processPendingMergePrs(mockApps.get(app.id));
    expect(readPendingMergePrs(mockApps.get(app.id))[0].recoveryBlocked).toBe('retry budget exhausted');
    execGhMock.mockResolvedValue(JSON.stringify({ state: 'OPEN', mergeStateStatus: 'CLEAN', statusCheckRollup: [{ conclusion: 'SUCCESS' }] }));
    await processPendingMergePrs(mockApps.get(app.id));
    expect(spawnReviewLoopFollowUpMock).toHaveBeenCalledTimes(2);
    expect(addNotificationMock).toHaveBeenCalledTimes(1);
    expect(mergePrMock).not.toHaveBeenCalled();
  });

  it('does not erase a newer receipt when an older recovery settles', async () => {
    const app = pendingApp();
    mockApps.set(app.id, app);
    execGhMock.mockResolvedValue(JSON.stringify({ state: 'OPEN', mergeStateStatus: 'DIRTY' }));
    spawnReviewLoopFollowUpMock.mockImplementationOnce(async () => {
      await queuePendingMerge(app.id, { ...app.pendingMergePrs[0], handoff: {
        receiptId: 'new-receipt', headSha: 'b'.repeat(40), repository: 'github.com/o/r',
        agentId: 'new-run', prCompletion: 'review-then-merge',
      } });
      return { id: 'sys-rl-owner', resumed: true };
    });
    await processPendingMergePrs(app);
    expect(readPendingMergePrs(mockApps.get(app.id))[0].handoff.receiptId).toBe('new-receipt');
  });

  it('stops polling and notifies after the bounded pending-merge budget', async () => {
    const app = pendingApp([pendingMerge({ ticks: MAX_PENDING_MERGE_TICKS - 1 })]);
    mockApps.set(app.id, app);
    execGhMock.mockResolvedValueOnce(JSON.stringify({
      state: 'OPEN', mergeStateStatus: 'BLOCKED', statusCheckRollup: [{ status: 'IN_PROGRESS' }]
    }));

    const result = await processPendingMergePrs(app);

    expect(result).toMatchObject({ ok: true, timedOut: 1 });
    expect(addNotificationMock).toHaveBeenCalledWith(expect.objectContaining({
      type: 'agent_warning',
      priority: 'high',
      link: 'https://github.com/o/r/pull/88'
    }));
    expect(readPendingMergePrs(mockApps.get('app1'))).toEqual([]);
  });

  it.each(['MERGED', 'CLOSED'])('withdraws warnings for a %s PR while retaining open and unrelated alerts', async (state) => {
    const open = { type: 'agent_warning', metadata: { appId: 'app1', pendingMergePrNumber: 89 } };
    const unrelated = { type: 'code_review', metadata: { appId: 'app1', pendingMergePrNumber: 88 } };
    warnings.push(open, unrelated, { type: 'agent_warning', metadata: { appId: 'app1', pendingMergePrNumber: 88, pendingMergeKey: 'app1:88' } });
    const app = pendingApp([pendingMerge(), pendingMerge({ prNumber: 89, prUrl: 'https://github.com/o/r/pull/89' })]);
    mockApps.set(app.id, app);
    execGhMock.mockResolvedValueOnce(JSON.stringify({ state }))
      .mockResolvedValueOnce(JSON.stringify({ state: 'OPEN' }));
    await processPendingMergePrs(app);
    expect(warnings).toEqual([open, unrelated]);
    expect(readPendingMergePrs(mockApps.get(app.id)).map(entry => entry.prNumber)).toEqual([89]);
  });

  it('ticks an unreadable PR so a permanently-broken entry can time out', async () => {
    // `gh pr view` fails (deleted PR / renamed repo / revoked token). Counting
    // this cycle as an error but NOT as a tick re-queued the entry unchanged
    // forever — MAX_PENDING_MERGE_TICKS never fired and it leaked in apps.json.
    const app = pendingApp([pendingMerge({ ticks: 2 })]);
    mockApps.set(app.id, app);
    execGhMock.mockRejectedValueOnce(new Error('could not resolve to a PullRequest'));

    const result = await processPendingMergePrs(app);

    expect(result).toMatchObject({ ok: true, checked: 0, errors: 1, timedOut: 0 });
    expect(readPendingMergePrs(mockApps.get('app1'))[0].ticks).toBe(3);
  });

  it('times out and notifies once a permanently-unreadable PR exhausts its tick budget', async () => {
    const app = pendingApp([pendingMerge({ ticks: MAX_PENDING_MERGE_TICKS - 1 })]);
    mockApps.set(app.id, app);
    execGhMock.mockRejectedValueOnce(new Error('could not resolve to a PullRequest'));

    const result = await processPendingMergePrs(app);

    expect(result).toMatchObject({ ok: true, errors: 1, timedOut: 1 });
    expect(addNotificationMock).toHaveBeenCalledWith(expect.objectContaining({
      type: 'agent_warning',
      link: 'https://github.com/o/r/pull/88',
      description: expect.stringContaining('could not be read from the forge'),
    }));
    expect(readPendingMergePrs(mockApps.get('app1'))).toEqual([]);
  });

  describe('hosting-provider merge gate', () => {
    const headSha = 'a'.repeat(40);
    const handoff = { headSha, repository: 'github.com/o/r', agentId: 'agent-88', taskId: 'task-88',
      receiptId: 'receipt-88', prCompletion: 'merge-on-green' };
    const setup = (overrides = {}) => {
      const app = pendingApp([pendingMerge({ handoff, ...overrides })]);
      mockApps.set(app.id, app);
      tasksById.set('task-88', { id: 'task-88', status: 'completed', metadata: { prCompletion: 'merge-on-green' } });
      return { app, evidence: installPendingEvidence() };
    };

    it('merges a mergeable green receipt pinned to its head with no guard run', async () => {
      const { app } = setup();
      mergePrMock.mockResolvedValue({ success: true });
      expect(await processPendingMergePrs(app)).toMatchObject({ merged: 1 });
      expect(mergePrMock).toHaveBeenCalledWith(app.repoPath, 88, { forgeAccount: 'other-account', expectedHeadSha: headSha });
      expect(pregateSpawns).toEqual([]);
      expect(readPendingMergePrs(mockApps.get(app.id))).toEqual([]);
    });

    it.each([false, true])('merges an unbound producer at its assessed head without a recovery task (snapshot=%s)', async snapshot => {
      const app = pendingApp([pendingMerge(snapshot ? { sourceAgentId: null, prBranch: 'portos/quality-snapshot',
        sourceTask: { id: 'quality-snapshot-app1', description: 'Publish PortOS quality snapshot', metadata: { app: 'app1' } } } : {})]);
      mockApps.set(app.id, app);
      installPendingEvidence();
      mergePrMock.mockResolvedValue({ success: true });
      expect(await processPendingMergePrs(app)).toMatchObject({ merged: 1, escalated: 0 });
      expect(mergePrMock).toHaveBeenCalledWith(app.repoPath, 88, { forgeAccount: 'other-account', expectedHeadSha: headSha });
      expect(spawnReviewLoopFollowUpMock).not.toHaveBeenCalled();
      expect(pregateSpawns).toEqual([]);
    });

    it('drops a pre-upgrade guard refusal and its preparation key, then merges', async () => {
      const { app } = setup({ mergePreparationKey: 'legacy-receipt', recoveryBlocked: 'merged-tree-guards-failed',
        attention: 'merged-tree-guards-failed', mergedTreeGuard: { headSha, reason: 'merged-tree-guards-failed' } });
      mergePrMock.mockResolvedValue({ success: true });
      expect(await processPendingMergePrs(app)).toMatchObject({ merged: 1 });
    });

    it('keeps a pre-upgrade hold that the guard did not produce', async () => {
      const { app } = setup({ recoveryBlocked: 'pr-closed-unmerged', mergedTreeGuard: { headSha } });
      expect(await processPendingMergePrs(app)).toMatchObject({ merged: 0 });
      const kept = readPendingMergePrs(mockApps.get(app.id))[0];
      expect(kept).toMatchObject({ recoveryBlocked: 'pr-closed-unmerged' });
      expect(kept.mergedTreeGuard).toBeUndefined();
      expect(mergePrMock).not.toHaveBeenCalled();
    });

    it('never merges a head changed during assessment and dispatches fresh validation next sweep', async () => {
      const { app, evidence } = setup();
      screenMock.mockImplementation(async () => {
        evidence.pr.headRefOid = 'c'.repeat(40);
        return { ok: true, screening: { safe: true } };
      });
      await processPendingMergePrs(app);
      expect(mergePrMock).not.toHaveBeenCalled();
      expect(readPendingMergePrs(mockApps.get(app.id))[0].handoff).toEqual(handoff);
      await processPendingMergePrs(mockApps.get(app.id));
      expect(spawnReviewLoopFollowUpMock).toHaveBeenCalledWith(expect.objectContaining({ prCompletion: 'merge-on-green' }));
    });
  });

  describe('a bound handoff receipt', () => {
    const boundHandoff = {
      headSha: 'a'.repeat(40), repository: 'github.com/o/r', agentId: 'agent-88', taskId: 'task-88',
      receiptId: 'receipt-88', prCompletion: 'merge-on-green',
    };

    const checkoutHandoff = { ...boundHandoff, worktreePath: '/repos/worktree' };
    const cleanupWarning = { type: 'agent_warning', metadata: { appId: 'app1', pendingMergePrNumber: 88 } };

    it.each([undefined, { status: 'held', reason: 'checkout-not-found', recoveryCompleted: true, retryAt: 1 }])(
      'withdraws warnings and settles an absent merged checkout with cleanup %j', async cleanup => {
        const app = pendingApp([pendingMerge({ handoff: checkoutHandoff, cleanup })]);
        mockApps.set(app.id, app);
        warnings.push(cleanupWarning, { ...cleanupWarning });
        execGhMock.mockResolvedValueOnce(JSON.stringify({ state: 'MERGED' }));
        retireCheckoutMock.mockResolvedValueOnce({ ok: false, reason: 'checkout-not-found' });

        await processPendingMergePrs(app);

        expect(retireCheckoutMock).toHaveBeenCalledOnce();
        expect(readPendingMergePrs(mockApps.get(app.id))).toEqual([]);
        expect(warnings).toEqual([]);
        // The run ended before its pull request merged; its card and Codex chat settle now.
        expect(finishReleasedCompletionMock).toHaveBeenCalledExactlyOnceWith('agent-88');
      },
    );

    it.each(['active-owner', 'checkout-branch-changed'])(
      'backs off completed cleanup recovery after refusal %s', async reason => {
        const cleanup = { status: 'held', reason: 'active-owner', recoveryCompleted: true, retryAt: 1 };
        const app = pendingApp([pendingMerge({ handoff: checkoutHandoff, cleanup })]);
        mockApps.set(app.id, app);
        warnings.push(cleanupWarning);
        execGhMock.mockResolvedValue(JSON.stringify({ state: 'MERGED' }));
        retireCheckoutMock.mockResolvedValueOnce({ ok: false, reason });

        const started = Date.now();
        await processPendingMergePrs(app);
        const current = mockApps.get(app.id);
        const [retained] = readPendingMergePrs(current);
        const day = 24 * 60 * 60 * 1000;
        expect(retained.cleanup).toMatchObject({ status: 'held', reason, recoveryCompleted: true });
        expect(retained.cleanup.retryAt).toBeGreaterThanOrEqual(started + day);
        expect(retained.cleanup.retryAt).toBeLessThanOrEqual(Date.now() + day);
        expect(finishReleasedCompletionMock).not.toHaveBeenCalled();

        await processPendingMergePrs(current);
        expect(execGhMock).toHaveBeenCalledOnce();
        expect(retireCheckoutMock).toHaveBeenCalledOnce();
        if (reason === cleanup.reason) {
          expect(addNotificationMock).not.toHaveBeenCalled();
          expect(warnings).toEqual([cleanupWarning]);
        } else {
          expect(addNotificationMock).toHaveBeenCalledOnce();
          expect(warnings).toEqual([expect.objectContaining({ description: expect.stringContaining(reason) })]);
        }
      },
    );

    it.each([
      { status: 'held', reason: 'active-owner', recoveryTaskId: 'unfinished-recovery' },
      { status: 'held', reason: 'pr-completion-human-handoff', recoveryCompleted: true },
    ])('preserves the existing cleanup hold %j', async cleanup => {
      tasksById.set('unfinished-recovery', { status: 'in_progress' });
      const entry = pendingMerge({ handoff: checkoutHandoff, cleanup });
      const app = pendingApp([entry]);
      mockApps.set(app.id, app);
      execGhMock.mockResolvedValueOnce(JSON.stringify({ state: 'MERGED' }));

      await processPendingMergePrs(app);

      expect(readPendingMergePrs(mockApps.get(app.id))).toEqual([entry]);
      expect(retireCheckoutMock).not.toHaveBeenCalled();
    });

    it('replaces a legacy warning and keeps one alert across repeated timeouts', async () => {
      const entry = pendingMerge({ ticks: MAX_PENDING_MERGE_TICKS - 1, handoff: boundHandoff });
      const app = pendingApp([entry]);
      mockApps.set(app.id, app);
      warnings.push({ type: 'agent_warning', metadata: { appId: 'app1', pendingMergePrNumber: 88 } });
      execGhMock.mockRejectedValue(new Error('could not resolve to a PullRequest'));
      await processPendingMergePrs(app);
      expect(warnings).toEqual([expect.objectContaining({ metadata: expect.objectContaining({ pendingMergeKey: 'app1:88' }) })]);
      mockApps.set(app.id, pendingApp([entry]));
      await processPendingMergePrs(app);
      expect(addNotificationMock).toHaveBeenCalledTimes(2);
      expect(warnings).toHaveLength(1);
    });

    it('stays queued in attention, notified once, when its PR stays unreadable past the budget', async () => {
      const app = pendingApp([pendingMerge({ ticks: MAX_PENDING_MERGE_TICKS - 1, handoff: boundHandoff })]);
      mockApps.set(app.id, app);
      execGhMock.mockRejectedValue(new Error('could not resolve to a PullRequest'));

      expect(await processPendingMergePrs(app)).toMatchObject({ ok: true, checked: 0, errors: 1, timedOut: 1 });
      expect(readPendingMergePrs(mockApps.get(app.id))).toEqual([
        expect.objectContaining({ ticks: MAX_PENDING_MERGE_TICKS, attention: 'forge-unreadable' }),
      ]);
      expect(addNotificationMock).toHaveBeenCalledWith(expect.objectContaining({
        description: expect.stringContaining('PortOS retains its pending-merge receipt'),
      }));

      await processPendingMergePrs(mockApps.get(app.id));
      expect(addNotificationMock).toHaveBeenCalledTimes(1);
      expect(readPendingMergePrs(mockApps.get(app.id))[0]).toMatchObject({ ticks: MAX_PENDING_MERGE_TICKS, attention: 'forge-unreadable' });
    });

    it('is held for its owner, not escalated, when the owning task is no longer running', async () => {
      const app = pendingApp([pendingMerge({ handoff: boundHandoff })]);
      mockApps.set(app.id, app);
      tasksById.set('task-88', { id: 'task-88', status: 'failed', metadata: { prCompletion: 'merge-on-green' } });
      execGhMock.mockResolvedValue(JSON.stringify({ state: 'OPEN', mergeStateStatus: 'DIRTY', headRefOid: 'a'.repeat(40) }));

      expect(await processPendingMergePrs(app)).toMatchObject({ ok: true, checked: 1, escalated: 0, waiting: 1 });
      expect(spawnReviewLoopFollowUpMock).not.toHaveBeenCalled();
      expect(readPendingMergePrs(mockApps.get(app.id))[0]).toMatchObject({ recoveryBlocked: 'The coordinating task is failed', ticks: 0 });
      expect(addNotificationMock).toHaveBeenCalledWith(expect.objectContaining({
        description: 'PR #88 remains owned by task task-88: The coordinating task is failed.',
      }));
    });

    it('is held for its owner, not merged, when the owning task stops inside merge admission', async () => {
      const app = pendingApp([pendingMerge({ handoff: boundHandoff })]);
      mockApps.set(app.id, app);
      tasksById.set('task-88', { id: 'task-88', status: 'failed', metadata: { prCompletion: 'merge-on-green' } });
      installPendingEvidence();

      expect(await processPendingMergePrs(app)).toMatchObject({ ok: true, checked: 1, merged: 0, waiting: 1 });
      expect(mergePrMock).not.toHaveBeenCalled();
      expect(readPendingMergePrs(mockApps.get(app.id))[0]).toMatchObject({ recoveryBlocked: 'The coordinating task is failed', ticks: 0 });
      expect(addNotificationMock).toHaveBeenCalledWith(expect.objectContaining({
        description: 'PR #88 remains owned by task task-88: The coordinating task is failed.',
      }));
    });
  });
});

describe('sweepPendingMergePrs', () => {
  beforeEach(() => {
    mockApps.clear();
    getOriginInfoMock.mockResolvedValue({ hasOrigin: true, isGithub: true, host: 'github.com', fullName: 'o/r' });
  });

  // The regression this whole sweep exists for: pending merges used to drain
  // only when the app's `pr-watcher` scheduled task fired, so an install that
  // left that task disabled queued green PRs into a list nothing ever read.
  // The sweep must not consult the task schedule at all.
  it('drains a pending merge for an app with no pr-watcher config', async () => {
    mockApps.set('app1', { ...pendingApp(), name: 'App One', prWatcherState: undefined });
    installPendingEvidence();
    mergePrMock.mockResolvedValue({ success: true });

    const totals = await sweepPendingMergePrs();

    expect(totals).toMatchObject({ checked: 1, merged: 1, failures: 0 });
    expect(readPendingMergePrs(mockApps.get('app1'))).toEqual([]);
  });

  it('skips apps with no queued PRs without resolving their git origin', async () => {
    mockApps.set('app1', { id: 'app1', name: 'App One', repoPath: '/repos/app1' });
    mockApps.set('app2', { id: 'app2', name: 'App Two', repoPath: '/repos/app2', pendingMergePrs: [] });
    const otherApp = { type: 'agent_warning', metadata: { appId: 'app3', pendingMergePrNumber: 88 } };
    warnings.push(otherApp, { type: 'agent_warning', metadata: { appId: 'app1', pendingMergePrNumber: 88 } });

    const totals = await sweepPendingMergePrs();

    expect(totals).toMatchObject({ checked: 0, merged: 0, failures: 0 });
    expect(getOriginInfoMock).not.toHaveBeenCalled();
    expect(execGhMock).not.toHaveBeenCalled();
    expect(warnings).toEqual([otherApp]);
  });

  it('counts a failing app and still sweeps the rest', async () => {
    mockApps.set('app1', { ...pendingApp(), name: 'App One' });
    mockApps.set('app2', {
      id: 'app2', name: 'App Two', repoPath: '/repos/app2',
      pendingMergePrs: [pendingMerge({ prNumber: 99, prUrl: 'https://github.com/o/r/pull/99' })]
    });
    // app1 fails the forge check; app2 proceeds and merges.
    ensureForgeReachableMock.mockResolvedValueOnce({ ok: false, status: 'unreachable' });
    installPendingEvidence();
    mergePrMock.mockResolvedValue({ success: true });

    const totals = await sweepPendingMergePrs();

    expect(totals).toMatchObject({ failures: 1, checked: 1, merged: 1 });
    // The unreachable app keeps its entry for the next tick.
    expect(readPendingMergePrs(mockApps.get('app1'))).toHaveLength(1);
    expect(readPendingMergePrs(mockApps.get('app2'))).toEqual([]);
  });
});

describe('formatPullRequestsForPrompt', () => {
  it('renders a markdown block with numbers, authors and urls', () => {
    const out = formatPullRequestsForPrompt(
      [pr(12, 'alice', { isDraft: true })],
      { repoFullName: 'o/r', defaultBranch: 'main' }
    );
    expect(out).toContain('o/r');
    expect(out).toContain('`main`');
    expect(out).toContain('#12');
    expect(out).toContain('by alice');
    expect(out).toContain('_(draft)_');
    expect(out).toContain('https://github.com/o/r/pull/12');
  });
});

describe('getSelfLogin', () => {
  it('resolves against the given host (via --hostname) and caches per host', async () => {
    execGhMock.mockResolvedValueOnce('bob\n');
    expect(await getSelfLogin('github.com')).toBe('bob');
    expect(await getSelfLogin('github.com')).toBe('bob');
    expect(execGhMock).toHaveBeenCalledTimes(1);
    // --hostname is required: without it `gh api` hits github.com regardless of
    // cwd and would resolve the wrong identity on an enterprise repo.
    expect(execGhMock).toHaveBeenCalledWith(
      ['api', 'user', '--hostname', 'github.com', '--jq', '.login'],
      undefined,
      { backoffKey: 'github.com' }
    );
  });

  it('caches each host independently — a different login per host', async () => {
    execGhMock
      .mockResolvedValueOnce('alice\n')        // github.com
      .mockResolvedValueOnce('alice_corp\n');  // enterprise
    expect(await getSelfLogin('github.com')).toBe('alice');
    expect(await getSelfLogin('github.enterprise.test')).toBe('alice_corp');
    // Both cached — no re-resolve for either host.
    expect(await getSelfLogin('github.com')).toBe('alice');
    expect(await getSelfLogin('github.enterprise.test')).toBe('alice_corp');
    expect(execGhMock).toHaveBeenCalledTimes(2);
  });

  it('isolates scoped viewers on one host from each other and the ambient cache', async () => {
    const first = { cwd: '/example/repo', env: { GH_TOKEN: 'synthetic-token-a' } };
    const second = { cwd: '/example/repo', env: { GH_TOKEN: 'synthetic-token-b' } };
    execGhMock.mockImplementation(async (args, timeout, options) => {
      if (options.env === first.env) return 'example-reviewer-a';
      if (options.env === second.env) return 'example-reviewer-b';
      return 'ambient-viewer';
    });
    expect(await getSelfLogin('github.com')).toBe('ambient-viewer');
    expect(await getSelfLogin('github.com', first)).toBe('example-reviewer-a');
    expect(await getSelfLogin('github.com', second)).toBe('example-reviewer-b');
    execGhMock.mockRejectedValueOnce(new Error('Synthetic scoped account unavailable'));
    expect(await getSelfLogin('github.com', second)).toBeNull();
    expect(await getSelfLogin('github.com', second)).toBe('example-reviewer-b');
    expect(await getSelfLogin('github.com')).toBe('ambient-viewer');
    expect(execGhMock).toHaveBeenCalledTimes(5);
    expect(execGhMock).toHaveBeenCalledWith(
      ['api', 'user', '--hostname', 'github.com', '--jq', '.login'],
      undefined, { ...second, backoffKey: 'github.com' },
    );
  });

  it('returns null with no host and never shells out', async () => {
    expect(await getSelfLogin()).toBe(null);
    expect(await getSelfLogin('')).toBe(null);
    expect(execGhMock).not.toHaveBeenCalled();
  });

  it('returns null when gh fails', async () => {
    execGhMock.mockRejectedValueOnce(new Error('not authed'));
    expect(await getSelfLogin('github.com')).toBe(null);
  });

  it.each([
    Object.assign(new Error('Waiting for GitHub quota'), { code: 'GITHUB_QUOTA_WAIT' }),
    Object.assign(new Error('gh backing off'), { code: 'GH_BACKOFF_ACTIVE' }),
    new DOMException('gh command cancelled', 'AbortError'),
  ])('logs a handled wait (%s) on stdout, never stderr (#24301)', async (waitError) => {
    execGhMock.mockRejectedValueOnce(waitError);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await getSelfLogin('github.com')).toBe(null);
    expect(err).not.toHaveBeenCalled();
    expect(out).toHaveBeenCalledWith(expect.stringContaining('pr-watcher'));
    err.mockRestore();
    out.mockRestore();
  });

  it('does not cache a failed lookup — retries on the next call', async () => {
    execGhMock.mockRejectedValueOnce(new Error('keychain locked'));
    expect(await getSelfLogin('github.com')).toBe(null);
    // A transient failure must not wedge the cache: the next call retries.
    execGhMock.mockResolvedValueOnce('bob');
    expect(await getSelfLogin('github.com')).toBe('bob');
    expect(execGhMock).toHaveBeenCalledTimes(2);
  });
});

describe('checkPullRequests trusted maintenance boundary', () => {
  const app = { id: 'app1', repoPath: '/repos/example', prWatcherState: { lastSeenPrNumber: 9 } };
  const rawPr = (number, login, extra = {}) => ({
    number, author: { login }, headRefOid: 'a'.repeat(40), updatedAt: '2026-08-01T00:00:00Z',
    mergeStateStatus: 'CLEAN', reviewDecision: '', reviewRequests: [],
    statusCheckRollup: [{ name: 'CI Gate', status: 'COMPLETED', conclusion: 'SUCCESS' }],
    ...extra,
  });
  const afterPoll = ({ newLastSeen, activityByPr }) => ({
    ...app, prWatcherState: { lastSeenPrNumber: newLastSeen, activityByPr },
  });
  function forge(prs, { permission = 'write', host = 'github.com', required = ['CI Gate'], requiredHead } = {}) {
    getOriginInfoMock.mockResolvedValue({ host, fullName: 'example/project', hasOrigin: true });
    execGhMock.mockImplementation(async args => {
      if (args[0] === 'repo') return 'main';
      if (args[0] === 'pr') return JSON.stringify(prs);
      if (args[1] === 'graphql') {
        const pr = prs.find(pr => args.includes(`number=${pr.number}`));
        const commit = { oid: requiredHead ?? pr.headRefOid, statusCheckRollup: { contexts: {
          pageInfo: { hasNextPage: false },
          nodes: pr.statusCheckRollup.map(({ name, context }) => ({ name, context, isRequired: required.includes(name || context) })),
        } } };
        return JSON.stringify({ data: { repository: { pullRequest: { commits: { nodes: [{ commit }] } } } } });
      }
      if (args.at(-1) === 'user') return JSON.stringify({ login: 'operator' });
      const login = args.at(-1).split('/').at(-2);
      return JSON.stringify({ user: { login }, permission: login === 'operator' ? 'write' : login === 'collaborator' ? permission : 'read' });
    });
  }

  it('routes self and live write collaborators, and legacy any/others never widen maintenance', async () => {
    forge([rawPr(10, 'operator'), rawPr(11, 'collaborator'), rawPr(12, 'external'), rawPr(13, null)]);
    for (const authorFilter of ['any', 'others', 'trusted']) {
      const result = await checkPullRequests(app, { authorFilter });
      expect(result.newPrs.map(pr => pr.number)).toEqual([10, 11]);
      expect(Object.keys(result.activityByPr)).toEqual(['10', '11']);
      expect(result.externalPrs).toEqual([12, 13]);
    }
    expect((await checkPullRequests(app, { authorFilter: 'self' })).newPrs.map(pr => pr.number)).toEqual([10]);
  });

  it('baselines once, converges, and re-dispatches an existing trusted PR after head or CI changes', async () => {
    const prs = [rawPr(3, 'collaborator')];
    forge(prs);
    const baseline = await checkPullRequests({ ...app, prWatcherState: {} });
    expect(baseline).toMatchObject({ firstRun: true, newPrs: [], newLastSeen: 3 });
    const tracked = { ...app, prWatcherState: { lastSeenPrNumber: 3, activityByPr: baseline.activityByPr } };
    expect((await checkPullRequests(tracked)).newPrs).toEqual([]);
    prs[0].headRefOid = 'b'.repeat(40);
    expect((await checkPullRequests(tracked)).newPrs.map(pr => pr.number)).toEqual([3]);
    prs[0].headRefOid = 'a'.repeat(40);
    prs[0].statusCheckRollup = [{ name: 'CI Gate', status: 'COMPLETED', conclusion: 'FAILURE' }];
    expect((await checkPullRequests(tracked)).newPrs.map(pr => pr.number)).toEqual([3]);
    const failureSeen = await checkPullRequests(tracked);
    prs[0].statusCheckRollup[0].completedAt = '2026-08-02T00:00:00Z';
    expect((await checkPullRequests({ ...tracked, prWatcherState: { lastSeenPrNumber: 3, activityByPr: failureSeen.activityByPr } })).newPrs.map(pr => pr.number)).toEqual([3]);
  });

  it.each([
    ['ready', { isDraft: true }, { isDraft: false }, 'draft'],
    ['required check failure', { statusCheckRollup: [{ name: 'CI Gate', status: 'IN_PROGRESS' }] },
      { statusCheckRollup: [{ name: 'CI Gate', status: 'COMPLETED', conclusion: 'FAILURE' }] }, 'checks-running'],
    ['required status error', { statusCheckRollup: [{ context: 'CI Gate', state: 'PENDING' }] },
      { statusCheckRollup: [{ context: 'CI Gate', state: 'ERROR' }] }, 'checks-running'],
    ['conflict', { mergeStateStatus: 'UNKNOWN' }, { mergeStateStatus: 'DIRTY' }, 'checks-running'],
    ['behind the base', { mergeStateStatus: 'UNKNOWN' }, { mergeStateStatus: 'BEHIND' }, 'checks-running'],
    ['changes requested', { reviewDecision: 'REVIEW_REQUIRED' }, { reviewDecision: 'CHANGES_REQUESTED' }, 'awaiting-review'],
    ['approval', { reviewDecision: 'REVIEW_REQUIRED', reviewRequests: [{ login: 'reviewer' }] },
      { reviewDecision: 'APPROVED', reviewRequests: [] }, 'awaiting-review'],
  ])('dispatches once when a waiting PR becomes actionable through %s', async (_transition, before, after, reason) => {
    const record = rawPr(10, 'collaborator', before);
    forge([record]);
    const waiting = await checkPullRequests(app);
    expect(waiting).toMatchObject({ newPrs: [], waitingPrs: [{ number: 10, reason }] });
    expect(waiting.activityByPr).toHaveProperty('10');

    Object.assign(record, after);
    const actionable = await checkPullRequests(afterPoll(waiting));
    expect(actionable.newPrs.map(pr => pr.number)).toEqual([10]);
    expect(actionable.waitingPrs).toEqual([]);
    expect((await checkPullRequests(afterPoll(actionable))).newPrs).toEqual([]);
  });

  it('ignores comment activity and request ordering on both waiting and ready PRs', async () => {
    const reviewRequests = [{ __typename: 'User', login: 'reviewer' }, { __typename: 'Team', slug: 'maintainers' }];
    const waitingPr = rawPr(10, 'operator', { reviewRequests });
    const readyPr = rawPr(11, 'operator', {
      comments: [{ body: 'untrusted issue comment' }],
      reviews: [{ state: 'COMMENTED', body: 'untrusted review comment' }],
    });
    forge([waitingPr, readyPr]);
    const initial = await checkPullRequests(app);
    expect(initial.newPrs.map(pr => pr.number)).toEqual([11]);
    expect(initial.waitingPrs).toEqual([{ number: 10, reason: 'awaiting-review' }]);
    reviewRequests.reverse();
    for (const activity of ['issue comment', 'COMMENTED review']) {
      for (const record of [waitingPr, readyPr]) {
        record.updatedAt = activity === 'issue comment' ? '2026-08-01T00:01:00Z' : '2026-08-01T00:02:00Z';
      }
      const next = await checkPullRequests(afterPoll(initial));
      expect(next).toMatchObject({ activityByPr: initial.activityByPr, newPrs: [], waitingPrs: initial.waitingPrs });
    }

    const [args] = execGhMock.mock.calls.find(([args]) => args[0] === 'pr');
    expect(args.slice(0, 2)).toEqual(['pr', 'list']);
    const fields = args.at(-1).split(',');
    expect(fields).toEqual(expect.arrayContaining(['reviewDecision', 'reviewRequests']));
    expect(fields.filter(field => /^(body|comments|reviews|latestReviews)$/.test(field))).toEqual([]);
    const prompt = formatPullRequestsForPrompt(initial.newPrs, initial);
    expect(prompt).toContain('**#11**');
    expect(prompt).not.toContain('**#10**');
    expect(prompt).not.toContain('untrusted issue comment');
    expect(prompt).not.toContain('untrusted review comment');
  });

  it('ignores advisory failures and refuses requiredness read for a different head', async () => {
    const record = rawPr(10, 'collaborator', { mergeStateStatus: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED' });
    record.statusCheckRollup.push({ name: 'Advisory', conclusion: 'FAILURE' });
    forge([record]);
    const advisory = await checkPullRequests(app);
    expect(advisory).toMatchObject({ newPrs: [], waitingPrs: [{ number: 10, reason: 'awaiting-review' }] });
    record.statusCheckRollup[0].conclusion = 'FAILURE';
    forge([record], { requiredHead: 'b'.repeat(40) });
    const stale = await checkPullRequests(afterPoll(advisory));
    expect(stale.newPrs).toEqual([]);
    forge([record]);
    const current = await checkPullRequests(afterPoll(stale));
    expect(current.newPrs.map(pr => pr.number)).toEqual([10]);
    expect(execGhMock.mock.calls.filter(([args]) => args[1] === 'graphql')
      .every(([, , options]) => options.cwd === app.repoPath && options.env === PINNED_ENV)).toBe(true);
  });

  it('leaves a self-managed author\'s active PR alone and dispatches it once it goes stale', async () => {
    const nowMs = Date.parse('2026-08-01T12:00:00Z');
    const prs = [
      rawPr(3, 'collaborator', { updatedAt: '2026-08-01T11:30:00Z' }),
      rawPr(4, 'operator', { updatedAt: '2026-08-01T11:30:00Z' }),
    ];
    forge(prs);
    const options = { selfManagedPrAuthors: ['collaborator'], nowMs };
    const tracked = { ...app, prWatcherState: { lastSeenPrNumber: 4, activityByPr: {} } };

    const active = await checkPullRequests(tracked, options);
    expect(active.newPrs.map(pr => pr.number)).toEqual([4]);
    expect(active.selfManagedHeld).toEqual([3]);
    // The held PR's activity is not recorded, so it still reads as new when stale.
    expect(active.activityByPr).not.toHaveProperty('3');

    const later = { ...tracked, prWatcherState: { lastSeenPrNumber: 4, activityByPr: active.activityByPr } };
    const stale = await checkPullRequests(later, { ...options, nowMs: nowMs + 31 * 60_000 });
    expect(stale.newPrs.map(pr => pr.number)).toEqual([3]);
    expect(stale.selfManagedHeld).toEqual([]);

    // A configured window replaces the one-hour default.
    expect((await checkPullRequests(later, { ...options, selfManagedPrStaleMinutes: 15 })).newPrs.map(pr => pr.number)).toEqual([3]);
  });

  it('runs every gh read with the per-repo credential, honouring the app\'s forgeAccount pin', async () => {
    // #7540: `gh repo view`, `gh pr list` and the collaborator `gh api` probes all
    // used gh's ambient active login, so an app whose repo belongs to another
    // GitHub account 404'd on every tick forever.
    forge([rawPr(10, 'collaborator')]);
    const pinned = { ...app, forgeAccount: 'other-account' };

    expect((await checkPullRequests(pinned)).newPrs).toHaveLength(1);

    expect(resolveForgeExecOptionsMock).toHaveBeenCalledWith('/repos/example', { forgeAccount: 'other-account' });
    // Not just the PR list — the default-branch read and the actor-trust probes
    // are against the same private repo and need the same credential.
    const kinds = new Set(execGhMock.mock.calls.map(([args]) => args[0]));
    expect(kinds).toEqual(new Set(['repo', 'pr', 'api']));
    for (const [, , options] of execGhMock.mock.calls) {
      expect(options).toMatchObject({ cwd: '/repos/example', env: PINNED_ENV });
    }
    expect(ensureForgeReachableMock).toHaveBeenCalledWith('pr-watcher', {
      hostname: 'github.com',
      env: PINNED_ENV,
    });
  });

  it('logs a no-access 404 ONCE per repo instead of once per poll', async () => {
    // #7540: permanent until credentials change, so the watcher must not narrate
    // it every scheduler tick — and must still report the poll as failed.
    __resetForgeNoAccessLog();
    getOriginInfoMock.mockResolvedValue({ host: 'github.com', fullName: 'example/project', hasOrigin: true });
    execGhMock.mockRejectedValue(Object.assign(
      new Error("GraphQL: Could not resolve to a Repository with the name 'example/project'. (repository)"),
      { ghExitCode: 1, ghNoAccess: true }
    ));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    const first = await checkPullRequests(app);
    const second = await checkPullRequests(app);

    expect(first).toMatchObject({ ok: false, reason: 'default-branch-unresolved' });
    expect(second).toMatchObject({ ok: false, reason: 'default-branch-unresolved' });
    const noAccessLines = errors.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes('not visible to the gh account'));
    expect(noAccessLines).toHaveLength(1);
    expect(noAccessLines[0]).toContain('Forge account');
    errors.mockRestore();
  });

  it('refreshes authority every poll and pins repository and permission queries to the enterprise host', async () => {
    forge([rawPr(10, 'collaborator')], { host: 'github.enterprise.example' });
    const result = await checkPullRequests(app);
    expect(result.newPrs).toHaveLength(1);
    expect(result.repoHost).toBe('github.enterprise.example');
    expect(execGhMock.mock.calls.filter(([a]) => a[0] === 'api').every(([a]) => a.includes('github.enterprise.example'))).toBe(true);
    expect(execGhMock.mock.calls.filter(([a]) => a.includes('--repo')).every(([a]) => a.includes('github.enterprise.example/example/project'))).toBe(true);
    expect(execGhMock.mock.calls
      .filter(([a]) => a[0] === 'repo' || (a[0] === 'pr' && a[1] === 'list'))
      .every(([, , options]) => options?.backoffKey === 'github.enterprise.example/example/project')).toBe(true);
    forge([rawPr(10, 'collaborator')], { permission: 'read' });
    expect((await checkPullRequests(app)).newPrs).toEqual([]);
    execGhMock.mockImplementation(async args => args[0] === 'repo' ? 'main' : args[0] === 'pr' ? JSON.stringify([rawPr(10, 'collaborator')]) : Promise.reject(new Error('unavailable')));
    expect((await checkPullRequests(app)).newPrs).toEqual([]);
  });

  it('does not advance state after unsupported forge, unreachable, malformed or truncated input', async () => {
    getOriginInfoMock.mockResolvedValue({ host: 'gitlab.example.com', fullName: 'example/project' });
    expect(await checkPullRequests(app)).toMatchObject({ ok: false, reason: 'not-a-github-repo' });
    forge([]);
    ensureForgeReachableMock.mockResolvedValueOnce({ ok: false, status: 'unreachable' });
    expect(await checkPullRequests(app)).toMatchObject({ ok: false, reason: 'forge-unreachable' });
    execGhMock.mockImplementation(async args => args[0] === 'repo' ? 'main' : '{}');
    expect(await checkPullRequests(app)).toMatchObject({ ok: false, reason: 'pr-list-failed' });
    forge(Array.from({ length: 200 }, (_, i) => rawPr(i + 1, 'operator')));
    expect(await checkPullRequests(app)).toMatchObject({ ok: false, reason: 'too-many-open-prs' });
  });
});
