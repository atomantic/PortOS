/**
 * Pure derivation for ProviderComposePopover: harness/method filtering, Splash
 * target and blocker resolution, and compose-state readiness. No React, no I/O.
 */
import { sortProviderModels } from '../../lib/providers/providerModels.js';
import { splashPresetTargets, splashServiceSlug } from '../../../../server/lib/splashRuntime.js';
import { isCompatible } from '../../../../server/lib/provider/providerHarnesses.js';
import { resolveServiceInstance } from '../../../../server/lib/serviceDefinitions.js';
import { modelOption } from './providerSelectorModel.js';

export const SPLASH = resolveServiceInstance('splash');

export const splashKey = (port, model) => `splash:${port}:${model}`;

export function filterEnabledHarnesses(harnesses, allowedMethods) {
  return (harnesses || []).filter((harness) => harness.enabled
    && (!allowedMethods || harness.modes.some((mode) => allowedMethods.includes(mode))));
}

export function allowedMethodsForHarness(catalog, harnessId, allowedMethods) {
  if (!harnessId) return [];
  const all = catalog.methodsFor(harnessId) || [];
  return allowedMethods ? all.filter((mode) => allowedMethods.includes(mode)) : all;
}

export function nextMethodAfterHarnessChange({ catalog, harnessId, currentMethod, retainSplash, allowedMethods }) {
  if (!retainSplash) return '';
  const nextMethods = allowedMethodsForHarness(catalog, harnessId, allowedMethods);
  const keepMethod = nextMethods.includes(currentMethod)
    || (currentMethod === 'both' && nextMethods.includes('tui') && nextMethods.includes('cli'));
  return keepMethod ? currentMethod : (nextMethods[0] || '');
}

export function deriveSplashBlockerReason({ splashChoice, instances, target, validTarget }) {
  if (!splashChoice || instances.loading || instances.error || validTarget) return null;
  if (instances.data?.operation) {
    const action = instances.data.operation.action || 'runtime';
    const detail = instances.data.operation.message ? ` (${instances.data.operation.message})` : '';
    return `A Splash ${action} operation is in progress${detail}. Wait for it to finish before continuing.`;
  }
  if (!target) {
    if (instances.data && !instances.data.supported) return 'Splash is not supported on this machine.';
    if (instances.data && !instances.data.installed) return 'Install the Splash runtime before using a Splash instance.';
    return 'This Splash instance is no longer configured or its model changed. Select another instance.';
  }
  return target.unavailableReason || 'This Splash instance is currently unavailable.';
}

export function deriveComposeState({
  catalog,
  harnesses,
  harnessId,
  method,
  serviceSlug,
  model,
  bootstrapSlug,
  allowedMethods,
  useOnce,
  instances,
}) {
  const methods = allowedMethodsForHarness(catalog, harnessId, allowedMethods);
  const services = (catalog.compatiblePairs(harnessId) || []).filter((service) => service.enabled !== false);
  const supportsSplash = isCompatible(harnessId, SPLASH);
  const targets = supportsSplash ? splashPresetTargets(instances.data) : [];
  const targetSlugs = new Set(targets.map((item) => item.slug));
  const localServices = services.filter((service) => service.plan === 'local' && !targetSlugs.has(service.slug));
  const otherServices = services.filter((service) => service.plan !== 'local');
  const splashChoice = serviceSlug.startsWith('splash:');
  const target = targets.find((item) => splashKey(item.port, item.model) === serviceSlug);
  const selectedHarness = harnesses.find((harness) => harness.id === harnessId);
  const selectedService = services.find((service) => service.slug === serviceSlug);
  const models = selectedService ? sortProviderModels(catalog.modelsFor(serviceSlug)) : [];
  const chosenModel = target?.model || model;
  const bootstraps = catalog.bootstraps || [];
  const bothModes = method === 'both';
  const mode = bothModes ? 'cli' : method;
  const paired = !useOnce && methods.includes('cli') && methods.includes('tui');
  const bootstrapEligible = Boolean(selectedService && (mode === 'cli' || mode === 'tui') && bootstraps.length > 0);
  const bootstrapRequired = selectedService?.credentialVia === 'bootstrap';
  const resolvedServiceSlug = target ? (target.slug || splashServiceSlug(target.port)) : selectedService?.slug;
  const effortLevels = catalog.effortLevelsFor(harnessId, chosenModel || null, resolvedServiceSlug);
  const compositeId = selectedHarness && mode && resolvedServiceSlug
    ? `${harnessId}.${mode}@${resolvedServiceSlug}${bootstrapSlug ? `+${bootstrapSlug}` : ''}`
    : null;
  const validTarget = Boolean(target && !target.unavailable && !instances.error && !instances.loading && !instances.data?.operation);
  const splashBlockerReason = deriveSplashBlockerReason({ splashChoice, instances, target, validTarget });
  const validModel = !model || models.some((item) => modelOption(item)?.value === model);
  const canCompose = Boolean(
    validModel
    && !catalog.error
    && !catalog.loading
    && selectedHarness
    && methods.includes(mode)
    && (!bothModes || paired)
    && (splashChoice ? validTarget : compositeId && (!bootstrapRequired || bootstrapSlug)),
  );
  const defaultName = target
    ? `${target.name} · ${selectedHarness?.label}`
    : selectedHarness && selectedService
      ? `${selectedHarness.label} · ${selectedService.label}`
      : 'Preset name';

  return {
    methods,
    services,
    supportsSplash,
    targets,
    localServices,
    otherServices,
    splashChoice,
    target,
    selectedHarness,
    selectedService,
    models,
    chosenModel,
    bootstraps,
    bothModes,
    mode,
    paired,
    bootstrapEligible,
    bootstrapRequired,
    resolvedServiceSlug,
    effortLevels,
    compositeId,
    validTarget,
    splashBlockerReason,
    validModel,
    canCompose,
    defaultName,
  };
}
