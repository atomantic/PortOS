import { describe, it, expect, vi, beforeEach } from 'vitest';

const config = vi.hoisted(() => ({ value: { autoApproveInvestigations: true } }));
const agentsState = vi.hoisted(() => ({ value: { trusted: true, agents: {} } }));
vi.mock('./cos/cosState.js', () => ({
  getConfig: vi.fn(async () => config.value),
  readAgentsStateForSafetyCheck: vi.fn(async () => agentsState.value),
}));
const producer = vi.hoisted(() => ({
  tasks: [],
  fileInvestigationTask: vi.fn(async () => ({ task: { id: 'task-inv' }, approvalRequired: false, loopReason: null })),
}));
vi.mock('./investigationTaskProducer.js', () => ({
  fileInvestigationTask: producer.fileInvestigationTask,
  readAllTasksFlat: vi.fn(async () => producer.tasks),
}));
const clearTaskTypeFailurePark = vi.hoisted(() => vi.fn(async () => true));
const recordTaskTypeFailureParkFix = vi.hoisted(() => vi.fn(async () => true));
vi.mock('./taskScheduleBackoff.js', () => ({ clearTaskTypeFailurePark, recordTaskTypeFailureParkFix }));
// Fixture commits: FIX is the delivered PR's merge commit; TIP the fetched default branch.
const OLD_BOOT = 'a'.repeat(40);
const FIX = 'b'.repeat(40);
const TIP = 'd'.repeat(40);
const BRANCH = 'cos/task-inv/agent-2';
const mergedPr = (overrides = {}) => ({
  merged_at: '2026-01-03T00:00:00.000Z', merge_commit_sha: FIX, head: { ref: BRANCH },
  base: { ref: 'main', repo: { full_name: 'example/portos' } }, ...overrides,
});
const git = vi.hoisted(() => ({ boot: null, tip: null, ancestry: new Set() }));
vi.mock('../lib/gitRemote.js', () => ({
  getOriginInfo: vi.fn(async () => ({ isGithub: true, host: 'github.example.com', owner: 'example', fullName: 'example/portos' })),
}));
const forge = vi.hoisted(() => ({ pulls: [] }));
vi.mock('./github/github.js', () => ({
  execGh: vi.fn(async (args) => JSON.stringify(args.at(-1).includes('/pulls?') ? forge.pulls : { default_branch: 'main' })),
}));
vi.mock('./installState.js', () => ({ getBootCommit: () => git.boot }));
vi.mock('../lib/fileUtils.js', () => ({ PATHS: { root: '/fixture-root' } }));
vi.mock('../lib/execGit.js', () => ({
  execGit: vi.fn(async (args) => {
    if (args[0] === 'fetch') return { exitCode: 0, stdout: '' };
    if (args[0] === 'rev-parse') return { exitCode: 0, stdout: `${git.tip}\n` };
    if (args[0] === 'merge-base') return { exitCode: git.ancestry.has(`${args[2]}..${args[3]}`) ? 0 : 1, stdout: '' };
    throw new Error(`unexpected git ${args.join(' ')}`);
  }),
}));
const schedule = vi.hoisted(() => ({ value: { executions: {} } }));
vi.mock('./taskScheduleStore.js', () => ({ loadSchedule: vi.fn(async () => schedule.value) }));
vi.mock('./cos/cosEvents.js', () => ({ emitLog: vi.fn() }));

const {
  failureParkFingerprint, fileFailureParkInvestigation, sweepFixedFailureParks, unparkAfterFailureParkInvestigation,
} = await import('./taskScheduleParkInvestigation.js');

const parkedAt = '2026-01-01T00:00:00.000Z';
const record = { consecutiveFailures: 6, failureParkedAt: parkedAt, failureParkReason: 'task-blocked' };

describe('failure-park investigation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    config.value = { autoApproveInvestigations: true };
    producer.tasks = [];
    agentsState.value = { trusted: true, agents: {} };
    git.boot = OLD_BOOT;
    git.tip = TIP;
    git.ancestry = new Set([`${FIX}..${TIP}`]);
    forge.pulls = [mergedPr()];
    schedule.value = { executions: {} };
  });

  it('files an investigation bound to the exact park when auto-approve is on', async () => {
    expect(await fileFailureParkInvestigation('reference-watch', 'app-1', record)).toEqual({ id: 'task-inv' });
    const [args] = producer.fileInvestigationTask.mock.calls[0];
    expect(args.fingerprint).toBe(failureParkFingerprint('reference-watch', 'app-1'));
    expect(args.metadata.scheduleFailurePark).toEqual({ taskType: 'reference-watch', appId: 'app-1', parkedAt });
    expect(args.description).toContain('task-blocked');
  });

  it.each([
    ['auto-approve is off', () => { config.value = { autoApproveInvestigations: false }; }, record],
    ['the cause is missing access', () => {}, { ...record, failureParkReason: 'usage-limit' }],
  ])('files nothing when %s', async (_label, arrange, parkRecord) => {
    arrange();
    expect(await fileFailureParkInvestigation('reference-watch', null, parkRecord)).toBeNull();
    expect(producer.fileInvestigationTask).not.toHaveBeenCalled();
  });

  it('reuses an open investigation for the same park scope', async () => {
    const open = { id: 'task-open', status: 'pending', metadata: { investigationFingerprint: failureParkFingerprint('reference-watch', null) } };
    producer.tasks = [open];
    expect(await fileFailureParkInvestigation('reference-watch', null, record)).toBe(open);
    expect(producer.fileInvestigationTask).not.toHaveBeenCalled();
  });

  const investigation = (overrides = {}) => ({
    id: 'task-inv',
    status: 'completed',
    metadata: { isInvestigation: true, scheduleFailurePark: { taskType: 'reference-watch', appId: 'app-1', parkedAt }, ...overrides },
  });

  const run = (id, completedAt, taskOutcome, success = true) => ({ [id]: {
    id, taskId: 'task-inv', status: 'completed', startedAt: '2026-01-02T12:00:00.000Z', completedAt, result: { success, taskOutcome },
    metadata: { worktreeBranch: BRANCH, repoIssueUrl: 'https://github.example.com/example/portos/issues' },
  } });

  const delivered = () => ({
    ...run('agent-1', '2026-01-02T00:00:00.000Z', { status: 'blocked', reason: 'fixture' }, false),
    ...run('agent-2', '2026-01-03T00:00:00.000Z', { status: 'completed', reason: 'fixture' }),
  });

  it('keeps a delivered but undeployed fix parked, then releases it once the running boot contains the fix', async () => {
    agentsState.value.agents = delivered();
    expect(await unparkAfterFailureParkInvestigation(investigation())).toBe(false);
    expect(recordTaskTypeFailureParkFix).toHaveBeenCalledExactlyOnceWith('reference-watch', 'app-1', { parkedAt, fixCommit: FIX });
    expect(clearTaskTypeFailurePark).not.toHaveBeenCalled();

    schedule.value = { executions: { 'task:reference-watch': { perApp: { 'app-1': { failureParkedAt: parkedAt, failureParkFixCommit: FIX } } } } };
    expect(await sweepFixedFailureParks()).toEqual([]);
    expect(clearTaskTypeFailurePark).not.toHaveBeenCalled();

    const updatedBoot = 'c'.repeat(40);
    git.boot = updatedBoot;
    git.ancestry.add(`${FIX}..${updatedBoot}`);
    expect(await sweepFixedFailureParks()).toEqual([{ taskType: 'reference-watch', appId: 'app-1', parkedAt }]);
    expect(clearTaskTypeFailurePark).toHaveBeenCalledExactlyOnceWith('reference-watch', 'app-1', { expectedParkedAt: parkedAt });
  });

  it.each([
    ['the default tip moved but no PR from the run merged', () => { forge.pulls = []; }],
    ['the PR merged into another base', () => { forge.pulls = [mergedPr({ base: { ref: 'release', repo: { full_name: 'example/portos' } } })]; }],
    ['the PR merged into a fork', () => { forge.pulls = [mergedPr({ base: { ref: 'main', repo: { full_name: 'someone/portos' } } })]; }],
    ['the merge predates the run', () => { forge.pulls = [mergedPr({ merged_at: '2026-01-01T00:00:00.000Z' })]; }],
    ['the merge is not in the fetched default branch', () => { git.ancestry = new Set(); }],
  ])('keeps the park for the user when %s, even on a boot at the default tip', async (_label, arrange) => {
    agentsState.value.agents = delivered();
    git.boot = TIP;
    git.ancestry.add(`${TIP}..${TIP}`);
    arrange();
    expect(await unparkAfterFailureParkInvestigation(investigation())).toBe(false);
    expect(recordTaskTypeFailureParkFix).not.toHaveBeenCalled();
    expect(clearTaskTypeFailurePark).not.toHaveBeenCalled();
  });

  it('unparks at once when the running boot already contains the delivered fix', async () => {
    agentsState.value.agents = delivered();
    git.boot = FIX;
    git.ancestry.add(`${FIX}..${FIX}`);
    expect(await unparkAfterFailureParkInvestigation(investigation())).toBe(true);
    expect(clearTaskTypeFailurePark).toHaveBeenCalledExactlyOnceWith('reference-watch', 'app-1', { expectedParkedAt: parkedAt });
  });

  it.each([
    ['a diagnosis without a change', run('agent-1', '2026-01-02T00:00:00.000Z', { status: 'no-action-needed', reason: 'fixture' })],
    ['a blocked finding', run('agent-1', '2026-01-02T00:00:00.000Z', { status: 'blocked', reason: 'fixture' }, false)],
    ['ticked complete by hand with no run', {}],
  ])('keeps the park when the investigation completed with %s', async (_label, agents) => {
    agentsState.value.agents = agents;
    expect(await unparkAfterFailureParkInvestigation(investigation())).toBe(false);
    expect(clearTaskTypeFailurePark).not.toHaveBeenCalled();
  });

  it('keeps the park when the agent records cannot be trusted', async () => {
    agentsState.value = { trusted: false, agents: run('agent-1', '2026-01-02T00:00:00.000Z', { status: 'completed', reason: 'fixture' }) };
    expect(await unparkAfterFailureParkInvestigation(investigation())).toBe(false);
    expect(clearTaskTypeFailurePark).not.toHaveBeenCalled();
  });

  it.each([
    ['still open', { status: 'blocked' }],
    ['auto-expired', { metadata: { resolution: 'auto-expired' } }],
  ])('leaves the park when the investigation is %s', async (_label, change) => {
    const task = investigation(change.metadata);
    if (change.status) task.status = change.status;
    expect(await unparkAfterFailureParkInvestigation(task)).toBe(false);
    expect(clearTaskTypeFailurePark).not.toHaveBeenCalled();
  });
});
