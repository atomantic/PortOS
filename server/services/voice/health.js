import { ISOLATED_SIDECARS_REASON, usesInstallSidecars } from '../../lib/runtimeEnv.js';
import { invalidateModelObservation } from '../modelObservation.js';
// Voice stack health checks — whisper.cpp + LLM provider + (when active) Piper.

import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { getVoiceConfig, voiceHome, PIPER_BIN_NAME, DEFAULT_VOICE_BACKEND } from './config.js';
import { expandHome } from '../../lib/paths.js';
import { which } from './bootstrap.js';
import { whisperBaseUrl } from './whisperEndpoint.js';
import { resolveLlmEndpoint, authHeaders } from './llm.js';
import { PORTS } from '../../lib/ports.js';
import { localEndpointPort } from '../../lib/localEndpoint.js';
import { fetchWithTimeout } from '../../lib/fetchWithTimeout.js';
import { checkSetup as checkFaceTimeSetup, blockingSetupFailure } from './facetimeBridge.js';
import { isInstanceFeatureEnabled } from '../instanceFeatures.js';
import { inspectVoiceAssetAsync, isVoiceAssetUsable } from '../../lib/voice/modelAssets.js';

const pathExists = (p) => access(p).then(() => true, () => false);

const PROBE_TIMEOUT_MS = 1500;
const CACHE_TTL_MS = 3000;
let cache = null;

const probe = async (url, headers = {}) => {
  const started = Date.now();
  try {
    const res = await fetchWithTimeout(url, { method: 'GET', headers }, PROBE_TIMEOUT_MS);
    const latencyMs = Date.now() - started;
    if (!res.ok) return { ok: false, state: 'bad_status', status: res.status, latencyMs };
    return { ok: true, status: res.status, latencyMs };
  } catch (err) {
    const name = err?.name || '';
    const code = err?.cause?.code || err?.code || '';
    if (name === 'TimeoutError' || name === 'AbortError') return { ok: false, state: 'timeout', latencyMs: Date.now() - started };
    if (code === 'ECONNREFUSED') return { ok: false, state: 'down', error: code };
    return { ok: false, state: 'error', error: err?.message || String(err) };
  }
};

export const checkAll = async (cfg) => {
  const voice = cfg || await getVoiceConfig();
  const sttEngine = voice.stt?.engine || 'whisper';
  const llmProvider = voice.llm?.provider || DEFAULT_VOICE_BACKEND;
  // Provider is part of the cache key so switching the voice LLM provider in
  // Settings re-probes the new endpoint instead of serving the stale badge.
  const isolated = !usesInstallSidecars();
  const cacheKey = `${isolated}|${sttEngine}|${voice.tts.engine}|${voice.stt.endpoint}|${llmProvider}`;
  if (cache && cache.key === cacheKey && Date.now() - cache.ts < CACHE_TTL_MS) {
    return cache.value;
  }

  // LLM probe: hit the configured provider's OpenAI-compatible /models endpoint
  // (with apiKey when the provider needs auth) so the badge reflects whichever
  // provider drives voice, not just LM Studio.
  const { apiBase, apiKey } = await resolveLlmEndpoint(llmProvider);
  const unavailable = { ok: false, state: 'unavailable', error: ISOLATED_SIDECARS_REASON };
  const usesManagedModelPort = [PORTS.LLAMA_SERVER, PORTS.SLOTSTREAM, PORTS.SPLASH, PORTS.MKSERVE].includes(Number(localEndpointPort(apiBase)));
  const probes = [isolated && usesManagedModelPort ? unavailable : probe(`${apiBase}/models`, authHeaders(apiKey))];
  const labels = ['llm'];
  if (sttEngine === 'whisper' && !isolated) {
    // The trailing slash matters: a keyed server answers `/<key>/`, not `/<key>`.
    probes.unshift(whisperBaseUrl(voice.stt.endpoint).then((base) => probe(`${base}/`)));
    labels.unshift('whisper');
  }

  const results = await Promise.all(probes);
  const out = Object.fromEntries(labels.map((k, i) => [k, results[i]]));

  if (voice.tts.engine === 'piper') {
    // CLI-mode piper has no server to probe — check binary + selected voice.
    const localPiper = join(voiceHome(), 'piper', PIPER_BIN_NAME);
    const voicePath = expandHome(voice.tts.piper?.voicePath || '');
    // A voice file that exists may still be a truncated download or lack its
    // .onnx.json sidecar — both fail at synthesis time, so neither is "ready".
    const [hasLocalBin, voiceAsset] = await Promise.all([
      pathExists(localPiper),
      voicePath ? inspectVoiceAssetAsync('piper', voicePath) : Promise.resolve({ state: 'missing' }),
    ]);
    const hasBin = hasLocalBin || !!(await which('piper'));
    out.piper = hasBin && isVoiceAssetUsable(voiceAsset.state)
      ? { ok: true, state: 'ready' }
      : { ok: false, state: !hasBin ? 'no binary' : (voiceAsset.state === 'incomplete' ? 'voice incomplete' : 'voice missing') };
  }

  if (isolated) out.whisper = unavailable;
  if (sttEngine === 'web-speech') {
    out['web-speech'] = { ok: true, state: 'browser' };
  }
  // The raw setup checklist lives on GET /api/voice/facetime/status; here it is
  // summarized into the standard probe shape, and only when the feature is on.
  if (await isInstanceFeatureEnabled('facetime')) {
    const failure = blockingSetupFailure(await checkFaceTimeSetup(voice));
    out.facetime = { ok: !failure, state: failure || 'ready' };
  }

  cache = { key: cacheKey, ts: Date.now(), value: out };
  return out;
};

export const invalidateHealthCache = () => {
  cache = null;
  invalidateModelObservation('voice-readiness');
};
