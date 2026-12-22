/** Image Gen connection probes, provider snapshots and avatar prompt defaults. */

import { getSettings } from '../settings.js';
import { createForgeListCache, PROBE_REUSE_MS } from '../../lib/github/forgeListCache.js';
import { resolveImageCleaners } from '../../lib/image/imageCleanDefaults.js';
import * as external from './external.js';
import * as local from './local.js';
import * as codex from './codex.js';
import * as grok from './grok.js';
import * as agy from './agy.js';
import * as fal from './fal.js';
import * as runway from './runway.js';
import * as higgsfield from './higgsfield.js';
import * as google from './google.js';
import * as gemini from './geminiWeb.js';
import {
  IMAGE_GEN_MODE, IMAGE_GEN_MODES, CLOUD_IMAGE_GEN_MODES,
} from './modes.js';
import { resolveCloudProviderConfig } from './cloudProviderConfig.js';
import { IMAGE_RUNTIME_READINESS } from '../../lib/image/imageRuntimeRemedies.js';
import { resolveDefaultImageMode } from '../../lib/image/imageGenCapabilities.js';

const CLOUD_PROVIDERS = {
  [IMAGE_GEN_MODE.CODEX]: codex,
  [IMAGE_GEN_MODE.GROK]: grok,
  [IMAGE_GEN_MODE.AGY]: agy,
  [IMAGE_GEN_MODE.FAL]: fal,
  [IMAGE_GEN_MODE.RUNWAY]: runway,
  [IMAGE_GEN_MODE.HIGGSFIELD]: higgsfield,
  [IMAGE_GEN_MODE.GOOGLE]: google,
  [IMAGE_GEN_MODE.GEMINI]: gemini,
};

// Re-export the enum + array so the existing import surface from this module
// keeps working. `IMAGE_GEN_MODE.X` is the preferred form at dispatch sites
// (server + client); `IMAGE_GEN_MODES` is the alphabet for Zod / OpenAI
// tool-spec enums. Defined in `./modes.js` to avoid a circular import with
// the provider modules above.
export { IMAGE_GEN_MODE, IMAGE_GEN_MODES, CLOUD_IMAGE_GEN_MODES };

// One shared load of the diagnosis module, deferred because this dispatcher is
// reached by ~110 server suites that never probe a local runtime, while
// `localRuntime.js` pulls the model registry and the setup-check cache
// (server/AGENTS.md, "Import scoping"). Memoized so two concurrent status polls
// cannot race two imports of one mocked specifier — under the test runner, one
// of them escapes the mock. A rejected load is forgotten so a transient failure
// does not poison every later probe.
let localRuntimeModule = null;
const localRuntime = () => (localRuntimeModule ||= import('./localRuntime.js').catch((err) => {
  localRuntimeModule = null;
  throw err;
}));

/**
 * Wire shape for a local-mode status probe. The verdict itself comes from the
 * shared diagnosis in `localRuntime.js` — this only projects it onto the
 * `{ connected, mode, model, … }` envelope every backend answers with, and
 * carries `remedy`/`runtime` through so the client can render the same
 * one-button fix the Settings panel and the renderer describe.
 */
async function checkLocalConnection(settings, modelIdOverride) {
  const { diagnoseLocalRuntime } = await localRuntime();
  const d = await diagnoseLocalRuntime({ modelId: modelIdOverride, settings });
  return {
    connected: d.readiness === IMAGE_RUNTIME_READINESS.READY,
    mode: IMAGE_GEN_MODE.LOCAL,
    model: d.model?.name || d.modelId,
    modelId: d.modelId,
    runner: d.runner,
    runtime: d.runtime,
    runtimeLabel: d.runtimeLabel,
    readiness: d.readiness,
    reason: d.reason,
    remedy: d.remedy,
  };
}

export { resolveImageCleaners };

export async function getMode() {
  const s = await getSettings();
  return resolveDefaultImageMode(s);
}

// An unknown local model is answered from the registry alone, so it is not kept: that keeps a
// caller's made-up model ids from growing the cache.
const statusProbes = createForgeListCache({
  ttlMs: PROBE_REUSE_MS,
  shouldCache: (status) => status.runner !== null,
});

/** `reuseProbe` answers from a probe of the same mode and local model made within the last minute. */
export async function checkConnection({ mode: modeOverride, modelId, reuseProbe = false } = {}) {
  const s = await getSettings();
  const mode = modeOverride || resolveDefaultImageMode(s);
  // Only local mode reads the model id; keying other modes by it would let it force a new probe.
  const key = mode === IMAGE_GEN_MODE.LOCAL ? `${mode}:${modelId || ''}` : mode;
  return statusProbes.get(key, () => probeConnection(s, mode, modelId), { refresh: !reuseProbe });
}

async function probeConnection(s, mode, modelIdOverride) {
  if (mode === IMAGE_GEN_MODE.LOCAL) {
    return checkLocalConnection(s, modelIdOverride);
  }
  const cloudCheck = resolveCloudProviderConfig(s, mode);
  if (cloudCheck) {
    if (!cloudCheck.enabled) return { connected: false, mode, reason: cloudCheck.connectionReason };
    return CLOUD_PROVIDERS[mode].checkConnection(cloudCheck.providerParams);
  }
  const status = await external.checkConnection(external.configuredSdUrl(s));
  return { ...status, mode };
}

// Build the default avatar prompt for the human-centered Character surface (#2677).
// The Character page portrays the real human user, so a blank identity must NOT
// fall back to the old generic D&D adventurer/warrior prompt: an empty name/class
// yields a neutral human portrait, and any provided identity fields shape a
// photographic (not fantasy) prompt. Callers that genuinely want a fantasy/RPG
// avatar pass an explicit `prompt` to opt out of this default.
export function buildAvatarPrompt({ name, characterClass } = {}) {
  const descriptors = [name, characterClass]
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .filter(Boolean)
    .join(', ');
  const subject = descriptors ? `portrait of ${descriptors}` : 'portrait of a person';
  return `${subject}, photographic, natural lighting, detailed, high quality`;
}

// Snapshot of any in-flight generation across all modes — lets the UI
// rehydrate prompt + settings + progress + last frame after navigating away
// during a render. Return the most-recently-started job across all provider
// slots, falling back to provider order if timestamps are missing.
export async function getActiveJob() {
  const jobs = await getActiveJobs();
  if (!jobs.length) return null;
  return jobs.sort((a, b) => {
    const ta = a.createdAt ? Date.parse(a.createdAt) : 0;
    const tb = b.createdAt ? Date.parse(b.createdAt) : 0;
    return tb - ta;
  })[0];
}

export async function getActiveJobs() {
  return [
    local.getActiveJob(),
    ...Object.values(CLOUD_PROVIDERS).flatMap((provider) =>
      'getActiveJobs' in provider && provider.getActiveJobs ? provider.getActiveJobs() : [provider.getActiveJob()]),
  ].filter(Boolean);
}

export { local, external, codex, grok, agy, fal, runway, higgsfield, google, gemini };
