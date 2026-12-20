/**
 * Agent CLI Spawning
 *
 * Handles building spawn configurations, stream-json parsing, tool input
 * summarization, and Claude settings env injection for agent processes.
 */

import { resolveSplashHarnessContext } from '../../lib/splashHarnessLaunch.js';
import { prepareAgentLaunch, spawnPreparedAgent } from '../../lib/windowsAgentProcess.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { isPrivateSecurityTask } from '../../lib/privateSecurityPolicy.js';

import { existsSync } from 'fs';
import { spawn } from '../../lib/childProcess.js';
import { cosEvents, emitLog } from '../cos/cosEvents.js';
// The DEFINING module, not a barrel (#3450) — see the note in
// `agentManagement.js`. This module is a LEAF that `agentLifecycle.js` imports,
// which puts it inside the facade's closure, so the facade is out of reach here.
import { updateAgent, completeAgent } from '../cos/cosAgentLifecycle.js';
import { analyzeAgentFailureOnResidue } from './agentFailureClass.js';
import { completeAgentRun } from './agentRunTracking.js';
import { finalizeAgent } from './agentFinalization.js';
import { runSpawnerCompletionCleanup } from './agentCompletionCleanup.js';
import { finalizeAgentRunCommon } from './agentRunFinalize.js';
import { activeAgents, pausedAgents, consumePausedAgentExit, registerSpawnedAgent, unregisterSpawnedAgent } from './agentState.js';
import { PATHS } from '../../lib/fileUtils.js';
import { getClaudeSettingsEnv } from '../../lib/claudeSettingsEnv.js';
import { createCliOutputPipeline } from './agentCliOutputStream.js';
import { PROVIDER_TYPES } from '../../lib/aiToolkit/constants.js';
import { prepareCliPrompt } from '../../lib/cliProviderArgs.js';
// buildCliSpawnConfig's per-vendor argv construction dispatches through the
// PROVIDER_VENDORS registry (#3618) instead of a hand-rolled per-vendor
// if-chain — see providerVendors.js for the vendor rows.
import { buildVendorSpawnConfig } from '../../lib/provider/providerVendors.js';
import { resolveCliModel, providerSuppliesGithubToken, isOllamaClaudeProvider } from '../../lib/provider/providerModels.js';
import { resolveForgeTokenEnv } from '../forgeAuth.js';
import { recordRunCommitterEmail } from './agentRunIdentity.js';
import { resolveAgentCliCwd } from '../../lib/spawnCwd.js';
import { prepareCliSpawn, killProcessTree, guardChildStdin, deliverChildStdin, pendingWindowsProcessTreeExit } from '../../lib/bufferedSpawn.js';
import { buildCliChildEnv } from '../../lib/cliChildEnv.js';
import { applyCredentialBootstrap, needsProcessGroup, trackDetachedGroup } from '../../lib/credentialBootstrap.js';
import { resolvePrOwnership } from '../../lib/slashdoInvocation.js';
import { doneSentinelPath } from '../../lib/agent/agentSentinel.js';
import { isHostShuttingDown, HOST_SHUTDOWN_REASON } from '../../lib/hostShutdown.js';
import { beginOllamaAgentWork, ensureOllamaAgentContext } from '../ollamaAgentContext.js';
import { isOllamaBackedProvider } from '../provider/providers.js';
import { isPublicReviewRestrictedProfile } from '../../lib/agent/agentExecutionProfiles.js';

const _AGENTS_DIR = PATHS.cosAgents;
const FALLBACK_KILL_GRACE_MS = 5000;

/**
 * Build spawn command and arguments for a CLI provider.
 * Returns { command, args, stdinMode } based on provider type.
 *
 * `settingsEnv` is the `~/.claude/settings.json` env block (from
 * `getClaudeSettingsEnv()`). It MUST be folded into the Bedrock-mapping env
 * because that is how a Bedrock host commonly supplies `CLAUDE_CODE_USE_BEDROCK`
 * to the spawned child (see the spawn env below at the `claudeSettingsEnv`
 * merge) — without it, a settings-only Bedrock box would map against an env
 * missing the flag and still emit a bare, Bedrock-invalid `--model`.
 *
 * Per-vendor argv construction is dispatched through the PROVIDER_VENDORS
 * registry (#3618) — see providerVendors.js for each vendor's `spawnArgs` row
 * and the file header on the (preserved, not silently "fixed") asymmetries vs
 * `buildCliArgs` (e.g. codex never forwards `provider.args` here, and there is
 * no gemini-cli row so a legacy gemini-cli provider falls through to claude's
 * default, exactly as before this registry existed).
 */
export function buildCliSpawnConfig(provider, model, settingsEnv = {}, {
  systemPromptFile = null,
  effort = null,
  maxConcurrentThreads = null,
  safetyProfile = null,
} = {}) {
  // Configured-default sentinels (Codex / Antigravity / Grok Build) → null so
  // the CLI uses its own default without a --model flag.
  const effectiveModel = resolveCliModel(model);
  return buildVendorSpawnConfig(provider, {
    managedTask: true,
    effectiveModel,
    effort,
    maxConcurrentThreads,
    systemPromptFile,
    settingsEnv,
    safetyProfile,
  });
}

/**
 * Check if a provider is a Claude CLI provider that needs settings.json env injection.
 */
export const isClaudeCliProvider = (provider) =>
  provider?.type === PROVIDER_TYPES.CLI && (provider.id === 'claude-code' || provider.id === 'claude-code-bedrock');

/**
 * Check if a provider is a TUI-backed agent provider (Claude Code, Codex,
 * Antigravity, etc. that run in a PTY). Used by callers that need to branch
 * between headless CLI/API runs and TUI shell sessions.
 */
export { isTuiProvider } from '../../lib/provider/providerTypes.js';
export { getClaudeSettingsEnv };

/**
 * What went wrong with a direct-CLI run, or `null` when there is nothing to
 * analyze — a successful run, or a private security assessment whose transcript
 * must not be read (its findings stay in the local assessment archive).
 *
 * The raw stream buffer is analyzed together with the display buffer: the raw
 * stream still carries the full stream-json payload, error details included,
 * and the display buffer keeps stderr diagnostics the stream never saw. A fallback signal the
 * run already raised (a usage-limit hit, say) outranks a keyword sweep.
 */
async function resolveCliErrorAnalysis({ finalSuccess, task, model, rawStreamBuffer, outputBuffer, immediateFallbackAnalysis }) {
  if (finalSuccess || isPrivateSecurityTask(task)) return null;
  return immediateFallbackAnalysis || analyzeAgentFailureOnResidue(rawStreamBuffer ? `${rawStreamBuffer}\n${outputBuffer}` : outputBuffer, task, model);
}



/**
 * Everything spawnDirectly needs before the child process can start: cwd, Ollama
 * daemon context, the layered child env, per-provider prompt delivery,
 * credential-bootstrap and private-security wrapping, and the Windows shim
 * launch. Returns `null` when a private assessment could not be isolated — the
 * run has already been finalized as a failed spawn in that case.
 */
async function prepareDirectCliLaunch({ agentId, task, prompt, workspacePath, model, provider, runId, cliConfig, safetyProfile }) {
  // CD no-worktree tasks get an isolated scratch cwd so native AGENTS.md
  // discovery cannot reach the PortOS repo tree (#4650). Everyone else keeps
  // workspacePath, falling back to the repo root when it was omitted.
  const cwd = resolveAgentCliCwd({ workspacePath, fallbackRoot: PATHS.root, task, agentId });

  // Direct CLI agents bypass runner.js, so their Ollama-backed harnesses need
  // the same daemon context preparation as runner and TUI launches. This is
  // deliberately before spawn: a per-request window cannot reach a CLI that
  // talks to Ollama on its own.
  const ollamaContext = isOllamaBackedProvider(provider)
    ? await ensureOllamaAgentContext(provider, { model })
    : null;
  if (ollamaContext?.warning) {
    emitLog('warn', `Agent ${agentId} Ollama context preparation: ${ollamaContext.warning}`, {
      agentId,
      taskId: task.id,
    });
  }

  // Two independent async env lookups, resolved together: Claude's
  // ~/.claude/settings.json Bedrock config (CLAUDE_CODE_USE_BEDROCK, AWS_PROFILE,
  // etc., present even if PM2 lacks them) and the repo-owner-pinned GH_TOKEN
  // (so the agent's own `gh pr create` auths as the right account — see
  // resolveForgeTokenEnv; `{}` when there's no owner match). Skip the token probe
  // entirely when the provider supplies its own GH_TOKEN/GITHUB_TOKEN so its
  // explicit credential wins (gh prefers GH_TOKEN, so injecting one would shadow a
  // provider GITHUB_TOKEN).
  // A third rides alongside: the loopback PortOS session token this agent's own
  // `curl` snippets need when the install has an instance password set (see
  // agentApiAuth.js). It is `{}` when auth is off, and never resolved for a
  // public-content stage.
  const [claudeSettingsEnv, forgeTokenEnv, agentApiEnv] = isPublicReviewRestrictedProfile(safetyProfile)
    ? [{}, {}, {}]
    : await Promise.all([
      isClaudeCliProvider(provider) ? getClaudeSettingsEnv() : Promise.resolve({}),
      providerSuppliesGithubToken(provider) ? Promise.resolve({}) : resolveForgeTokenEnv(cwd),
      // Deferred, not a static import: `agentApiAuth.js` pulls the auth/session
      // subtree, and this module is reached by enough of the suite that the eager
      // edge added ~190 static module instantiations — over the budget
      // `lib/importScoping.test.js` holds. The sibling TUI and runner spawn sites
      // import it normally; almost nothing reaches those, so they cost nothing.
      import('./agentApiAuth.js').then(({ resolveAgentApiEnv }) => resolveAgentApiEnv({ safetyProfile })),
    ]);

  // Shared composition (provider.envVars + OpenCode models map + PWD pin +
  // CLAUDECODE strip) — see buildCliChildEnv. forgeTokenEnv/claudeSettingsEnv go
  // in `before` so they sit UNDER provider.envVars and an explicit provider
  // GH_TOKEN override still wins. `guard: true` prepends the pm2 shim onto the
  // final PATH so a `--dangerously-skip-permissions` agent can't `pm2 kill` the
  // shared daemon.
  const childEnv = buildCliChildEnv({
    before: { ...forgeTokenEnv, ...claudeSettingsEnv, ...agentApiEnv },
    provider: await resolveSplashHarnessContext(provider, model),
    model,
    cwd,
    guard: true,
    safetyProfile,
  });
  await recordRunCommitterEmail(agentId, childEnv);

  // Resolve a bare npm-installed CLI (a .cmd/.bat shim on Windows) to its real
  // path and wrap a shim as `cmd.exe /c <path>` so a shell:false launch
  // can launch it — without this Windows can't find e.g. `opencode.cmd` from the
  // bare name → spawn ENOENT (errno -4058) → startup-failure. Mirrors the
  // working "Run Prompt" path (server/services/runner.js); resolved against
  // childEnv so a provider PATH override is honored. See issue #2243.
  // Deliver the prompt per provider convention: antigravity as the --print
  // VALUE and kimi as the --prompt VALUE (no stdin); grok's `--prompt-file
  // /dev/stdin` via stdin (POSIX) / temp file (Windows); every other provider via
  // stdin (writePromptToStdin=true).
  const { args: deliveredArgs, useStdin: writePromptToStdin, cleanup: cleanupPromptFile } = prepareCliPrompt(cliConfig.command, cliConfig.args, prompt, { cwd });
  // A credential-bootstrap-configured provider spawns its bootstrap CLI in
  // front of the harness instead of the harness directly — see
  // credentialBootstrap.js. Applied AFTER prepareCliPrompt, which still keys
  // prompt-delivery convention off the harness's own command — and never under
  // a public-review `safetyProfile`, whose enforced recipe is the sandbox.
  const { command: bootstrappedCommand, args: bootstrappedArgs, wrapped } = applyCredentialBootstrap(provider, cliConfig.command, deliveredArgs, { safetyProfile });
  // A bootstrap-wrapped child is the WRAPPER supervising the harness, so every
  // stop/timeout/cancel for this agent must signal the whole process group —
  // here, and in agentManagement's pause/terminate/force-kill, which reads the
  // flag back off the activeAgents entry (#7496). The private-security
  // sandbox wrap below is likewise a supervising parent, so it keeps the flag.
  const processGroup = needsProcessGroup(wrapped);
  const preparedSpawn = prepareCliSpawn(bootstrappedCommand, bootstrappedArgs, childEnv);
  const isolatedSpawn = isPrivateSecurityTask(task)
    ? await import('../../lib/privateSecuritySandbox.js')
      .then(({ preparePrivateSecuritySpawn }) => preparePrivateSecuritySpawn({ ...preparedSpawn, env: childEnv, cwd, provider }))
      .catch(async () => {
        // No child exists yet, so no error/close listener can finish this run.
        // Keep sandbox paths out of shared diagnostics and fail closed locally.
        const message = 'Private assessment could not prepare its isolated local harness. Verify the CLI and macOS sandbox, then retry.';
        cleanupPromptFile();
        await finalizeAgent({
          agentId, task, runId, providerId: provider.id, success: false, exitCode: 1,
          duration: 0, outputBuffer: '', workspacePath, prExpected: false,
          error: message, completionReason: 'spawn-error',
          errorAnalysis: { category: 'actionable', error: message, suggestedFix: message },
        });
        cosEvents.emit('agent:error', { agentId, taskId: task.id, error: message });
        return null;
      })
    : { ...preparedSpawn, env: childEnv };
  if (!isolatedSpawn) return null;
  const launch = await prepareAgentLaunch(agentId, isolatedSpawn.command, isolatedSpawn.args, { cwd, env: isolatedSpawn.env });
  return { launch, env: isolatedSpawn.env, cwd, processGroup, cleanupPromptFile, writePromptToStdin, ollamaContext };
}

/**
 * The child failed to start (or errored). Runs outside the request lifecycle —
 * an uncaught throw from the awaited completeAgent/completeAgentRun would crash
 * the process, so the whole body is guarded.
 */
async function handleDirectCliSpawnError(ctx, err) {
  const { agentId, task, runId, claudeProcess, pipeline, initializationTimeout, cleanupPromptFile } = ctx;
  try {
    clearTimeout(initializationTimeout);
    cleanupPromptFile();
    console.error(`❌ Agent ${agentId} spawn error: ${err.message}`);
    pipeline.push(`❌ Agent ${agentId} spawn error: ${err.message}`);

    const agentDataErr = activeAgents.get(agentId);
    if (agentDataErr?.killTimer) {
      clearTimeout(agentDataErr.killTimer);
      agentDataErr.killTimer = null;
    }

    cosEvents.emit('agent:error', { agentId, error: err.message });
    // Drain queued transcript writes before flushing the batcher + recording
    // the run so outputBuffer reflects everything that streamed (#2384).
    await pipeline.flushOutput();
    await completeAgent(agentId, { success: false, error: err.message });
    await completeAgentRun(runId, isPrivateSecurityTask(task) ? 'Private security assessment failed; inspect its local assessment archive.' : pipeline.snapshot().outputBuffer, 1, 0, { message: err.message, category: 'spawn-error' });
    unregisterSpawnedAgent(claudeProcess.pid);
    activeAgents.delete(agentId);
    if (!claudeProcess.pid) await maintenance.finishResource('agent', agentId);
  } catch (handlerErr) {
    maintenance.markResourceUnsettled('agent', agentId);
    console.error(`❌ Agent ${agentId} error handler failed: ${handlerErr.message}`);
    activeAgents.delete(agentId);
  }
}

/**
 * The close handler threw — outside any request lifecycle, so nothing above
 * will catch it and the process now SURVIVES rather than restarting. Leave
 * nothing held: free a lane the throw beat, and persist a terminal record so
 * the agent/run aren't stuck `running` with no live process to finish them.
 *
 * A paused agent was already persisted + lane-released by `markAgentPaused`, so
 * it gets ONLY the in-memory cleanup — finalizing it as failed here would
 * overwrite the paused state and break a later resume.
 *
 * Each persistence call is guarded on its own so a failure can't re-crash.
 */
async function recoverFromCloseHandlerFailure(ctx, handlerErr) {
  const { agentId, task, runId, claudeProcess, pipeline } = ctx;
  console.error(`❌ Agent ${agentId} close handler error: ${handlerErr.message}`);
  if (pausedAgents.has(agentId)) {
    consumePausedAgentExit(agentId);
    unregisterSpawnedAgent(claudeProcess.pid);
    activeAgents.delete(agentId);
    return;
  }
  try {
    await completeAgent(agentId, { success: false, error: `Close handler error: ${handlerErr.message}` });
  } catch (completeErr) {
    console.error(`❌ Agent ${agentId} completeAgent failed during recovery: ${completeErr.message}`);
  }
  try {
    await completeAgentRun(runId, isPrivateSecurityTask(task) ? 'Private security assessment failed; inspect its local assessment archive.' : pipeline.snapshot().outputBuffer, 1, 0, { message: handlerErr.message, category: 'close-handler-error' });
  } catch (runErr) {
    console.error(`❌ Agent ${agentId} completeAgentRun failed during recovery: ${runErr.message}`);
  }
  unregisterSpawnedAgent(claudeProcess.pid);
  activeAgents.delete(agentId);
}

/**
 * Finalize a direct-CLI run on the child's `close`. Runs outside the request
 * lifecycle — a throw from the batcher flush, analyzeAgentFailure or
 * finalizeAgent would re-escape this async handler as an unhandled rejection
 * and crash the process. The inner try/finally only covers finalizeAgent's
 * cleanup; this outer guard is the crash net.
 */
async function handleDirectCliClose(ctx, code) {
  const { agentId, task, runId, model, provider, prOpenedBy, cwd, claudeProcess, pipeline, initializationTimeout, cleanupPromptFile } = ctx;
  try {
    clearTimeout(initializationTimeout);
    cleanupPromptFile();
    const success = code === 0;
    const agentData = activeAgents.get(agentId);
    const duration = Date.now() - (agentData?.startedAt || Date.now());

    // If pauseAgent or killAgent scheduled a SIGKILL fallback, the process exited
    // before it fired — clear it so we don't leak the timer.
    if (agentData?.killTimer) {
      clearTimeout(agentData.killTimer);
      agentData.killTimer = null;
    }

    // This run's own sentinel (see doneSentinelName) — a worktree-less agent
    // shares its workspace and must not read a sibling's signal as its own.
    const sentinelPath = doneSentinelPath(cwd, agentId);
    const completionSentinelPresent = !!sentinelPath && existsSync(sentinelPath);
    // A mid-stream fallback signal (e.g. usage-limit hit) kills the CLI; if it
    // races to exit 0, don't record success or the fallback/retry never fires.
    // A completion sentinel written before host shutdown is also authoritative:
    // TreeKill may surface its otherwise-completed child with a null exit code.
    const completedBeforeHostShutdown = isHostShuttingDown() && completionSentinelPresent;
    const rawSuccess = (success || completedBeforeHostShutdown) && !pipeline.snapshot().immediateFallbackAnalysis;

    // Drain queued writes, flush the parser tails and persist output.txt BEFORE
    // finalize and before any early return (a still-pending stdout/stderr write
    // would otherwise land after the terminal record or clobber the final output).
    const treeExit = pendingWindowsProcessTreeExit(claudeProcess);
    await pipeline.finish();
    if (treeExit) await treeExit;

    // The teardown both in-process spawners share: paused early return, then
    // the host-shutdown abandon gate, the user-termination consume, the
    // final success/error derivation.
    // The transcript is already flushed and output.txt written above, so every
    // early-out below still leaves a complete record. See agentRunFinalize.js.
    const finalizeOutcome = finalizeAgentRunCommon({
      agentId,
      agentData,
      success: rawSuccess,
      error: null,
      sentinelPresent: completionSentinelPresent,
    });

    if (finalizeOutcome.outcome === 'paused') { await maintenance.finishResource('agent', agentId); return; }

    if (finalizeOutcome.outcome === 'abandoned') {
      pipeline.push('🛑 PortOS restarted while this agent was running — the run was interrupted, not completed. Its worktree is preserved and the task will resume.');
      emitLog('info', `Agent ${agentId} interrupted by a PortOS host restart — preserved for resume`, { agentId, phase: 'interrupted' });
      await Promise.all([
        pipeline.flushBatcher().catch(() => {}),
        updateAgent(agentId, { metadata: { phase: 'interrupted', interruptedBy: HOST_SHUTDOWN_REASON } })
          .catch(err => emitLog('warn', `Could not mark agent ${agentId} interrupted: ${err.message}`, { agentId })),
      ]);
      // activeAgents entry left in place — the shutdown handler reads that map
      // to name the agents in the host-shutdown marker.
      return;
    }

    const { finalSuccess, finalError, terminatedByUser } = finalizeOutcome;
    const { outputBuffer, rawStreamBuffer, immediateFallbackAnalysis, finalSummary } = pipeline.snapshot();

    const errorAnalysis = await resolveCliErrorAnalysis({
      finalSuccess, task, model, rawStreamBuffer, outputBuffer, immediateFallbackAnalysis,
    });

    // Every CLI agent that is a real coding harness drives its own push → PR →
    // review → merge (#3733): a slashdo-capable Claude runs `/simplify` +
    // `/do:pr`, codex/grok/agy/OpenCode run the plain `git`/`gh` equivalent from
    // the same prompt (see buildCliCompletionSection in agentPromptBuilder.js).
    // Resolved from the live provider descriptor — the same reading the TUI
    // path takes up front — so PortOS doesn't double-fire push+PR creation; see
    // `resolvePrOwnership` for why finalize's `prClaimExpected` and cleanup's
    // `agentOpensOwnPr` are two predicates (#3358).
    const prOwnership = resolvePrOwnership({
      task,
      persistedPrOpenedBy: prOpenedBy,
      providerId: provider?.id,
      providerCommand: provider?.command,
      leanMode: isOllamaClaudeProvider(provider),
    });
    // Whether finalize's check ACTUALLY produced a forge answer (filled in from
    // its return below) — not the same question as whether one was expected.
    // Finalize substitutes `{ok:true}` for a user-terminated run and for a check
    // that threw, and a throw from finalize skips the assignment entirely; in all
    // three cases nothing was verified, so cleanup must ask rather than stand down.
    let prClaimVerified = false;
    let branchProvenEmpty = false;

    // try/finally so a throw from finalizeAgent still runs the local cleanup
    // (the shared completion dispatch, pid unregister, activeAgents delete).
    // A PR-claim downgrade must reach cleanup, or a run that opened no PR is
    // cleaned up as a success and loses its retry state (#3358).
    let cleanupSuccess = finalSuccess;
    try {
      const finalized = await finalizeAgent({
        agentId,
        task,
        runId: agentData?.runId || runId,
        providerId: agentData?.providerId || provider.id,
        success: finalSuccess,
        exitCode: code,
        duration,
        outputBuffer,
        finalSummary,
        errorAnalysis,
        terminatedByUser,
        error: finalError || undefined,
        completionReason: terminatedByUser ? 'user-terminated' : undefined,
        workspacePath: cwd,
        prExpected: prOwnership.prClaimExpected,
        // The run window the commit criterion is evaluated against (#3637).
        startedAt: agentData?.startedAt ?? null,
      });
      if (finalized && typeof finalized.success === 'boolean') cleanupSuccess = finalized.success;
      if (finalized?.prClaimVerified === true) prClaimVerified = true;
      if (finalized?.branchProvenEmpty === true) branchProvenEmpty = true;
    } finally {
      // Pipeline progression → worktree cleanup with the PR disposition →
      // retry-hold release, in the one owner both in-process spawners share.
      // Caught so a throw there cannot skip the in-memory teardown below — this
      // is a child 'close' handler, outside any request lifecycle.
      await runSpawnerCompletionCleanup({
        agentId,
        task,
        success: cleanupSuccess,
        prOwnership,
        prClaimVerified,
        branchProvenEmpty,
        outputBuffer,
      }).catch(err => {
        maintenance.markResourceUnsettled('agent', agentId);
        console.error(`❌ CLI completion cleanup failed for ${agentId}: ${err.message}`);
      });

      unregisterSpawnedAgent(agentData?.pid || claudeProcess.pid);
      activeAgents.delete(agentId);
      await import('./agentRepoStateVerification.js').then(module => module.resumeAgentCompletionRetirement(agentId))
        .catch(error => emitLog('warn', `Completion retirement deferred for ${agentId}: ${error.message}`, { agentId }));
    }
    maintenance.finishResource('agent', agentId);
  } catch (handlerErr) {
    maintenance.markResourceUnsettled('agent', agentId);
    await recoverFromCloseHandlerFailure(ctx, handlerErr);
  }
}

/**
 * Spawn agent directly (fallback when runner not available).
 * Completion cleanup is not injected: `runSpawnerCompletionCleanup` is imported at top level, since
 * nothing in its static closure reaches this module or agentLifecycle.js.
 */
export async function spawnDirectly({
  agentId,
  task,
  prompt,
  workspacePath,
  model,
  provider,
  runId,
  cliConfig,
  agentDir,
  prOpenedBy,
  safetyProfile = null,
}) {
  const fullCommand = `${cliConfig.command} ${cliConfig.args.join(' ')} <<< "${(task.description || '').substring(0, 100)}..."`;
  const prepared = await prepareDirectCliLaunch({ agentId, task, prompt, workspacePath, model, provider, runId, cliConfig, safetyProfile });
  if (!prepared) return null;
  const { launch, env, cwd, processGroup, cleanupPromptFile, writePromptToStdin, ollamaContext } = prepared;

  // Registered immediately before spawn (no await in between) and held for the
  // child's lifetime, so another agent's context reload waits for this harness
  // instead of restarting the daemon under it (#17341).
  const releaseOllamaWork = isOllamaBackedProvider(provider) ? await beginOllamaAgentWork(provider) : null;
  let claudeProcess;
  try {
    claudeProcess = spawnPreparedAgent(launch, spawn, {
      cwd,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
      // Never `unref()`ed — this stays an ordinary awaited child, just one in
      // its own signalable process group. See needsProcessGroup.
      detached: processGroup
    });
  } catch (err) {
    releaseOllamaWork?.();
    throw err;
  }
  // A failed spawn leaves `pid` unset and may never emit `exit`.
  if (releaseOllamaWork) {
    if (claudeProcess.pid == null) releaseOllamaWork();
    else claudeProcess.once('exit', releaseOllamaWork);
  }

  // Remember the detached group so the graceful-shutdown sweep can reach it:
  // detaching moved this child out of the server's own process group, and a
  // shutdown driven by a signal to THAT group would otherwise orphan it (#7496).
  trackDetachedGroup(claudeProcess, processGroup);

  // Every child listener is registered HERE, in the same tick as spawn(), into
  // forwarding shims that buffer until the real handlers exist further down
  // (#5791). Those handlers close over state built by the async setup that
  // follows — and that setup yields for real state-file I/O (`await
  // updateAgent(..., { pid })`), not just a microtask. A CLI that starts and
  // exits immediately (bad flag, instant auth refusal) emits its entire life
  // cycle inside that window: without the shims its stdout/stderr is lost and
  // its `close` lands on nothing, leaving the run record, the execution lane
  // and the `activeAgents` entry non-terminal until the orphan reaper notices.
  // spawn() can also hand back a handle with no pid or stdio when command
  // lookup fails, hence the optional chaining on the stream registrations.
  let handleSpawnError = null;
  let handleStdout = null;
  let handleStderr = null;
  let handleClose = null;
  let pendingSpawnError = null;
  let pendingClose = null;
  // One ordered queue for both streams: buffering them separately would lose
  // the relative order of interleaved stdout/stderr chunks in the transcript.
  const pendingChildOutput = [];
  let fallbackKillTimer = null;
  const clearFallbackKillTimer = () => {
    if (!fallbackKillTimer) return;
    clearTimeout(fallbackKillTimer);
    fallbackKillTimer = null;
  };
  claudeProcess.on('error', (err) => {
    clearFallbackKillTimer();
    if (handleSpawnError) void handleSpawnError(err);
    else pendingSpawnError = err;
  });
  claudeProcess.stdout?.on('data', (data) => {
    if (handleStdout) handleStdout(data);
    else pendingChildOutput.push({ stream: 'stdout', data });
  });
  claudeProcess.stderr?.on('data', (data) => {
    if (handleStderr) handleStderr(data);
    else pendingChildOutput.push({ stream: 'stderr', data });
  });
  claudeProcess.on('exit', clearFallbackKillTimer);
  claudeProcess.on('close', (code) => {
    clearFallbackKillTimer();
    if (handleClose) void handleClose(code);
    else pendingClose = { code };
  });
  // Same reasoning for the stdin pipe: a child that exits before reading it
  // emits EPIPE, and an unlistened stream 'error' out here would crash the
  // server. The 'error'/'exit' handlers settle the run with the real cause.
  guardChildStdin(claudeProcess);

  const spawnedPid = claudeProcess.pid;
  if (spawnedPid != null) {
    registerSpawnedAgent(spawnedPid, {
      fullCommand,
      agentId,
      providerCommand: provider.command,
      providerId: provider.id,
      providerName: provider.name,
      taskId: task.id,
      model,
      workspacePath: cwd,
      prompt: (task.description || '').substring(0, 500)
    });

    deliverChildStdin(claudeProcess, writePromptToStdin ? prompt : null, `agent ${agentId}`);

    activeAgents.set(agentId, {
      process: claudeProcess,
      // Read by agentManagement's pause/terminate/force-kill paths, which hold
      // only this entry and cannot re-derive the bootstrap wrap (#7496).
      processGroup,
      taskId: task.id,
      startedAt: Date.now(),
      runId,
      pid: spawnedPid,
      providerId: provider.id
    });

    // Store PID in persisted state for zombie detection only after spawn gave
    // us a live process identity.
    await updateAgent(agentId, { pid: spawnedPid });
  }

  const pipeline = createCliOutputPipeline({
    agentId, task, runId, provider, cliConfig, prompt, agentDir,
    isProcessStopped: () => claudeProcess.killed,
    // killProcessTree so a Windows cmd.exe-wrapped shim's real child isn't orphaned (#2243).
    stopProcess: () => {
      killProcessTree(claudeProcess, 'SIGTERM', { processGroup });
      if (fallbackKillTimer || claudeProcess.exitCode != null || claudeProcess.signalCode != null) return;
      fallbackKillTimer = setTimeout(() => {
        fallbackKillTimer = null;
        try {
          if (claudeProcess.exitCode != null || claudeProcess.signalCode != null) return;
          console.log(`⚠️ Agent ${agentId} ignored SIGTERM on fallback stop — escalating to SIGKILL`);
          killProcessTree(claudeProcess, 'SIGKILL', { processGroup });
        } catch (err) {
          console.error(`❌ Agent ${agentId} fallback SIGKILL failed: ${err.message}`);
        }
      }, FALLBACK_KILL_GRACE_MS);
      fallbackKillTimer.unref?.();
    },
  });
  if (ollamaContext?.warning) pipeline.push(ollamaContext.warning);
  if (ollamaContext?.applied) pipeline.push(`🪟 Reloaded Ollama at a ${ollamaContext.contextLength}-token context window`);

  // Expose a drain hook on the activeAgents entry so the user-terminate/kill
  // paths (agentManagement.js) can flush pending batched output before they
  // mark the agent complete — otherwise up to one debounce window of
  // stdout/stderr could land after the terminal record. (The close handler
  // still drains too; flush is idempotent.)
  const cliAgentEntry = activeAgents.get(agentId);
  if (cliAgentEntry) cliAgentEntry.flushOutput = pipeline.flushOutput;

  // If no output after 3 seconds, transition from initializing to working to show progress
  const initializationTimeout = setTimeout(async () => {
    try {
      if (activeAgents.has(agentId)) await pipeline.markWorking(`Agent ${agentId} working (after initialization delay)...`);
    } catch (err) {
      console.error(`❌ agentCliSpawning init timeout failed for ${agentId}: ${err.message}`);
    }
  }, 3000);

  const ctx = { agentId, task, runId, model, provider, prOpenedBy, cwd, claudeProcess, pipeline, initializationTimeout, cleanupPromptFile };
  handleStdout = pipeline.onStdout;
  handleStderr = pipeline.onStderr;
  handleSpawnError = (err) => handleDirectCliSpawnError(ctx, err);
  handleClose = (code) => handleDirectCliClose(ctx, code);

  // Replay whatever the child emitted while the async setup above was yielding
  // (#5791). Output first, so the transcript is complete before a buffered
  // terminal event finalizes the run — and it is enqueued onto the pipeline's
  // write tail here, before either terminal handler drains that tail.
  for (const { stream, data } of pendingChildOutput) {
    if (stream === 'stderr') handleStderr(data);
    else handleStdout(data);
  }
  pendingChildOutput.length = 0;
  // A failed spawn emits 'error' AND then 'close'; the error path already
  // finalizes the run, so replay exactly one terminal event, never both.
  if (pendingSpawnError) void handleSpawnError(pendingSpawnError);
  else if (pendingClose) void handleClose(pendingClose.code);

  return agentId;
}
