/**
 * Read-only observations behind the broader Getting started recipes (#20812).
 *
 * Every reader reuses an existing status path and never installs, downloads,
 * loads a model, starts a runtime or calls an LLM. Modules load on demand so a
 * Setup page read pays only for what it inspects and this file adds no static
 * import reach to the suites that import the guide.
 */
import { existsSync } from 'node:fs';
import { scrubHomePath } from '../lib/homePath.js';

const settings = async () => (await import('./settings.js')).getSettings();

export async function observeVoiceCall() {
  const { voiceObservation } = await import('./localModelObservations.js');
  return voiceObservation.read();
}

export async function observeVoiceAvatar() {
  const { getAvatarStatus } = await import('./voice/avatarRuntime.js');
  return getAvatarStatus();
}

export async function observeVoiceRealtime() {
  const [{ getVoiceConfig }, { realtimeStatus }, { realtimeInstallStatus }] = await Promise.all([
    import('./voice/config.js'), import('./voice/realtimeRuntime.js'), import('./voice/realtimeInstall.js'),
  ]);
  const cfg = await getVoiceConfig();
  return { enabled: cfg.realtime?.enabled === true, installed: realtimeStatus(cfg.realtime).installed, install: realtimeInstallStatus(cfg.realtime) };
}

// Hosted modes report their saved enablement, never a network probe. The
// local verdict is the same diagnosis the Image Gen page and renderer use.
export async function observeImageGen() {
  const s = await settings();
  const image = s?.imageGen || {};
  const mode = image.mode || 'external';
  if (mode === 'external') return { mode, external: { configured: Boolean(image.external?.sdapiUrl || image.sdapiUrl) } };
  // The same saved flag a hosted render checks before it runs.
  if (mode !== 'local') return { mode, external: { configured: image[mode]?.enabled === true } };
  const [{ diagnoseLocalRuntime }, { imageModelCacheStatus }] = await Promise.all([
    import('./imageGen/localRuntime.js'), import('./imageGen/modelCacheStatus.js'),
  ]);
  const runtime = await diagnoseLocalRuntime({ settings: s });
  const { getImageModels } = await import('../lib/mediaModels.js');
  const model = getImageModels().find(entry => entry.id === runtime.modelId);
  const cache = model && runtime.readiness === 'ready' ? await imageModelCacheStatus(model) : null;
  return { mode, runtime: { ...runtime, reason: scrubHomePath(runtime.reason) }, cache };
}

export async function observeVideoGen() {
  const s = await settings();
  // Renders resolve an unusable pin to local, so only a usable one counts.
  const [{ isVideoModeUsable }, { normalizeRenderPinValue }] = await Promise.all([
    import('./videoGen/modes.js'), import('../lib/renderTargets.js'),
  ]);
  const pin = normalizeRenderPinValue(s?.videoGen?.mode);
  if (pin && pin !== 'local' && isVideoModeUsable(s, pin)) return { mode: pin };
  const [{ resolveVideoModelSelection }, { BYOV_RUNTIME_INFO }, { modelCacheStatus }] = await Promise.all([
    import('./videoGen/modelSelection.js'), import('./videoGen/runtimes.js'), import('./videoGen/modelCache.js'),
  ]);
  const { model } = await resolveVideoModelSelection(undefined, { resolveSettings: async () => s });
  if (!model) return { mode: 'local', model: null };
  let runtime;
  if (BYOV_RUNTIME_INFO[model.runtime]) {
    const { getVideoRuntimeStatus } = await import('./videoGen/runtimeInstaller.js');
    runtime = await getVideoRuntimeStatus(model.runtime);
  } else {
    // The default MLX lane runs on the shared Media Gen interpreter.
    const pythonPath = s?.imageGen?.local?.pythonPath;
    const { getSetupCheck } = await import('./imageGen/setup.js');
    const check = pythonPath ? await getSetupCheck(pythonPath) : null;
    runtime = { label: 'Media Gen Python', installed: Boolean(check && check.missing?.length === 0), binaryPresent: Boolean(check), current: true };
  }
  const compatible = model.hardwareCompatibility?.state;
  const cache = compatible === 'unavailable' ? null : await modelCacheStatus(model);
  return { mode: 'local', model: { name: model.name || model.id, hardwareCompatibility: model.hardwareCompatibility || null },
    runtime: { label: runtime.label, installed: runtime.installed, binaryPresent: runtime.binaryPresent, current: runtime.current, upgradeAvailable: runtime.upgradeAvailable === true },
    cache: cache && { cached: cache.cached, status: cache.status } };
}

export async function observeEmbeddings() {
  const { resolveEmbeddingSource } = await import('./memory/memoryEmbeddings.js');
  return resolveEmbeddingSource();
}

export async function observePersistentMind() {
  const { describeLocalPersistentMindSetup } = await import('./localPersistentMindSetup.js');
  const { applicable, mindConfigured, steps } = await describeLocalPersistentMindSetup();
  return { applicable, mindConfigured, pending: steps.filter(step => step.status === 'todo').length };
}

// The lightweight backup state, not snapshot history, plus the operator's
// own record of external coverage.
export async function observeRecovery() {
  const [s, backup, { resolveBackupConfig }, { computeEffectiveExcludes }] = await Promise.all([
    settings(), import('./backup.js'), import('../lib/backupConfig.js'), import('./backup/excludes.js'),
  ]);
  const state = await backup.getState();
  const config = resolveBackupConfig(s?.backup);
  return {
    platform: process.platform,
    scheduled: config.scheduled,
    status: state.status,
    lastSuccessfulRun: state.lastSuccessfulRun ?? null,
    excludeCount: computeEffectiveExcludes(s?.backup).length,
    external: s?.onboarding?.recoveryCoverage || null,
  };
}

export async function observeFederation() {
  const { getPeers } = await import('./instances/peerCrud.js');
  return { peers: (await getPeers()).length };
}

export async function observeCalendar() {
  const { listAccounts } = await import('./calendarAccounts.js');
  return { accounts: (await listAccounts()).length };
}

export async function observeMessages() {
  const { listAccounts } = await import('./messageAccounts.js');
  return { accounts: (await listAccounts()).length };
}

// Discovery only: the saved toggle and whether the store path exists. The
// store itself is never read here.
export async function observeMortalLoom() {
  const s = await settings();
  const path = s?.mortalloom?.path;
  return { enabled: s?.mortalloom?.enabled === true, found: typeof path === 'string' && path !== '' && existsSync(path) };
}
