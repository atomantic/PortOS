/** Resolve the requested provider and publish the initial run artifacts. */
import { resolveExecutionOptions, executionOptionsError } from './executionOptions.js';
import { atomicWrite } from '../../fileCore.js';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

const DEFAULT_OUTPUT_RESERVE_TOKENS = 8000;
const CHARS_PER_TOKEN = 4;
export const REDACTED_RUN_CONTENT = '[redacted: sensitive content not persisted]';
export const PRIVATE_RUN_FILE_MODE = 0o600;
export const PRIVATE_RUN_DIR_MODE = 0o700;

const refusal = (message, status, code) => Object.assign(new Error(message), { code, status });

function deriveRequestCapabilities({ prompt, screenshots, requestCapabilities }) {
  if (requestCapabilities && typeof requestCapabilities === 'object') return requestCapabilities;
  return {
    requiredContextTokens: Math.ceil(String(prompt ?? '').length / CHARS_PER_TOKEN) + DEFAULT_OUTPUT_RESERVE_TOKENS,
    hasImages: Array.isArray(screenshots) && screenshots.length > 0,
  };
}

export function createRunFactory({
  runsPath, ensureRunsDir, providerService, providerStatusService,
  redactStoredPrompt, withAssetPublication, hooks, registerExternalRun, unregisterExternalRun,
}) {
  return async function createRun(options) {
    const {
      providerId,
      model,
      prompt,
      workspacePath = process.cwd(),
      workspaceName = 'default',
      timeout,
      source = 'devtools',
      // Install-local id of the record this run was made about, so deleting that
      // record can purge its runs. Not the owning process (`runOwnership.js`).
      subjectRef,
      fallbackProviderId = null,
      effort = null,
      executionOptions,
      requestCapabilities = null,
      screenshots = [],
      // Pure `(provider, model) => sentPrompt` for additions that depend on
      // the provider that actually runs, after any fallback swap. The result is
      // what gets stored and returned as `prompt`; a throw creates no run.
      finalizePrompt = null,
      allowFallback = true,
      // The exact record a routing-free caller will execute. The run is
      // recorded against it as given: no store lookup, no availability swap
      // or refusal, no enabled check. For a caller whose contract is "run on
      // this provider or report its own failure", where a benched or
      // since-edited store record must not change which request goes out.
      provider: pinnedProvider = null,
      // A host executor can make Stop effective before metadata becomes
      // visible, including cancellation from the onRunCreated hook.
      externalRun = null,
      // Opt out of persisting plaintext prompt/output bytes on disk for runs
      // carrying sensitive medical, genomic, or private memoir content.
      persistContent = true,
    } = options;

    if (!providerService) {
      throw new Error('Provider service not configured');
    }

    const requestedProvider = pinnedProvider
      ?? (providerId ? await providerService.getProviderById(providerId) : await providerService.getActiveProvider());
    const resolvedProviderId = providerId || requestedProvider?.id;
    const optionRequest = resolveExecutionOptions(
      { source: 'provider', options: requestedProvider?.executionSelectionDefaults ?? requestedProvider?.executionOptions },
      { source: 'selection', options: requestedProvider?.executionSelectionOptions },
      { source: 'run', options: executionOptions },
    );
    const hasExecutionOptions = Object.keys(optionRequest.requested).length > 0;
    let effectiveProviderId = resolvedProviderId;
    let usedFallback = false;
    // Model hint to run on the fallback provider when we proactively swap
    // below. Stays null on the non-fallback path so the requested `model`
    // wins as before.
    let fallbackModelHint = null;
    let fallbackEffort = null;
    const effectiveRequestCapabilities = deriveRequestCapabilities({
      prompt,
      screenshots,
      requestCapabilities,
    });

    if (!pinnedProvider && resolvedProviderId && providerStatusService && !providerStatusService.isAvailable(resolvedProviderId)) {
      if (!allowFallback || requestedProvider?.noProviderFallback === true || hasExecutionOptions) {
        const status = providerStatusService.getStatus(resolvedProviderId) || {};
        throw refusal(
          `Provider ${resolvedProviderId} is unavailable (${status.reason || 'unknown'}) and fallback is disabled`,
          503, 'PROVIDER_UNAVAILABLE'
        );
      }
      const allProviders = await providerService.getAllProviders();
      const providersMap = {};
      for (const p of allProviders.providers) {
        providersMap[p.id] = p;
      }
      providersMap.activeProvider = allProviders.activeProvider;

      const fallback = providerStatusService.getFallbackProvider(
        providerId,
        providersMap,
        fallbackProviderId,
        null,
        effectiveRequestCapabilities
      );

      if (fallback) {
        effectiveProviderId = fallback.provider.id;
        usedFallback = true;
        fallbackModelHint = fallback.model || null;
        fallbackEffort = fallback.effort || null;
        // Name the benched PRIMARY and why it was skipped, not just the
        // fallback — otherwise the log reads as an unexplained provider switch
        // ("why is my enabled provider not being used?"). `enabled` is the user
        // toggle; this swap is driven by the separate runtime availability state.
        const benched = providerStatusService.getStatus(providerId) || {};
        const recovery = providerStatusService.getTimeUntilRecovery(providerId);
        const primaryName = providersMap[providerId]?.name || providerId;
        console.log(`⚡ Primary ${primaryName} unavailable (${benched.reason || 'unknown'}${recovery ? `, recovers in ${recovery}` : ''}) — using fallback ${fallback.provider.name} (source: ${fallback.source})`);
      } else {
        const timeUntilRecovery = providerStatusService.getTimeUntilRecovery(providerId);
        throw refusal(
          `Provider ${providerId} is unavailable (${providerStatusService.getStatus(providerId).reason}) ` +
          `and no fallback is available. Recovery in: ${timeUntilRecovery || 'unknown'}`,
          503, 'PROVIDER_UNAVAILABLE'
        );
      }
    }

    const provider = effectiveProviderId === providerId ? requestedProvider : await providerService.getProviderById(effectiveProviderId);
    if (provider?.noProviderFallback === true) {
      const pinned = model || provider.defaultModel;
      if (!pinned || !Array.isArray(provider.models) || !provider.models.includes(pinned)) {
        throw refusal('The pinned model is not listed; select and verify pricing before retrying.', 409, 'PROVIDER_PINNED_MODEL_UNAVAILABLE');
      }
    }

    if (hasExecutionOptions && provider?.type === 'api') throw executionOptionsError('This API transport does not support these execution options');
    if (!provider) {
      throw refusal('Provider not found', 409, 'PROVIDER_NOT_FOUND');
    }

    if (!pinnedProvider && !provider.enabled) {
      throw refusal('Provider is disabled', 409, 'PROVIDER_DISABLED');
    }

    // On fallback, the requested `model` was resolved against the PRIMARY
    // provider and almost never exists on the fallback — use the configured
    // fallback model (or the fallback provider's own default) instead of
    // leaking the primary's model id onto the fallback's record + log line.
    const recordModel = usedFallback
      ? (fallbackModelHint || provider.defaultModel || null)
      : (model || provider.defaultModel || null);

    const sentPrompt = finalizePrompt ? finalizePrompt(provider, recordModel) : prompt;

    await ensureRunsDir();

    const redactContent = persistContent === false;
    const writeOpts = redactContent ? { mode: PRIVATE_RUN_FILE_MODE, dirMode: PRIVATE_RUN_DIR_MODE } : undefined;
    const runId = randomUUID();
    const runDir = join(runsPath, runId);
    await mkdir(runDir, redactContent ? { mode: PRIVATE_RUN_DIR_MODE } : undefined);

    const storedPrompt = redactContent ? REDACTED_RUN_CONTENT : redactStoredPrompt(sentPrompt);
    const metadata = {
      id: runId,
      type: 'ai',
      providerId: effectiveProviderId,
      providerName: provider.name,
      originalProviderId: usedFallback ? providerId : null,
      usedFallback,
      model: recordModel,
      effort: usedFallback ? fallbackEffort : effort,
      ...(hasExecutionOptions ? { executionOptions: optionRequest } : {}),
      ...(redactContent ? { persistContent: false } : {}),
      workspacePath,
      workspaceName,
      source,
      ...(subjectRef ? { subjectRef } : {}),
      prompt: storedPrompt.substring(0, 500),
      // Full prompt size (chars) — `prompt` above is truncated for display.
      // Hosts use this to estimate input-token usage on completion.
      promptLength: sentPrompt.length,
      startTime: new Date().toISOString(),
      endTime: null,
      duration: null,
      exitCode: null,
      success: null,
      error: null,
      errorCategory: null,
      errorAnalysis: null,
      outputSize: 0
    };

    if (externalRun) registerExternalRun(runId, externalRun);
    try {
      await withAssetPublication(async () => {
        // The record must never name missing prompt/output bytes after a failure.
        const write = (path, data) => writeOpts ? atomicWrite(path, data, writeOpts) : atomicWrite(path, data);
        await write(join(runDir, 'prompt.txt'), storedPrompt);
        await write(join(runDir, 'output.txt'), redactContent ? REDACTED_RUN_CONTENT : '');
        await write(join(runDir, 'metadata.json'), metadata);
      });
      hooks.onRunCreated?.(metadata);
    } catch (error) {
      if (externalRun) unregisterExternalRun(runId);
      throw error;
    }
    console.log(`🤖 AI run [${source}]: ${provider.name}/${metadata.model}`);

    const effectiveTimeout = timeout ?? provider.timeout;

    // Dispatchers use the selected fallback step's model and effort above
    // the fallback provider's own defaults.
    return { runId, runDir, prompt: sentPrompt, provider, metadata, timeout: effectiveTimeout, usedFallback, fallbackModel: fallbackModelHint, fallbackEffort };
  };
}
