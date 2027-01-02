/** An agent's worktree exists before anything records its owner (#11775): the id
 * must read as active for the whole dispatch and be released on every exit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { storedForm } from '../../lib/cos/cosTaskRows.js';
import { applyStitchEvaluationDelivery, isStitchEvaluationTask, STITCH_EVALUATION_DELIVERY } from '../../lib/stitchEvaluationTypes.js';
import { PRIMARY_ORCHESTRATION_ROLE } from '../../lib/orchestrationProfile.js';
import { selectModelForRole } from './agentModelSelection.js';

const f = vi.hoisted(() => ({ prompt: 'example prompt', registerGate: null, prep: null, updateResult: { ok: true }, provider: null, resolution: {}, tui: false }));
const releasePreflight = vi.hoisted(() => vi.fn(async () => ({ ok: true })));
vi.mock('../releasePreflight.js', () => ({ releasePreflight, describeReleasePreflightHold: ({ reason }) => `described ${reason}` }));
vi.mock('../cos/cos.js', () => ({}));
vi.mock('../cos/cosState.js', () => ({ getConfig: async () => ({}) }));
vi.mock('../cos/cosTaskStore.js', () => ({
  addTask: vi.fn(async task => ({ ...task, id: 'queued-example', taskType: 'user' })),
  updateTask: vi.fn(async () => f.updateResult),
}));
vi.mock('../../lib/db.js', async original => ({
  ...await original(),
  query: vi.fn(),
  withTransaction: vi.fn(async work => work({ query: vi.fn(async () => ({ rowCount: 1 })) })),
}));
vi.mock('../apps.js', async original => ({ ...await original(), getAllApps: vi.fn(async () => []) }));
vi.mock('../github/githubNotificationPullRequest.js', () => ({
  automateNotificationPullRequests: vi.fn(async () => ({ reviews: 0, merged: 0, refused: 0 })),
}));
vi.mock('../cos/cosAgentLifecycle.js', () => ({
  registerAgent: vi.fn(async () => { await f.registerGate; }),
  updateAgent: vi.fn(),
  completeAgent: vi.fn(),
}));
vi.mock('../cos/cosEvents.js', () => ({ emitLog: vi.fn(), cosEvents: { emit: vi.fn() } }));
vi.mock('./agentRunTracking.js', () => ({ createAgentRun: vi.fn(async () => ({ runId: 'run-example' })), completeAgentRun: vi.fn() }));
vi.mock('../github/githubAccounts.js', async original => ({
  ...await original(),
  getAccount: vi.fn(),
  listAccounts: vi.fn(),
  resolveGitHubAccountEnv: vi.fn(),
}));
vi.mock('../github/ghCli.js', async (original) => ({ ...(await original()), execGh: vi.fn() }));
vi.mock('../../lib/fileUtils.js', async (importOriginal) => ({
  ...await importOriginal(), ensureDir: vi.fn(), writeFileGuarded: vi.fn(),
}));
vi.mock('../../lib/backupSnapshotBoundary.js', () => ({ withBackupAssetPublication: (work) => work() }));
vi.mock('../../lib/workTracker.js', async (importOriginal) => ({
  ...await importOriginal(),
  resolveRepoForgeTarget: async () => null,
  repoIssueUrlBase: () => null,
}));
vi.mock('../../lib/primaryCheckoutGuard.js', () => ({ capturePrimaryCheckoutState: async () => null }));
vi.mock('./agentPromptBuilder.js', () => ({
  buildAgentPrompt: vi.fn(async () => f.prompt),
  getAppWorkspace: async () => '/repos/example',
  isClaimFlowTask: () => false,
  promptOpensOwnPr: () => false,
}));
vi.mock('../modelAbuseGuard.js', async (importOriginal) => ({
  ...await importOriginal(), validatePublicReviewModel: vi.fn(async () => ({ ok: true })),
}));
const clearIncidents = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../reviewInfrastructureFailure.js', () => ({ clearReviewInfrastructureIncidents: clearIncidents }));
vi.mock('../publicReviewSpawnInput.js', () => ({
  loadPublicReviewSpawnInput: vi.fn(async () => ({ promptData: { pullRequests: [] } })),
}));
vi.mock('../stitchBrowser/evaluationTask.js', () => ({ prepareStitchEvaluationPrompt: vi.fn(async () => 'Screened Stitch cohort only'), releaseStitchEvaluationPrompt: vi.fn(() => true) }));
vi.mock('../workspaceContext.js', () => ({ snapshotOnRepoSwitch: vi.fn() }));
vi.mock('./agentProviderResolution.js', () => ({
  resolveAgentProviderAndModel: async (task) => {
    if (isStitchEvaluationTask(task)) applyStitchEvaluationDelivery(task.metadata);
    return {
      ok: true, provider: f.provider, selectedModel: 'example-model',
      modelSelection: await selectModelForRole(task, PRIMARY_ORCHESTRATION_ROLE, f.provider),
      ...f.resolution,
    };
  },
}));
vi.mock('./agentWorkspacePrep.js', () => ({ prepareAgentWorkspace: vi.fn(async ({ onPrepared }) => onPrepared(f.prep)) }));
vi.mock('./agentCliSpawning.js', () => ({
  buildCliSpawnConfig: vi.fn(() => ({ command: 'codex', args: [] })),
  isClaudeCliProvider: () => false,
  isTuiProvider: () => f.tui,
  getClaudeSettingsEnv: async () => ({}),
  spawnDirectly: vi.fn(async () => 'agent-x'),
}));
const groupCodexIssueClaim = vi.hoisted(() => vi.fn(async () => ({ status: 'grouped' })));
vi.mock('../codexAppServer.js', () => ({ groupCodexIssueClaim }));
const updateClaimOwnership = vi.hoisted(() => vi.fn(async ({ branch }) => ({ bound: true, branch })));
vi.mock('../cos/cosClaimOwnership.js', () => ({ updateClaimOwnership }));
const markAppIssueClaimed = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../appIssues.js', () => ({ markAppIssueClaimed }));
vi.mock('../../lib/slashdoLoader.js', async (original) => ({
  ...await original(),
  managedClaudeSlashdoArgs: vi.fn(async args => [...(args || []), '--settings', '{"skillOverrides":{"do:pr":"user-invocable-only"}}']),
}));
const blenderPreflight = vi.hoisted(() => vi.fn(async () => null));
vi.mock('../blenderWorkspace/agentReadiness.js', () => ({ prepareBlenderAgentPreflight: blenderPreflight }));
const prepareAppSandbox = vi.hoisted(() => vi.fn(async () => ({ ready: true })));
vi.mock('../appSandbox.js', () => ({ prepareAppSandbox }));
vi.mock('./agentTuiSpawning.js', () => ({ buildTuiSpawnConfig: vi.fn(() => ({ command: 'codex', args: [] })), spawnTuiAgent: vi.fn(async () => 'agent-x') }));

import { query } from '../../lib/db.js';
import { writeFileGuarded } from '../../lib/fileUtils.js';
import { PRIVACY_FACTS_HEADING, PRIVACY_FACTS_NOTICE } from '../../lib/privacyPrompt.js';
import { fenceBlock } from '../../lib/promptFencing.js';
import { dispatchAgentRun } from './agentSpawnDispatch.js';
import { buildAgentPrompt } from './agentPromptBuilder.js';
import { getActiveAgentIds, protectedAgentIds, setUseRunner } from './agentState.js';
import { buildCliSpawnConfig, spawnDirectly } from './agentCliSpawning.js';
import { buildTuiSpawnConfig, spawnTuiAgent } from './agentTuiSpawning.js';
import { managedClaudeSlashdoArgs } from '../../lib/slashdoLoader.js';
import { getAccount, listAccounts, resolveGitHubAccountEnv } from '../github/githubAccounts.js';
import { autopilotAccountNotifications, handOffThread } from '../github/githubNotificationAutopilot.js';
import * as notificationAuth from '../github/githubNotificationAgentAuth.js';
import { execGh } from '../github/ghCli.js';
import { createAgentRun } from './agentRunTracking.js';
import { prepareAgentWorkspace } from './agentWorkspacePrep.js';
import { addTask, updateTask } from '../cos/cosTaskStore.js';
import { cosEvents, emitLog } from '../cos/cosEvents.js';
import { completeAgent, registerAgent, updateAgent } from '../cos/cosAgentLifecycle.js';
import { completeAgentRun } from './agentRunTracking.js';
import { createAgentSpawnContext } from './agentSpawnPreparation.js';
import { currentGitMutationLifetime, withGitMutationLifetime } from '../../lib/gitMutationLifetime.js';
import { markHostShuttingDown, resetHostShutdownFlagForTests } from '../../lib/hostShutdown.js';

const task = { id: 'task-example', taskType: 'user', description: 'example', metadata: {} };
const newContext = () => ({
  task, agentId: 'agent-x', instanceId: 'instance-example',
  blockAndBail: vi.fn(async () => null),
  cleanupOnError: vi.fn(async () => null),
});
const isProtected = () => getActiveAgentIds().includes('agent-x') && protectedAgentIds([]).has('agent-x');

beforeEach(() => {
  releasePreflight.mockReset().mockResolvedValue({ ok: true });
  vi.clearAllMocks();
  setUseRunner(false);
  f.prompt = 'example prompt';
  f.registerGate = Promise.resolve();
  f.updateResult = { ok: true };
  f.prep = { outcome: 'ready', workspacePath: '/repos/example', worktreeInfo: null };
  f.provider = { id: 'example-cli', type: 'cli', command: 'codex' };
  f.tui = false;
  f.resolution = {};
});


it.each(['cli', 'tui'])('passes managed skill visibility to the Claude %s launch only', async type => {
  const context = newContext();
  f.provider = { id: 'claude-custom', type, command: 'claude', args: ['--permission-mode', 'acceptEdits'] };
  f.tui = type === 'tui';
  expect(await dispatchAgentRun(context)).toBe(context.agentId);
  expect(managedClaudeSlashdoArgs).toHaveBeenCalledWith(f.provider.args, expect.objectContaining({ workspaceDir: '/repos/example' }));
  const spawnConfig = type === 'tui' ? buildTuiSpawnConfig : buildCliSpawnConfig;
  expect(spawnConfig.mock.calls[0][0].args).toEqual([...f.provider.args, '--settings', '{"skillOverrides":{"do:pr":"user-invocable-only"}}']);
  expect(f.provider.args).toEqual(['--permission-mode', 'acceptEdits']);
});

it('puts a failed Blender check in the prompt, the agent record and the log, and still launches', async () => {
  const context = newContext();
  const readiness = { status: 'incompatible', outcome: 'crashed', exitCode: 139, summary: 'Example: works on this computer but crashed in the sandbox.' };
  blenderPreflight.mockResolvedValueOnce({ readiness, guidance: '## Blender on this run\nExample guidance' });
  f.provider = { id: 'codex-tui', type: 'tui', command: 'codex', args: ['--sandbox', 'workspace-write'] };
  f.tui = true;
  expect(await dispatchAgentRun(context)).toBe(context.agentId);
  expect(blenderPreflight).toHaveBeenCalledWith({ task, provider: expect.objectContaining({ id: 'codex-tui', args: f.provider.args }), headless: false, cwd: '/repos/example' });
  const sent = 'example prompt\n\n## Blender on this run\nExample guidance';
  expect(spawnTuiAgent).toHaveBeenCalledWith(expect.objectContaining({ prompt: sent }));
  expect(writeFileGuarded).toHaveBeenCalledWith(expect.stringMatching(/prompt\.txt$/), sent);
  expect(registerAgent).toHaveBeenCalledWith(context.agentId, task.id, expect.objectContaining({ blenderReadiness: readiness }));
  expect(emitLog).toHaveBeenCalledWith('info', expect.stringContaining(readiness.summary), expect.objectContaining({ blenderStatus: 'incompatible' }));

  blenderPreflight.mockRejectedValueOnce(new Error('no scratch space'));
  expect(await dispatchAgentRun(newContext())).toBe(context.agentId);
  expect(spawnTuiAgent).toHaveBeenLastCalledWith(expect.objectContaining({ prompt: 'example prompt' }));
});

it.each(['cli', 'tui'])('keeps a sandboxed app\'s code off the host in a %s launch and leaves the stored provider alone', async type => {
  f.provider = { id: 'example', type, command: 'codex', envVars: { EXAMPLE: '1' } };
  f.tui = type === 'tui';
  f.prep = { ...f.prep, workspacePath: '/worktrees/example', claimCheckout: { repoPath: '/repos/example', worktreePath: '/worktrees/example', branchName: 'claim/issue-7', dependencies: [{ path: 'node_modules', status: 'linked' }] },
    resolvedApp: { id: 'fork', repoPath: '/repos/example', contributionMode: 'upstream' } };
  expect(await dispatchAgentRun(newContext())).toBe('agent-x');
  const spawn = type === 'tui' ? spawnTuiAgent : spawnDirectly;
  const launched = spawn.mock.calls[0][0];
  expect(launched.prompt).toMatch(/^example prompt\n\n## This app runs its code in Docker/);
  expect(launched.provider.envVars).toMatchObject({ EXAMPLE: '1', GIT_CONFIG_VALUE_0: expect.any(String), YARN_ENABLE_SCRIPTS: 'false' });
  expect(f.provider.envVars).toEqual({ EXAMPLE: '1' });
  expect(buildAgentPrompt.mock.calls[0][4].claimDependencies).toEqual([{ path: 'node_modules', status: 'sandboxed' }]);
  expect(prepareAppSandbox).toHaveBeenCalledWith({ worktree: '/worktrees/example' });
});

it('launches an app that runs on this machine unchanged', async () => {
  f.prep = { ...f.prep, worktreeInfo: { worktreePath: '/repos/example', branchName: 'cos/example' }, resolvedApp: { id: 'own', repoPath: '/repos/example', contributionMode: 'upstream', sandbox: 'off' } };
  expect(await dispatchAgentRun(newContext())).toBe('agent-x');
  expect(spawnDirectly.mock.calls[0][0].prompt).toBe('example prompt');
  expect(spawnDirectly.mock.calls[0][0].provider.envVars).toBeUndefined();
  expect(prepareAppSandbox).not.toHaveBeenCalled();
});

it('hides redundant discovery for explicit slashdo workflows with pinned nested commands', async () => {
  const context = newContext();
  context.task = { ...task, metadata: { slashdoCommand: 'next' } };
  f.provider = { id: 'claude-custom', type: 'cli', command: 'claude', args: [] };
  expect(await dispatchAgentRun(context)).toBe(context.agentId);
  expect(managedClaudeSlashdoArgs).toHaveBeenCalled();
});

it.each([
  ['orchestrated', undefined, 'high'],
  ['orchestrated', 'low', 'low'],
  ['orchestrated', '  ', 'high'],
  ['direct', undefined, 'medium'],
])('dispatches %s with task effort %j as %s', async (orchestrationMode, effort, expectedEffort) => {
  const context = newContext();
  f.provider.effort = 'medium';
  context.task = { ...task, metadata: {
    orchestrationMode,
    orchestrationProfile: { architect: { effort: 'high' } },
    effort,
  } };

  expect(await dispatchAgentRun(context)).toBe(context.agentId);

  expect(buildCliSpawnConfig).toHaveBeenCalledWith(
    expect.objectContaining({ effort: expectedEffort }), 'example-model', expect.anything(),
    expect.objectContaining({ effort: expectedEffort }),
  );
  expect(registerAgent).toHaveBeenCalledWith(context.agentId, task.id, expect.objectContaining({ effort: expectedEffort }));
  expect(createAgentRun).toHaveBeenCalledWith(expect.objectContaining({ effort: expectedEffort }));
  expect(f.provider.effort).toBe('medium');
});

it.each([
  ['low', 'low'],
  [null, 'medium'],
])('uses fallback effort %j for dispatch and tracking', async (fallbackEffort, expectedEffort) => {
  const context = newContext();
  f.provider.effort = 'medium';
  f.resolution = { usedFallback: true, fallbackEffort };
  context.task = { ...task, metadata: { effort: 'xhigh' } };

  expect(await dispatchAgentRun(context)).toBe(context.agentId);
  expect(buildCliSpawnConfig).toHaveBeenCalledWith(
    expect.objectContaining({ effort: expectedEffort }), 'example-model', expect.anything(),
    expect.objectContaining({ effort: expectedEffort }),
  );
  expect(registerAgent).toHaveBeenCalledWith(context.agentId, task.id, expect.objectContaining({ effort: expectedEffort }));
  expect(createAgentRun).toHaveBeenCalledWith(expect.objectContaining({ effort: expectedEffort }));
});

it('registers the instance identity and headless public review posture for a TUI provider', async () => {
  f.tui = true;
  f.provider = { id: 'grok-tui', type: 'tui', command: 'grok' };
  const context = newContext();
  context.task = { ...task, metadata: {
    app: 'example-app',
    executionProfile: 'public-review-gate',
    pipeline: { securityScan: { completed: true, status: 'passed', safePrCount: 1 } },
  } };

  expect(await dispatchAgentRun(context)).toBe(context.agentId);

  expect(registerAgent).toHaveBeenCalledExactlyOnceWith(context.agentId, task.id, expect.objectContaining({
    instanceId: context.instanceId,
    publicReviewPosture: 'no-tool',
    workspacePath: f.prep.workspacePath,
    executionMode: 'direct',
  }));
  expect(spawnDirectly).toHaveBeenCalledOnce();
  expect(spawnTuiAgent).not.toHaveBeenCalled();
  expect(clearIncidents).toHaveBeenCalledExactlyOnceWith('public-review', 'example-app');
});

it('dispatches Stitch evaluation through a headless no-tool recipe, never Runner, TUI or generic repo prompt', async () => {
  f.tui = true;
  setUseRunner(true);
  f.provider = { id: 'grok-tui', type: 'tui', command: 'grok' };
  const context = newContext();
  context.task = { ...task, metadata: { app: 'example-app', analysisType: 'stitch-evaluation', executionProfile: 'stitch-evaluation' } };
  const runner = vi.fn();
  expect(await dispatchAgentRun(context, { spawnViaRunner: runner })).toBe(context.agentId);
  expect(buildAgentPrompt).not.toHaveBeenCalled();
  expect(buildCliSpawnConfig).toHaveBeenCalledWith(expect.anything(), 'example-model', expect.anything(), expect.objectContaining({ safetyProfile: 'stitch-evaluation' }));
  expect(spawnDirectly).toHaveBeenCalledWith(expect.objectContaining({ safetyProfile: 'stitch-evaluation', prompt: 'Screened Stitch cohort only' }));
  expect(spawnTuiAgent).not.toHaveBeenCalled();
  expect(runner).not.toHaveBeenCalled();
  expect(registerAgent).toHaveBeenCalledWith(context.agentId, task.id, expect.objectContaining({ publicReviewPosture: 'no-tool', executionMode: 'direct' }));
});
it.each([false, true])('claims exact persisted Stitch task metadata with the real immutable posture normalization (already stamped: %s)', async stamped => {
  const context = newContext();
  const metadata = { app: 'example-app', appName: 'Fixture', repoPath: '/repos/example',
    analysisType: 'stitch-evaluation', autoGenerated: true, comprehensiveImprovement: true,
    useWorktree: false, openPR: false, simplify: false, reviewLoop: false, readOnly: true,
    worktreeChangesExpected: false, fileIssues: false, provider: 'grok-tui', stitchEvaluationId: 'receipt',
    ...(stamped ? STITCH_EVALUATION_DELIVERY : { pipeline: { legacy: true } }) };
  const stored = { ...task, taskType: 'internal', status: 'pending', metadata: structuredClone(metadata) };
  context.task = structuredClone(stored);
  f.tui = true;
  setUseRunner(true);
  f.provider = { id: 'grok-tui', type: 'tui', command: 'grok' };
  const runner = vi.fn();
  // Model the real optimistic compare against the exact saved task row. This
  // refused the legacy queued task before the fix (profile/noCodeOutput added
  // by provider resolution before taking the expected metadata snapshot).
  updateTask.mockImplementationOnce(async (_id, patch, _type, conditions) => {
    expect(conditions).toEqual({ expectedStatus: stored.status, expectedTask: { metadata: stored.metadata } });
    return storedForm({ ...stored, ...patch, priority: 'MEDIUM', metadata: { ...stored.metadata, ...patch.metadata } }, 'internal');
  });
  expect(await dispatchAgentRun(context, { spawnViaRunner: runner })).toBe(context.agentId);
  expect(spawnDirectly).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ safetyProfile: 'stitch-evaluation',
    task: expect.objectContaining({ status: 'in_progress', metadata: expect.objectContaining(STITCH_EVALUATION_DELIVERY) }) }));
  expect(spawnDirectly.mock.calls[0][0].task.metadata).not.toHaveProperty('pipeline');
  expect(spawnTuiAgent).not.toHaveBeenCalled();
  expect(runner).not.toHaveBeenCalled();
});
it('retires only the unlaunched Stitch agent on a real CAS miss, without overwriting the changed task or reusing input', async () => {
  const ctx = createAgentSpawnContext({ ...task, taskType: 'internal', status: 'pending', metadata: { app: 'example-app',
    analysisType: 'stitch-evaluation', stitchEvaluationId: 'old-receipt' } });
  Object.assign(ctx, { agentId: 'agent-x', instanceId: 'instance-example', claimAcquired: true });
  ctx.cleanupOnError = vi.fn(async () => {});
  f.provider = { id: 'grok-tui', type: 'tui', command: 'grok' };
  updateTask.mockResolvedValueOnce({ statusChanged: true });
  expect(await dispatchAgentRun(ctx)).toBeNull();
  expect(spawnDirectly).not.toHaveBeenCalled();
  expect(ctx.claimAcquired).toBe(false);
  expect(ctx.cleanupOnError).toHaveBeenCalledWith('Failed to persist task dispatch; task or ownership changed');
  const { prepareStitchEvaluationPrompt, releaseStitchEvaluationPrompt } = await import('../stitchBrowser/evaluationTask.js');
  expect(prepareStitchEvaluationPrompt).toHaveBeenCalledWith(expect.objectContaining({
    metadata: expect.objectContaining({ stitchEvaluationId: 'old-receipt' }),
  }), { claimId: 'agent-x' });
  expect(releaseStitchEvaluationPrompt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    id: task.id, metadata: expect.objectContaining({ stitchEvaluationId: 'old-receipt' }),
  }), 'agent-x');
  expect(ctx.stitchPromptClaim).toBeNull();
  expect(completeAgentRun).toHaveBeenCalledWith('run-example', '', 1, 0, expect.objectContaining({ category: 'spawn-error' }), false);
  expect(completeAgent).toHaveBeenCalledWith('agent-x', expect.objectContaining({ success: false }));
  expect(ctx.registeredRunId).toBeNull();
  expect(updateTask).toHaveBeenCalledTimes(1);
  expect(isProtected()).toBe(false);
});
it('blocks an expired Stitch preparation before registration rather than retrying a discarded snapshot', async () => {
  const context = newContext();
  context.task = { ...task, metadata: { app: 'example-app', analysisType: 'stitch-evaluation', stitchEvaluationId: 'expired' } };
  f.provider = { id: 'grok-tui', type: 'tui', command: 'grok' };
  const { prepareStitchEvaluationPrompt } = await import('../stitchBrowser/evaluationTask.js');
  prepareStitchEvaluationPrompt.mockRejectedValueOnce(new Error('expired input'));
  expect(await dispatchAgentRun(context)).toBeNull();
  expect(context.blockAndBail).toHaveBeenCalledWith(expect.objectContaining({ category: 'stitch-evaluation-preparation-unavailable' }));
  expect(registerAgent).not.toHaveBeenCalled();
  expect(spawnDirectly).not.toHaveBeenCalled();
});
it('launches a scheduled Antigravity task with its chosen model despite a stale Codex speed', async () => {
  f.tui = true;
  f.provider = { id: 'example-antigravity', type: 'tui', command: 'agy', defaultModel: 'default-model' };
  f.resolution = { selectedModel: 'configured-model' };
  const context = newContext();
  context.task = { ...task, metadata: { executionOptions: { serviceTier: 'standard' } } };

  expect(await dispatchAgentRun(context)).toBe(context.agentId);

  expect(spawnTuiAgent).toHaveBeenCalledWith(expect.objectContaining({ model: 'configured-model' }));
  expect(createAgentRun).toHaveBeenCalledWith(expect.objectContaining({
    model: 'configured-model',
    executionOptions: expect.objectContaining({ requested: {}, effective: {} }),
  }));
  expect(context.blockAndBail).not.toHaveBeenCalled();
});

it('passes TUI prompt memory lineage to the run and agent records', async () => {
  f.tui = true;
  f.provider = { id: 'example-tui', type: 'tui', command: 'codex' };
  const injectedMemories = [{ id: 'mem-example', version: 2, relevance: 0.8 }];
  vi.mocked(buildAgentPrompt).mockImplementationOnce(async (_task, _config, _workspace, _worktree, { promptTrace }) => {
    promptTrace.injectedMemories = injectedMemories;
    return 'Prompt with retrieved memory';
  });
  const context = newContext();

  await dispatchAgentRun(context);

  expect(createAgentRun).toHaveBeenCalledWith(expect.objectContaining({ injectedMemories }));
  expect(registerAgent).toHaveBeenCalledWith(context.agentId, task.id, expect.objectContaining({ injectedMemories }));
  expect(spawnTuiAgent).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'Prompt with retrieved memory' }));
});

it.each(['api', 'tui'])('archives opted-in vault facts safely for %s dispatch', async (type) => {
  const fact = 'Skylar Example';
  f.tui = type === 'tui';
  f.provider = { id: 'example-provider', type, ...(f.tui ? { command: 'claude' } : {}) };
  f.prompt = fenceBlock('Digital twin reference data', [
    PRIVACY_FACTS_HEADING, PRIVACY_FACTS_NOTICE, `- Name — legal_name: ${fact}`, '', '---', '', 'Keep this reference.',
  ].join('\n'), 4000);
  const context = newContext();
  if (f.tui) {
    vi.mocked(buildAgentPrompt).mockResolvedValueOnce({ userPrompt: f.prompt, systemPrompt: 'Operating contract' });
  }

  await dispatchAgentRun(context);

  expect(f.tui ? spawnTuiAgent : spawnDirectly).toHaveBeenCalledWith(expect.objectContaining({ prompt: f.prompt }));
  if (f.tui) {
    expect(buildAgentPrompt).toHaveBeenCalledWith(task, {}, '/repos/example', null, expect.objectContaining({ split: true }));
    expect(writeFileGuarded).toHaveBeenCalledWith(expect.stringMatching(/system-prompt\.md$/), 'Operating contract');
  }
  const [path, stored] = vi.mocked(writeFileGuarded).mock.calls[0];
  expect(path).toMatch(/prompt\.txt$/);
  expect(stored).not.toContain(fact);
  expect(stored).toContain('Identity facts were included in the provider request and are not stored.');
  expect(stored).toContain('Keep this reference.');
  expect(registerAgent).toHaveBeenCalledWith(context.agentId, task.id, expect.objectContaining({ machineLocal: true, privacyVaultInjected: true }));
  expect(task.metadata).not.toHaveProperty('machineLocal');
  expect(updateTask.mock.calls[0][1].metadata).not.toHaveProperty('machineLocal');
});

it.each([
  { policy: 'no task marker', metadata: {}, machineLocal: false },
  { policy: 'explicit task marker', metadata: { machineLocal: true }, machineLocal: true },
  { policy: 'legacy string task marker', metadata: { machineLocal: 'true' }, machineLocal: true },
])('preserves a prompt without vault facts and applies $policy', async ({ metadata, machineLocal }) => {
  const context = { ...newContext(), task: { ...task, metadata } };

  await dispatchAgentRun(context);

  expect(writeFileGuarded).toHaveBeenCalledWith(expect.stringMatching(/prompt\.txt$/), f.prompt);
  expect(registerAgent).toHaveBeenCalledWith(context.agentId, task.id, expect.objectContaining({ machineLocal, privacyVaultInjected: false }));
});

describe('dispatchAgentRun with a server-provisioned claim checkout (#15517)', () => {
  const claimCheckout = { repoPath: '/repos/example', worktreePath: '/mock/worktrees/claim-example-issue-42', branchName: 'claim/issue-42', baseBranch: 'main' };
  beforeEach(() => {
    f.prep = { outcome: 'ready', workspacePath: claimCheckout.worktreePath, worktreeInfo: null, claimCheckout, resolvedApp: { id: 'example-app' } };
  });

  it('binds the checkout to the registered run and sets the markers before launching in it', async () => {
    const context = newContext();
    await dispatchAgentRun(context);
    expect(registerAgent).toHaveBeenCalledWith('agent-x', task.id, expect.objectContaining({
      workspacePath: claimCheckout.worktreePath, sourceWorkspace: claimCheckout.repoPath, worktreeBranch: null,
    }));
    expect(updateClaimOwnership).toHaveBeenCalledWith({ agentId: 'agent-x', action: 'bind', branch: 'claim/issue-42' });
    expect(markAppIssueClaimed).toHaveBeenCalledWith({ id: 'example-app' }, '42');
    expect(registerAgent.mock.invocationCallOrder[0]).toBeLessThan(updateClaimOwnership.mock.invocationCallOrder[0]);
    expect(markAppIssueClaimed.mock.invocationCallOrder[0]).toBeLessThan(spawnDirectly.mock.invocationCallOrder[0]);
    expect(spawnDirectly).toHaveBeenCalledWith(expect.objectContaining({ workspacePath: claimCheckout.worktreePath }));
    expect(context.spawnClaimCheckout).toBe(claimCheckout);
  });

  it('does not launch when a taken-over checkout is gone by the time the run owns it', async () => {
    f.prep = { ...f.prep, claimCheckout: { ...claimCheckout, takeover: { from: 'claim/issue-42', reused: true } } };
    const context = newContext();
    await dispatchAgentRun(context);
    expect(context.blockAndBail).toHaveBeenCalledWith(expect.objectContaining({ reason: expect.stringContaining('the earlier work was kept') }));
    expect(markAppIssueClaimed).not.toHaveBeenCalled();
    expect(spawnDirectly).not.toHaveBeenCalled();
  });

  it('groups a Codex claim under the app without moving the agent outside its worktree', async () => {
    f.prep = { ...f.prep, resolvedAppName: 'Example App' };
    const context = newContext();
    expect(await dispatchAgentRun(context)).toBe(context.agentId);
    await vi.dynamicImportSettled();
    expect(spawnDirectly).toHaveBeenCalledWith(expect.objectContaining({ workspacePath: claimCheckout.worktreePath }));
    expect(groupCodexIssueClaim).toHaveBeenCalledExactlyOnceWith({
      repoPath: claimCheckout.repoPath, workspacePath: claimCheckout.worktreePath,
      appName: 'Example App', sourceKind: 'exec', startedAt: expect.any(Number),
    });
    expect(spawnDirectly.mock.invocationCallOrder[0]).toBeLessThan(groupCodexIssueClaim.mock.invocationCallOrder[0]);
  });

  it('logs one line and keeps the claim when Codex rejects the grouping request', async () => {
    f.prep = { ...f.prep, resolvedAppName: 'Example App' };
    groupCodexIssueClaim.mockRejectedValueOnce(new Error('app-server busy'));
    const context = newContext();
    expect(await dispatchAgentRun(context)).toBe(context.agentId);
    await vi.dynamicImportSettled();
    await vi.waitFor(() => expect(emitLog).toHaveBeenCalledWith('info', expect.stringContaining('app-server busy'), expect.anything()));
    expect(spawnDirectly).toHaveBeenCalledWith(expect.objectContaining({ workspacePath: claimCheckout.worktreePath }));
    expect(context.blockAndBail).not.toHaveBeenCalled();
  });

  it.each([
    ['is refused', () => updateClaimOwnership.mockResolvedValueOnce({ bound: false, reason: 'owner-active' }), 'owner-active'],
    ['rejects', () => updateClaimOwnership.mockRejectedValueOnce(new Error('binding unavailable')), 'binding unavailable'],
  ])('blocks without launching and retires the registered run when the bind %s', async (_label, arrange, why) => {
    arrange();
    // The real blockAndBail: the record must not stay `running` holding the branch.
    const context = Object.assign(createAgentSpawnContext(task), {
      agentId: 'agent-x', instanceId: 'instance-example', cleanupOnError: vi.fn(async () => null),
    });

    await expect(dispatchAgentRun(context)).resolves.toBeNull();

    const reason = expect.stringContaining(why);
    expect(updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({
      status: 'blocked', metadata: expect.objectContaining({ blockedCategory: 'worktree-failed', blockedReason: reason }),
    }), 'user');
    expect(completeAgentRun).toHaveBeenCalledExactlyOnceWith('run-example', '', 1, 0, { category: 'spawn-error', message: reason }, false);
    expect(completeAgent).toHaveBeenCalledExactlyOnceWith('agent-x', { success: false, error: reason });
    expect(completeAgent.mock.invocationCallOrder[0]).toBeLessThan(context.cleanupOnError.mock.invocationCallOrder[0]);
    expect(emitLog.mock.calls.filter(([, message]) => message.includes(why))).toHaveLength(1);
    expect(markAppIssueClaimed).not.toHaveBeenCalled();
    expect(spawnDirectly).not.toHaveBeenCalled();
  });

  it('blocks an upstream run when the exact claim comment cannot be verified', async () => {
    f.prep.resolvedApp.contributionMode = 'upstream';
    const context = newContext();
    context.task = { ...task, metadata: { contributionTargetAtQueue: { upstreamRepo: 'github.com/owner/project' } } };
    markAppIssueClaimed.mockRejectedValueOnce(new Error('comment unavailable'));
    await dispatchAgentRun(context);
    expect(markAppIssueClaimed).toHaveBeenCalledWith(f.prep.resolvedApp, '42', expect.objectContaining({
      expectedContributionTarget: context.task.metadata.contributionTargetAtQueue,
      persistUpstreamReceipt: expect.any(Function),
    }));
    expect(context.blockAndBail).toHaveBeenCalledWith(expect.objectContaining({ reason: expect.stringContaining('comment unavailable') }));
    expect(spawnDirectly).not.toHaveBeenCalled();
  });

  it('persists the exact upstream claim receipt before launching an agent', async () => {
    f.prep.resolvedApp.contributionMode = 'upstream';
    const context = newContext();
    const receipt = { commentId: 100, verified: true };
    markAppIssueClaimed.mockImplementationOnce(async (_app, _num, { persistUpstreamReceipt }) => {
      await persistUpstreamReceipt(receipt);
    });
    updateAgent.mockResolvedValueOnce({ id: context.agentId });
    await dispatchAgentRun(context);
    expect(updateAgent).toHaveBeenCalledWith(context.agentId, { metadata: { upstreamClaimReceipt: receipt } });
    expect(context.upstreamClaim.receipt).toBe(receipt);
    expect(updateAgent.mock.invocationCallOrder[0]).toBeLessThan(spawnDirectly.mock.invocationCallOrder[0]);
  });

  it('still launches when the forge markers cannot be set', async () => {
    markAppIssueClaimed.mockRejectedValueOnce(new Error('could not set assignee'));
    await dispatchAgentRun(newContext());
    expect(spawnDirectly).toHaveBeenCalled();
  });
});

describe('dispatchAgentRun ownership window', () => {
  it('binds the runtime sweep release to the persisted resuming dispatch before launch', async () => {
    const context = newContext();
    const prerequisite = { version: 1, status: 'resumed', taskId: task.id, agentId: 'agent-original',
      lastSpawnedAt: '2026-01-01T00:00:00Z', totalSpawnCount: '3' };
    context.task = { ...task, status: 'pending', metadata: { runtimeVerification: prerequisite,
      runtimeVerificationId: `${task.id}:agent-original`, resumedFromAgentId: 'agent-original',
      lastSpawnedAt: prerequisite.lastSpawnedAt, totalSpawnCount: '3' } };
    updateTask.mockImplementationOnce(async (_id, update) => ({ ...context.task, ...update }));
    await dispatchAgentRun(context);
    expect(updateAgent).toHaveBeenCalledWith(context.agentId, { metadata: { completionTaskDispatch: expect.objectContaining({
      taskId: task.id, runtimeContinuation: { prerequisite, description: task.description, priority: undefined },
      expected: expect.arrayContaining([['totalSpawnCount', 4]]),
    }) } });
    expect(spawnDirectly).toHaveBeenCalled();
    expect(updateAgent.mock.invocationCallOrder[0]).toBeLessThan(spawnDirectly.mock.invocationCallOrder[0]);
  });
  it('refuses publication activity before starting a release coordinator', async () => {
    const context = newContext();
    context.task = { ...task, metadata: { analysisType: 'do-release', app: 'portos-default' } };
    releasePreflight.mockResolvedValueOnce({ ok: false, reason: 'release-pr-active' });
    await dispatchAgentRun(context);
    expect(context.blockAndBail).toHaveBeenCalledWith({ reason: 'described release-pr-active', persist: false });
    expect(registerAgent).not.toHaveBeenCalled();
    expect(spawnDirectly).not.toHaveBeenCalled();
    expect(getActiveAgentIds()).not.toContain(context.agentId);
  });

  it('holds the release without persisting a block when preflight rejects', async () => {
    const context = newContext();
    context.task = { ...task, metadata: { analysisType: 'do-release', app: 'portos-default' } };
    releasePreflight.mockRejectedValueOnce(new Error('preflight unavailable'));

    await expect(dispatchAgentRun(context)).resolves.toBeNull();

    expect(context.blockAndBail).toHaveBeenCalledExactlyOnceWith({
      reason: 'described release-preflight-unavailable', persist: false,
    });
    expect(prepareAgentWorkspace).not.toHaveBeenCalled();
    expect(spawnDirectly).not.toHaveBeenCalled();
  });

  it('starts a managed app release with its own publication workflow', async () => {
    const context = newContext();
    context.task = { ...task, metadata: { analysisType: 'do-release', app: 'example-app' } };
    await dispatchAgentRun(context);
    expect(spawnDirectly).toHaveBeenCalled();
    // A managed app may publish from its default branch without release.yml.
    expect(releasePreflight).not.toHaveBeenCalled();
  });
  it.each(['direct', 'tui', 'runner'])('uses the persisted dispatch for %s completion and its spawn limit', async mode => {
    const context = newContext();
    context.task = { ...task, privateSecurityScope: { localOnly: true }, metadata: { totalSpawnCount: '4', failureCount: '0' } };
    const claimed = { ...task, status: 'in_progress', metadata: { ...context.task.metadata,
      totalSpawnCount: 5, lastSpawnedAt: '2026-01-01T00:00:00.000Z', claimedBy: 'instance-example' } };
    f.updateResult = claimed;
    f.tui = mode === 'tui';
    setUseRunner(mode === 'runner');
    const runner = vi.fn(async () => 'agent-x');

    await dispatchAgentRun(context, { spawnViaRunner: runner });
    const launchedTask = mode === 'runner' ? runner.mock.calls[0][1]
      : (mode === 'tui' ? spawnTuiAgent : spawnDirectly).mock.calls[0][0].task;
    expect(launchedTask).toMatchObject({ status: 'in_progress', metadata: {
      totalSpawnCount: 5, failureCount: '0', lastSpawnedAt: claimed.metadata.lastSpawnedAt, claimedBy: 'instance-example',
    }, privateSecurityScope: { localOnly: true } });
  });

  const jobMetadata = { autonomousJob: true, jobId: 'job-example' };
  const jobSpawnedCalls = () => cosEvents.emit.mock.calls.filter(([event]) => event === 'job:spawned');

  it('launches an unpersisted scheduled job with its original task and notifies CoS once outside the Git scope', async () => {
    const context = newContext();
    context.task = { ...task, id: 'job-example-123', metadata: jobMetadata };
    f.updateResult = { error: 'Task not found' };
    let jobSpawnedLifetime = 'not-called';
    cosEvents.emit.mockImplementation((event) => {
      if (event === 'job:spawned') jobSpawnedLifetime = currentGitMutationLifetime();
    });
    await withGitMutationLifetime(() => dispatchAgentRun(context));
    expect(spawnDirectly.mock.calls[0][0].task).toBe(context.task);
    expect(jobSpawnedCalls()).toEqual([['job:spawned', { jobId: jobMetadata.jobId }]]);
    expect(jobSpawnedLifetime).toBeUndefined();
    cosEvents.emit.mockReset();
  });

  it.each([
    ['an ordinary task', {}],
    ['an autonomous task without a job ID', { autonomousJob: true }],
  ])('dispatches %s without a job:spawned event', async (_description, metadata) => {
    const context = newContext();
    context.task = { ...task, metadata };

    await expect(dispatchAgentRun(context)).resolves.toBe(context.agentId);

    expect(jobSpawnedCalls()).toEqual([]);
  });

  it('logs a refused task dispatch write and does not start the agent or notify CoS', async () => {
    const context = newContext();
    context.task = { ...task, metadata: jobMetadata };
    f.updateResult = { error: 'write refused' };

    await expect(dispatchAgentRun(context)).resolves.toBeNull();

    expect(emitLog).toHaveBeenCalledWith('warn', expect.stringContaining('write refused'), {
      taskId: task.id,
      error: 'write refused',
    });
    expect(spawnDirectly).not.toHaveBeenCalled();
    expect(jobSpawnedCalls()).toEqual([]);
  });

  it('releases dispatch protection without launching or discarding the checkout when the task write fails', async () => {
    const context = newContext();
    context.claimAcquired = true;
    f.prep.worktreeInfo = { branchName: 'prepared-branch' };
    const runner = vi.fn();
    vi.mocked(updateTask).mockRejectedValueOnce(new Error('task write failed'));

    await expect(dispatchAgentRun(context, { spawnViaRunner: runner })).resolves.toBeNull();

    expect(updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({ status: 'in_progress' }), 'user', expect.any(Object));
    expect(spawnDirectly).not.toHaveBeenCalled();
    expect(spawnTuiAgent).not.toHaveBeenCalled();
    expect(runner).not.toHaveBeenCalled();
    expect(context.cleanupOnError).toHaveBeenCalledWith('Failed to update task status');
    expect(context.claimAcquired).toBe(false);
    expect(context.spawnWorktree).toBeNull();
    expect(isProtected()).toBe(false);
  });

  it('registers a TUI agent in runner mode and hands it to the durable spawner', async () => {
    f.tui = true;
    f.provider = { id: 'example-tui', type: 'tui', command: 'codex' };
    setUseRunner(true);

    await dispatchAgentRun(newContext());

    expect(registerAgent).toHaveBeenCalledWith('agent-x', task.id, expect.objectContaining({
      executionMode: 'runner-tui',
    }));
    expect(spawnTuiAgent).toHaveBeenCalledWith(expect.objectContaining({ useDurableRunner: true }));
  });

  it('protects the agent while registration is pending and releases once handed off', async () => {
    let finishRegistration;
    f.registerGate = new Promise((resolve) => { finishRegistration = resolve; });
    const dispatched = dispatchAgentRun(newContext());
    await vi.waitFor(() => expect(isProtected()).toBe(true));

    finishRegistration();
    await dispatched;
    expect(spawnDirectly).toHaveBeenCalled();
    expect(getActiveAgentIds()).not.toContain('agent-x');
  });

  it.each([{}, { claimResumeInPlace: true }, { existingBranch: 'feature/existing', useWorktree: true }])('spawns only after pending registration settles: %j', async metadata => {
    let finishRegistration;
    f.registerGate = new Promise(resolve => { finishRegistration = resolve; });
    const context = newContext();
    context.task = { ...task, metadata: { ...metadata, app: 'example-app' } };
    const dispatched = dispatchAgentRun(context);
    await vi.waitFor(() => expect(registerAgent).toHaveBeenCalled());
    expect(spawnDirectly).not.toHaveBeenCalled();
    finishRegistration(); await dispatched;
    expect(spawnDirectly).toHaveBeenCalled();
  });

  it.each([{ error: 'write refused' }, { statusChanged: true }])('never starts a recovered reviewer when its initial pin consumption was not persisted: %j', async result => {
    f.updateResult = result;
    f.prep.cleanupReviewPinConsumed = true;
    const context = newContext();
    context.claimAcquired = true;
    context.spawnWorktree = { branchName: 'preserved-branch' };
    context.task = { ...task, metadata: { cleanupReviewTarget: undefined, cleanupReviewLaunchEvidence: { headSha: 'a'.repeat(40) }, totalSpawnCount: '2' } };
    expect(await dispatchAgentRun(context)).toBeNull();
    expect(registerAgent).toHaveBeenCalledOnce();
    expect(updateTask).toHaveBeenCalledWith(task.id, expect.objectContaining({ metadata: expect.objectContaining({ totalSpawnCount: 3, cleanupReviewTarget: undefined }) }), 'user',
      { expectedStatus: null, expectedTask: { metadata: context.task.metadata } });
    expect(spawnDirectly).not.toHaveBeenCalled();
    expect(context.cleanupOnError).toHaveBeenCalledWith(expect.stringContaining('Failed to persist reviewed-head launch admission'));
    expect(context.claimAcquired).toBe(false);
    expect(context.spawnWorktree).toBeNull();
  });

  it('refuses before registration and the in_progress claim when host shutdown lands during preparation (#14170)', async () => {
    prepareAgentWorkspace.mockImplementationOnce(async ({ onPrepared }) => {
      markHostShuttingDown();
      return onPrepared(f.prep);
    });
    const context = newContext();
    try {
      expect(await dispatchAgentRun(context)).toBeNull();
    } finally { resetHostShutdownFlagForTests(); }
    expect(context.cleanupOnError).toHaveBeenCalledWith('PortOS is shutting down');
    expect(createAgentRun).not.toHaveBeenCalled();
    expect(registerAgent).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
    expect(spawnDirectly).not.toHaveBeenCalled();
    expect(getActiveAgentIds()).not.toContain('agent-x');
  });

  it('releases the agent when workspace prep blocks the dispatch', async () => {
    f.prep = { outcome: 'blocked', reason: 'no workspace' };
    const context = newContext();
    context.cleanupOnError.mockImplementation(async () => {
      expect(isProtected()).toBe(true);
    });
    expect(await dispatchAgentRun(context)).toBeNull();
    expect(context.cleanupOnError).toHaveBeenCalledWith('no workspace');
    expect(cosEvents.emit).toHaveBeenCalledWith('agent:error', { taskId: task.id, error: 'no workspace' });
    expect(getActiveAgentIds()).not.toContain('agent-x');
  });

  it('releases the agent when dispatch throws', async () => {
    f.registerGate = Promise.reject(new Error('state write failed'));
    await expect(dispatchAgentRun(newContext())).rejects.toThrow('state write failed');
    expect(getActiveAgentIds()).not.toContain('agent-x');
  });
});

describe('dispatchAgentRun GitHub inbox account binding', () => {
  const account = { id: 'inbox-b', label: 'Inbox B', host: 'github.com', login: 'inbox-user', enabled: true, trust: 'public' };
  const binding = { accountId: account.id, host: account.host, login: account.login };
  const ciRow = {
    thread_id: '61', repo_full_name: 'inbox-user/repo', subject_type: 'CheckSuite',
    reason: 'ci_activity', trust: 'unknown', state: 'open', evidence: { repoOwned: true },
  };
  const inboxContext = (metadata = {}) => ({ ...newContext(), task: { ...task, metadata: {
    githubNotificationAccount: binding,
    githubNotificationResolve: {
      accountId: account.id, host: metadata.githubNotificationAccount?.host || account.host,
      threadId: ciRow.thread_id, repo: ciRow.repo_full_name, subjectType: ciRow.subject_type, kind: 'ci',
    },
    ...metadata,
  } } });

  beforeEach(() => {
    for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) vi.stubEnv(key, '');
    getAccount.mockReset().mockResolvedValue(account);
    listAccounts.mockReset().mockResolvedValue([account]);
    query.mockReset().mockResolvedValue({ rows: [ciRow] });
    resolveGitHubAccountEnv.mockReset().mockResolvedValue({ env: { GH_TOKEN: 'inbox-b-token', GH_HOST: account.host } });
    execGh.mockReset().mockResolvedValue(JSON.stringify({ id: 42, login: account.login, name: 'Inbox User', email: null }));
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each(['githubNotificationAccount', 'githubNotificationResolve', 'githubSecurityFix', 'githubAccount'])(
    'refuses a public-content review carrying %s before resolving credentials',
    async (metadataKey) => {
      f.tui = true;
      f.provider = { id: 'grok-tui', type: 'tui', command: 'grok' };
      const resolveNotificationAgentAuthorization = vi.spyOn(notificationAuth, 'resolveNotificationAgentAuthorization').mockResolvedValue({});
      const spawnViaRunner = vi.fn();
      const context = newContext();
      context.task = { ...task, metadata: {
        app: 'example-app',
        executionProfile: 'public-review-gate',
        pipeline: { securityScan: { completed: true, status: 'passed', safePrCount: 1 } },
        [metadataKey]: binding,
      } };

      try {
        await expect(dispatchAgentRun(context, { spawnViaRunner })).resolves.toBeNull();

        expect(context.blockAndBail).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          category: 'github-inbox-account-unavailable',
        }));
        expect(resolveNotificationAgentAuthorization).not.toHaveBeenCalled();
        expect(prepareAgentWorkspace).not.toHaveBeenCalled();
        expect(registerAgent).not.toHaveBeenCalled();
        expect(spawnDirectly).not.toHaveBeenCalled();
        expect(spawnTuiAgent).not.toHaveBeenCalled();
        expect(spawnViaRunner).not.toHaveBeenCalled();
      } finally {
        resolveNotificationAgentAuthorization.mockRestore();
      }
    },
  );

  it.each(['direct', 'tui', 'runner'].flatMap(mode => ['config-binding', 'viewer-selector'].map(bindingType => [mode, bindingType])))('launches %s from %s, overriding unrelated provider credentials without persisting them', async (mode, bindingType) => {
    f.provider.envVars = { GH_TOKEN: 'portos-a-token', GITHUB_TOKEN: 'provider-a-token', EXAMPLE_FLAG: 'kept' };
    const original = structuredClone(f.provider);
    f.tui = mode === 'tui';
    setUseRunner(mode === 'runner');
    const runner = vi.fn(async () => 'agent-x');
    const context = bindingType === 'viewer-selector'
      ? inboxContext({ githubNotificationAccount: undefined, githubNotificationResolve: undefined,
        githubAccount: { id: account.id, host: account.host, login: account.login } })
      : inboxContext();
    const originalMetadata = structuredClone(context.task.metadata);
    await dispatchAgentRun(context, { spawnViaRunner: runner });
    const launched = mode === 'runner' ? runner.mock.calls[0][2] : (mode === 'tui' ? spawnTuiAgent : spawnDirectly).mock.calls[0][0];
    expect(launched.provider.envVars).toMatchObject({
      GH_HOST: 'github.com', GH_TOKEN: 'inbox-b-token', GITHUB_TOKEN: '', GH_ENTERPRISE_TOKEN: '', GITHUB_ENTERPRISE_TOKEN: '',
      GIT_AUTHOR_NAME: 'Inbox User', GIT_AUTHOR_EMAIL: '42+inbox-user@users.noreply.github.com', EXAMPLE_FLAG: 'kept',
    });
    expect(f.provider).toEqual(original);
    expect(context.task.metadata).toEqual(originalMetadata);
    expect(registerAgent.mock.calls[0][2]).not.toHaveProperty('githubNotificationAccount');
    expect(JSON.stringify(registerAgent.mock.calls)).not.toContain('inbox-b-token');
    expect(createAgentRun.mock.calls[0][0].provider).toEqual(original);
    expect(resolveGitHubAccountEnv.mock.calls[0][1].baseEnv.GH_TOKEN).toBeUndefined();
    expect(execGh).toHaveBeenCalledWith(expect.arrayContaining(['--hostname', 'github.com']), 10_000,
      expect.objectContaining({ env: expect.objectContaining({ GH_TOKEN: 'inbox-b-token', GITHUB_TOKEN: '' }) }));
  });

  it.each([
    null,
    { ...account, host: 'ghe.example.com' },
    { ...account, login: 'another-user' },
    { ...account, enabled: false },
    { ...account, trust: 'private', allowAgents: false },
  ])('refuses an unavailable, changed, or disallowed saved account before preparing the checkout: %j', async current => {
    getAccount.mockResolvedValue(current);
    const context = inboxContext();
    expect(await dispatchAgentRun(context)).toBeNull();
    expect(context.blockAndBail).toHaveBeenCalledWith(expect.objectContaining({ category: 'github-inbox-account-unavailable' }));
    expect(prepareAgentWorkspace).not.toHaveBeenCalled();
    expect(registerAgent).not.toHaveBeenCalled();
    expect(spawnDirectly).not.toHaveBeenCalled();
  });

  it.each(['vouched', 'outside', 'unreadable', 'retargeted', 'legacy'])('rechecks a queued inbox review at dispatch: %s', async scenario => {
    const repo = 'inbox-user/repo';
    const threadId = '62';
    const pullNumber = 17;
    const context = inboxContext({
      githubNotificationResolve: undefined,
      slashdoCommand: 'review',
      slashdoArgs: `https://github.com/${repo}/pull/${pullNumber} --no-apply`,
      targetPullRequest: pullNumber,
      githubNotificationReview: scenario === 'legacy' ? undefined : { accountId: account.id, host: account.host, threadId, repo, pullNumber },
    });
    query.mockResolvedValue({ rows: [{
      thread_id: threadId, repo_full_name: repo, repo_owner: account.login, subject_type: 'PullRequest',
      subject_api_url: `https://api.github.com/repos/${repo}/pulls/${scenario === 'retargeted' ? 18 : pullNumber}`,
      state: 'open', trust: 'trusted', evidence: { repoOwned: true, subjectState: 'open' },
    }] });
    const reviewPath = `repos/${repo}/pulls/${pullNumber}/reviews`;
    const identity = JSON.stringify({ id: 42, login: account.login });
    execGh.mockImplementation(async args => {
      if (args.includes('user')) return identity;
      if (args.includes(reviewPath)) {
        if (scenario === 'unreadable') throw new Error('API unavailable');
        if (scenario === 'outside') return JSON.stringify({ login: 'visitor', type: 'User' });
      }
      if (args.includes(`repos/${repo}/collaborators/visitor/permission`)) return JSON.stringify({ permission: 'read' });
      return '';
    });

    if (scenario === 'vouched') {
      expect(await dispatchAgentRun(context)).toBe(context.agentId);
      expect(spawnDirectly).toHaveBeenCalledOnce();
    } else {
      expect(await dispatchAgentRun(context)).toBeNull();
      expect(context.blockAndBail).toHaveBeenCalledWith(expect.objectContaining({ category: 'github-inbox-outside-content' }));
      expect(prepareAgentWorkspace).not.toHaveBeenCalled();
      expect(spawnDirectly).not.toHaveBeenCalled();
    }
    if (['vouched', 'outside', 'unreadable'].includes(scenario)) {
      expect(query).toHaveBeenCalledWith(expect.any(String), [account.id, threadId]);
      expect(execGh).toHaveBeenCalledWith(expect.arrayContaining([reviewPath, '--paginate']), expect.any(Number),
        expect.objectContaining({ env: expect.objectContaining({ GH_TOKEN: 'inbox-b-token' }) }));
    }
  });

  it('refuses a missing credential or a token that answers as another login', async () => {
    const context = inboxContext();
    resolveGitHubAccountEnv.mockResolvedValueOnce({ status: 'not-authenticated' });
    expect(await dispatchAgentRun(context)).toBeNull();
    expect(execGh).not.toHaveBeenCalled();
    execGh.mockResolvedValueOnce(JSON.stringify({ id: 99, login: 'wrong-user' }));
    expect(await dispatchAgentRun(context)).toBeNull();
    expect(registerAgent).not.toHaveBeenCalled();
    expect(spawnDirectly).not.toHaveBeenCalled();
  });

  it('rechecks that the account still allows the launch after resolving its credential', async () => {
    getAccount.mockResolvedValueOnce(account).mockResolvedValueOnce({ ...account, enabled: false });
    expect(await dispatchAgentRun(inboxContext())).toBeNull();
    expect(registerAgent).not.toHaveBeenCalled();
    expect(spawnDirectly).not.toHaveBeenCalled();
  });

  it.each([
    { id: 'another-account', host: 'github.com', login: account.login },
    { id: account.id, host: 'ghe.example.com', login: account.login },
    { id: account.id, host: 'github.com', login: 'another-viewer' },
  ])('refuses conflicting config and concrete-viewer identities before credential lookup: %j', async githubAccount => {
    expect(await dispatchAgentRun(inboxContext({ githubAccount }))).toBeNull();
    expect(resolveGitHubAccountEnv).not.toHaveBeenCalled();
    expect(prepareAgentWorkspace).not.toHaveBeenCalled();
    expect(spawnDirectly).not.toHaveBeenCalled();
  });

  it('pins an implicit configured account to the review\'s queued viewer and accepts normalized hosts', async () => {
    getAccount.mockResolvedValue({ ...account, login: null });
    execGh.mockResolvedValue(JSON.stringify({ id: 42, login: 'queued-viewer' }));
    const context = inboxContext({ githubNotificationAccount: { ...binding, login: null },
      githubAccount: { id: account.id, host: 'GITHUB.COM', login: 'queued-viewer' } });
    await dispatchAgentRun(context);
    expect(resolveGitHubAccountEnv.mock.calls[0][0]).toMatchObject({ login: 'queued-viewer', host: 'github.com' });
    expect(spawnDirectly.mock.calls[0][0].provider.envVars.GH_TOKEN).toBe('inbox-b-token');
    spawnDirectly.mockClear();
    execGh.mockResolvedValue(JSON.stringify({ id: 99, login: 'changed-viewer' }));
    expect(await dispatchAgentRun(context)).toBeNull();
    expect(spawnDirectly).not.toHaveBeenCalled();
  });

  it('preserves an explicit operator review account independently of inbox automation modes and grants', async () => {
    getAccount.mockResolvedValue({ ...account, mode: 'disabled', trust: 'private', allowAgents: false });
    await dispatchAgentRun(inboxContext({ githubNotificationAccount: undefined, githubNotificationResolve: undefined,
      githubAccount: { id: account.id, host: account.host, login: account.login } }));
    expect(spawnDirectly).toHaveBeenCalledOnce();
    spawnDirectly.mockClear();
    expect(await dispatchAgentRun(inboxContext({ githubNotificationAccount: { ...binding, origin: 'user' },
      githubAccount: { id: account.id, host: account.host, login: account.login } }))).toBeNull();
    expect(spawnDirectly).not.toHaveBeenCalled();
  });

  it('honors Disabled mode for queued automation while preserving an explicit manual action in any mode', async () => {
    getAccount.mockResolvedValue({ ...account, mode: 'disabled' });
    expect(await dispatchAgentRun(inboxContext({ githubNotificationAccount: { ...binding, origin: 'github-notification' } }))).toBeNull();
    expect(spawnDirectly).not.toHaveBeenCalled();
    await dispatchAgentRun(inboxContext({ githubNotificationAccount: { ...binding, origin: 'user' } }));
    expect(spawnDirectly).toHaveBeenCalledOnce();
  });

  it.each(['ghe.example.com', 'example.ghe.com'])('pins the correct token family and host for %s', async host => {
    const enterprise = { ...account, host };
    getAccount.mockResolvedValue(enterprise);
    resolveGitHubAccountEnv.mockResolvedValue({ env: { GH_HOST: host, GH_ENTERPRISE_TOKEN: 'enterprise-b-token' } });
    await dispatchAgentRun(inboxContext({ githubNotificationAccount: { ...binding, host } }));
    const env = spawnDirectly.mock.calls[0][0].provider.envVars;
    expect(env.GH_HOST).toBe(host);
    expect(env[host.endsWith('.ghe.com') ? 'GH_TOKEN' : 'GH_ENTERPRISE_TOKEN']).toBe('enterprise-b-token');
  });

  it('keeps legacy generic tasks bound to their saved account and rejects unbound legacy security tasks', async () => {
    const legacy = inboxContext({ githubNotificationAccount: undefined });
    await dispatchAgentRun(legacy);
    expect(spawnDirectly.mock.calls[0][0].provider.envVars.GH_TOKEN).toBe('inbox-b-token');
    spawnDirectly.mockClear();
    const unbound = inboxContext({ githubNotificationAccount: undefined, githubNotificationResolve: undefined, githubSecurityFix: { host: 'github.com', repo: 'inbox-user/repo' } });
    expect(await dispatchAgentRun(unbound)).toBeNull();
    expect(unbound.blockAndBail).toHaveBeenCalledWith(expect.objectContaining({ reason: expect.stringContaining('queue this action again') }));
    expect(spawnDirectly).not.toHaveBeenCalled();
  });

  it('pins an unnamed account to its active keyring token for the whole launch', async () => {
    const implicit = { ...account, login: null };
    getAccount.mockResolvedValue(implicit);
    resolveGitHubAccountEnv.mockResolvedValue({ env: { GH_HOST: 'github.com' } });
    execGh.mockResolvedValueOnce('active-b-token').mockResolvedValueOnce(JSON.stringify({ id: 42, login: 'active-user' }));
    await dispatchAgentRun(inboxContext({ githubNotificationAccount: { ...binding, login: null } }));
    expect(execGh.mock.calls[0][0]).toEqual(['auth', 'token', '--hostname', 'github.com']);
    expect(spawnDirectly.mock.calls[0][0].provider.envVars.GH_TOKEN).toBe('active-b-token');
  });

  it('preserves an unnamed account\'s ambient auth from its own host family', async () => {
    vi.stubEnv('GH_TOKEN', 'public-a-token');
    vi.stubEnv('GH_ENTERPRISE_TOKEN', 'enterprise-b-token');
    const implicit = { ...account, host: 'ghe.example.com', login: null };
    getAccount.mockResolvedValue(implicit);
    resolveGitHubAccountEnv.mockResolvedValue({ env: { GH_HOST: implicit.host } });
    await dispatchAgentRun(inboxContext({ githubNotificationAccount: { ...binding, host: implicit.host, login: null } }));
    expect(execGh).toHaveBeenCalledOnce();
    expect(spawnDirectly.mock.calls[0][0].provider.envVars).toMatchObject({ GH_HOST: implicit.host, GH_TOKEN: '', GH_ENTERPRISE_TOKEN: 'enterprise-b-token' });
  });

  describe('generic discussion launch gate', () => {
    const issueRow = {
      thread_id: '62', repo_full_name: 'inbox-user/repo', repo_owner: account.login,
      subject_type: 'Issue', reason: 'comment', state: 'open', trust: 'yours', decision: 'needs-you',
      subject_api_url: 'https://api.github.com/repos/inbox-user/repo/issues/7',
      evidence: { repoOwned: true, commenterTrust: 'yours' },
    };
    const actor = (login, type = 'User') => JSON.stringify({ login, type });
    const viewer = JSON.stringify({ id: 42, login: account.login });
    const issueComments = 'repos/inbox-user/repo/issues/7/comments';

    async function queueThread(row, origin = 'user', comments = {}, accountOverrides = {}) {
      const activeAccount = {
        ...account, mode: origin === 'user' ? 'observe' : 'autopilot', ...accountOverrides,
        agentRules: [{ kind: 'own-pr', repo: row.repo_full_name, action: 'agent' }],
      };
      getAccount.mockResolvedValue(activeAccount);
      query.mockResolvedValue({ rows: [row] });
      execGh.mockImplementation(async args => {
        if (args[1] === 'user') return viewer;
        const endpoint = args[args.indexOf('--method') + 2];
        if (Object.hasOwn(comments, endpoint) && comments[endpoint] instanceof Error) throw comments[endpoint];
        return comments[endpoint] ?? '';
      });
      if (origin === 'user') {
        await handOffThread(activeAccount, row.thread_id);
      } else {
        expect(await autopilotAccountNotifications(activeAccount, {})).toMatchObject({ handedOff: 1, agentRuns: 1 });
      }
      expect(addTask).toHaveBeenCalledOnce();
      return { ...newContext(), task: { ...addTask.mock.lastCall[0], id: 'queued-example', taskType: 'user' } };
    }

    it.each([
      ['an untrusted author', actor('visitor'), 'discussion author visitor is untrusted'],
      ['an unreadable list', new Error('Forge unavailable'), 'Could not verify the GitHub notification discussion authors'],
      ['an invalid author record', actor(null), 'Could not verify the GitHub notification discussion authors'],
    ])('blocks a queued issue with %s at launch', async (_name, launchResult, reason) => {
      const comments = { [issueComments]: actor(account.login) };
      const context = await queueThread(issueRow, 'user', comments);
      comments[issueComments] = launchResult;
      const spawnViaRunner = vi.fn();

      expect(await dispatchAgentRun(context, { spawnViaRunner })).toBeNull();
      expect(context.blockAndBail).toHaveBeenCalledExactlyOnceWith({
        category: 'github-inbox-outside-content', reason: expect.stringContaining(reason),
      });
      expect(prepareAgentWorkspace).not.toHaveBeenCalled();
      expect(registerAgent).not.toHaveBeenCalled();
      expect(spawnDirectly).not.toHaveBeenCalled();
      expect(spawnTuiAgent).not.toHaveBeenCalled();
      expect(spawnViaRunner).not.toHaveBeenCalled();
    });

    it.each(['user', 'github-notification'])('launches a vouched thread from %s with the launch-time roster', async origin => {
      const row = origin === 'user' ? issueRow : {
        ...issueRow, subject_type: 'PullRequest', reason: 'author',
        subject_api_url: 'https://api.github.com/repos/inbox-user/repo/pulls/7',
      };
      const comments = { [issueComments]: actor(account.login) };
      const context = await queueThread(row, origin, comments, { trustedBots: ['ci-helper[bot]'] });
      comments[issueComments] += `\n${actor('CI-Helper[bot]', 'Bot')}`;
      buildAgentPrompt.mockImplementationOnce(async task => task.description);

      expect(await dispatchAgentRun(context)).toBe(context.agentId);
      const { prompt } = spawnDirectly.mock.lastCall[0];
      expect(prompt).toContain(`--paginate ${issueComments} --jq`);
      expect(prompt).toContain('["inbox-user","ci-helper[bot]"] | index($login) != null');
      expect(prompt).not.toContain('--comments');
      expect(prompt).toContain('Unfiltered reads');
      expect(context.task.description).toContain('PortOS checks the discussion authors at launch.');
      expect(context.task.description).not.toContain('ci-helper[bot]');
      expect(execGh).toHaveBeenCalledWith(expect.arrayContaining([issueComments, '--paginate']), 20_000,
        expect.objectContaining({ env: expect.objectContaining({ GH_TOKEN: 'inbox-b-token' }) }));
    });

    it.each([['author', 'yours'], ['review_requested', 'trusted']])(
      'filters all three pull request endpoints for %s',
      async (reason, trust) => {
        const prRow = {
          ...issueRow, repo_full_name: 'maintainer/project', repo_owner: 'maintainer', reason, trust,
          subject_type: 'PullRequest', subject_api_url: 'https://api.github.com/repos/maintainer/project/pulls/7',
          evidence: {}, decision: 'observe',
        };
        const author = trust === 'yours' ? 'Maintainer' : account.login;
        const paths = ['issues/7/comments', 'pulls/7/comments', 'pulls/7/reviews'].map(path => `repos/maintainer/project/${path}`);
        const context = await queueThread(prRow, 'user', { [paths[2]]: actor(author) });
        context.task.metadata.prompt = 'Legacy stored discussion instructions';
        buildAgentPrompt.mockImplementationOnce(async task => [task.description, task.metadata.prompt].filter(Boolean).join('\n'));

        expect(await dispatchAgentRun(context)).toBe(context.agentId);
        const { prompt } = spawnDirectly.mock.lastCall[0];
        expect(prompt).not.toContain('--comments');
        expect(prompt).not.toContain('Legacy stored discussion instructions');
        for (const path of paths) expect(prompt).toContain(`--paginate ${path} --jq '.[] | (.user.login // "" | ascii_downcase) as $login | select(["${author.toLowerCase()}"] | index($login) != null)'`);
      },
    );

    it('omits discussion reads when there are no launch-time authors', async () => {
      const context = await queueThread(issueRow);
      buildAgentPrompt.mockImplementationOnce(async task => task.description);
      expect(await dispatchAgentRun(context)).toBe(context.agentId);
      const { prompt } = spawnDirectly.mock.lastCall[0];
      expect(prompt).toContain('Skip all comment and review reads');
      expect(prompt).not.toContain(issueComments);
    });
  });

  it('preserves the existing credential path for non-inbox tasks', async () => {
    await dispatchAgentRun(newContext());
    expect(getAccount).not.toHaveBeenCalled();
    expect(resolveGitHubAccountEnv).not.toHaveBeenCalled();
    expect(spawnDirectly.mock.calls[0][0].provider.envVars).toBeUndefined();
  });
});
