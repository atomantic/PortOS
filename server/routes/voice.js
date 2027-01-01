import { isDeepStrictEqual } from 'node:util';
import { emitToOperatorsOn } from '../services/socketIo.js';
import * as callSession from '../services/voice/callSession.js';
import { voiceObservation } from '../services/localModelObservations.js';
import { observeModelMutations } from '../services/modelObservation.js';
import { emptyQuerySchema, voiceEngineQuerySchema } from '../lib/queryValidation.js';
/**
 * Voice Routes
 *
 * REST endpoints for voice configuration, profiles, and local voice-stack health.
 * Actual audio streaming happens over Socket.IO (see server/sockets/voice.js).
 */

import { Router } from '../lib/http/index.js';
import voiceAvatarRoutes from './voiceAvatar.js';
import { requestHasHostControl } from '../lib/requestOrigin.js';
import { withoutSoftwareJobLines } from '../lib/softwareJobLog.js';
import { projectVoiceClientConfig, voiceConfigChangedPayload } from '../lib/voice/clientConfig.js';
import {
  voicePiperFetchBodySchema,
  facetimeActionSchema,
  voiceLlmPreloadSchema,
  voiceConfigPatchSchema,
  voiceConfigQuerySchema,
  voiceProfileListSchema,
  promotePresetProfileSchema,
  voiceDesignCandidateSchema,
  voiceCloneCandidateSchema,
  promoteProfileSchema,
  interactiveBenchmarkSchema,
  interactivePlaybackReceiptSchema,
  fineTuneStartSchema,
  fineTuneJobParamsSchema,
  fineTunePromoteSchema,
  profileIdParamsSchema,
  voiceProfilePatchSchema,
  studioDesignSchema,
  studioAssignmentSchema,
  voiceTestBodySchema,
  whisperActionSchema,
  voiceStudioProfilesQuerySchema,
} from '../lib/voice/voiceValidation.js';
import { abortSignalFromResponse } from '../lib/requestAbort.js';
import { isDirectedEngine } from '../lib/voice/performance.js';
import { zonosActionSchema, studioRenderSchema, sampleCreateSchema, sampleOutputSchema, sampleOutputPatchSchema, sampleOutputParamsSchema } from '../lib/voice/sampleValidation.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { MAX_BASE64_UPLOAD_BYTES } from '../lib/uploadLimits.js';
import { getVoiceConfig, updateVoiceConfig } from '../services/voice/config.js';
import { invalidateHealthCache } from '../services/voice/health.js';
import { readVoiceLlmResidency } from '../services/voice/llm.js';
import { getAgentVoiceConfig } from '../services/voice/channelAgent.js';
import * as facetimeBridge from '../services/voice/facetimeBridge.js';
import { getFaceTimeSoftwareStatus, startCallAudioInstall, startFaceTimeHelperInstall } from '../services/voice/facetimeInstall.js';
import { isInstanceFeatureEnabled } from '../services/instanceFeatures.js';
import { reconcile, downloadPiperVoice, startWhisper, stopWhisper } from '../services/voice/bootstrap.js';
import { synthesize, listVoices, listVoiceEngines, VALID_ENGINES } from '../services/voice/tts.js';
import {
  listVoiceProfiles,
  listStudioProfiles,
  getVoiceProfileRequired,
  renameVoiceProfile,
  parsePresetVoiceId,
  promotePresetProfile,
  createVoiceDesignCandidate,
  createClonedVoiceCandidate,
  promoteVoiceProfile,
  deleteVoiceProfile,
} from '../services/voice/profiles.js';
import { renderProfileBenchmark, benchmarkProfileInteractive, completeProfileInteractiveBenchmark } from '../services/voice/profileBenchmarks.js';
import { DEFAULT_DESIGN_MODEL } from '../services/voice/qwen3TtsRuntime.js';
import {
  startFineTuningJob,
  listFineTuningJobs,
  getFineTuningJobStatus,
  cancelFineTuningJob,
  promoteCheckpoint,
} from '../services/voice/fineTuning.js';
import { findPiperVoice } from '../services/voice/piper-voices.js';

const router = Router();
router.use('/avatar', voiceAvatarRoutes);
router.use(observeModelMutations('voice-readiness'));

const validEngine = (v) => VALID_ENGINES.has(v) ? v : undefined;

// Older clients/configs still send `trigger`; it was never read, so drop it
// before .strict() validation instead of 400ing them.
const stripLegacyTrigger = (body) => {
  if (!body || typeof body !== 'object' || !('trigger' in body)) return body;
  const { trigger: _trigger, ...rest } = body;
  return rest;
};

const reconcileRelevant = (c) => [c?.enabled, c?.stt, c?.tts?.engine, c?.tts?.piper, c?.realtime?.enabled];
// An unknown predecessor counts as changed. A reconcile that failed leaves the
// runtime out of step with the saved config, so the next save retries it.
let reconcileFailed = false;
const reconcileRelevantChanged = (a, b) => reconcileFailed || !a || !isDeepStrictEqual(reconcileRelevant(a), reconcileRelevant(b));

// GET /api/voice/config — current merged voice settings
router.get('/config', asyncHandler(async (req, res) => {
  const config = await getVoiceConfig();
  res.set('Cache-Control', 'private, no-store').json(requestHasHostControl(req) ? config : projectVoiceClientConfig(config));
}));

// PUT /api/voice/config — deep-merge patch, save, and reconcile PM2 state
router.put('/config', asyncHandler(async (req, res) => {
  const parsed = voiceConfigPatchSchema.safeParse(stripLegacyTrigger(req.body) || {});
  if (!parsed.success) {
    throw new ServerError(
      `Invalid voice config: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`,
      { status: 400, code: 'VALIDATION_ERROR' },
    );
  }
  const { reconcile: reconcileMode } = validateRequest(voiceConfigQuerySchema, req.query);
  const setup = reconcileMode === 'setup';
  let before;
  let next = await updateVoiceConfig(parsed.data, { onPrevious: (current) => { before = current; } });
  invalidateHealthCache();
  // Reconcile starts/stops whisper-server under PM2 and can run the setup
  // script, so it is host work (#13055); hostControlRouteGate (#16018) admits
  // only a caller with host control to this write.
  // Small controls (speech rate, model quick-pick) must not start provisioning
  // or model warm-ups: reconcile only when a key it acts on changed, and only
  // Save & Reconcile (?reconcile=setup) may install or pull anything.
  const reconciliation = setup || reconcileRelevantChanged(before, next)
    ? await reconcile(next, setup ? undefined : { allowSetup: false, provisionMissing: false }).catch((err) => ({ error: err.message }))
    : { skipped: 'unchanged' };
  if (!reconciliation.skipped || reconciliation.skipped !== 'unchanged') reconcileFailed = Boolean(reconciliation.error);
  if (next.enabled && next.tts?.retiredEngine && !reconciliation?.skipped && !reconciliation?.error && !reconciliation?.setupRequired) {
    next = await updateVoiceConfig({ tts: { retiredEngine: null } });
  }
  emitToOperatorsOn(req.app.get('io'), 'voice:config:changed', voiceConfigChangedPayload(next));
  res.json({ config: next, reconciliation });
}));

// GET /api/voice/realtime/status — is the realtime (speech-to-speech) voice installed, and is it loaded? Never starts it.
router.get('/realtime/status', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { realtimeStatus } = await import('../services/voice/realtimeRuntime.js');
  const cfg = await getVoiceConfig();
  const { home, size, parts, installed, running, available, reason } = realtimeStatus(cfg.realtime);
  const { realtimeInstallStatus } = await import('../services/voice/realtimeInstall.js');
  res.set('Cache-Control', 'no-store').json({ enabled: cfg.realtime?.enabled === true, voiceEnabled: cfg.enabled === true,
    home, size, parts, installed, running, available, reason, install: realtimeInstallStatus(cfg.realtime) });
}));

router.post('/realtime/install', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.body ?? {});
  const { startRealtimeInstall } = await import('../services/voice/realtimeInstall.js');
  const cfg = await getVoiceConfig();
  res.status(202).json(startRealtimeInstall(cfg.realtime));
}));

router.post('/realtime/install/cancel', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.body ?? {});
  const { cancelRealtimeInstall } = await import('../services/voice/realtimeInstall.js');
  await cancelRealtimeInstall();
  res.json({ success: true });
}));

router.get('/qwen3/status', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { getQwen3InstallStatus } = await import('../services/voice/qwen3TtsInstall.js');
  res.set('Cache-Control', 'no-store').json(await getQwen3InstallStatus());
}));

router.post('/qwen3/install', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  validateRequest(emptyQuerySchema, req.body ?? {});
  const { startQwen3Install } = await import('../services/voice/qwen3TtsInstall.js');
  res.status(202).json(startQwen3Install());
}));

router.post('/qwen3/install/cancel', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  validateRequest(emptyQuerySchema, req.body ?? {});
  const { cancelQwen3Install } = await import('../services/voice/qwen3TtsInstall.js');
  res.json(await cancelQwen3Install());
}));

// GET /api/voice/status — reachability + enabled flag + binary/model presence
router.get('/status', asyncHandler(async (_req, res) => {
  res.json(await voiceObservation.read());
}));

// GET /api/voice/llm/residency — is the on-air channel's Voice LLM resident in memory? Read-only; never loads it.
router.get('/llm/residency', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { llm } = await getAgentVoiceConfig();
  res.json(await readVoiceLlmResidency({ provider: llm?.provider, model: llm?.model }));
}));

// POST /api/voice/llm/preload — load the on-air Voice LLM now (picking a model is the user's
// action) so the first reply skips the cold load. Local backends only; the
// warm-up skips hosted providers. Answers at once: the residency badge
// follows the load, and a failed load leaves the model to load on first reply.
router.post('/llm/preload', asyncHandler(async (req, res) => {
  validateRequest(voiceLlmPreloadSchema, req.body || {});
  import('../services/voice/pipeline.js')
    .then(({ warmPromptPrefix }) => warmPromptPrefix({ reason: 'pick' }))
    .then((result) => { if (!result.warmed) console.log(`🎙️ voice.llm.preload skipped: ${result.reason}`); })
    .catch((err) => console.log(`⚠️ voice.llm.preload failed, model loads on first reply: ${err.message}`));
  res.status(202).json({ preloading: true });
}));

router.get('/facetime/status', asyncHandler(async (_req, res) => {
  res.json(await facetimeBridge.checkSetup());
}));

// FaceTime's local software installs from PortOS: the helper on the feature toggle (or this
// retry), BlackHole call audio only from its button, since macOS asks for the Mac password.
router.get('/facetime/software', asyncHandler(async (req, res) => {
  const status = getFaceTimeSoftwareStatus();
  if (requestHasHostControl(req)) return res.json(status);
  res.json({
    ...status,
    job: withoutSoftwareJobLines(status.job),
    lastJob: withoutSoftwareJobLines(status.lastJob),
  });
}));

const assertFaceTimeOn = async () => {
  // The toggle is the desired state: an install for a feature that is off would be undone.
  if (!await isInstanceFeatureEnabled('facetime')) {
    throw new ServerError('Turn FaceTime Audio on to install its software.', { status: 409, code: 'FACETIME_FEATURE_OFF' });
  }
};

router.post('/facetime/software/helper', asyncHandler(async (req, res) => {
  validateRequest(facetimeActionSchema, req.body || {});
  await assertFaceTimeOn();
  res.status(202).json(startFaceTimeHelperInstall({ io: req.app.get('io') }));
}));

router.post('/facetime/software/call-audio', asyncHandler(async (req, res) => {
  validateRequest(facetimeActionSchema, req.body || {});
  await assertFaceTimeOn();
  res.status(202).json(startCallAudioInstall({ io: req.app.get('io') }));
}));

router.post('/facetime/probe', asyncHandler(async (req, res) => {
  validateRequest(facetimeActionSchema, req.body || {});
  res.json(await facetimeBridge.probe());
}));

const FACETIME_CALL_REFUSALS = {
  'no-call-host': { code: 'NO_CALL_HOST', message: 'No FaceTime call host tab is attached' },
  'call-in-progress': { code: 'CALL_IN_PROGRESS', message: 'A FaceTime call is already in progress' },
  'dial-failed': { code: 'DIAL_FAILED', message: 'FaceTime dial failed' },
};

// Call/hangup go through callSession so the attached Call Host's PCM frames are
// accepted (sockets/voice.js drops frames while the session is idle) and
// transcript journaling stays in sync with the FaceTime window.
router.post('/facetime/call', asyncHandler(async (req, res) => {
  validateRequest(facetimeActionSchema, req.body || {});
  const result = await callSession.startCall({ origin: 'user' });
  if (!result.ok) {
    const mapped = FACETIME_CALL_REFUSALS[result.reason];
    throw new ServerError(result.message || mapped?.message || 'FaceTime call refused', {
      status: 409,
      code: mapped?.code || 'FACETIME_CALL_REFUSED',
      context: { command: 'call', reason: result.reason },
    });
  }
  res.json({ ok: true, command: 'call', state: result.state });
}));

router.post('/facetime/hangup', asyncHandler(async (req, res) => {
  validateRequest(facetimeActionSchema, req.body || {});
  if (callSession.isCallActive()) {
    await callSession.endCall('user-hangup');
    return res.json({ ok: true, command: 'hangup', state: callSession.getCallState() });
  }
  // Idle: still hang up so an orphaned FaceTime window can be closed.
  res.json(await facetimeBridge.hangup());
}));

router.get('/voices', asyncHandler(async (req, res) => {
  res.json(await listVoices(validEngine(validateRequest(voiceEngineQuerySchema, req.query).engine)));
}));

// The fine-tuned checkpoint's absolute host path stays server-side for synthesis
// (services/voice/tts.js); responses never carry it because it discloses the
// host username and install path (#22848).
const publicProfile = (profile) => {
  if (!profile?.inference) return profile;
  const { checkpointPath: _checkpointPath, ...inference } = profile.inference;
  return { ...profile, inference };
};

const notifyStudio = req => emitToOperatorsOn(req.app.get('io'), 'voice-studio:changed', {});
// Include legacy character-editor mutations so an open library stays current.
router.use('/profiles', (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') res.once('finish', () => {
    if (res.statusCode < 400) notifyStudio(req);
  });
  next();
});

router.get('/studio/profiles', asyncHandler(async (req, res) => {
  const filters = validateRequest(voiceStudioProfilesQuerySchema, req.query);
  res.json(await listStudioProfiles(filters));
}));
router.get('/profiles/:id', asyncHandler(async (req, res) => {
  const { id } = validateRequest(profileIdParamsSchema, req.params);
  res.json({ profile: publicProfile(await getVoiceProfileRequired(id)) });
}));
router.patch('/profiles/:id', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { id } = validateRequest(profileIdParamsSchema, req.params);
  const body = validateRequest(voiceProfilePatchSchema, req.body ?? {});
  res.json({ profile: publicProfile(await renameVoiceProfile(id, body)) });
}));
router.get('/studio/status', asyncHandler(async (_req, res) => {
  const { getAukStatus } = await import('../services/voice/aukRuntime.js');
  const { zonosStatus } = await import('../services/voice/zonosInstall.js');
  res.json({ ...await getAukStatus(), zonos: await zonosStatus() });
}));
router.post('/studio/setup', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  if (req.body?.size) {
    const options = validateRequest(zonosActionSchema, req.body);
    const { zonosJob, zonosStatus } = await import('../services/voice/zonosInstall.js');
    if (options.action === 'cancel') {
      if (zonosJob.status().context === options.size) await zonosJob.cancel();
    } else {
      const { configureZonos } = await import('../services/voice/zonosRuntime.js');
      configureZonos(options, () => notifyStudio(req));
    }
    return res.status(202).json(await zonosStatus());
  }
  validateRequest(facetimeActionSchema, req.body || {});
  const { startAukSetup } = await import('../services/voice/aukRuntime.js');
  res.status(202).json(startAukSetup(() => notifyStudio(req)));
}));
router.post('/studio/setup/cancel', asyncHandler(async (req, res) => {
  validateRequest(facetimeActionSchema, req.body || {});
  const { cancelAukSetup } = await import('../services/voice/aukRuntime.js');
  res.json(await cancelAukSetup());
}));
router.post('/studio/unload', asyncHandler(async (req, res) => {
  validateRequest(facetimeActionSchema, req.body || {});
  const { unloadAuk } = await import('../services/voice/aukRuntime.js');
  unloadAuk();
  notifyStudio(req);
  res.json({ ok: true });
}));
router.post('/studio/design', asyncHandler(async (req, res) => {
  const body = validateRequest(studioDesignSchema, req.body || {});
  const { createStudioVoice } = await import('../services/voice/studio.js');
  const profile = await createStudioVoice(body);
  notifyStudio(req);
  res.status(201).json({ profile: publicProfile(profile) });
}));
router.post('/studio/render', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { text, ...options } = validateRequest(studioRenderSchema, req.body);
  if (options.engine === 'qwen3-tts' && !(await listVoices(options.engine)).voices.some(v => v.voice === options.voice)) {
    throw new ServerError('Choose an available Qwen3 voice.', { status: 400 });
  }
  const signal = abortSignalFromResponse(res);
  const { wav } = isDirectedEngine(options.engine)
    ? await (await import('../services/voice/performance.js')).renderPerformance({ ...options, text }, signal)
    : await synthesize(text, { ...options, rate: 1, signal });
  res.set('Cache-Control', 'private, no-store').type('audio/wav').send(wav);
}));
router.post('/studio/samples', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const body = validateRequest(sampleCreateSchema, req.body);
  const { createSampleVoice } = await import('../services/voice/studioSamples.js');
  const profile = await createSampleVoice(body);
  notifyStudio(req);
  res.status(201).json({ profile: publicProfile(profile) });
}));
router.post('/profiles/:id/outputs', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { id } = validateRequest(profileIdParamsSchema, req.params);
  const body = validateRequest(sampleOutputSchema, req.body);
  const { addSampleOutput } = await import('../services/voice/studioSamples.js');
  res.status(201).json({ profile: publicProfile(await addSampleOutput(id, body)) });
}));
router.patch('/profiles/:id/outputs/:outputId', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { id, outputId } = validateRequest(sampleOutputParamsSchema, req.params);
  const body = validateRequest(sampleOutputPatchSchema, req.body ?? {});
  const { renameSampleOutput } = await import('../services/voice/studioSamples.js');
  res.json({ profile: publicProfile(await renameSampleOutput(id, outputId, body)) });
}));
router.delete('/profiles/:id/outputs/:outputId', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { id, outputId } = validateRequest(sampleOutputParamsSchema, req.params);
  const { deleteSampleOutput } = await import('../services/voice/studioSamples.js');
  res.json({ profile: publicProfile(await deleteSampleOutput(id, outputId)) });
}));
router.post('/profiles/:id/assign', asyncHandler(async (req, res) => {
  const { id } = validateRequest(profileIdParamsSchema, req.params);
  const body = validateRequest(studioAssignmentSchema, req.body || {});
  const { assignStudioVoice } = await import('../services/voice/studio.js');
  const profile = await assignStudioVoice(id, body);
  res.json({ profile: publicProfile(profile) });
}));

// GET /api/voice/engines
router.get('/engines', asyncHandler(async (_req, res) => {
  res.json({ engines: await listVoiceEngines() });
}));

// GET /api/voice/profiles
router.get('/profiles', asyncHandler(async (req, res) => {
  const filters = validateRequest(voiceProfileListSchema, req.query || {});
  res.json({ profiles: (await listVoiceProfiles(filters)).map(publicProfile) });
}));

// POST /api/voice/profiles/preset
router.post('/profiles/preset', asyncHandler(async (req, res) => {
  const body = validateRequest(promotePresetProfileSchema, req.body || {});
  const cfg = await getVoiceConfig();
  const preset = parsePresetVoiceId(body.voiceId);
  if (preset?.engine === 'kokoro') {
    throw new ServerError('Kokoro has been retired. Select a Piper preset to create a voice profile.', {
      status: 409, code: 'VOICE_ENGINE_RETIRED',
    });
  }
  const modelRevision = preset?.engine === 'qwen3-tts' ? DEFAULT_DESIGN_MODEL : preset?.voiceId;
  const profile = await promotePresetProfile({
    ...body,
    modelRevision,
    delivery: { rate: cfg.tts?.rate },
  });
  res.status(201).json({ profile: publicProfile(profile) });
}));

// POST /api/voice/profiles/design — create voice design candidate profile
router.post('/profiles/design', asyncHandler(async (req, res) => {
  const body = validateRequest(voiceDesignCandidateSchema, req.body || {});
  const profile = await createVoiceDesignCandidate(body);
  res.status(201).json({ profile: publicProfile(profile) });
}));

// POST /api/voice/profiles/clone — create consented clone candidate profile
router.post('/profiles/clone', asyncHandler(async (req, res) => {
  const body = validateRequest(voiceCloneCandidateSchema, req.body || {});
  const audioBuffer = Buffer.from(body.audioBase64, 'base64');
  if (audioBuffer.length > MAX_BASE64_UPLOAD_BYTES) {
    throw new ServerError(`Audio file exceeds maximum size limit of ${MAX_BASE64_UPLOAD_BYTES} bytes`, { status: 413, code: 'FILE_TOO_LARGE' });
  }
  const profile = await createClonedVoiceCandidate({
    ...body,
    audioBuffer,
  });
  res.status(201).json({ profile: publicProfile(profile) });
}));

// DELETE /api/voice/profiles/:id — withdraw consent: remove row, transcript and source recording
router.delete('/profiles/:id', asyncHandler(async (req, res) => {
  const { id: profileId } = validateRequest(profileIdParamsSchema, req.params);
  const result = await deleteVoiceProfile(profileId);
  res.json({ deleted: true, id: result.id });
}));

// POST /api/voice/profiles/:id/promote — explicitly promote candidate profile
router.post('/profiles/:id/promote', asyncHandler(async (req, res) => {
  const { id: profileId } = validateRequest(profileIdParamsSchema, req.params);
  const body = validateRequest(promoteProfileSchema, req.body || {});
  const profile = await promoteVoiceProfile(profileId, body);
  res.json({ profile: publicProfile(profile) });
}));

// POST /api/voice/profiles/:id/benchmark
router.post('/profiles/:id/benchmark', asyncHandler(async (req, res) => {
  const { id: profileId } = validateRequest(profileIdParamsSchema, req.params);
  const profile = await renderProfileBenchmark(profileId);
  res.json({ profile: publicProfile(profile) });
}));

// POST /api/voice/profiles/:id/benchmark-interactive — qualify interactive route
router.post('/profiles/:id/benchmark-interactive', asyncHandler(async (req, res) => {
  const { id: profileId } = validateRequest(profileIdParamsSchema, req.params);
  const body = validateRequest(interactiveBenchmarkSchema, req.body || {});
  const benchmark = await benchmarkProfileInteractive(profileId, body);
  res.json({ benchmark });
}));

router.post('/profiles/:id/benchmark-interactive/complete', asyncHandler(async (req, res) => {
  const { id: profileId } = validateRequest(profileIdParamsSchema, req.params);
  const body = validateRequest(interactivePlaybackReceiptSchema, req.body || {});
  const profile = await completeProfileInteractiveBenchmark(profileId, body);
  res.json({ profile: publicProfile(profile) });
}));

// Fine-tuning endpoints
router.post('/profiles/:id/fine-tune/start', asyncHandler(async (req, res) => {
  const { id: profileId } = validateRequest(profileIdParamsSchema, req.params);
  const body = validateRequest(fineTuneStartSchema, req.body || {});
  const result = await startFineTuningJob({ profileId, ...body });
  res.status(202).json(result);
}));

// Newest-first runs from their job.json sidecars, so the Voice Lab recovers a
// run (and its checkpoints) after a reload; live changes arrive on
// `voice:fine-tune:updated`.
router.get('/profiles/:id/fine-tune', asyncHandler(async (req, res) => {
  const { id: profileId } = validateRequest(profileIdParamsSchema, req.params);
  res.json({ jobs: await listFineTuningJobs(profileId) });
}));

router.get('/profiles/:id/fine-tune/:jobId', asyncHandler(async (req, res) => {
  const { id: profileId, jobId } = validateRequest(fineTuneJobParamsSchema, req.params);
  const result = await getFineTuningJobStatus(jobId, profileId);
  res.json(result);
}));

router.post('/profiles/:id/fine-tune/:jobId/cancel', asyncHandler(async (req, res) => {
  const { id: profileId, jobId } = validateRequest(fineTuneJobParamsSchema, req.params);
  const result = cancelFineTuningJob(jobId, profileId);
  res.json(result);
}));

router.post('/profiles/:id/fine-tune/:jobId/promote', asyncHandler(async (req, res) => {
  const { id: profileId, jobId } = validateRequest(fineTuneJobParamsSchema, req.params);
  const body = validateRequest(fineTunePromoteSchema, req.body || {});
  const profile = await promoteCheckpoint({
    profileId,
    jobId,
    checkpointId: body.checkpointId,
  });
  res.json({ profile: publicProfile(profile) });
}));

// POST /api/voice/piper/fetch
router.post('/piper/fetch', asyncHandler(async (req, res) => {
  const { voice } = validateRequest(voicePiperFetchBodySchema, req.body ?? {});
  if (!findPiperVoice(voice)) {
    throw new ServerError(`unknown piper voice: ${voice}`, { status: 400 });
  }
  const cfg = await getVoiceConfig();
  const result = await downloadPiperVoice(voice, cfg);
  res.json({ voice, ...result });
}));

// POST /api/voice/test
router.post('/test', asyncHandler(async (req, res) => {
  const { text, voice: requestedVoice, engine: requestedEngine } = validateRequest(voiceTestBodySchema, req.body ?? {});
  const voice = requestedVoice || undefined;
  const engine = validEngine(requestedEngine);
  const { wav, latencyMs } = await synthesize(text, { voice, engine });
  res.setHeader('Content-Type', 'audio/wav');
  res.setHeader('X-TTS-Latency-Ms', String(latencyMs));
  res.send(wav);
}));

router.post('/whisper', asyncHandler(async (req, res) => {
  const parsed = whisperActionSchema.safeParse(req.body || {});
  if (!parsed.success) {
    throw new ServerError(
      `Invalid whisper payload: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`,
      { status: 400, code: 'VALIDATION_ERROR' },
    );
  }
  const { action } = parsed.data;
  if (action === 'stop') {
    await stopWhisper();
    invalidateHealthCache();
    return res.json({ success: true, action: 'stop' });
  }
  const cfg = await getVoiceConfig();
  const result = await startWhisper(cfg);
  invalidateHealthCache();
  res.json({ success: true, action: 'start', ...result });
}));

export default router;
