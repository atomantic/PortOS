/** Retries a provider with a valid configured model after a model selection failure. */

import { PROVIDER_TYPES } from '../../lib/aiToolkit/constants.js';
import { ERROR_CATEGORIES } from '../../lib/aiToolkit/errorDetection.js';
import { isOllamaBackedProvider } from '../../lib/aiToolkit/internal/ollamaBacked.js';
import { isLocalInstanceEndpoint } from '../../lib/localEndpoint.js';
import { isGenerationModel } from '../../lib/localModelHeuristics.js';
import { probeOpenAiModels } from '../../lib/openAiModelsProbe.js';
import { isLocalOnlyModel } from '../../lib/provider/localOnlyModel.js';
import { executeProviderRunOnce, providerHonorsModelOverride } from './providerExecution.js';

// Provider fields naming a model the operator chose, in the order Tier 1 prefers them.
const CONFIGURED_MODEL_KEYS = ['fallbackModel', 'defaultModel', 'mediumModel', 'heavyModel', 'lightModel'];

/**
 * Tier-1 (config/env) deterministic fix for `model-not-found` / `model-not-supported` (#2342): pick a
 * DIFFERENT valid generation model the (reachable) provider lists and retry the SAME provider,
 * cheaper than benching it for Tier 3. Pure. Prefers the models the provider is configured to use
 * (fallback, default, then medium/heavy/light tier) when it still lists them, so a removed model is
 * replaced by the operator's chosen model rather than whichever id happens to be listed first (often
 * the smallest install). Falls back to the first listed generation model. Returns null (Tier 1
 * declines) when the provider has no enumerable `models`, or only the failed id and/or
 * embedding-only ids. The failed id is excluded so the same broken request is never re-issued.
 * A model on this machine is never replaced by one that the same daemon runs on a hosted service.
 * @param {object} provider
 * @param {string} [failedModel] — the model id that just failed model-not-found
 * @returns {string|null}
 */
export function pickConfigCorrectedModel(provider, failedModel) {
  const models = provider?.models;
  if (!Array.isArray(models)) return null;
  const staysLocal = isLocalOnlyModel(provider, failedModel);
  const usable = (m) => typeof m === 'string' && m && m !== failedModel && models.includes(m) && isGenerationModel(m)
    && (!staysLocal || isLocalOnlyModel(provider, m));
  const configured = CONFIGURED_MODEL_KEYS.map((key) => provider[key]).find(usable);
  return configured || models.find(usable) || null;
}

/**
 * Tier 1 — config/env correction (#2342). A model-not-found/model-not-supported failure is
 * request-specific: retry the SAME provider with a valid model it lists, cheaper than a Tier-3
 * provider fallback. No config is persisted. Resolves with the recovered result, or null when Tier 1
 * declines or its retry fails (that retry's key is then suppressed in `investigation`, so the caller
 * still owns escalation). Re-throws only a terminal request error via `stopOnTerminalRequest`.
 *
 * Gated on `providerHonorsModelOverride`: a model flag baked into CLI/TUI args ignores the per-call
 * `model`, so the "corrected" retry would be the same failed model.
 * Compare against string literals: `ERROR_CATEGORIES.MODEL_NOT_SUPPORTED` does NOT exist
 * (`undefined` would match a category-less failure and wrongly engage Tier 1).
 * 'model-not-supported' is autoFixer's own Tier-1 category, matched for parity.
 */
export async function attemptConfigCorrection({ args, source, failed, failedModel, category, investigation, primaryKey, stopOnTerminalRequest }) {
  if (category !== ERROR_CATEGORIES.MODEL_NOT_FOUND && category !== 'model-not-supported') return null;
  if (!providerHonorsModelOverride(failed)) return null;
  let catalog = failed;
  if (category === ERROR_CATEGORIES.MODEL_NOT_FOUND && failed.type === PROVIDER_TYPES.API
    && isLocalInstanceEndpoint(failed.endpoint) && isOllamaBackedProvider(failed)) {
    // Scheduled callers may never open the provider picker that refreshes saved models.
    // Probe this run's endpoint. An empty live catalog is authoritative, while a failed
    // probe leaves the existing cached candidates usable.
    const { models } = await probeOpenAiModels(failed.endpoint, {
      apiKey: failed.apiKey, allowRedirects: false,
    });
    if (models !== null) catalog = { ...failed, models };
  }
  const correctedModel = pickConfigCorrectedModel(catalog, failedModel);
  if (!correctedModel) return null;

  console.log(`🔧 Tier 1 (config/env) retry: ${source} on ${failed.name} with model ${correctedModel} (requested ${failedModel} → ${category})`);
  // Suppress the primary's investigation task while the corrected retry runs so a slow
  // (>TASK_DEFER_MS) but SUCCESSFUL retry can't leave a task behind for a recovered failure.
  await investigation.suppress(primaryKey);
  let tier1Result;
  try {
    tier1Result = await executeProviderRunOnce({
      ...args,
      provider: failed,
      model: correctedModel,
      runId: undefined, // fresh run so the failed primary's record stays intact
    });
  } catch (tier1Error) {
    await stopOnTerminalRequest(tier1Error);
    // The corrected retry failed. If it reached the execution layer, its onRunFailed queued a task
    // keyed on the EFFECTIVE provider/model (createRun may have proactively swapped) — record and
    // suppress that key too, so a slow later recovery can't let its backstop fire. A pre-execution
    // throw (no effectiveProvider) queued NO task, so leave ownership with the primary for explicit
    // escalation.
    if (tier1Error?.effectiveProvider) {
      await investigation.suppress({
        provider: tier1Error.effectiveProvider.name || tier1Error.effectiveProvider.id,
        model: tier1Error.effectiveModel || correctedModel,
      });
    }
    console.log(`↪️ Tier 1 correction failed on ${failed.name} (${correctedModel}): ${tier1Error.message}`);
    return null;
  }
  await investigation.recoverAll();
  return {
    ...tier1Result,
    usedFallback: true,
    fixTier: 1, // FIX_TIERS.CONFIG_ENV (mirrored; kept decoupled from the lazy autoFixer import)
    fixStrategy: 'config/env',
    fallbackFrom: { id: failed.id, name: failed.name },
    fallbackProvider: failed,
  };
}
