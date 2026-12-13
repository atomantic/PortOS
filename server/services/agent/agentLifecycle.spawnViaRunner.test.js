/**
 * `spawnViaRunner` — the runner-CLI arm of the spawn dispatch.
 *
 * The case under test is a spawn the runner REJECTS: no child process is ever
 * created, so no `agent:completed` / `agent:error` event will ever arrive to
 * finalize the record. Before this was handled the throw propagated to
 * subAgentSpawner's `task:ready` listener, which only logs — and because the
 * `runnerAgents` entry survived, `isAgentOwnedLocally` made the orphan sweep
 * skip the record too, so the 3s initialization timer flipped it to `working`
 * and it stayed there for the life of the process. (The TUI arm of the same
 * dispatch had the same hole with a shorter tail: the zombie reaper eventually
 * finalized it with a generic message that named no cause.)
 *
 * The follow-on hole (#3632): that recovery finalized the AGENT with a bare
 * `completeAgent` and never transitioned the TASK, so it sat `in_progress`
 * holding its federation claim until the 15-minute orphan sweep — which treats
 * it as an orphan, charging `orphanRetryCount` and arming a 30-minute cooldown
 * for a failure the task did not cause. It now runs the same
 * finalizeAgent → releaseRetryHold chain the TUI `finish()` does, which is
 * pinned at the same seam in agentTuiSpawning.test.js.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Real module except for the two rpcs: the spawn-failure classifier under test
// stays the production one rather than a copy of itself (#4615).
vi.mock('../cos/cosRunnerClient.js', async (importOriginal) => ({
  ...(await importOriginal()),
  spawnAgentViaRunner: vi.fn(),
  // Reported healthy and long-lived so waitForRunnerStability returns on its
  // first check — the failure under test is the spawn call, not the wait.
  getRunnerHealth: vi.fn().mockResolvedValue({ available: true, uptime: 3600 }),
}));

vi.mock('../cos/cosAgentLifecycle.js', () => ({
  registerAgent: vi.fn().mockResolvedValue(undefined),
  updateAgent: vi.fn().mockResolvedValue(undefined),
  completeAgent: vi.fn().mockResolvedValue(undefined),
  getAgentRecord: vi.fn().mockResolvedValue(null),
  getAgent: vi.fn().mockResolvedValue(null),
}));

vi.mock('./agentRunTracking.js', () => ({
  createAgentRun: vi.fn().mockResolvedValue(undefined),
  completeAgentRun: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('./agentFinalization.js', () => ({
  finalizeAgent: vi.fn().mockResolvedValue(undefined),
  retireDeadAgent: vi.fn().mockResolvedValue({ success: false }),
  stampLiExecutionVerdict: vi.fn(async (update) => update),
}));

vi.mock('../cos/cosEvents.js', () => ({
  emitLog: vi.fn(),
  cosEvents: { emit: vi.fn(), on: vi.fn() },
}));

vi.mock('../cos/cosState.js', () => ({
  getConfig: vi.fn().mockResolvedValue({}),
}));
vi.mock('../cos/cosTaskStore.js', () => ({
  updateTask: vi.fn().mockResolvedValue(undefined),
  getTaskById: vi.fn().mockResolvedValue(null),
}));

vi.mock('../forgeAuth.js', () => ({ resolveForgeTokenEnv: vi.fn().mockResolvedValue({}) }));
vi.mock('./agentRunIdentity.js', () => ({ recordRunCommitterEmail: vi.fn(async () => {}) }));
// The runner rebuilds its child env from ITS own process.env, so a credential
// only reaches the agent through the explicit delta this spawn POSTs.
vi.mock('./agentApiAuth.js', () => ({ resolveAgentApiEnv: vi.fn().mockResolvedValue({}) }));

vi.mock('./agentCliSpawning.js', () => ({
  buildCliSpawnConfig: vi.fn(),
  isClaudeCliProvider: vi.fn().mockReturnValue(false),
  isTuiProvider: vi.fn().mockReturnValue(false),
  getClaudeSettingsEnv: vi.fn().mockResolvedValue({}),
  spawnDirectly: vi.fn(),
}));

vi.mock('./agentTuiSpawning.js', () => ({
  buildTuiSpawnConfig: vi.fn(),
  spawnTuiAgent: vi.fn(),
}));

vi.mock('./agentProviderResolution.js', () => ({ resolveAgentProviderAndModel: vi.fn() }));
vi.mock('./agentWorkspacePrep.js', () => ({ prepareAgentWorkspace: vi.fn() }));
vi.mock('./agentWorktreeCleanup.js', () => ({
  cleanupAgentWorktree: vi.fn(),
  releaseRetryHold: vi.fn().mockResolvedValue({}),
}));
vi.mock('./agentCompletionCleanup.js', () => ({ runAgentCompletionCleanup: vi.fn() }));
vi.mock('./agentSummaryExtraction.js', () => ({ extractFinalSummary: vi.fn() }));
vi.mock('./agentManagement.js', () => ({ handleOrphanedTask: vi.fn() }));

// The lifecycle ledger is a real file writer (data/cos/run-events.jsonl) — mocked
// so handoff telemetry lands in a spy rather than the developing install's
// ledger, and so the boundary assertions below can read the envelope (#4540).
const { appendRunEvent } = vi.hoisted(() => ({ appendRunEvent: vi.fn(async () => ({ appended: true })) }));
vi.mock('./agentRunEventLog.js', () => ({ appendRunEvent }));
// The daemon side (window reload, in-flight registry) is pinned in
// ollamaAgentContext.test.js; here only the acquire/release seam matters.
const { ensureOllamaAgentContext, beginOllamaAgentWork } = vi.hoisted(() => ({
  ensureOllamaAgentContext: vi.fn(async () => ({ skipped: false, contextLength: 131072, applied: false, warning: null })),
  beginOllamaAgentWork: vi.fn(),
}));
vi.mock('../ollamaAgentContext.js', () => ({ ensureOllamaAgentContext, beginOllamaAgentWork }));
vi.mock('./agentPromptBuilder.js', () => ({ buildAgentPrompt: vi.fn(), getAppWorkspace: vi.fn() }));
// The real classification of a `spawn-rejected` reason (non-actionable, so the
// task is budgeted a retry rather than blocked) is pinned in
// agentErrorAnalysis.test.js; here we only need a stand-in object to follow.
vi.mock('./agentErrorAnalysis.js', () => ({
  analyzeAgentFailure: vi.fn().mockReturnValue({ category: 'startup-failure', actionable: false }),
}));
vi.mock('../appActivity.js', () => ({ releaseAppReviewMarker: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../instanceIdentity.js', () => ({ ensureInstanceId: vi.fn().mockResolvedValue('instance-1') }));
vi.mock('../../lib/gitCommitProbe.js', async importOriginal => ({
  ...(await importOriginal()), committedDuringRun: vi.fn(async () => true),
}));

import { handleAgentCompletion, spawnViaRunner } from './agentLifecycle.js';
import { committedDuringRun } from '../../lib/gitCommitProbe.js';
import { resolveForgeTokenEnv } from '../forgeAuth.js';
import { recordRunCommitterEmail } from './agentRunIdentity.js';
import { cosEvents } from '../cos/cosEvents.js';
import { spawnAgentViaRunner, RUNNER_SPAWN_REFUSED, RUNNER_SPAWN_AMBIGUOUS } from '../cos/cosRunnerClient.js';
import { completeAgent, updateAgent } from '../cos/cosAgentLifecycle.js';
import { completeAgentRun } from './agentRunTracking.js';
import { finalizeAgent, retireDeadAgent } from './agentFinalization.js';
import { getAgent, getAgentRecord } from '../cos/cosAgentLifecycle.js';
import { getTaskById, updateTask } from '../cos/cosTaskStore.js';
import { releaseRetryHold } from './agentWorktreeCleanup.js';
import { analyzeAgentFailure } from './agentErrorAnalysis.js';
import { handleOrphanedTask } from './agentManagement.js';
import { dropRunnerAgent, runnerAgents } from './agentState.js';

const REJECTION = 'Command not allowed: grok. Permitted commands: claude, codex';

it('settles an interrupted TUI startup as a restart interruption, charging the task nothing', async () => {
  vi.clearAllMocks();
  const startupErrorAnalysis = {
    category: 'startup-failure', origin: 'runner', actionable: false,
    message: 'Server restarted before the TUI task prompt was submitted',
  };
  const task = { id: 'task-interrupted', taskType: 'user', status: 'in_progress', metadata: {} };
  const record = { id: 'agent-interrupted', status: 'running', taskId: task.id, metadata: { runId: 'run-interrupted' }, startedAt: '2026-10-20T17:00:51.000Z' };
  vi.mocked(getAgent).mockResolvedValueOnce(record);
  vi.mocked(getAgentRecord).mockResolvedValueOnce(record);
  vi.mocked(getTaskById).mockResolvedValue(task);
  runnerAgents.set('agent-interrupted', {
    task, runId: 'run-interrupted', workspacePath: '/tmp/ws', startedAt: Date.now(),
    startupErrorAnalysis, recoveredFromRunner: true,
  });
  await handleAgentCompletion('agent-interrupted', 143, false, 1000);

  // PortOS ended the run before the task began: the retry/ledger/cooldown charges
  // all live behind finalizeAgent, and the restart-interruption path skips them.
  expect(finalizeAgent).not.toHaveBeenCalled();
  expect(retireDeadAgent).toHaveBeenCalledWith(expect.objectContaining({
    agent: record, success: false, exitCode: 143, category: 'interrupted',
    errorMessage: startupErrorAnalysis.message,
    agentResultExtra: { interruptedByRestart: true },
  }));
  expect(handleOrphanedTask).toHaveBeenCalledWith('task-interrupted', 'agent-interrupted', getTaskById,
    expect.objectContaining({ interrupted: true }));
  expect(committedDuringRun).not.toHaveBeenCalled();
  expect(runnerAgents.has('agent-interrupted')).toBe(false);
});

it('does not complete or retry a task whose recovered outcome was held', async () => {
  vi.clearAllMocks();
  const task = { id: 'task-blocked', taskType: 'user', status: 'in_progress', metadata: {} };
  const record = { id: 'agent-blocked', status: 'running', taskId: task.id, metadata: {} };
  getAgent.mockResolvedValueOnce(record);
  getTaskById.mockResolvedValueOnce(task);
  retireDeadAgent.mockResolvedValueOnce({ success: false, deliveryHeld: true,
    taskOutcome: { status: 'blocked', reason: 'Invented prerequisite.' } });
  await handleAgentCompletion(record.id, 0, true, 1000);
  expect(retireDeadAgent).toHaveBeenCalled();
  expect(handleOrphanedTask).not.toHaveBeenCalled();
  expect(updateTask).not.toHaveBeenCalled();
});

describe('interrupted TUI startup — cases that must keep finalizing normally', () => {
  const startupErrorAnalysis = {
    category: 'startup-failure', origin: 'runner', actionable: false,
    message: 'Server restarted before the TUI task prompt was submitted',
  };
  const track = () => runnerAgents.set('agent-race', {
    task: { id: 'task-race', taskType: 'user', metadata: {} },
    runId: 'run-race', workspacePath: '/tmp/ws', startedAt: Date.now(),
    startupErrorAnalysis, recoveredFromRunner: true,
  });
  const record = { id: 'agent-race', status: 'running', taskId: 'task-race', metadata: {} };

  beforeEach(() => { vi.clearAllMocks(); runnerAgents.clear(); });

  it('finalizes a run that submitted and succeeded while the guarded stop was still in flight', async () => {
    track();
    vi.mocked(getAgentRecord).mockResolvedValueOnce(record);
    await handleAgentCompletion('agent-race', 0, true, 1000);
    expect(retireDeadAgent).not.toHaveBeenCalled();
    expect(finalizeAgent).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'agent-race', success: true }));
  });

  it('finalizes with the in-memory entry when the persisted record cannot be read', async () => {
    track();
    vi.mocked(getAgentRecord).mockResolvedValueOnce(null);
    await handleAgentCompletion('agent-race', 143, false, 1000);
    expect(retireDeadAgent).not.toHaveBeenCalled();
    expect(finalizeAgent).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'agent-race', errorAnalysis: startupErrorAnalysis }));
  });
});

// The runner ANSWERED and declined. The shape mirrors what `spawnAgentViaRunner`
// stamps on a non-2xx (pinned in cosRunnerClient.test.js); a bare Error would
// classify as AMBIGUOUS, which is the whole point of the split (#4615).
const refusal = (message = REJECTION) =>
  Object.assign(new Error(message), { spawnOutcome: RUNNER_SPAWN_REFUSED, status: 400 });

function runnerOpts() {
  return {
    prompt: 'do the thing',
    workspacePath: '/tmp/ws',
    model: 'some-model',
    provider: { id: 'grok-cli', name: 'Grok Build CLI', command: 'grok', envVars: {} },
    runId: 'run-1',
    cliConfig: { command: 'grok', args: [] },
  };
}

describe('spawnViaRunner — the runner rejects the spawn', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runnerAgents.clear();
  });

  it('resolves instead of throwing, so the caller is not left to log-and-forget', async () => {
    vi.mocked(spawnAgentViaRunner).mockRejectedValueOnce(refusal());
    await expect(spawnViaRunner('agent-1', { id: 'task-1' }, runnerOpts())).resolves.toBeNull();
  });

  it('finalizes through finalizeAgent with the runner\'s actual error, not a bare completeAgent', async () => {
    vi.mocked(spawnAgentViaRunner).mockRejectedValueOnce(refusal());

    await spawnViaRunner('agent-1', { id: 'task-1' }, runnerOpts());

    expect(finalizeAgent).toHaveBeenCalledWith(expect.objectContaining({
      agentId: 'agent-1',
      runId: 'run-1',
      providerId: 'grok-cli',
      success: false,
      exitCode: 1,
      // Attributable: a rejected spawn is not an ordinary run failure, and the
      // agent never ran so it cannot owe a PR.
      completionReason: 'spawn-rejected',
      prExpected: false,
      error: expect.stringContaining('Command not allowed: grok'),
    }));
    // finalizeAgent owns the completeAgent + completeAgentRun writes (with the
    // #2344 null validation sentinel) — doing them here as well would double-write.
    expect(completeAgent).not.toHaveBeenCalled();
    expect(completeAgentRun).not.toHaveBeenCalled();
    expect(cosEvents.emit).toHaveBeenCalledWith('agent:error', { agentId: 'agent-1', taskId: 'task-1', error: REJECTION });
  });

  it('classifies the rejection under the spawn-rejected reason, carrying the runner message', async () => {
    vi.mocked(spawnAgentViaRunner).mockRejectedValueOnce(refusal());

    await spawnViaRunner('agent-1', { id: 'task-1' }, runnerOpts());

    expect(analyzeAgentFailure).toHaveBeenCalledWith('', expect.objectContaining({ id: 'task-1' }), 'some-model', {
      completionReason: 'spawn-rejected',
      completionError: REJECTION,
    });
  });

  it('releases the retry hold so the task returns to pending instead of waiting on the orphan sweep', async () => {
    const task = { id: 'task-1' };
    vi.mocked(spawnAgentViaRunner).mockRejectedValueOnce(refusal());

    await spawnViaRunner('agent-1', task, runnerOpts());

    // The seam the TUI path is pinned at (agentTuiSpawning.test.js). releaseRetryHold
    // flips the held retry to `pending` in one write, and leaving `in_progress`
    // is what strips the federation claim keys (cosTaskClaim.CLAIM_METADATA_KEYS).
    expect(releaseRetryHold).toHaveBeenCalledWith({ agentId: 'agent-1', task, success: false });
    // Ordering matters: finalizeAgent arms the hold, releaseRetryHold clears it.
    expect(vi.mocked(finalizeAgent).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(releaseRetryHold).mock.invocationCallOrder[0]);
    // The whole point: the orphan path — which charges `orphanRetryCount` and
    // arms a 30-minute cooldown — is never reached for a spawn the task didn't cause.
    expect(handleOrphanedTask).not.toHaveBeenCalled();
  });

  it('still finalizes when releaseRetryHold rejects — the orphan sweep is the fallback, not a crash', async () => {
    vi.mocked(spawnAgentViaRunner).mockRejectedValueOnce(refusal());
    vi.mocked(releaseRetryHold).mockRejectedValueOnce(new Error('task store unreadable'));

    await expect(spawnViaRunner('agent-1', { id: 'task-1' }, runnerOpts())).resolves.toBeNull();
    expect(finalizeAgent).toHaveBeenCalled();
  });

  it('drops the runnerAgents entry so the orphan sweep can see the record', async () => {
    vi.mocked(spawnAgentViaRunner).mockRejectedValueOnce(refusal());

    await spawnViaRunner('agent-1', { id: 'task-1' }, runnerOpts());

    // Left behind, isAgentOwnedLocally() reports the agent as live and every
    // sweep skips it — the record never gets reconciled at all.
    expect(runnerAgents.has('agent-1')).toBe(false);
  });

  it('cancels the 3s initialization timer so the record cannot flip to "working"', async () => {
    vi.useFakeTimers();
    vi.mocked(spawnAgentViaRunner).mockRejectedValueOnce(refusal());

    await spawnViaRunner('agent-1', { id: 'task-1' }, runnerOpts());
    vi.mocked(updateAgent).mockClear();
    await vi.advanceTimersByTimeAsync(5000);
    vi.useRealTimers();

    expect(vi.mocked(updateAgent).mock.calls.some(
      ([, patch]) => patch?.metadata?.phase === 'working'
    )).toBe(false);
  });

  it('still records the pid and returns the agent id on a successful spawn', async () => {
    vi.mocked(spawnAgentViaRunner).mockResolvedValueOnce({ pid: 4242 });

    await expect(spawnViaRunner('agent-1', { id: 'task-1' }, runnerOpts())).resolves.toBe('agent-1');

    expect(updateAgent).toHaveBeenCalledWith('agent-1', { pid: 4242 });
    expect(finalizeAgent).not.toHaveBeenCalled();
    expect(releaseRetryHold).not.toHaveBeenCalled();
    expect(runnerAgents.has('agent-1')).toBe(true);
  });
});

// ─── Ambiguous transport failures (#4615) ────────────────────────────────────

/**
 * A spawn rpc that never got an answer cannot say the run did not start. The
 * rpc reconciles against the runner's own /agents view first, so what reaches
 * `spawnViaRunner` is either a resolved (possibly ADOPTED) spawn or a failure
 * for which no child exists. Both endings are pinned here: the adopted one must
 * NOT be finalized — it is a live run — and the unadopted one must keep the
 * existing non-actionable `spawn-rejected` retry semantics.
 */
describe('spawnViaRunner — an ambiguous spawn failure', () => {
  const transportFailure = () =>
    Object.assign(new Error('fetch failed'), { spawnOutcome: RUNNER_SPAWN_AMBIGUOUS });

  beforeEach(() => {
    vi.clearAllMocks();
    runnerAgents.clear();
  });

  it('keeps an adopted spawn tracked instead of finalizing a live agent as rejected', async () => {
    vi.mocked(spawnAgentViaRunner).mockResolvedValueOnce({ pid: 4242, adopted: true, adoptedReason: 'fetch failed' });

    await expect(spawnViaRunner('agent-1', { id: 'task-1' }, runnerOpts())).resolves.toBe('agent-1');

    // Dropping the entry here is what strands the process: nothing local would
    // own its completion event and the orphan sweep skips it either way.
    expect(runnerAgents.has('agent-1')).toBe(true);
    expect(updateAgent).toHaveBeenCalledWith('agent-1', { pid: 4242 });
    expect(finalizeAgent).not.toHaveBeenCalled();
    expect(releaseRetryHold).not.toHaveBeenCalled();
  });

  it('still finalizes as spawn-rejected when the runner does not have the agent', async () => {
    vi.mocked(spawnAgentViaRunner).mockRejectedValueOnce(transportFailure());

    await expect(spawnViaRunner('agent-1', { id: 'task-1' }, runnerOpts())).resolves.toBeNull();

    // Unchanged from a refusal: `spawn-rejected` is non-actionable, so the task
    // is budgeted a retry rather than blocked for a human.
    expect(finalizeAgent).toHaveBeenCalledWith(expect.objectContaining({
      completionReason: 'spawn-rejected',
      error: 'fetch failed',
    }));
    expect(runnerAgents.has('agent-1')).toBe(false);
  });
});

// ─── Lifecycle ledger — the handoff boundary (#4540) ─────────────────────────

describe('spawnViaRunner — records who owns the process', () => {
  const handoffs = () => appendRunEvent.mock.calls.map(([e]) => e).filter((e) => e.kind === 'run.handoff');

  beforeEach(() => {
    vi.clearAllMocks();
    runnerAgents.clear();
  });

  it('records the handoff only AFTER the runner accepted the spawn', async () => {
    // `runnerAgents` — the map that says which process owns this run — is
    // in-memory and gone on the next restart. This is the only durable record
    // that the answer was ever "the CoS Runner".
    vi.mocked(spawnAgentViaRunner).mockResolvedValueOnce({ pid: 4242 });

    await spawnViaRunner('agent-1', { id: 'task-1' }, runnerOpts());

    expect(handoffs()).toEqual([expect.objectContaining({
      runId: 'run-1',
      agentId: 'agent-1',
      taskId: 'task-1',
      data: expect.objectContaining({ to: 'cos-runner', accepted: true, pid: 4242, providerId: 'grok-cli' })
    })]);
  });

  it('records a REFUSED handoff as its own boundary', async () => {
    // "The runner would not take it" and "it ran and failed" collapse into the
    // same terminal record; only the ledger can still tell them apart.
    vi.mocked(spawnAgentViaRunner).mockRejectedValueOnce(refusal());

    await spawnViaRunner('agent-1', { id: 'task-1' }, runnerOpts());

    expect(handoffs()).toEqual([expect.objectContaining({
      eventId: 'handoff:agent-1:run-1:rejected',
      data: expect.objectContaining({ to: 'none', accepted: false, outcome: RUNNER_SPAWN_REFUSED, reason: REJECTION })
    })]);
  });

it('records an AMBIGUOUS handoff as unaccepted-but-unknown, never as a refusal', async () => {
    // The runner never answered, and the spawn rpc's own reconcile found no
    // agent. "Never started" and "refused" are different claims, and only one
    // of them the server can actually have observed (#4615).
    vi.mocked(spawnAgentViaRunner).mockRejectedValueOnce(
      Object.assign(new Error('fetch failed'), { spawnOutcome: RUNNER_SPAWN_AMBIGUOUS })
    );

    await spawnViaRunner('agent-1', { id: 'task-1' }, runnerOpts());

    expect(handoffs()).toEqual([expect.objectContaining({
      eventId: 'handoff:agent-1:run-1:unconfirmed',
      data: expect.objectContaining({
        to: 'none',
        accepted: null,
        outcome: RUNNER_SPAWN_AMBIGUOUS,
        reason: 'fetch failed',
      }),
    })]);
  });

  it('records an ADOPTED handoff as accepted, naming the lost acknowledgement', async () => {
    vi.mocked(spawnAgentViaRunner).mockResolvedValueOnce({
      pid: 4242,
      adopted: true,
      adoptedReason: 'fetch failed',
    });

    await spawnViaRunner('agent-1', { id: 'task-1' }, runnerOpts());

    expect(handoffs()).toEqual([expect.objectContaining({
      eventId: 'handoff:agent-1:run-1:cos-runner',
      data: expect.objectContaining({
        to: 'cos-runner',
        accepted: true,
        adopted: true,
        outcome: RUNNER_SPAWN_AMBIGUOUS,
        pid: 4242,
        reason: 'fetch failed',
      }),
    })]);
  });

  it('keys the handoff on the run, so a retried spawn cannot double-count it', async () => {
    vi.mocked(spawnAgentViaRunner).mockResolvedValue({ pid: 4242 });

    await spawnViaRunner('agent-1', { id: 'task-1' }, runnerOpts());
    await spawnViaRunner('agent-1', { id: 'task-1' }, runnerOpts());

    const ids = handoffs().map((e) => e.eventId);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(1);
  });
});

describe('spawnViaRunner — credentials in the env delta', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runnerAgents.clear();
  });

  it('POSTs the workspace owner GH_TOKEN to the runner', async () => {
    const opts = runnerOpts();
    vi.mocked(resolveForgeTokenEnv).mockResolvedValueOnce({ GH_TOKEN: 'workspace-owner-token' });
    vi.mocked(spawnAgentViaRunner).mockResolvedValueOnce({ pid: 4242 });

    await spawnViaRunner('agent-1', { id: 'task-1' }, opts);

    expect(resolveForgeTokenEnv).toHaveBeenCalledWith(opts.workspacePath);
    expect(spawnAgentViaRunner).toHaveBeenCalledWith(expect.objectContaining({
      envVars: expect.objectContaining({ GH_TOKEN: 'workspace-owner-token' }),
    }));
  });

  it('records the committer email the runner child is spawned with, not a re-derived one', async () => {
    const opts = runnerOpts();
    opts.provider.envVars.GIT_COMMITTER_EMAIL = 'inbox@example.com';
    vi.mocked(spawnAgentViaRunner).mockResolvedValueOnce({ pid: 4242 });

    await spawnViaRunner('agent-1', { id: 'task-1' }, opts);

    expect(recordRunCommitterEmail).toHaveBeenCalledWith('agent-1', expect.objectContaining({ GIT_COMMITTER_EMAIL: 'inbox@example.com' }));
  });

  it('sends the OpenCode model declaration over the provider env and preserves forge credentials', async () => {
    const opts = {
      ...runnerOpts(),
      model: 'qwen3:32b',
      provider: {
        id: 'opencode-ollama', command: 'opencode', ollamaBacked: true,
        envVars: { API_KEY: 'provider-setting', OPENCODE_CONFIG_CONTENT: '{"permission":"deny"}' },
      },
      cliConfig: { command: 'opencode', args: ['--model', 'ollama/qwen3:32b'] },
    };
    vi.mocked(resolveForgeTokenEnv).mockResolvedValueOnce({ GH_TOKEN: 'workspace-owner-token', API_KEY: 'forge-default' });
    vi.mocked(spawnAgentViaRunner).mockResolvedValueOnce({ pid: 4242 });

    try {
      expect(await spawnViaRunner('agent-1', { id: 'task-1' }, opts)).toBe('agent-1');

      const [request] = vi.mocked(spawnAgentViaRunner).mock.lastCall;
      expect(request.cliArgs).toEqual(['--model', 'ollama/qwen3:32b']);
      expect(request.envVars).toMatchObject({
        GH_TOKEN: 'workspace-owner-token', API_KEY: 'provider-setting', OPENCODE_CONFIG_CONTENT: expect.any(String),
      });
      const openCode = JSON.parse(request.envVars.OPENCODE_CONFIG_CONTENT);
      expect(openCode).toMatchObject({
        permission: { '*': 'deny' }, provider: { ollama: { models: { 'qwen3:32b': expect.any(Object) } } },
      });
    } finally {
      dropRunnerAgent('agent-1');
    }
  });

  it('uses an explicit provider GH_TOKEN without resolving workspace credentials', async () => {
    const opts = runnerOpts();
    opts.provider.envVars.GH_TOKEN = 'provider-token';
    vi.mocked(spawnAgentViaRunner).mockResolvedValueOnce({ pid: 4242 });

    await spawnViaRunner('agent-1', { id: 'task-1' }, opts);

    expect(resolveForgeTokenEnv).not.toHaveBeenCalled();
    expect(spawnAgentViaRunner).toHaveBeenCalledWith(expect.objectContaining({
      envVars: expect.objectContaining({ GH_TOKEN: 'provider-token' }),
    }));
  });

  // The runner is a separate long-lived PM2 process that composes its child env
  // from its own environment, so anything the agent needs but the server holds —
  // the repo-owner GH_TOKEN, and now the loopback PortOS session token its own
  // prompt's `curl`s spend — has to ride this POSTed delta or the agent never
  // sees it (#7660 follow-on: every such call was a 401 on a gated install).
  it('POSTs the loopback PortOS API token to the runner', async () => {
    const { resolveAgentApiEnv } = await import('./agentApiAuth.js');
    vi.mocked(resolveAgentApiEnv).mockResolvedValueOnce({ PORTOS_API_TOKEN: 'portos-session-token' });
    vi.mocked(spawnAgentViaRunner).mockResolvedValueOnce({ pid: 4242 });

    await spawnViaRunner('agent-1', { id: 'task-1' }, runnerOpts());

    expect(spawnAgentViaRunner).toHaveBeenCalledWith(expect.objectContaining({
      envVars: expect.objectContaining({ PORTOS_API_TOKEN: 'portos-session-token' }),
    }));
  });
});

describe('spawnViaRunner — Ollama-backed harnesses hold the daemon (#17342)', () => {
  const ollamaOpts = () => ({
    ...runnerOpts(),
    model: 'qwen3:32b',
    provider: { id: 'claude-ollama', name: 'Claude Ollama', command: 'claude', ollamaBacked: true, envVars: { ANTHROPIC_BASE_URL: 'http://localhost:11434' } },
  });
  let release;

  beforeEach(() => {
    vi.clearAllMocks();
    runnerAgents.clear();
    release = vi.fn();
    beginOllamaAgentWork.mockResolvedValue(release);
  });

  it('prepares the context window and holds in-flight work before the spawn rpc', async () => {
    const order = [];
    ensureOllamaAgentContext.mockImplementationOnce(async () => { order.push('context'); return { skipped: false, warning: null }; });
    beginOllamaAgentWork.mockImplementationOnce(async () => { order.push('hold'); return release; });
    vi.mocked(spawnAgentViaRunner).mockImplementationOnce(async () => { order.push('spawn'); return { pid: 4242 }; });

    await spawnViaRunner('agent-1', { id: 'task-1' }, ollamaOpts());

    expect(order).toEqual(['context', 'hold', 'spawn']);
    expect(ensureOllamaAgentContext).toHaveBeenCalledWith(expect.objectContaining({ id: 'claude-ollama' }), { model: 'qwen3:32b' });
    expect(runnerAgents.get('agent-1')?.releaseOllamaWork).toBe(release);
    expect(release).not.toHaveBeenCalled();
  });

  it('releases the hold when the run completes', async () => {
    vi.mocked(spawnAgentViaRunner).mockResolvedValueOnce({ pid: 4242 });
    await spawnViaRunner('agent-1', { id: 'task-1' }, ollamaOpts());
    vi.mocked(getAgentRecord).mockResolvedValueOnce({ id: 'agent-1', status: 'running', taskId: 'task-1', metadata: {} });

    await handleAgentCompletion('agent-1', 0, true, 1000);

    expect(runnerAgents.has('agent-1')).toBe(false);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('releases the hold when the runner rejects the spawn', async () => {
    vi.mocked(spawnAgentViaRunner).mockRejectedValueOnce(refusal());
    await spawnViaRunner('agent-1', { id: 'task-1' }, ollamaOpts());
    expect(runnerAgents.has('agent-1')).toBe(false);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('returns the hold at once when a teardown dropped the entry before the rpc', async () => {
    const { resolveAgentApiEnv } = await import('./agentApiAuth.js');
    vi.mocked(resolveAgentApiEnv).mockImplementationOnce(async () => { runnerAgents.delete('agent-1'); return {}; });
    vi.mocked(spawnAgentViaRunner).mockResolvedValueOnce({ pid: 4242 });
    await spawnViaRunner('agent-1', { id: 'task-1' }, ollamaOpts());
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('leaves a non-Ollama provider untouched', async () => {
    vi.mocked(spawnAgentViaRunner).mockResolvedValueOnce({ pid: 4242 });
    await spawnViaRunner('agent-1', { id: 'task-1' }, runnerOpts());
    expect(ensureOllamaAgentContext).not.toHaveBeenCalled();
    expect(beginOllamaAgentWork).not.toHaveBeenCalled();
  });
});
