/**
 * Voice synthesis / processing.
 */

import api, { singleFlightRead } from './apiCore';

// `options` lets callers pass `{ silent: true }` so apiCore's default toast
// doesn't fire when the caller owns its own error UI (custom catch /
// useAsyncAction).
export const getVoiceStatus = (options) => api.get('/voice/status', options);
export const getVoiceLlmResidency = (options) => api.get('/voice/llm/residency', options);
export const preloadVoiceLlm = (options) => api.post('/voice/llm/preload', {}, options);
export const getVoiceRealtimeStatus = (options) => api.get('/voice/realtime/status', options);
export const getQwen3InstallStatus = (options) => api.get('/voice/qwen3/status', options);
export const installQwen3Runtime = (options) => api.post('/voice/qwen3/install', {}, options);
export const cancelQwen3RuntimeInstall = (options) => api.post('/voice/qwen3/install/cancel', {}, options);
export const installVoiceRealtime = (options) => api.post('/voice/realtime/install', {}, options);
export const cancelVoiceRealtimeInstall = (options) => api.post('/voice/realtime/install/cancel', {}, options);
export const getVoiceConfig = (options) => singleFlightRead('/voice/config', () => api.get('/voice/config', options), options);
// `setup: true` (Settings → Voice Save & Reconcile) lets the server install
// assets and warm models; any other save only reconciles what is already present.
export const updateVoiceConfig = (patch, { setup = false, ...options } = {}) => api.put(`/voice/config${setup ? '?reconcile=setup' : ''}`, patch, options);
export const listVoices = (engine, options) => api.get(`/voice/voices${engine ? `?${new URLSearchParams({ engine })}` : ''}`, options);
export const fetchPiperVoice = (voice, options) => api.post('/voice/piper/fetch', { voice }, options);

export const listVoiceProfiles = ({ universeId, characterId } = {}, options) => {
  const params = new URLSearchParams();
  if (universeId) params.set('universeId', universeId);
  if (characterId) params.set('characterId', characterId);
  const query = params.toString();
  return api.get(`/voice/profiles${query ? `?${query}` : ''}`, options);
};

export const listVoiceEngines = (options) => api.get('/voice/engines', options);
export const promoteVoicePreset = (payload, options) => api.post('/voice/profiles/preset', payload, options);
export const createVoiceDesignCandidate = (payload, options) => api.post('/voice/profiles/design', payload, options);
export const createClonedVoiceCandidate = (payload, options) => api.post('/voice/profiles/clone', payload, options);
export const deleteVoiceProfile = (profileId, options) => api.delete(
  `/voice/profiles/${encodeURIComponent(profileId)}`, options,
);
export const promoteVoiceProfile = (profileId, payload = {}, options) => api.post(
  `/voice/profiles/${encodeURIComponent(profileId)}/promote`, payload, options,
);
export const renderVoiceProfileBenchmark = (profileId, options) => api.post(
  `/voice/profiles/${encodeURIComponent(profileId)}/benchmark`, {}, options,
);
export const benchmarkProfileInteractive = (profileId, payload = {}, options) => api.post(
  `/voice/profiles/${encodeURIComponent(profileId)}/benchmark-interactive`, payload, options,
);

export const completeVoiceProfileInteractiveBenchmark = (profileId, payload, options) => api.post(
  `/voice/profiles/${encodeURIComponent(profileId)}/benchmark-interactive/complete`, payload, options,
);

// Fine-tuning
export const startFineTuningJob = (profileId, payload = {}, options) => api.post(
  `/voice/profiles/${encodeURIComponent(profileId)}/fine-tune/start`, payload, options,
);
const fineTunePath = (profileId, jobId = '') => `/voice/profiles/${encodeURIComponent(profileId)}/fine-tune${
  jobId ? `/${encodeURIComponent(jobId)}` : ''}`;
export const listFineTuningJobs = (profileId, options) => api.get(fineTunePath(profileId), options);
export const cancelFineTuningJob = (profileId, jobId, options) => api.post(
  `${fineTunePath(profileId, jobId)}/cancel`, {}, options,
);
export const promoteFineTunedCheckpoint = (profileId, jobId, checkpointId, options) => api.post(
  `${fineTunePath(profileId, jobId)}/promote`, { checkpointId }, options,
);

// Returns the raw WAV bytes of the test utterance.
export const testTts = (text, voice, engine) => {
  const body = { text };
  if (voice) body.voice = voice;
  if (engine) body.engine = engine;
  return api.post('/voice/test', body, { responseType: 'arraybuffer', silent: true });
};

// Memory-management
export const controlWhisper = (action, options) => api.post('/voice/whisper', { action }, options);
export const getFaceTimeStatus = (options) => api.get('/voice/facetime/status', options);
export const getFaceTimeSoftware = (options) => api.get('/voice/facetime/software', options);
// The helper installs on the FaceTime toggle; these are the retry and the call-audio install.
export const installFaceTimeHelper = (options) => api.post('/voice/facetime/software/helper', {}, options);
export const installFaceTimeCallAudio = (options) => api.post('/voice/facetime/software/call-audio', {}, options);
export const controlFaceTime = (action, options) => api.post(`/voice/facetime/${encodeURIComponent(action)}`, {}, options);

// Voice Studio: local reusable character voices and explicit runtime setup.
export const getVoiceStudioStatus = options => api.get('/voice/studio/status', options);
export const manageZonos = (payload, options) => api.post('/voice/studio/setup', payload, options);
export const setupVoiceStudio = options => api.post('/voice/studio/setup', {}, options);
export const cancelVoiceStudioSetup = options => api.post('/voice/studio/setup/cancel', {}, options);
export const unloadVoiceStudio = options => api.post('/voice/studio/unload', {}, options);
export const designStudioVoice = (payload, options) => api.post('/voice/studio/design', payload, options);
export const assignStudioVoice = (id, payload, options) => api.post(
  `/voice/profiles/${encodeURIComponent(id)}/assign`, payload, options,
);

export const listStudioVoices = ({ cursor, limit = 30 } = {}, options) => {
  const params = new URLSearchParams({ limit });
  if (cursor) params.set('cursor', cursor);
  return api.get(`/voice/studio/profiles?${params}`, options);
};
export const getStudioVoice = (id, options) => api.get(`/voice/profiles/${encodeURIComponent(id)}`, options);
export const renameStudioVoice = (id, label, options) => api.patch(
  `/voice/profiles/${encodeURIComponent(id)}`, { label }, options,
);
export const createSampleVoice = (payload, options) => api.post('/voice/studio/samples', payload, options);
export const addSampleOutput = (id, payload, options) => api.post(
  `/voice/profiles/${encodeURIComponent(id)}/outputs`, payload, options,
);
export const renameSampleOutput = (id, outputId, label, options) => api.patch(
  `/voice/profiles/${encodeURIComponent(id)}/outputs/${encodeURIComponent(outputId)}`, { label }, options,
);
export const deleteSampleOutput = (id, outputId, options) => api.delete(
  `/voice/profiles/${encodeURIComponent(id)}/outputs/${encodeURIComponent(outputId)}`, options,
);
export const renderStudioBase = (payload, options) => api.post('/voice/studio/render', payload, { ...options, responseType: 'arraybuffer' });
