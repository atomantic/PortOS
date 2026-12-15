/** Apply CoS configuration changes and reconcile the affected schedules and supervisors. */

import { mergePersistentMindMaintainer } from '../../lib/persistent/persistentMindMaintainer.js';
import { logCosScheduleUpdate } from '../userActionScheduleLog.js';
import { normalizeDomainAutonomy, getDomainMode } from '../../lib/domainAutonomy.js';
import { normalizeDomainBudgets } from '../../lib/domainBudgets.js';
import { mergePersistentMindCapabilities } from '../../lib/persistent/persistentMindCapabilities.js';
import { hasPersistentMindRoute, mergePersistentMindProfile, normalizePersistentMindProfile, persistentMindToolFreeRefusal } from '../../lib/persistent/persistentMindProfile.js';
import { mergePersistentMindPrompt } from '../../lib/persistent/persistentMindPrompt.js';
import { mergePersistentMindPlaybook } from '../../lib/persistent/persistentMindPlaybook.js';
import { mergePersistentMindWakeSignals } from '../../lib/persistent/persistentMindWakeSignals.js';
import { mergePersistentMindThinkingPresets } from '../../lib/persistent/persistentMindThinkingPresets.js';
import { loadConfig, saveConfig, withConfigLock, isDaemonRunning, DEFAULT_CONFIG } from './cosState.js';
import { ServerError } from '../../lib/errorHandler.js';
import { cosEvents } from './cosEvents.js';
import { handlePersistentMindGlobalPause, handlePersistentMindGlobalResume, refreshPersistentMindWakeCadence } from '../persistent/persistentMindSupervisor.js';
import { approvePersistentMindThinkingPresets, cancelPersistentMindThinkingRequest } from '../persistent/persistentMindThinkingRequests.js';

/**
 * Update configuration
 */
export async function updateConfig(updates, { requireUnconfiguredMind = false } = {}) {
  let persistentMindWakeCadenceChanged = false;
  // Config has its own file and its own tail (#6182) — a settings write no
  // longer serializes behind the runtime-record writes in state.json.
  const config = await withConfigLock(async () => {
    const current = await loadConfig();
    if (requireUnconfiguredMind && hasPersistentMindRoute(current.persistentMindProfile)) {
      throw new ServerError('Persistent Mind already has a provider or model. Review its profile in Settings.', {
        status: 409,
        code: 'MIND_ALREADY_CONFIGURED',
      });
    }
    // domainAutonomy is a partial-friendly map: a PATCH that names only one
    // domain must merge over the others rather than replace the whole object.
    // Capture the prior map BEFORE the spread clobbers it, then normalize the
    // merge so an unknown/invalid stored value resolves to the `execute` default.
    const priorDomainAutonomy = current.domainAutonomy;
    // Same for domainBudgets — a PATCH naming one domain (or one cap on one
    // domain) must merge field-by-field over the rest, not replace the map.
    const priorDomainBudgets = current.domainBudgets;
    const priorPersistentMindCapabilities = current.persistentMindCapabilities;
    const priorPersistentMindProfile = current.persistentMindProfile;
    const priorPersistentMindPrompt = current.persistentMindPrompt;
    const priorPersistentMindPlaybook = current.persistentMindPlaybook;
    const priorPersistentMindWakeSignals = current.persistentMindWakeSignals;
    const priorPersistentMindThinkingPresets = current.persistentMindThinkingPresets;
    const next = { ...current, ...updates };
    if (updates.persistentMindMaintainer !== undefined) {
      next.persistentMindMaintainer = mergePersistentMindMaintainer(current.persistentMindMaintainer, updates.persistentMindMaintainer);
    }
    if (updates.domainAutonomy !== undefined) {
      next.domainAutonomy = normalizeDomainAutonomy({
        ...priorDomainAutonomy,
        ...updates.domainAutonomy
      });
    }
    if (updates.domainBudgets !== undefined) {
      const mergedBudgets = { ...priorDomainBudgets };
      for (const [id, caps] of Object.entries(updates.domainBudgets)) {
        mergedBudgets[id] = { ...(priorDomainBudgets?.[id] || {}), ...caps };
      }
      next.domainBudgets = normalizeDomainBudgets(mergedBudgets);
    }
    if (updates.persistentMindProfile !== undefined) {
      const nextPersistentMindProfile = mergePersistentMindProfile(
        priorPersistentMindProfile,
        updates.persistentMindProfile,
      );
      persistentMindWakeCadenceChanged = nextPersistentMindProfile.wakeIntervalMinutes
        !== normalizePersistentMindProfile(priorPersistentMindProfile).wakeIntervalMinutes;
      next.persistentMindProfile = nextPersistentMindProfile;
    }
    if (updates.persistentMindCapabilities !== undefined) {
      next.persistentMindCapabilities = mergePersistentMindCapabilities(
        priorPersistentMindCapabilities,
        updates.persistentMindCapabilities,
      );
    }
    if (updates.persistentMindThinkingPresets !== undefined) {
      next.persistentMindThinkingPresets = mergePersistentMindThinkingPresets(
        priorPersistentMindThinkingPresets,
        updates.persistentMindThinkingPresets,
      );
    }
    // Validate new provider pins against the merged settings under the config
    // lock. Existing pins can stay saved when the user revokes tool access;
    // route admission checks the setting again before any provider call.
    const providerIds = new Set();
    const providerId = next.persistentMindProfile?.providerId;
    if (providerId && providerId !== priorPersistentMindProfile?.providerId) {
      providerIds.add(providerId);
    }
    if (updates.persistentMindThinkingPresets !== undefined) {
      for (const preset of next.persistentMindThinkingPresets.presets) {
        const prior = priorPersistentMindThinkingPresets?.presets?.find((item) => item.id === preset.id);
        if (preset.providerId !== prior?.providerId) providerIds.add(preset.providerId);
      }
    }
    if (providerIds.size) {
      const { getProviderById } = await import('../provider/providers.js');
      for (const providerId of providerIds) {
        const provider = await getProviderById(providerId);
        const refusal = persistentMindToolFreeRefusal(provider, next.persistentMindProfile?.allowSandboxedProviderTools);
        if (refusal) throw new ServerError(refusal, { status: 400, code: 'PROVIDER_NOT_TOOL_FREE' });
      }
    }
    if (updates.persistentMindCapabilities?.thinkingPresetAllowlist !== undefined) {
      next.persistentMindCapabilities.thinkingPresetGrants = await approvePersistentMindThinkingPresets(
        next, next.persistentMindCapabilities.thinkingPresetAllowlist,
      );
    }
    if (updates.persistentMindPrompt !== undefined) {
      next.persistentMindPrompt = mergePersistentMindPrompt(
        priorPersistentMindPrompt,
        updates.persistentMindPrompt,
      );
    }
    if (updates.persistentMindPlaybook !== undefined) {
      next.persistentMindPlaybook = mergePersistentMindPlaybook(
        priorPersistentMindPlaybook,
        updates.persistentMindPlaybook,
      );
    }
    if (updates.persistentMindWakeSignals !== undefined) {
      next.persistentMindWakeSignals = mergePersistentMindWakeSignals(
        priorPersistentMindWakeSignals,
        updates.persistentMindWakeSignals,
      );
    }
    // A PATCH names one approval field at a time. Spreading `updates` would
    // replace the whole gate and drop the siblings the client did not send.
    if (updates.confidenceAutoApproval !== undefined) {
      next.confidenceAutoApproval = {
        ...DEFAULT_CONFIG.confidenceAutoApproval,
        ...(current.confidenceAutoApproval || {}),
        ...updates.confidenceAutoApproval,
      };
      const { lowThreshold, highThreshold } = next.confidenceAutoApproval;
      const touchesThreshold = updates.confidenceAutoApproval.lowThreshold != null
        || updates.confidenceAutoApproval.highThreshold != null;
      if (touchesThreshold && lowThreshold > highThreshold) {
        throw new ServerError('confidenceAutoApproval.lowThreshold must be less than or equal to highThreshold', {
          status: 400,
          code: 'VALIDATION_ERROR',
        });
      }
    }
    if (updates.safetyKindApproval !== undefined) {
      next.safetyKindApproval = {
        ...DEFAULT_CONFIG.safetyKindApproval,
        ...(current.safetyKindApproval || {}),
        ...updates.safetyKindApproval,
      };
    }
    return saveConfig(next);
  });
  if (updates.persistentMindCapabilities !== undefined || updates.persistentMindThinkingPresets !== undefined) {
    await cancelPersistentMindThinkingRequest({ ifRevoked: true });
  }
  const improveKeys = ['improvementEnabled', 'selfImprovementEnabled', 'appImprovementEnabled'];
  const improvePatch = Object.fromEntries(
    improveKeys.filter((key) => Object.hasOwn(updates, key)).map((key) => [key, updates[key]]),
  );
  await logCosScheduleUpdate({
    target: 'cos-config',
    patch: improvePatch,
    source: { service: 'cos', fn: 'updateConfig' },
  });
  cosEvents.emit('config:changed', config);
  if (persistentMindWakeCadenceChanged) {
    await refreshPersistentMindWakeCadence();
  }
  if (isDaemonRunning() && updates.domainAutonomy !== undefined) {
    const mode = getDomainMode(config, 'cos');
    if (mode === 'execute') await handlePersistentMindGlobalResume();
    else await handlePersistentMindGlobalPause(`CoS autonomy changed to ${mode}`);
  }
  return config;
}
