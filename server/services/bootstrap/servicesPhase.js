/** Prepare toolkit and runner services before routes mount. */

import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { emitToOperatorsOn } from '../socketIo.js';
import { bindMaintenanceIo } from '../maintenanceControl.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { noteReadinessChanged } from '../readinessSignal.js';
import { isSmokeBoot } from '../../lib/runtimeEnv.js';
import { readPortosEnvValue } from '../../lib/portosEnv.js';
import { join } from 'node:path';
import { Router } from '../../lib/http/index.js';
import { withRuntimeFileTurn } from '../../lib/runtimeFilePublication.js';
import { redactStoredPrivacyPrompt, trackPrivateRunOutput } from '../../lib/privacyPrompt.js';
import { asyncHandler, ServerError, errorEvents } from '../../lib/errorHandler.js';
import { ERROR_CATEGORIES } from '../../lib/aiToolkit/errorDetection.js';
import { createAIToolkit } from '../../lib/aiToolkit/index.js';
import { attachLlmActivityHooks } from '../systemActivityNotify.js';
import { runPreRouteSequence, gateStepsForSmokeBoot } from '../bootstrapSequence.js';
import { setAIToolkit as setProvidersToolkit } from '../provider/providers.js';
import { setAIToolkit as setProviderStatusToolkit } from '../provider/providerStatus.js';
import { setAIToolkit as setRunnerToolkit, executeCliRun as executeCliRunFixed, serializeRunDeletion } from '../runner.js';
import { setAIToolkit as setPromptsToolkit } from '../promptService.js';
import { initTaskLearning } from '../taskLearning.js';
import { prerequisitesMetForRouting } from '../provider/providerPrerequisites.js';
import { peekFallbackChain } from '../../lib/provider/providerFallbackChainCache.js';
import { initFallbackChain } from '../provider/providerFallbackChain.js';
import { localCachedModelIds } from '../localCachedModels.js';
import { logFailureWithStack as logBootstrapFailure } from '../../lib/failureLogging.js';

/**
 * Pre-route boot. Everything a route handler may depend on being ready the
 * moment the first request lands: applied data migrations, a constructed AI
 * Toolkit (routes are built from it), and the spawner/autofixer/task-learning
 * background workers.
 *
 * Returns `{ aiToolkit, spawnerReady }` — `aiToolkit` feeds the toolkit-backed
 * route factories in index.js, `spawnerReady` gates CoS init in
 * the post-route boot sequence.
 */
export const bootstrapServices = async ({ io, dataDir, dataReferenceDir, serverDir }, {
  exit = (code) => process.exit(code)
} = {}) => {
  // First: the CoS daemon, media queue and git cleanup route all call through
  // these. Loaded lazily so the registrar's loaders stay off the boot closure.
  (await import('../bootHooks.js')).registerBootHooks();
  bindMaintenanceIo(io);
  // Lifecycle hooks shared between AI Toolkit and PortOS runner shim
  const aiToolkitHooks = attachLlmActivityHooks({
    trackRunOutput: (path, prompt) => trackPrivateRunOutput(path, prompt, withRuntimeFileTurn),
    ensureProviderReady: async (provider) => {
      const { ensureProviderReadyForExecution } = await import('../provider/providerExecutionReadiness.js');
      return ensureProviderReadyForExecution(provider);
    },
    // Same-service key rotation before the provider bench + fallback chain
    // (#17384). Deferred: the graph store loads only when a run reaches it.
    openCredentialSession: (provider, model) => import('../provider/credentialPoolRuntime.js')
      .then(({ openCredentialSession }) => openCredentialSession(provider, model)),
    onRunCreated: (metadata) => {
      import('../usage/usage.js')
        .then(({ recordSession }) => recordSession(metadata.providerId, metadata.providerName, metadata.model))
        .catch(err => logBootstrapFailure('❌ Failed to record usage session', err));
    },
    onRunCompleted: (metadata, output) => {
      // Reads the provider CLI's own transcript for real token counts (including
      // the prompt-cache tiers that dominate cost), falling back to the
      // prompt-length/stdout estimate when none is found. Owns its own error
      // handling — a usage-accounting failure must not fail the run.
      return import('../usage/usageReconciler.js').then(
        ({ recordCompletedRunUsage }) => recordCompletedRunUsage(metadata, output),
        err => {
          maintenance.markCurrentUnsettled();
          logBootstrapFailure('❌ Failed to load run usage reconciliation', err);
        }
      );
    },
    onRunFailed: (metadata, error) => {
      const errorMessage = error?.message ?? String(error);
      // A content/safety refusal is a known, self-explanatory outcome — not a
      // provider fault. Emit a distinct code + warning severity so (a) the
      // autofixer skips it (it only spawns investigation tasks for
      // AI_PROVIDER_EXECUTION_FAILED) and (b) the client shows a calm "model
      // declined, stopped" notice instead of a red error toast. Automatic retry
      // and provider fallback are disabled.
      const isBudget = metadata.errorAnalysis?.category === ERROR_CATEGORIES.RUNTIME_BUDGET_EXHAUSTED;
      const isOutputLimit = metadata.errorAnalysis?.category === ERROR_CATEGORIES.OUTPUT_LIMIT;
      const isRefusal = metadata.errorAnalysis?.category === ERROR_CATEGORIES.CONTENT_REFUSAL;
      const isImageUnsupported = metadata.errorAnalysis?.category === ERROR_CATEGORIES.IMAGE_UNSUPPORTED;
      const hasKnownCause = isBudget || isOutputLimit || isRefusal || isImageUnsupported;
      errorEvents.emit('error', {
        code: isBudget ? 'AI_RUNTIME_BUDGET_EXHAUSTED' : isOutputLimit ? 'AI_OUTPUT_LIMIT_EXCEEDED' : isRefusal ? 'AI_PROVIDER_CONTENT_REFUSED'
          : isImageUnsupported ? 'AI_PROVIDER_IMAGE_UNSUPPORTED' : 'AI_PROVIDER_EXECUTION_FAILED',
        message: isBudget || isOutputLimit ? errorMessage : isRefusal
          ? `${metadata.providerName} declined this prompt on content/safety grounds — stopped without automatic retry or provider fallback.`
          : isImageUnsupported ? errorMessage
          : `AI provider ${metadata.providerName} execution failed: ${errorMessage}`,
        severity: hasKnownCause ? 'warning' : 'error',
        canAutoFix: !hasKnownCause,
        timestamp: Date.now(),
        context: {
          runId: metadata.id,
          source: metadata.source,
          provider: metadata.providerName,
          providerId: metadata.providerId,
          model: metadata.model,
          exitCode: metadata.exitCode,
          duration: metadata.duration,
          workspacePath: metadata.workspacePath,
          workspaceName: metadata.workspaceName,
          errorDetails: errorMessage,
          errorAnalysis: metadata.errorAnalysis,
          timeoutBound: metadata.timeoutBound,
          timeoutOrigin: metadata.timeoutOrigin,
          runtimeBudgetMs: metadata.runtimeBudgetMs,
          // Note: promptPreview and outputTail intentionally omitted to avoid leaking sensitive data
        }
      });
    }
  });

  // The ORDER these run in is `runPreRouteSequence`'s contract (see
  // bootstrapSequence.js); this object is only the "what".
  //
  // Under the boot smoke (#8343) the steps that would start local-LLM backends,
  // the auto-fixer, or the CoS spawner (runner connection + agent recovery) are
  // no-ops — see SMOKE_BOOT_DISABLED_STEPS.
  const { preRouteStorageSteps } = await import('./storagePhase.js');
  const smokeBoot = isSmokeBoot();
  if (smokeBoot) console.log('🧪 Smoke boot: startup jobs, agent recovery, and external integrations are disabled');
  // Resolve both workers before the sequence so listener registration stays
  // synchronous and only spawner readiness runs in the background.
  const [{ initAutoFixer }, { initSpawner }] = smokeBoot ? [{}, {}] : await Promise.all([
    import('../autoFixer.js'),
    import('../subAgentSpawner.js'),
  ]);
  return runPreRouteSequence(gateStepsForSmokeBoot({
    ...preRouteStorageSteps({ serverDir, dataDir, smokeBoot, exit }),

    createToolkit: () => createAIToolkit({
      dataDir,
      providersFile: 'providers.json',
      runsDir: 'runs',
      promptsDir: 'prompts',
      screenshotsDir: join(dataDir, 'screenshots'),
      sampleProvidersFile: join(dataReferenceDir, 'providers.json'),
      emit: (event, ...args) => emitToOperatorsOn(io, event, ...args),
      asyncHandler,
      withAssetPublication: withBackupAssetPublication,
      redactStoredPrompt: redactStoredPrivacyPrompt,
      withRunAdmission: handler => (req, res) => maintenance.run('manual-run', 'Runs', () => handler(req, res)),
      // Inject PortOS's ServerError so toolkit route errors normalize into the
      // canonical `{ error, code, timestamp, context? }` envelope (issue #1084).
      ServerError,
      // The toolkit imports no HTTP framework; its routers come from the host's.
      Router,
      hooks: aiToolkitHooks,
      // Keep the provider connection graph reconciled with any write to
      // providers.json — an old client's PATCH, a model refresh, a delete.
      // A no-op until the database phase enables the graph.
      //
      // The same write is also the moment a catalog refresh retires a model a
      // stored pin names, so it re-runs the derive-on-read pin audit and logs
      // the pins that NEWLY went stale (#7328). allSettled, not all: neither
      // consumer may skip or fail the other. Each consumer is imported on the
      // first write so the graph store and notifier subtrees stay off the boot closure.
      onProvidersSaved: (data) => Promise.allSettled([
        // Covers direct toolkit route writes as well as service-shim callers.
        noteReadinessChanged(),
        import('../provider/providerGraph.js').then((mod) => mod.onProvidersSaved()),
        import('../modelPinAuditNotifier.js').then((mod) => mod.reportRetiredModelPins()),
        // Remember each provider's billing class before a later delete or
        // rename leaves its past usage unclassified.
        import('../provider/providerBillingClasses.js')
          .then((mod) => mod.rememberProviderBillingClasses(Object.values(data?.providers || {})))
          .catch((err) => console.error(`❌ Failed to remember provider billing classes: ${err.message}`)),
      ]),
      // Keep the fallback chain off providers whose CLI is not installed on
      // this host (#4611), so a run falls through to the next candidate instead
      // of dying at spawn time. Sync by contract: it reads the runtime probe's
      // cache and never blocks.
      prerequisitesMet: prerequisitesMetForRouting,
      // The user's single ordered fallback list (Models > Fallbacks); a cache
      // read, so it is sync as the toolkit requires.
      getFallbackChain: peekFallbackChain,
      // MTPLX and Slotstream each serve one checkpoint per process and report
      // only that one, so a refresh could never surface a newly downloaded
      // checkpoint — and for Slotstream it pruned the record's other shipped ids.
      // This lets the refresh merge in what is actually on disk; it answers
      // `null` for every other provider, reads a local cache rather than calling
      // a model, and imports each runtime's cache reader lazily so neither subtree
      // reaches the boot closure (see `services/localCachedModels.js`).
      cachedModelIds: localCachedModelIds,
      // A composite id (`harness.method@service[+bootstrap]`, #7564) names no
      // stored record: the toolkit hands it here, and the host materializes it
      // from the harness registry, the service instance and settings. Imported
      // lazily so the graph store's subtree stays off the boot closure until a
      // composite is actually asked for.
      resolveCompositeProvider: async (id) => (await import('../compositeProviders.js')).resolveCompositeProvider(id),
      // Enforce disabled/missing managed Splash services on saved derived presets
      // at execution resolution time without mutating data/providers.json.
      resolveProviderAvailability: async (record) => (await import('../compositeProviders.js')).resolveDerivedProviderAvailability(record)
    }),

    // Compatibility shims for services that import from the old service files.
    registerToolkitShims: (aiToolkit) => {
      setProvidersToolkit(aiToolkit);
      setProviderStatusToolkit(aiToolkit);
      setRunnerToolkit(aiToolkit, { dataDir, hooks: aiToolkitHooks });
      setPromptsToolkit(aiToolkit);
      // Note: the prompts service is initialized automatically by createAIToolkit().
    },

    // Warm the providers file at startup so the codex-sentinel migration runs
    // before any inbound request can hit the providers cache. A pure READ of
    // on-disk provider config — it dispatches nothing to a provider.
    warmProviders: async (aiToolkit) => {
      // Prime the sync fallback-list cache from settings.json (disk only).
      await initFallbackChain().catch((err) => logBootstrapFailure('⚠️ Failed to load provider fallback list', err));
      return aiToolkit.services.providers.getAllProviders();
    },

    // Ensure the provider paired with the active local-LLM backend (LLM_BACKEND in
    // .env, chosen at setup time) is enabled, so a fresh install can use Ollama /
    // LM Studio for runs without hand-toggling it in the Providers UI. Starting
    // the Ollama server is not a provider CALL — nothing is inferred until the
    // user asks for it.
    ensureLocalLlmBackend: () => {
      if (readPortosEnvValue('PORTOS_FLEET_LLM_ENABLED') === '1') return;
      import('../localLlm.js').then(({ getBackend, ensureBackendProvider }) => {
        const backend = getBackend();
        ensureBackendProvider(backend).catch(err =>
          logBootstrapFailure('⚠️ Failed to enable local LLM backend provider', err));
        if (backend === 'ollama') {
          import('../ollamaManager.js')
            .then(({ ensureRunning }) => ensureRunning({ preferPersistent: true }))
            .catch(err => logBootstrapFailure('⚠️ Failed to start Ollama for active local LLM backend', err));
        }
      }).catch(err => logBootstrapFailure('⚠️ Failed to initialize local LLM backend', err));
    },

    // Register PortOS's CLI + TUI runners through the toolkit's declared extension
    // points (setCliRunner / setTuiRunner) instead of overwriting private props.
    // The CLI variant adds per-provider argv building (Codex `exec -`, Antigravity
    // `agy --print`, Claude Code `-p -`); the toolkit's in-tree implementation is
    // also safe (no shell, prompt via stdin) — the variant exists for the per-CLI
    // invocation conventions, not for security. The TUI runner has no toolkit
    // built-in: registering it lets POST /api/runs with a TUI provider dispatch
    // here instead of 400ing. Both runners track their child process / pty via the
    // toolkit's external-run registry, so the toolkit's own stopRun/isRunActive/
    // deleteRun account for live runs without any sibling-method monkey-patching.
    registerRunners: (aiToolkit) => {
      const executeApi = aiToolkit.services.runner.executeApiRun.bind(aiToolkit.services.runner);
      aiToolkit.services.runner.executeApiRun = options => {
        const permit = maintenance.admit('api-run', options.runId, { continuation: true });
        return permit.run(() => executeApi({ ...options,
          onPersistenceFailure: () => permit.markUnsettled(),
          onSettled: () => permit.finish(),
        })).catch(err => { permit.markUnsettled(); throw err; });
      };
      // Interrupted-run recovery finalizes records while DELETE /api/runs/:id is
      // served; a delete shares finalizeRunRecord's per-run turn.
      aiToolkit.services.runner.deleteRun = serializeRunDeletion(aiToolkit.services.runner.deleteRun.bind(aiToolkit.services.runner));
      aiToolkit.services.runner.setCliRunner(executeCliRunFixed);
      aiToolkit.services.runner.setTuiRunner(async options => {
        const { executeTuiRun } = await import('../tuiPromptRunner.js');
        return executeTuiRun(options);
      });
    },

    // Auto-fixer for error recovery.
    initAutoFixer,
    // Task learning system, tracking agent completions.
    initTaskLearning,
    // The CoS agent spawner (event wiring + orphan cleanup), initialized
    // explicitly now that the runner registration + task learning are ready.
    startSpawner: initSpawner
  }, 'preRoute', smokeBoot));
};
