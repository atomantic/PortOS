import { bindCompletionTaskDispatch } from './agentCompletionTaskHandoff.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { getConfig } from '../cos/cosState.js';
import { updateTask } from '../cos/cosTaskStore.js';
import { isExpectedUnpersistedMiss } from '../../lib/autonomousJobTask.js';
import { redactStoredPrivacyPrompt } from '../../lib/privacyPrompt.js';
import { isPrivateSecurityTask } from '../../lib/privateSecurityPolicy.js';
import { PROVIDER_CONFIG_BLOCKED_CATEGORY, UPSTREAM_SCREEN_BLOCKED_CATEGORY } from '../../lib/taskBlockCategories.js';
import { ensureDir, PATHS, writeFileGuarded } from '../../lib/fileUtils.js';
import { repoIssueUrlBase, resolveRepoForgeTarget } from '../../lib/workTracker.js';
import { getAppById } from '../apps.js';
import { resolveAppForgeTarget } from '../managedAppWorkTracker.js';
import { captureAuditSourceEvidence } from '../../lib/auditSourceEvidence.js';
import { isAuditTaskType } from '../../lib/auditCatalog.js';
import { resolveTaskHookType } from '../taskTypeHooks.js';
import { capturePrimaryCheckoutState } from '../../lib/primaryCheckoutGuard.js';
import { buildAgentPrompt, getAppWorkspace, isClaimFlowTask, promptOpensOwnPr } from './agentPromptBuilder.js';
import { isOllamaClaudeProvider, isClaudeCommand, isCodexProvider } from '../../lib/provider/providerModels.js';
import { managedClaudeSlashdoArgs } from '../../lib/slashdoLoader.js';
import { inferTuiCommand } from '../../lib/tuiHandshake.js';
import { PROVIDER_TYPES } from '../../lib/aiToolkit/constants.js';
import { buildCliSpawnConfig, isClaudeCliProvider, isTuiProvider, getClaudeSettingsEnv, spawnDirectly } from './agentCliSpawning.js';
import { dropUnsupportedOllamaThinking } from '../ollamaAgentContext.js';
import { buildTuiSpawnConfig, spawnTuiAgent } from './agentTuiSpawning.js';
import { publicReviewPostureForProfile, supportsTuiPublicReviewActionsProvider, PUBLIC_REVIEW_NO_TOOL_POSTURE } from '../../lib/provider/providerVendors.js';
import { checkPublicReviewSpawnPreconditions } from '../../lib/publicReviewSpawnGate.js';
import { buildAgentRegistration, resolveExecutionMode } from '../../lib/agent/agentRegistrationRecord.js';
import { hasCredentialBootstrap } from '../../lib/credentialBootstrap.js';
import { applyTaskGenerationOverrides } from '../../lib/taskGenerationOverrides.js';
import { PUBLIC_REVIEW_ACTIONS_EXECUTION_PROFILE } from '../../lib/agent/agentExecutionProfiles.js';
import { formatPublicReviewInputPrompt } from '../../lib/modelAbuseGuard.js';
import { validatePublicReviewModel } from '../modelAbuseGuard.js';
import { loadPublicReviewSpawnInput } from '../publicReviewSpawnInput.js';
import { isStitchEvaluationTask } from '../../lib/stitchEvaluationTypes.js';
import { securityScanGrantFromArgs } from '../../lib/securityScanEvidence.js';
import { registerAgent, updateAgent } from '../cos/cosAgentLifecycle.js';
import { createAgentRun } from './agentRunTracking.js';
import { clearAgentDispatching, markAgentDispatching, useRunner } from './agentState.js';
import { cloudSwarmThreadCapacity, localEndpointOfProvider, providerBaseUrl } from '../cos/cosLocalEndpointSlots.js';
import { describeLocalPromptBudget, planLocalPromptBudget } from '../../lib/localPromptBudget.js';
import { resolveAgentProviderAndModel } from './agentProviderResolution.js';
import { prepareAgentWorkspace } from './agentWorkspacePrep.js';
import { prepareAgentSandbox } from './agentSandbox.js';
import { claimCheckoutIntact } from '../claimCheckoutProvision.js';
import { buildClaim } from '../cos/cosTaskClaim.js';
import { cosEvents, emitLog } from '../cos/cosEvents.js';
import { currentTaskTypeName } from '../../lib/taskTypeRenames.js';
import { PORTOS_APP_ID } from '../../lib/appIdentity.js';
import { isHostShuttingDown } from '../../lib/hostShutdown.js';
import { outsideGitMutationLifetime } from '../../lib/gitMutationLifetime.js';
import { updateClaimOwnership } from '../cos/cosClaimOwnership.js';
import { getTaskDurationEstimate } from '../taskLearning.js';

const ROOT_DIR = PATHS.root;
const AGENTS_DIR = PATHS.cosAgents;

// The agent's worktree is created inside this call but nothing records its owner
// until `registerAgent`, and the spawn helpers add it to the process maps later
// still. Holding the id as "dispatching" for the whole call (released on every
// return and throw, including blockAndBail) keeps reapers off a tree that is
// clean and at the default branch's HEAD — i.e. indistinguishable from merged.
export async function dispatchAgentRun(context, opts) {
  markAgentDispatching(context.agentId);
  try {
    const type = currentTaskTypeName(context.task.metadata?.analysisType || context.task.metadata?.selfImprovementType);
    // Managed apps keep their own documented release branches and workflows.
    if (type === 'do-release' && (!context.task.metadata?.app || context.task.metadata.app === PORTOS_APP_ID)) {
      const repoPath = context.task.metadata?.app ? await getAppWorkspace(context.task.metadata.app) : ROOT_DIR;
      const { releasePreflight, describeReleasePreflightHold } = await import('../releasePreflight.js');
      const preflight = await releasePreflight({ repoPath, agentId: context.agentId })
        .catch(err => ({ ok: false, reason: 'release-preflight-unavailable', detail: err?.message || String(err) }));
      if (!preflight.ok) return context.blockAndBail({ reason: describeReleasePreflightHold(preflight), persist: false });
    }
    return await runAgentDispatch(context, opts);
  } finally {
    clearAgentDispatching(context.agentId);
  }
}

async function runAgentDispatch(context, { spawnViaRunner } = {}) {
  const { task, agentId, instanceId } = context;
  // A legacy Stitch task may have been stored before its immutable posture
  // was stamped. Provider resolution enforces it in memory, but the CAS must
  // compare the exact pre-normalization persisted metadata, never the patch.
  const stitchExpectedMetadata = isStitchEvaluationTask(task) ? structuredClone(task.metadata || {}) : null;
  if (stitchExpectedMetadata) context.stitchExpectedDispatch = { status: task.status || null, metadata: stitchExpectedMetadata };
  const config = await getConfig();
  const resolution = await resolveAgentProviderAndModel(task);
  if (!resolution.ok) {
    return context.blockAndBail({
      reason: resolution.error,
      infrastructureCode: resolution.infrastructureCode,
      category: PROVIDER_CONFIG_BLOCKED_CATEGORY,
      persist: resolution.permanent || Boolean(stitchExpectedMetadata),
      emitPayload: {
        ...(resolution.providerId && { providerId: resolution.providerId }),
        ...(resolution.providerStatus && { providerStatus: resolution.providerStatus }),
      },
    });
  }
  const { provider, modelSelection, providerNote } = resolution;
  const privateSecurity = isPrivateSecurityTask(task);
  const executionProfile = task.metadata?.executionProfile;
  const publicReviewPosture = publicReviewPostureForProfile(executionProfile);
  const publicReviewNoTools = publicReviewPosture === PUBLIC_REVIEW_NO_TOOL_POSTURE;
  const publicReviewActions = executionProfile === PUBLIC_REVIEW_ACTIONS_EXECUTION_PROFILE;
  const publicReview = Boolean(publicReviewPosture);
  const isTui = isTuiProvider(provider);
  const publicReviewTui = publicReviewActions && isTui
    && supportsTuiPublicReviewActionsProvider(provider);
  const spawnHeadless = !isTui || (publicReview && !publicReviewTui);
  const publicReviewBlock = await checkPublicReviewSpawnPreconditions({
    task,
    provider,
    selectedModel: resolution.selectedModel,
    publicReviewPosture,
    publicReview,
    publicReviewActions,
    publicReviewNoTools,
    privateSecurity,
    validateModel: validatePublicReviewModel,
  });
  if (publicReviewBlock) return context.blockAndBail(publicReviewBlock);
  // Inbox actions can target a different account and repository from this
  // checkout. Bind their credential before any workspace work or registration.
  const metadata = task.metadata;
  const inboxReview = metadata?.githubNotificationReview
    || (metadata?.githubNotificationAccount && metadata.slashdoCommand === 'review');
  const inboxAccountTask = inboxReview || metadata?.githubNotificationAccount || metadata?.githubNotificationResolve || metadata?.githubSecurityFix || metadata?.githubAccount;
  if (publicReview && inboxAccountTask) return context.blockAndBail({
    reason: 'An inbox account credential cannot be given to a public-content review stage.',
    category: 'github-inbox-account-unavailable',
  });
  const notificationAuth = inboxAccountTask
    ? await import('../github/githubNotificationAgentAuth.js')
      .then(({ resolveNotificationAgentAuthorization }) => resolveNotificationAgentAuthorization(task))
      .catch(error => ({ error }))
    : { env: null };
  if (notificationAuth.error) return context.blockAndBail({
    reason: notificationAuth.error.message,
    category: 'github-inbox-account-unavailable',
  });
  if (inboxReview) {
    const reason = await import('../github/githubNotificationTriage.js')
      .then(({ notificationReviewBlockReason }) => notificationReviewBlockReason(metadata, notificationAuth))
      .catch(() => 'Could not verify the GitHub notification discussion authors.');
    if (reason) return context.blockAndBail({ category: 'github-inbox-outside-content', reason });
  }
  const notificationBrief = metadata?.githubNotificationResolve
    ? await import('../github/githubNotificationResolveTask.js')
      .then(({ prepareNotificationResolvePrompt }) => prepareNotificationResolvePrompt(task, notificationAuth))
      .catch(() => ({ block: {
        category: 'github-inbox-outside-content',
        reason: 'Could not verify the GitHub notification discussion authors.',
      } }))
    : null;
  if (notificationBrief?.block) return context.blockAndBail(notificationBrief.block);
  const dispatchUseRunner = (publicReview || hasCredentialBootstrap(provider)) ? false : useRunner;
  // Workspace preparation may consume a reviewed-head pin in memory. The CAS
  // must compare the original persisted snapshot, not that intended patch.
  const expectedDispatchMetadata = stitchExpectedMetadata ?? structuredClone(task.metadata || {});
  const expectedDispatchStatus = task.status || null;

  const dispatch = {
    context, config, provider, modelSelection, providerNote, privateSecurity, executionProfile,
    publicReviewPosture, publicReview, publicReviewActions, publicReviewNoTools,
    isTui, spawnHeadless, notificationAuth, notificationBrief, dispatchUseRunner, instanceId,
    expectedDispatchMetadata, expectedDispatchStatus, spawnViaRunner,
  };

  // Phase order is load-bearing: the shutdown race check precedes any durable
  // registration, claim binding precedes the CAS persist, and `handedOff` flips
  // only once the process launch is committed.
  return prepareAgentWorkspace({ agentId, task, inboxEnv: notificationAuth.env, onPrepared: async prep => {
    if (prep.outcome === 'deferred') {
      await context.cleanupOnError(prep.reason);
      return null;
    }
    if (prep.outcome === 'blocked') {
      await context.cleanupOnError(prep.reason);
      cosEvents.emit('agent:error', { taskId: task.id, error: prep.reason });
      return null;
    }
    const { worktreeInfo, claimCheckout } = prep;
    if (worktreeInfo?.branchName && !worktreeInfo.existingBranch && !worktreeInfo.isPersistentWorktree) {
      context.spawnWorktree = { branchName: worktreeInfo.branchName };
    }
    if (claimCheckout) context.spawnClaimCheckout = claimCheckout;

    const runtime = await prepareDispatchPromptAndRuntime(dispatch, prep, resolution);
    if (runtime.exit) return runtime.exit.value;
    const registered = await registerAndBindPreparedAgent(dispatch, prep, runtime);
    if (registered.exit) return registered.exit.value;
    const persisted = await persistInProgressDispatch(dispatch, prep);
    if (persisted.exit) return persisted.exit.value;
    return launchPreparedAgent(dispatch, prep, runtime, registered, persisted.dispatchedTask);
  } });
}

// Loads public-review input, builds the prompt and plans execution options and
// the local prompt budget. Returns the (possibly option-adjusted) selectedModel
// explicitly instead of mutating the caller's binding.
async function prepareDispatchPromptAndRuntime(d, prep, resolution) {
  const { context, config, provider, modelSelection, privateSecurity, publicReview, publicReviewActions, publicReviewNoTools, isTui, notificationAuth, notificationBrief } = d;
  const { task, agentId } = context;
  const stitchEvaluation = isStitchEvaluationTask(task);
  const { workspacePath, worktreeInfo, claimCheckout } = prep;
  let { selectedModel } = resolution;
  let publicReviewPromptData = null;

  if (publicReview && !privateSecurity && !stitchEvaluation) {
    const reviewInput = await loadPublicReviewSpawnInput({
      scanKey: task.metadata?.pipeline?.reviewInputKey,
      workspacePath,
      actionsStage: publicReviewActions,
      eligibleNumbers: task.metadata?.pipeline?.eligibility?.eligibleNumbers,
      noToolReviewer: publicReviewNoTools,
    });
    if (reviewInput.block) return { exit: { value: await context.blockAndBail(reviewInput.block) } };
    publicReviewPromptData = reviewInput.promptData;
  }

  if (!stitchEvaluation) await import('../workspaceContext.js')
    .then((ws) => ws.snapshotOnRepoSwitch(task.metadata?.app || null))
    .catch((err) => {
      emitLog('warn', `Workspace auto-snapshot skipped for task ${task.id}: ${err?.message || err}`, { taskId: task.id });
    });

  const leanMode = isOllamaClaudeProvider(provider);
  const isLightContext = isTui || provider.type === PROVIDER_TYPES.CLI;
  const splitSystemPrompt = isLightContext && isClaudeCommand(provider.command);
  const privatePrompt = privateSecurity
    ? await import('../privateSecurityAssessment.js').then(({ preparePrivateSecurityAssessment }) => preparePrivateSecurityAssessment(task, provider, selectedModel))
    : null;
  const promptTrace = {};
  const promptTask = notificationBrief?.promptTask && !task.metadata?.contributionExecution ? notificationBrief.promptTask : task;
  let stitchPrompt = null;
  if (stitchEvaluation) {
    try {
      // Bind the in-memory prompt claim to this exact pre-launch dispatch,
      // independently of the task's durable claim/lease.
      context.stitchPromptClaim = { task: { ...task, metadata: structuredClone(task.metadata) }, id: agentId };
      stitchPrompt = await import('../stitchBrowser/evaluationTask.js').then(({ prepareStitchEvaluationPrompt }) => prepareStitchEvaluationPrompt(task, { claimId: agentId }));
    } catch {
      // An expired/abandoned input cannot be re-used by a pending-task retry.
      return { exit: { value: await context.blockAndBail({
        reason: 'Prepared Stitch evaluation is unavailable or no longer current.',
        category: 'stitch-evaluation-preparation-unavailable',
        expectedDispatch: { status: d.expectedDispatchStatus, metadata: d.expectedDispatchMetadata },
      }) } };
    }
  }
  // Private, public-review and Stitch stages bring their own containment and prompt.
  const sandbox = privateSecurity || publicReview || stitchEvaluation ? null : await prepareAgentSandbox({ task, agentId, prep });
  const promptResult = privateSecurity ? privatePrompt : stitchEvaluation ? stitchPrompt : await buildAgentPrompt(promptTask, config, workspacePath, worktreeInfo, {
    promptTrace,
    claimDependencies: sandbox?.dependencies ?? claimCheckout?.dependencies,
    claimTakeover: claimCheckout?.takeover ? claimCheckout : null,
    providerType: provider.type,
    providerId: provider.id,
    providerCommand: provider.command,
    providerModel: selectedModel,
    agentId,
    leanMode,
    split: splitSystemPrompt,
  });
  let dependencyState;
  let dependencyGuidance = '';
  if (prep.resolvedApp && !sandbox && !claimCheckout && !worktreeInfo && !privateSecurity && !publicReview && !isClaimFlowTask(task)) {
    const { managedDependencyCheckout, readManagedDependencyState, dependencyCheckGuidance } = await import('../worktree/managedDependencyState.js');
    if (managedDependencyCheckout(prep.resolvedApp)) {
      dependencyState = await readManagedDependencyState({ ...prep.resolvedApp, repoPath: workspacePath });
      dependencyGuidance = dependencyCheckGuidance(dependencyState);
    }
  }
  const basePrompt = typeof promptResult === 'string' ? promptResult : promptResult.userPrompt;
  const unmarkedPrompt = publicReview && !privateSecurity && !stitchEvaluation
    ? `${basePrompt}\n\n${formatPublicReviewInputPrompt(publicReviewPromptData)}`
    : [basePrompt, dependencyGuidance, sandbox?.guidance].filter(Boolean).join('\n\n');
  const systemPrompt = typeof promptResult === 'string' ? null : promptResult.systemPrompt;
  // A fallback step owns its effort override. On the primary, task settings
  // take precedence over orchestration role defaults.
  const taskEffortOverride = typeof task.metadata?.effort === 'string' ? task.metadata.effort.trim() : '';
  const effort = resolution.usedFallback ? resolution.fallbackEffort : taskEffortOverride || modelSelection.orchestrationEffort;
  const executionOptions = task.metadata?.executionOptions ?? modelSelection.orchestrationExecutionOptions;
  const requestedProvider = applyTaskGenerationOverrides(provider, { ...task.metadata, effort, executionOptions });
  let executionAttribution;
  if (requestedProvider.executionOptions && Object.keys(requestedProvider.executionOptions).length) {
    const { prepareExecutionOptions } = await import('../../lib/provider/providerExecutionOptions.js');
    const prepared = await prepareExecutionOptions(provider, selectedModel, executionOptions, 'task', { cwd: workspacePath });
    requestedProvider.executionOptions = prepared.provider.executionOptions;
    requestedProvider.executionOptionSupport = prepared.provider.executionOptionSupport;
    requestedProvider.executionOptionAttribution = prepared.attribution;
    executionAttribution = prepared.attribution;
    selectedModel = prepared.attribution.model || selectedModel;
  }
  if (notificationAuth.env) {
    // This copy exists only for this launch. The stored provider and agent/run
    // registration retain the original provider, with no inbox token added.
    // Every CLI/TUI/runner composer already carries provider.envVars and skips
    // its checkout credential lookup when this explicit token is present.
    requestedProvider.envVars = { ...requestedProvider.envVars, ...notificationAuth.env };
  }
  // Launch-only, like the inbox token above: the stored provider never carries one app's paths.
  if (sandbox) requestedProvider.envVars = { ...requestedProvider.envVars, ...sandbox.env(requestedProvider.envVars) };
  const { provider: runProvider, effort: taskEffort } = await dropUnsupportedOllamaThinking(
    requestedProvider,
    selectedModel,
    requestedProvider.effort || null,
  );
  // Checked against the provider as it will launch. An answer, or a failure to get one, never holds the task back.
  const blender = privateSecurity || publicReview || stitchEvaluation ? null
    : await import('../blenderWorkspace/agentReadiness.js')
      .then(({ prepareBlenderAgentPreflight }) => prepareBlenderAgentPreflight({ task, provider: runProvider, headless: d.spawnHeadless, cwd: workspacePath }))
      .catch((err) => {
        emitLog('warn', `⚠️ Blender check for task ${task.id} could not run: ${err?.message || err}`, { agentId, taskId: task.id });
        return null;
      });
  if (blender) emitLog('info', `🧊 Agent ${agentId}: ${blender.readiness.summary}`, { agentId, taskId: task.id, blenderStatus: blender.readiness.status });
  let codexArchiveBinding = null;
  let prompt = blender ? `${unmarkedPrompt}\n\n${blender.guidance}` : unmarkedPrompt;
  if (config?.archiveCompletedCodexChats && isCodexProvider(runProvider) && !privateSecurity && !publicReview && !hasCredentialBootstrap(runProvider)) {
    const { prepareCodexChatBinding, codexArchivePrompt } = await import('./codexCompletedChat.js');
    codexArchiveBinding = await prepareCodexChatBinding({ enabled: true, provider: runProvider, workspacePath, headless: d.spawnHeadless });
    prompt = codexArchivePrompt(codexArchiveBinding, prompt);
  }
  const storedPrompt = redactStoredPrivacyPrompt(prompt);
  const localEndpoint = localEndpointOfProvider(provider);
  const localPromptBudget = localEndpoint
    ? planLocalPromptBudget({
      prompt,
      endpoint: localEndpoint,
      baseDurationMs: await getTaskDurationEstimate(task, {
          providerId: provider.id,
          model: selectedModel,
          effort: taskEffort,
        })
        .then((estimate) => estimate?.estimatedDurationMs ?? null)
        .catch(() => null),
    })
    : null;
  if (localPromptBudget?.longPrefill) {
    emitLog('info', `🐢 Agent ${agentId} ${describeLocalPromptBudget(localPromptBudget)}`, {
      agentId,
      taskId: task.id,
      promptTokens: localPromptBudget.promptTokens,
    });
  }
  return {
    dependencyState, codexArchiveBinding, prompt, storedPrompt, systemPrompt, runProvider, selectedModel, taskEffort,
    executionAttribution, localPromptBudget, leanMode, blenderReadiness: blender?.readiness ?? null,
    injectedMemories: promptTrace.injectedMemories || [],
    mergesOwnPr: promptTrace.mergesOwnPr === true,
  };
}

// Owns the shutdown race guard, the backup-bounded run/agent registration and
// the claim-checkout ownership binding.
async function registerAndBindPreparedAgent(d, prep, runtime) {
  const { context, provider, modelSelection, providerNote, publicReviewPosture, spawnHeadless, dispatchUseRunner, instanceId } = d;
  const { task, agentId } = context;
  const { workspacePath, resolvedApp, resolvedAppName, worktreeInfo, jiraTicket, jiraBranchName, explicitWorktree, claimCheckout } = prep;
  const { prompt, storedPrompt, systemPrompt, selectedModel, taskEffort, executionAttribution, localPromptBudget, leanMode, injectedMemories, mergesOwnPr } = runtime;

  const executionMode = resolveExecutionMode({ spawnHeadless, useRunner: dispatchUseRunner });
  const sourceWorkspace = claimCheckout ? claimCheckout.repoPath : worktreeInfo
    ? (task.metadata?.app ? await getAppWorkspace(task.metadata.app) : ROOT_DIR)
    : null;
  const prOpenedBy = promptOpensOwnPr(task, {
    providerType: provider.type,
    providerId: provider.id,
    providerCommand: provider.command,
    leanMode,
    worktreeInfo,
  });
  const claimFlowTask = isClaimFlowTask(task);
  const [forgeTarget, primaryCheckoutBaseline, auditSourceEvidence] = await Promise.all([
    task.metadata?.contributionExecution
      ? import('./upstreamContributionDelivery.js').then(async ({ verifyQueuedContributionTarget }) =>
        verifyQueuedContributionTarget(await getAppById(task.metadata.app), task.metadata, workspacePath)).then(target => target.upstream)
      : resolvedApp
        ? resolveAppForgeTarget(resolvedApp, { repoPath: workspacePath, ...(claimFlowTask && resolvedApp.contributionMode === 'upstream' ? { purpose: 'issue' } : {}) }).then(r => r.target)
        : resolveRepoForgeTarget(workspacePath),
    sourceWorkspace ? capturePrimaryCheckoutState(sourceWorkspace) : null,
    isAuditTaskType(resolveTaskHookType(task)) ? captureAuditSourceEvidence(workspacePath) : null,
  ]);
  let systemPromptFile = null;
  const agentDir = join(AGENTS_DIR, agentId);
  // A preparation that straddled SIGTERM must not write a durable owner the
  // shutdown marker never saw: the next boot would charge it as a genuine
  // orphan (#14170). The task stays pending; cleanup releases claim and tree.
  if (isHostShuttingDown()) {
    if (isStitchEvaluationTask(task)) return { exit: { value: await context.blockAndBail({
      reason: 'PortOS shut down before the Stitch evaluator launched.', category: 'stitch-evaluation-interrupted',
      expectedDispatch: { status: d.expectedDispatchStatus, metadata: d.expectedDispatchMetadata },
    }) } };
    await context.cleanupOnError('PortOS is shutting down');
    return { exit: { value: null } };
  }
  const { runId } = await withBackupAssetPublication(async () => {
    if (!existsSync(agentDir)) {
      await ensureDir(agentDir);
    }
    await writeFileGuarded(join(agentDir, 'prompt.txt'), storedPrompt);
    if (systemPrompt) {
      systemPromptFile = join(agentDir, 'system-prompt.md');
      await writeFileGuarded(systemPromptFile, systemPrompt);
    }
    const { runId } = await createAgentRun({
      agentId,
      task,
      model: selectedModel,
      effort: taskEffort,
      provider,
      workspacePath,
      appName: resolvedAppName,
      injectedMemories,
      dependencyState: runtime.dependencyState,
      executionOptions: executionAttribution,
    });
    await registerAgent(agentId, task.id, { ...buildAgentRegistration({
      task,
      provider,
      instanceId,
      workspacePath,
      sourceWorkspace,
      repoIssueUrl: repoIssueUrlBase(forgeTarget),
      primaryCheckoutBaseline,
      auditSourceEvidence,
      worktreeInfo,
      explicitWorktree,
      jiraBranchName,
      providerEndpoint: providerBaseUrl(provider),
      localPromptBudget,
      leanMode,
      prOpenedBy,
      // Same decision that put merge admission in the prompt (#11435).
      mergesOwnPr,
      claimFlowTask,
      privacyFactsIncluded: storedPrompt !== prompt,
      selectedModel,
      effort: taskEffort,
      modelSelection,
      providerNote,
      runId,
      dispatchUseRunner,
      executionMode,
      publicReviewPosture,
      resolvedAppName,
      injectedMemories,
    }), ...(runtime.codexArchiveBinding && { codexArchiveBinding: runtime.codexArchiveBinding }),
    ...(runtime.blenderReadiness && { blenderReadiness: runtime.blenderReadiness }) });
    return { runId };
  });
  context.registeredRunId = runId;

  if (claimCheckout) {
    // The run now exists to own the checkout PortOS cut for it. Binding it is
    // what the agent-cut flow does after `git worktree add`: it settles the
    // pinned selection and records the checkout's physical generation.
    const bound = await updateClaimOwnership({ agentId, action: 'bind', branch: claimCheckout.branchName })
      .catch(error => ({ bound: false, reason: error.message }));
    // A cleanup can retire a leftover checkout between the takeover check and
    // this binding. From here on the binding protects it.
    if (bound?.bound === true && claimCheckout.takeover && !await claimCheckoutIntact(claimCheckout)) {
      Object.assign(bound, { bound: false, reason: 'the checkout changed before launch' });
    }
    if (bound?.bound !== true) {
      return { exit: { value: await context.blockAndBail({
        reason: `PortOS could not bind its claim checkout ${claimCheckout.branchName} to this run (${bound?.reason || 'unreadable response'}); ${claimCheckout.takeover ? 'the earlier work was kept' : 'the unused checkout was removed'}.`,
        category: 'worktree-failed',
      }) } };
    }
    const issueNumber = claimCheckout.branchName.replace(/^claim\/issue-/, '');
    const { markAppIssueClaimed } = await import('../appIssues.js');
    const inboxIssue = task.metadata?.githubIssueClaim;
    const inboxOptions = inboxIssue ? { inboxIssue, inboxEnv: d.notificationAuth.env } : {};
    if (resolvedApp.contributionMode === 'upstream') {
      try {
        await markAppIssueClaimed(resolvedApp, issueNumber, {
          ...inboxOptions,
          expectedContributionTarget: task.metadata.contributionTargetAtQueue,
          persistUpstreamReceipt: async receipt => {
            if (!await updateAgent(agentId, { metadata: { upstreamClaimReceipt: receipt } })) throw new Error('Could not persist upstream claim ownership');
            context.upstreamClaim = { app: resolvedApp, issueNumber, receipt, inboxOptions };
          },
        });
      } catch (error) {
        return { exit: { value: await context.blockAndBail({
          reason: `Upstream claim could not be verified: ${error.message}`,
          category: error.code === 'UPSTREAM_SCREEN_HELD' ? UPSTREAM_SCREEN_BLOCKED_CATEGORY : 'worktree-failed',
        }) } };
      }
    } else {
      await (inboxIssue ? markAppIssueClaimed(resolvedApp, issueNumber, inboxOptions)
        : markAppIssueClaimed(resolvedApp, issueNumber)).catch(error => {
        emitLog('warn', `⚠️ Claim markers for issue ${issueNumber} were not set: ${error.message}`, { agentId, taskId: task.id });
      });
    }
  }

  emitLog('info', `Agent ${agentId} initializing...${worktreeInfo ? ' (worktree)' : ''}${claimCheckout ? ` (claim checkout ${claimCheckout.branchName})` : ''}${jiraBranchName ? ` (JIRA: ${jiraTicket?.ticketId})` : ''}`, { agentId, taskId: task.id });
  return { runId, systemPromptFile, agentDir, prOpenedBy, executionMode };
}

// Marks the task in_progress through the optimistic CAS. A miss keeps the
// registered owner and checkout (held for revalidation) rather than releasing.
async function persistInProgressDispatch(d, prep) {
  const { context, instanceId, expectedDispatchStatus, expectedDispatchMetadata } = d;
  const { task, agentId } = context;
  const newSpawnCount = (Number(task.metadata?.totalSpawnCount) || 0) + 1;
  const updateResult = await updateTask(task.id, {
    status: 'in_progress',
    metadata: {
      ...task.metadata,
      // A metadata patch merges into the stored row. Explicitly clear a
      // legacy pipeline instead of allowing it to reappear after normalization.
      ...(isStitchEvaluationTask(task) && Object.hasOwn(expectedDispatchMetadata, 'pipeline') ? { pipeline: undefined } : {}),
      totalSpawnCount: newSpawnCount,
      lastSpawnedAt: new Date().toISOString(),
      ...buildClaim(instanceId),
    },
  }, task.taskType || 'user', { expectedStatus: expectedDispatchStatus, expectedTask: { metadata: expectedDispatchMetadata } })
    .catch(err => {
      console.error(`❌ Failed to mark task ${task.id} as in_progress: ${err.message}`);
      return null;
    });
  if (updateResult?.error) {
    if (!isExpectedUnpersistedMiss(task, updateResult.error)) emitLog('warn', `⚠️ in_progress claim for task ${task.id} returned an error (taskType=${task.taskType}): ${updateResult.error}`, { taskId: task.id, error: updateResult.error });
  }
  const holdUnpersistedDispatch = async reason => {
    // A registered owner and prepared checkout now exist. A failed CAS is
    // not authority to release a possibly changed claim or discard work.
    context.claimAcquired = false;
    context.stitchOwnershipLost = true;
    await context.releaseStitchPromptClaim?.();
    context.spawnWorktree = null;
    context.spawnClaimCheckout = null;
    await context.cleanupOnError(reason);
    // Unlike a coding claim, this evaluator has only a disposable scratch
    // directory and no child process or checkout to preserve. Close its own
    // registered run on a CAS miss without modifying the changed task row.
    if (isStitchEvaluationTask(task)) await context.retireRegisteredRun(reason);
    return { exit: { value: null } };
  };
  if (updateResult?.statusChanged || (updateResult?.error
    && (prep.cleanupReviewPinConsumed || !isExpectedUnpersistedMiss(task, updateResult.error)))) {
    return holdUnpersistedDispatch(prep.cleanupReviewPinConsumed
      ? 'Failed to persist reviewed-head launch admission; retained checkout requires revalidation'
      : 'Failed to persist task dispatch; task or ownership changed');
  }
  if (!updateResult) {
    return holdUnpersistedDispatch('Failed to update task status');
  }

  // Completion and its retry decision must see the dispatch that was actually
  // persisted, including the incremented spawn count. Passing the pre-claim
  // task lets finalization write the previous count back and refund a spawn.
  // Unpersisted scheduled jobs retain their original task on the expected miss.
  const dispatchedTask = !updateResult.error && !updateResult.statusChanged && updateResult.id === task.id && updateResult.metadata
    ? { ...task, ...updateResult, taskType: task.taskType || 'user' } : task;
  if (isStitchEvaluationTask(task) && dispatchedTask !== task) context.stitchExpectedDispatch = { status: dispatchedTask.status, metadata: dispatchedTask.metadata };
  if (!updateResult.error && !updateResult.statusChanged) await bindCompletionTaskDispatch(agentId, dispatchedTask,
    { ...task, status: expectedDispatchStatus, metadata: expectedDispatchMetadata });

  if (task.metadata?.autonomousJob && task.metadata?.jobId) {
    // Leave workspace prep's Git scope so re-arming the job's next timer does
    // not capture a lifetime that closes as soon as dispatch returns.
    outsideGitMutationLifetime(() => cosEvents.emit('job:spawned', { jobId: task.metadata.jobId }));
  }
  return { dispatchedTask };
}

// Builds the CLI/TUI config, records attribution and hands the process to the
// TUI, runner or direct spawner. `handedOff` flips immediately before launch.
async function launchPreparedAgent(d, prep, runtime, registered, dispatchedTask) {
  const { context, config, provider, publicReview, executionProfile, spawnHeadless, dispatchUseRunner, spawnViaRunner } = d;
  const { task, agentId } = context;
  const { workspacePath, worktreeInfo } = prep;
  const { prompt, storedPrompt, runProvider, selectedModel, taskEffort, executionAttribution, leanMode } = runtime;
  const { runId, systemPromptFile, agentDir, prOpenedBy, executionMode } = registered;

  const cliSettingsEnv = !publicReview && isClaudeCliProvider(provider)
    ? await getClaudeSettingsEnv()
    : {};
  const maxConcurrentThreads = cloudSwarmThreadCapacity(runProvider, task.metadata?.swarmCount);
  const safetyProfile = publicReview ? executionProfile : null;
  // Managed workflows (including delegated slashdo commands) use the pinned
  // PortOS bundle and have no need for model discovery of an installed copy.
  const command = runProvider.command || (spawnHeadless ? 'claude' : inferTuiCommand(runProvider.id));
  const launchProvider = !publicReview && !leanMode && isClaudeCommand(command)
    ? { ...runProvider, args: await managedClaudeSlashdoArgs(runProvider.args, {
      workspaceDir: workspacePath,
      configDir: runProvider.envVars?.CLAUDE_CONFIG_DIR,
    }) }
    : runProvider;
  const cliConfig = !spawnHeadless
    ? buildTuiSpawnConfig(launchProvider, selectedModel, { systemPromptFile, effort: taskEffort, maxConcurrentThreads, safetyProfile, permissionRequests: !leanMode })
    : buildCliSpawnConfig(launchProvider, selectedModel, cliSettingsEnv, { systemPromptFile, effort: taskEffort, maxConcurrentThreads, safetyProfile });
  const securityScanGrant = dispatchUseRunner && resolveTaskHookType(task) === 'security' && isCodexProvider(runProvider)
    ? securityScanGrantFromArgs(cliConfig.args)
    : null;
  if (executionAttribution) await updateAgent(agentId, { metadata: { executionOptions: executionAttribution } });
  if (securityScanGrant) await updateAgent(agentId, { metadata: { securityScanGrant, taskAnalysisType: 'security' } });

  emitLog('success', `Spawning agent for task ${task.id}`, {
    agentId,
    model: selectedModel,
    mode: executionMode,
    cli: cliConfig.command,
    worktree: !!worktreeInfo,
  });

  context.handedOff = true;
  const startedAt = Date.now();
  const claimProject = shouldGroupCodexClaim(d, prep, runProvider);
  let launched;
  if (!spawnHeadless) {
    launched = await spawnTuiAgent({
      agentId,
      task: dispatchedTask,
      prompt,
      // The archived brief is not interchangeable with a redacted live prompt.
      exactStoredPrompt: storedPrompt === prompt,
      workspacePath,
      model: selectedModel,
      provider: runProvider,
      runId,
      tuiConfig: cliConfig,
      agentDir,
      leanMode,
      prOpenedBy,
      useDurableRunner: dispatchUseRunner,
      safetyProfile,
      securityScanGrant,
      stallNudgeIdleMinutes: config?.stallNudgeIdleMinutes,
    });
  } else if (dispatchUseRunner) {
    launched = await spawnViaRunner(agentId, dispatchedTask, { prompt, workspacePath, model: selectedModel, provider: runProvider, runId, cliConfig, securityScanGrant });
  } else {
    launched = await spawnDirectly({
      agentId,
      task: dispatchedTask,
      prompt,
      workspacePath,
      model: selectedModel,
      provider: runProvider,
      runId,
      cliConfig,
      agentDir,
      prOpenedBy,
      safetyProfile,
    });
  }
  if (launched && d.publicReviewNoTools) {
    await import('../reviewInfrastructureFailure.js')
      .then(({ clearReviewInfrastructureIncidents }) => clearReviewInfrastructureIncidents('public-review', dispatchedTask.metadata?.app))
      .catch(() => emitLog('warn', 'Could not clear public review stage incident', { taskId: dispatchedTask.id }));
  }
  if (launched && claimProject) {
    // Sidebar grouping is best-effort metadata. Never block, retry or move the
    // claim itself if the installed Codex does not yet support the project API.
    void import('../codexAppServer.js')
      .then(({ groupCodexIssueClaim }) => groupCodexIssueClaim({
        ...claimProject, startedAt, sourceKind: spawnHeadless ? 'exec' : 'cli',
      }))
      .catch(error => emitLog('info', `Codex claim grouping skipped for ${agentId}: ${error.message}`, { agentId, taskId: dispatchedTask.id }));
  }
  return launched;
}

function shouldGroupCodexClaim(d, prep, provider) {
  if (d.publicReview || !isCodexProvider(provider) || !prep.claimCheckout || !prep.resolvedAppName) return null;
  // The local app server operates on PortOS's inherited Codex home only.
  // Never search a different profile's threads by changing auth/config.
  if (provider.envVars?.CODEX_HOME !== undefined && provider.envVars.CODEX_HOME !== process.env.CODEX_HOME) return null;
  return { repoPath: prep.claimCheckout.repoPath, workspacePath: prep.workspacePath, appName: prep.resolvedAppName };
}
