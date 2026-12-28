/**
 * Music generation routes (the Music studio's on-device generator surface).
 *
 *   GET  /api/music/engines              → { engines, defaultEngine }
 *   POST /api/music/describe             → { description, llm }
 *   POST /api/music/lyrics               → { lyrics, llm }
 *   POST /api/music/code                 → { language, code, llm }
 *   POST /api/music/generate             → { jobId, position, status }
 *
 * `describe`/`lyrics` are the Generate tab's stepped designer (#4305): an LLM
 * expands a short reference/vibe into a rich conditioning prompt, then writes
 * lyrics from it. Both are one-shot, user-triggered calls — the studio never
 * fires them on its own (AI Provider Usage Policy). `waveform` is the same
 * designer's "Drawn waveform" engine: the LLM paints strokes on a stereo
 * spectrogram canvas (server/lib/paintedCanvas.js) that the browser plays directly.
 * `code` is its "Code" engine: the LLM writes the piece for a sandboxed browser
 * player or contained server renderer. Authoring itself can launch a
 * coding CLI/TUI agent (including via fallback), so all four designer routes
 * require operator authority through the central host-control gate.
 *
 * Generation (`queueMusicGeneration`, services/musicGeneration.js — shared with the
 * autonomous Music Video run) runs the engine-agnostic `generateMusic` (server/services/pipeline/
 * musicGen.js) through the unified audio media-job lane. The completion hook
 * lands the WAV in the shared music library and creates or updates the Track,
 * independently of whether the requesting browser remains mounted. The pipeline
 * audio stage has its own generator routes; this is the studio's standalone path.
 *
 * Generation is acknowledged immediately and drained by the audio media-job
 * lane, so a long render never holds the HTTP request open.
 */

import { mrtSchema, runtimeQuerySchema, installSchema, describeSchema, lyricsSchema, codeShape, codeSchema, synthReferenceSchema, synthSampleParamsSchema, synthSampleQuerySchema, generateSchema } from '../lib/musicValidation.js';
import { emptyQuerySchema } from '../lib/queryValidation.js';
import { Router } from '../lib/http/index.js';
import { failValidation, asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { streamSetupScriptInstall } from '../lib/setupScript/streamSetupScriptInstall.js';
import {
  ENGINES, findEngine, findShippedMusicModelByRepo, composeMusicLyrics, musicInputRecord, isEngineHealthy, isEnginePlatformSupported,
  enginePlatformLabel, resolveEngineVramReadiness, MUSIC_VRAM_READINESS,
  formatEngineVramReadinessMessage,
} from '../services/pipeline/musicGen.js';
import { addAudioModel, removeAudioModel, isValidRepoId } from '../services/audioModels.js';
import { listMusicEngineCapabilities } from '../services/musicEngineCapabilities.js';
import { describeMusic, writeLyrics } from '../services/musicDesigner.js';
import { previewMusicCodePrompt, writeMusicCode } from '../services/musicCode.js';
import { startHfDownloadStream } from '../services/hfDownloadStream.js';
import { onClientDisconnect, openSseStream } from '../lib/sseDownload.js';
import { inspectModelCache, isHfCommit } from '../lib/hfCache.js';
import { getCudaCapability } from '../lib/cudaCapability.js';
import { composeMusicPrompt, queueMusicGeneration } from '../services/musicGeneration.js';

import sunoMcp from './sunoMcp.js';

const router = Router();

router.post('/mrt3', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const command = validateRequest(mrtSchema, req.body);
  const disconnect = new AbortController();
  onClientDisconnect(req, res, () => disconnect.abort());
  const { liveMusic } = await import('../services/music/mrt3.js');
  res.json(await liveMusic(command, { signal: disconnect.signal }));
}));
router.use('/suno', sunoMcp);

// Only one library decode per process, including the time spent sending its
// bounded PCM to the browser. PortOS's regular /api session gate applies.
let sendingSample = false;
router.get('/code/samples/:filename', asyncHandler(async (req, res) => {
  const { filename } = validateRequest(synthSampleParamsSchema, req.params);
  const { sha256 } = validateRequest(synthSampleQuerySchema, req.query);
  if (sendingSample) throw new ServerError('A Synth sample is already loading. Try again after it finishes.', { status: 409 });
  sendingSample = true;
  const disconnect = new AbortController();
  onClientDisconnect(req, res, () => disconnect.abort());
  try {
    const { loadSynthLibraryAudio, synthSampleWavHeader } = await import('../lib/songSynth/songSynthLibraryAudio.js');
    const pcm = await loadSynthLibraryAudio({ filename, sha256 }, { signal: disconnect.signal });
    const header = synthSampleWavHeader(pcm.byteLength);
    res.type('audio/wav');
    res.set({ 'Content-Length': String(header.length + pcm.byteLength), 'Cache-Control': 'private, no-store' });
    await new Promise((resolve) => {
      res.once('close', resolve);
      res.write(header);
      res.end(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength), resolve);
    });
  } finally {
    sendingSample = false;
  }
}));

// GET /api/music/engines — every selectable backend with its models (shipped +
// user-installed, merged), duration window, lyric capability, auto-duration
// support, and a `ready` flag (the opt-in venv is provisioned). The UI gates its
// Generate affordance + shows the install hint from this.
router.get('/engines', asyncHandler(async (_req, res) => {
  res.json(await listMusicEngineCapabilities());
}));

// --- Install music runtime venvs -------------------------------------------
// Mirrors the image/video in-app setup flow: the client opens a POST fetch stream
// and we shell out to the canonical setup script with the selected engine's
// INSTALL_* env var set. Keeping the bash path as the single installer source
// avoids a second Node implementation drifting from scripts/setup-image-video.sh.

const requireMusicEngine = (runtime) => {
  const engine = findEngine(runtime);
  if (!engine) {
    throw new ServerError(
      `Unknown music runtime: ${runtime}. Expected one of: ${Object.keys(ENGINES).join(', ')}`,
      { status: 400, code: 'UNKNOWN_MUSIC_RUNTIME' },
    );
  }
  return engine;
};

const sendRuntimeStatus = async (req, res) => {
  const runtime = String(validateRequest(runtimeQuerySchema, req.query).runtime || '');
  const engine = requireMusicEngine(runtime);
  res.json({
    runtime: engine.id,
    label: engine.name,
    installed: await isEngineHealthy(engine.id),
    venvPath: engine.resolvePython() || null,
    expectedVenvPath: engine.venvDefault,
    installEnvVar: engine.installEnv,
  });
};

// Backward-compatible read surface for stale clients and status pollers. GET
// reports readiness only; installing is restricted to the POST route below.
router.get('/setup/runtime-install', asyncHandler(sendRuntimeStatus));

const runtimeInstallInFlight = new Map();

router.post('/setup/runtime-install', asyncHandler(async (req, res) => {
  const runtime = String(validateRequest(runtimeQuerySchema, req.query).runtime || '');
  // Validate before flushing SSE headers so callers receive the standard
  // { error, code, timestamp } response for a bad runtime.
  const engine = requireMusicEngine(runtime);
  const { send, safeEnd } = openSseStream(res);

  if (engine.hosted) {
    send({ type: 'complete', message: `${engine.name} needs no install. Sign in to Google in the PortOS Browser.` });
    return safeEnd();
  }

  const pythonPath = () => engine.resolvePython() || engine.venvDefault;
  return streamSetupScriptInstall({
    inFlight: runtimeInstallInFlight,
    runtime: engine.id,
    label: engine.name,
    target: engine.venvDefault,
    env: { [engine.installEnv]: '1' },
    startingMessage: `Starting ${engine.name} install.`,
    send,
    safeEnd,
    onDisconnect: (handler) => onClientDisconnect(req, res, handler),
    isResponseEnded: () => res.writableEnded,
    preflight: async (isActive) => {
      if (!isEnginePlatformSupported(engine.id)) {
        return { error: `${engine.name} requires ${enginePlatformLabel(engine.id)} and cannot be installed on this host.` };
      }
      if (engine.cudaRequired) {
        const cuda = await getCudaCapability();
        if (!isActive()) return;
        if (cuda.status !== 'available') {
          return { error: cuda.status === 'unknown'
            ? `${engine.name} cannot be installed because CUDA availability could not be determined.`
            : `${engine.name} requires an NVIDIA CUDA GPU and cannot be installed on this host.` };
        }
        const vram = resolveEngineVramReadiness(engine.id, cuda);
        if (vram.state !== MUSIC_VRAM_READINESS.SUFFICIENT) {
          return { error: formatEngineVramReadinessMessage(engine.id, vram, 'installed') };
        }
      }

      // Force a fresh probe so a cached healthy verdict cannot skip a repair.
      if (await isEngineHealthy(engine.id, { refresh: true })) return { installedAt: pythonPath() };
    },
    verify: async (code, isActive) => {
      if (!isActive()) return;
      if (code !== 0) return { type: 'error', message: `Installer exited with code ${code}.` };
      if (await isEngineHealthy(engine.id, { refresh: true })) {
        return { type: 'complete', message: `${engine.name} ready: ${pythonPath()}` };
      }
      return { type: 'error', message: `Installer exited 0 but ${engine.name} is still not available. Check the log above for setup errors.` };
    },
  });
}));

// --- Install additional audio models from HuggingFace -----------------------
// The shipped per-engine model lists (musicGen.js) cover the common checkpoints;
// these endpoints let a user add more HF repos (e.g. a larger MusicGen, an
// AudioLDM2 variant) using the SAME HF-download path as the image/video model
// installer. A registered model's id is its repo id, which the sidecar passes
// to --model, so it's selectable for generation immediately.

// POST /api/music/models — register the repo, STREAM its HF download as SSE
// (text/event-stream), then ROLL BACK the registration if the download didn't
// actually land. Registering up front (before the stream's `complete` frame)
// means the model is durably persisted by the time the client's post-stream
// `/engines` refresh runs — no race. The rollback (de-register when the cache
// is still empty after a failed/cancelled download) means a typo / private /
// gated / auth-failed repo doesn't linger as a bogus "installed" model. Net:
// a completed install is always registered, a failed one never is.
router.post('/models', asyncHandler(async (req, res) => {
  const body = validateRequest(installSchema, req.body ?? {});
  const engine = findEngine(body.engine);
  if (!engine) throw new ServerError('Unknown audio engine', { status: 400, code: 'AUDIO_MODEL_UNKNOWN_ENGINE' });
  // Reject install for engines that can't render a custom HF checkpoint (e.g.
  // ACE-Step, which uses a fixed checkpoint_dir) — otherwise a downloaded repo
  // would register as selectable but the sidecar would ignore it.
  const shippedModel = findShippedMusicModelByRepo(engine, body.repo);
  const fixedModel = engine.fixedModelInstall && shippedModel;
  if (!engine.customModels && !fixedModel) {
    throw new ServerError(`${engine.name} does not support custom HuggingFace models`, { status: 400, code: 'AUDIO_MODEL_ENGINE_FIXED' });
  }
  if (!isValidRepoId(body.repo)) throw new ServerError('Invalid HuggingFace repo id', { status: 400, code: 'AUDIO_MODEL_INVALID_REPO' });
  if (engine.supportsModelRevision && shippedModel && !isHfCommit(shippedModel.revision)) {
    throw new ServerError(`${engine.name} requires a pinned Hugging Face commit revision`, {
      status: 500, code: 'AUDIO_MODEL_REVISION_MISSING',
    });
  }
  // Register first so it's durable before the stream signals completion.
  if (!fixedModel) await addAudioModel({ engine: body.engine, repo: body.repo, name: body.name });
  const repo = shippedModel?.repo ?? body.repo;
  const revision = shippedModel?.revision;
  // Hand the response to the shared SSE driver — it owns writeHead/end + the
  // in-flight dedupe + client-disconnect kill. Resolves after the stream ends.
  // A shipped fixed model may declare `downloadIgnore` to skip repo paths its
  // runtime never loads (see MINIMAX_MUSIC3_MODELS) — a user-added repo has no
  // such contract, so it always gets the full snapshot.
  const downloadTarget = { repo, ignore: shippedModel?.downloadIgnore ?? [], ...(revision ? { revision } : {}) };
  await startHfDownloadStream({
    req,
    res,
    repos: [downloadTarget],
  });
  // Roll back if the weights aren't actually present now (failed/cancelled
  // download) so a bogus repo doesn't persist. Best-effort: a rollback failure
  // is logged by the service, not surfaced (the response already closed).
  const cached = await inspectModelCache(repo, revision ? { revision } : {}).catch(() => ({ cached: false }));
  if (!cached.cached) {
    if (!fixedModel) await removeAudioModel({ engine: body.engine, id: body.repo }).catch(() => {});
  }
}));

// DELETE /api/music/models/:engine/*id — de-register a user-added model. The id
// is an HF repo id (contains a slash), so it's captured as a named trailing
// wildcard (`*id`, path-to-regexp v8) rather than a single `:id` segment.
// path-to-regexp returns the splat as an array of path segments; rejoin with
// `/` to reconstruct the repo id. Cached weights are left to the HF cache;
// shipped defaults can't be removed here (no-op → 200 {removed:false}).
router.delete('/models/:engine/*id', asyncHandler(async (req, res) => {
  const splat = req.params.id;
  const id = Array.isArray(splat) ? splat.join('/') : String(splat || '');
  const removed = await removeAudioModel({ engine: req.params.engine, id });
  res.json({ removed });
}));

// POST /api/music/describe — expand a short reference/vibe into a rich musical
// description the audio engine can condition on. One explicit user action per
// call; nothing here runs unprompted.
router.post('/describe', asyncHandler(async (req, res) => {
  const parsed = describeSchema.safeParse(req.body ?? {});
  if (!parsed.success) failValidation(parsed);
  const body = parsed.data;
  const { description, llm, sentPrompt, promptAdditions } = await describeMusic({
    concept: body.concept,
    guidance: body.guidance,
    template: body.template,
    providerId: body.providerId,
    model: body.model,
    effort: body.effort,
  });
  res.json({ description, llm, sentPrompt, promptAdditions });
}));

// POST /api/music/lyrics — write original lyrics from that description plus the
// user's extra guidance, in the `[verse]`/`[chorus]` syntax the lyric-aware
// engines expect.
router.post('/lyrics', asyncHandler(async (req, res) => {
  const parsed = lyricsSchema.safeParse(req.body ?? {});
  if (!parsed.success) failValidation(parsed);
  const body = parsed.data;
  const { lyrics, llm, sentPrompt, promptAdditions } = await writeLyrics({
    description: body.description,
    request: body.request,
    targetSeconds: body.targetSeconds,
    guidance: body.guidance,
    template: body.template,
    providerId: body.providerId,
    model: body.model,
    effort: body.effort,
  });
  res.json({ lyrics, llm, sentPrompt, promptAdditions });
}));

// The existing host-control policy covers this POST. No URL or path is accepted.
router.post('/code/reference-audio', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { trackId, renderId } = validateRequest(synthReferenceSchema, req.body ?? {});
  const { analyzeSynthReferenceTrack } = await import('../services/music/synthAudioReference.js');
  res.json(await analyzeSynthReferenceTrack(trackId, renderId));
}));

// POST /api/music/code — have the LLM write the piece in the selected language.
// The selected provider or fallback can execute a coding agent on the host;
// the central host-control gate requires operator authority.
router.post('/code', asyncHandler(async (req, res) => {
  const body = validateRequest(codeSchema, req.body ?? {});
  res.json(await writeMusicCode({ ...body, allowSourceDownload: true }));
}));

// POST /api/music/code/preview — the prompt /code would send; no provider work.
router.post('/code/preview', asyncHandler(async (req, res) => {
  res.json(previewMusicCodePrompt(validateRequest(codeShape, req.body ?? {})));
}));

// Local caption preview: pure composition, no queue, peer probe or provider work.
router.post('/prompt-preview', asyncHandler(async (req, res) => {
  const body = validateRequest(generateSchema, req.body ?? {});
  if (body.engine !== undefined && !findEngine(body.engine)) {
    throw new ServerError(`Unknown audio engine: ${body.engine}`, { status: 400, code: 'PIPELINE_MUSIC_UNKNOWN_ENGINE' });
  }
  res.json(musicInputRecord(body.engine, composeMusicPrompt(body), composeMusicLyrics({ ...body, lyrics: body.instrumentalOnly ? '' : body.lyrics })));
}));

router.post('/generate', asyncHandler(async (req, res) => {
  const body = validateRequest(generateSchema, req.body ?? {});
  res.status(202).json(await queueMusicGeneration(body));
}));

export default router;
