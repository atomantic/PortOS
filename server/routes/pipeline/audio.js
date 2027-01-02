/**
 * Pipeline audio routes — TTS voices/preview/synthesis, the audio stage's
 * per-line VO operations, the shared music library (upload / generate /
 * attach), and arc-driven audio cues.
 */

import { unlink } from 'node:fs/promises';
import { createKeyCachedQueue } from '../../../lib/createKeyCachedQueue.js';
import { Router } from '../../lib/http/index.js';
import {
  ttsPreviewSchema,
  ttsNarrateSchema,
  ttsNarrateSegmentSchema,
  ttsNarrateSegmentRescoreSchema,
  extractAudioLinesSchema,
  lineEditSchema,
  lineRenderSchema,
  musicAttachSchema,
  musicUploadSchema,
  createPipelineMusicSchemas,
  cuePromptSchema,
} from '../../lib/pipeline/pipelineValidation.js';
import { asyncHandler, ServerError } from '../../lib/errorHandler.js';
import { emptyQuerySchema } from '../../lib/queryValidation.js';
import { voiceOverRenderSchema } from '../../lib/projectVoiceOver.js';
import { validateRequest } from '../../lib/validateRequest.js';
import * as seriesSvc from '../../services/pipeline/series.js';
import { listTracks } from '../../services/tracks/index.js';
import { withLibraryNames } from '../../services/tracks/libraryNames.js';
import * as issuesSvc from '../../services/pipeline/issues.js';
import { getSeriesCanon } from '../../services/pipeline/seriesCanon.js';
import { resolveSeriesLlmOverride } from '../../lib/seriesLlmOverride.js';
import { compareSpeech } from '../../lib/speechMatch.js';
import { listAllVoices, synthesizeToFile, parseVoiceId, extractDialogueLines, resolveVoiceForLine } from '../../services/pipeline/audio.js';
import { narrateProse } from '../../services/pipeline/manuscriptNarration.js';
import { markOutdatedVoiceLines } from '../../services/pipeline/voiceLineFreshness.js';
import { synthesize as synthesizeVoice } from '../../services/voice/tts.js';
import {
  clearVoiceProfileRender,
  recordVoiceProfileRender,
  resolveCharacterVoice,
} from '../../services/voice/profiles.js';
import {
  listMusicLibrary,
  importUploadedTrack,
  deleteMusicTrack,
  statMusicTrack,
  isSupportedMusicUpload,
  MUSIC_SOURCE,
  MUSIC_UPLOAD_MAX_BYTES,
} from '../../services/pipeline/musicLibrary.js';
import {
  ENGINES,
  DEFAULT_ENGINE_ID,
} from '../../services/pipeline/musicGen.js';
import { listMusicEngineCapabilities, musicEngineReadinessReason } from '../../services/musicEngineCapabilities.js';
import { deriveAudioCues, preserveRenderedCues } from '../../services/pipeline/audioCues.js';
import { uploadSingle } from '../../lib/multipart.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { mapServiceError } from './shared.js';
import { listJobs } from '../../services/mediaJobQueue/index.js';
import { enqueueMediaBatch } from '../../services/mediaJobQueue/admission.js';
import { audioStatusAfterMusicChange, audioMusicJobOwner } from '../../lib/pipeline/pipelineIssueConfig.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';

const { musicGenerateSchema, cuesGenerateSchema, cueRenderSchema, cueBatchRenderSchema } = createPipelineMusicSchemas(ENGINES);

const router = Router();
const serializeAudioAdmission = createKeyCachedQueue();

// Every response the audio page applies carries the computed `outdated` marks.
async function presentStage(issue, stage) {
  const shown = await markOutdatedVoiceLines(issue);
  return { issue: shown, stage: shown === issue ? stage : shown.stages.audio };
}

// Merged voice list across every supported TTS engine (Kokoro + Piper today;
// future ElevenLabs/etc. when added). Each voice is namespaced with
// `engine:voiceName` so the character voice picker shows a single flat list.
router.get('/tts/voices', asyncHandler(async (_req, res) => {
  res.json({ voices: await listAllVoices() });
}));

router.post('/tts/voice-over', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { lines, regenerateId, inspect } = validateRequest(voiceOverRenderSchema, req.body);
  const { renderProjectVoices } = await import('../../services/pipeline/projectVoiceOver.js');
  res.json({ lines: await renderProjectVoices(lines, { regenerateId, inspect }) });
}));

// Audition a voice before binding it to a character. Returns the rendered
// WAV inline so the picker can <audio> it without persisting anything. Body:
// { voiceId, text? } — text defaults to a short generic sample.
const DEFAULT_PREVIEW_TEXT = 'The morning fog burned off slow that day, and nothing felt quite the same after.';
router.post('/tts/preview', asyncHandler(async (req, res) => {
  const body = validateRequest(ttsPreviewSchema, req.body ?? {});
  const { engine, voice } = parseVoiceId(body.voiceId);
  const text = body.text || DEFAULT_PREVIEW_TEXT;
  // An unknown voice already arrives as a 400 UNKNOWN_VOICE ServerError from the TTS façade.
  const { wav, latencyMs, engine: usedEngine } = await synthesizeVoice(text, {
    ...(engine ? { engine } : {}),
    ...(voice ? { voice } : {}),
  });
  res.setHeader('Content-Type', 'audio/wav');
  res.setHeader('X-TTS-Latency-Ms', String(latencyMs));
  res.setHeader('X-TTS-Engine', usedEngine);
  res.send(wav);
}));

// Narrate arbitrary manuscript prose for read-aloud proofing (#1304). Splits
// the text into sentence segments, synthesizes each via the local TTS engines,
// and returns per-segment audio + duration + readability flags so the
// manuscript editor can play a karaoke-style read-along. Non-destructive — the
// WAVs land in PATHS.audio exactly like /tts/preview + the dialogue render.
router.post('/tts/narrate', asyncHandler(async (req, res) => {
  const body = validateRequest(ttsNarrateSchema, req.body ?? {});
  const result = await narrateProse({ text: body.text, voiceId: body.voiceId })
    .catch((err) => { throw mapServiceError(err); });
  res.json(result);
}));

// Re-render ONE narration segment (#10258). Narration segments are client-held
// (the read-aloud modal never persists them), so this is stateless: the client
// sends the segment text back and gets fresh audio + a fresh spoken-text check.
// `expectedSpeech` is the user's accepted recognizer spelling for the segment.
router.post('/tts/narrate/segment', asyncHandler(async (req, res) => {
  const body = validateRequest(ttsNarrateSegmentSchema, req.body ?? {});
  const result = await synthesizeToFile({
    text: body.text,
    voiceId: body.voiceId,
    expectedSpeech: body.expectedSpeech || undefined,
  }).catch((err) => { throw mapServiceError(err); });
  res.json({
    filename: result.filename,
    durationMs: result.durationMs,
    verification: result.verification,
    engine: result.engine,
    voiceId: result.voiceId || null,
  });
}));

// "Accept as spoken" for a narration segment: re-score the segment's stored
// `heard` text against a new `expectedSpeech` target. No STT call — mirrors the
// audio-line PATCH. A segment with nothing heard stays `unverified`.
router.patch('/tts/narrate/segment', asyncHandler(async (req, res) => {
  const body = validateRequest(ttsNarrateSegmentRescoreSchema, req.body ?? {});
  const expectedSpeech = body.expectedSpeech || null;
  if (!body.heard.trim()) {
    return res.json({ expectedSpeech, verification: { status: 'unverified', similarity: null, heard: '' } });
  }
  const { status, similarity } = compareSpeech(expectedSpeech || body.text, body.heard);
  res.json({ expectedSpeech, verification: { status, similarity, heard: body.heard } });
}));

// Walk the issue's storyboards.scenes[].dialogue and populate
// stages.audio.lines[]. `force: true` replaces existing lines wholesale;
// the default refuses overwrite when lines[] is already populated so a
// stray click can't wipe a user's manual edits.
router.post('/issues/:id/stages/audio/extract-lines', asyncHandler(async (req, res) => {
  const body = validateRequest(extractAudioLinesSchema, req.body ?? {});
  const issue = await issuesSvc.getIssue(req.params.id).catch((err) => { throw mapServiceError(err); });
  issuesSvc.assertStageUnlocked(issue, 'audio');
  const existingLines = issue.stages?.audio?.lines || [];
  if (existingLines.length > 0 && !body.force) {
    throw new ServerError(
      `Audio stage already has ${existingLines.length} line${existingLines.length === 1 ? '' : 's'}. Pass force: true to replace.`,
      { status: 409, code: 'PIPELINE_AUDIO_LINES_EXIST' },
    );
  }
  const series = await seriesSvc.getSeries(issue.seriesId).catch((err) => { throw mapServiceError(err); });
  // Carry forward voices, recordings and start times on re-extract when the same
  // speaker + line text appears in the fresh extraction — otherwise a small edit
  // anywhere upstream would silently take every line out of the episode.
  // Phase B.4: canon lives on the linked universe — bind dialogue speakers
  // by name against `universe.characters` instead of the now-defunct
  // `series.characters`.
  const canon = await getSeriesCanon(series);
  const { lines, preservedCount, droppedCount, droppedWithWorkCount } = extractDialogueLines(issue, { characters: canon.characters }, {
    preserveFrom: existingLines,
  });
  const { issue: updatedIssue, stage } = await issuesSvc.updateStage(req.params.id, 'audio', {
    status: lines.length ? 'ready' : 'empty',
    lines,
    errorMessage: '',
  });
  res.json({ ...await presentStage(updatedIssue, stage), lineCount: lines.length, preservedCount, droppedCount, droppedWithWorkCount });
}));

// Per-line edit endpoint. Replaces the prior whole-stage PATCH path so a
// blur-save against line N can't clobber a concurrent edit against line M
// — the server merges against the freshest persisted record inside the
// per-issue write queue. Patch fields are intentionally narrow (text +
// voiceIdOverride); the per-line audio fields are owned by the render path.
router.patch('/issues/:id/stages/audio/lines/:lineIdx', asyncHandler(async (req, res) => {
  const lineIdx = Number(req.params.lineIdx);
  if (!Number.isInteger(lineIdx) || lineIdx < 0) {
    throw new ServerError('lineIdx must be a non-negative integer', {
      status: 400, code: 'PIPELINE_AUDIO_BAD_INDEX',
    });
  }
  const body = validateRequest(lineEditSchema, req.body ?? {});
  if (Object.keys(body).length === 0) {
    throw new ServerError('patch must include at least one field', {
      status: 400, code: 'VALIDATION_ERROR',
    });
  }
  const { issue: updatedIssue, stage } = await issuesSvc.updateStageWithLatest(
    req.params.id,
    'audio',
    (current) => {
      const lines = Array.isArray(current?.lines) ? current.lines : [];
      const line = lines[lineIdx];
      if (!line) {
        throw new ServerError(`lineIdx ${lineIdx} out of range (have ${lines.length})`, {
          status: 404, code: 'PIPELINE_AUDIO_LINE_NOT_FOUND',
        });
      }
      const next = { ...line };
      if ('text' in body) next.text = body.text;
      if ('voiceIdOverride' in body) next.voiceIdOverride = body.voiceIdOverride;
      if ('offsetSec' in body) next.offsetSec = body.offsetSec;
      if ('expectedSpeech' in body) next.expectedSpeech = body.expectedSpeech || null;
      // Re-score the last heard text against the new target; no STT call. The
      // line's own `expectedSpeech` stays the target when only the text changes.
      if (('text' in body || 'expectedSpeech' in body) && next.verification && next.verification.status !== 'unverified') {
        const { status, similarity } = compareSpeech(next.expectedSpeech || next.text, next.verification.heard);
        next.verification = { ...next.verification, status, similarity };
      }
      const nextLines = [...lines];
      nextLines[lineIdx] = next;
      return { status: 'edited', lines: nextLines };
    },
  ).catch((err) => { throw mapServiceError(err); });
  res.json({ ...await presentStage(updatedIssue, stage), lineIdx });
}));

// Render one VO line. Voice resolution priority:
//   1. body.voiceId           (per-request override)
//   2. line.voiceIdOverride   (per-line override saved on the issue)
//   3. character.voiceId      (linked-universe canon binding via getSeriesCanon)
//   4. (none → uses the configured default voice via synthesize())
router.post('/issues/:id/stages/audio/lines/:lineIdx/render', asyncHandler(async (req, res) => {
  const lineIdx = Number(req.params.lineIdx);
  if (!Number.isInteger(lineIdx) || lineIdx < 0) {
    throw new ServerError('lineIdx must be a non-negative integer', {
      status: 400, code: 'PIPELINE_AUDIO_BAD_INDEX',
    });
  }
  const body = validateRequest(lineRenderSchema, req.body ?? {});
  const issue = await issuesSvc.getIssue(req.params.id).catch((err) => { throw mapServiceError(err); });
  issuesSvc.assertStageUnlocked(issue, 'audio');
  const lines = issue.stages?.audio?.lines || [];
  const line = lines[lineIdx];
  if (!line) {
    throw new ServerError(`lineIdx ${lineIdx} out of range (have ${lines.length})`, {
      status: 404, code: 'PIPELINE_AUDIO_LINE_NOT_FOUND',
    });
  }
  // Resolve voice via the shared priority chain (explicit > line override
  // > character binding > project default). One source of truth, reused by
  // the eventual "render all" flow + unit-tested for priority order. Skip
  // the canon load when a higher-priority resolver will win — otherwise
  // every per-line render pays two file reads it doesn't use.
  const needsCanon = !body.voiceId?.trim() && !line.voiceIdOverride && line.characterId;
  let canon = null;
  let series = null;
  if (needsCanon) {
    series = await seriesSvc.getSeries(issue.seriesId).catch(() => null);
    if (series) canon = await getSeriesCanon(series);
  }
  const characterVoiceId = resolveVoiceForLine(line, canon, { explicit: body.voiceId });
  const profileResolution = needsCanon && series?.universeId
    ? await resolveCharacterVoice({
      universeId: series.universeId,
      characterId: line.characterId,
      characterVoiceId,
      route: 'studio',
    })
    : null;
  const voiceId = profileResolution?.voiceId ?? characterVoiceId;
  const synthResult = await synthesizeToFile({
    text: line.text,
    voiceId,
    profileId: profileResolution?.profileId || undefined,
    route: 'studio',
    expectedSpeech: line.expectedSpeech || undefined,
  })
    .catch((err) => { throw mapServiceError(err); });
  // The WAV is already on disk. The render provenance row and the stage row
  // that name it commit under one lease, so a backup cut can never dump a row
  // naming audio its file copy had not reached (#9982).
  const { issue: updatedIssue, stage } = await withBackupAssetPublication(() => issuesSvc.updateStageWithLatest(
    req.params.id,
    'audio',
    async (currentStage) => {
      const currentLines = currentStage?.lines || [];
      const currentIndex = line.id && currentLines[lineIdx]?.id !== line.id
        ? currentLines.findIndex((entry) => entry.id === line.id)
        : lineIdx;
      const currentLine = currentLines[currentIndex];
      if (!currentLine) {
        throw new ServerError('The line was removed while rendering.', {
          status: 404, code: 'PIPELINE_AUDIO_LINE_NOT_FOUND',
        });
      }
      if (currentLine.text !== line.text) {
        throw new ServerError('Line text changed while rendering. Render again.', {
          status: 409, code: 'PIPELINE_AUDIO_LINE_CHANGED',
        });
      }

      if (synthResult.provenance) {
        await recordVoiceProfileRender({
          issueId: issue.id,
          lineId: currentLine.id,
          audioFilename: synthResult.filename,
          latencyMs: synthResult.latencyMs,
          durationMs: synthResult.durationMs,
          provenance: synthResult.provenance,
        });
      } else {
        await clearVoiceProfileRender({ issueId: issue.id, lineId: currentLine.id });
      }
      const nextLines = [...currentLines];
      nextLines[currentIndex] = {
        ...currentLine,
        audioJobId: null,
        audioFilename: synthResult.filename,
        verification: synthResult.verification,
        // The voice the line asked for, which is what a later read compares. A
        // voice profile may have synthesized it under another id.
        renderedFrom: { text: line.text, voiceId: characterVoiceId || null },
      };
      return { status: 'edited', lines: nextLines, errorMessage: '' };
    },
  ));
  res.json({
    ...await presentStage(updatedIssue, stage), lineIdx,
    filename: synthResult.filename,
    verification: synthResult.verification,
    engine: synthResult.engine,
    voiceId: synthResult.voiceId || voiceId,
    profileId: synthResult.profileId,
    profileRevision: synthResult.profileRevision,
    degradedVoiceBinding: profileResolution?.degraded || false,
    voiceWarning: profileResolution?.warning || null,
  });
}));

// Music library — shared across every issue; the audio stage stores only a
// pointer (`music.trackFilename`). Local OSS generation (4c.2) and 3rd-party
// engines (4c.3) plug in as sibling sources behind the same library list.

const musicUpload = uploadSingle('track', {
  limits: { fileSize: MUSIC_UPLOAD_MAX_BYTES },
  fileFilter: (_req, file, cb) => {
    if (isSupportedMusicUpload(file)) {
      cb(null, true);
    } else {
      cb(new ServerError(
        'Unsupported audio format — accepted: MP3, WAV, M4A, OGG, FLAC',
        { status: 400, code: 'PIPELINE_MUSIC_UNSUPPORTED_FORMAT' },
      ));
    }
  },
});

// Attaching/generating/uploading a single track means "use this one track as
// the episode bed" — flip audioMode to 'uploaded-track' so the stitcher
// actually muxes it. Without this a new issue stays at the default 'per-clip'
// mode, which (correctly) ignores the music pointer, so the track would land on
// the issue but never play (issue #863). Only override the generated/silent
// modes when the user explicitly attaches a single track — those are deliberate
// strategy choices we shouldn't silently undo for an unrelated music write... but
// since all three routes ARE the "set the single track" action, the override is
// the user's intent. The delete route mirrors this: clearing the only track
// reverts an 'uploaded-track' issue to 'per-clip', leaving generated/silent be.
const audioModeAfterTrackSet = () => 'uploaded-track';
const audioModeAfterTrackClear = (stage) =>
  (stage.audioMode === 'uploaded-track' ? 'per-clip' : stage.audioMode);

router.get('/audio/music-library', asyncHandler(async (_req, res) => {
  res.json({ tracks: await withLibraryNames(await listMusicLibrary(), listTracks) });
}));

router.get('/audio/music/generators', asyncHandler(async (_req, res) => {
  const capabilities = await listMusicEngineCapabilities();
  const engines = capabilities.engines.map((engine) => {
    // The pipeline render routes accept shipped IDs; the Music studio also
    // offers user models through its separate generation workflow.
    const models = engine.models.filter((model) => !model.userAdded).map(({ id, name }) => ({ id, name }));
    const reasonForModel = (modelId) => musicEngineReadinessReason(
      engine, !engine.fixedModelInstall || engine.modelReadyById?.[modelId] === true,
    );
    const unavailableReason = reasonForModel(engine.defaultModelId);
    return {
      id: engine.id,
      name: engine.name,
      models,
      defaultModelId: engine.defaultModelId,
      defaultDurationSec: engine.defaultDurationSec,
      minDurationSec: engine.minDurationSec,
      maxDurationSec: engine.maxDurationSec,
      installEnv: engine.installEnv,
      platformSupported: engine.platformSupported,
      platformLabel: engine.platformLabel,
      runtimeReady: engine.runtimeReady,
      cudaRequired: engine.cudaRequired,
      cudaState: engine.cudaState,
      executionProfile: engine.executionProfile,
      vramState: engine.vramState,
      vramProfileLabel: engine.vramProfileLabel,
      minVramGb: engine.minVramGb,
      recommendedVramGb: engine.recommendedVramGb,
      maxVramGb: engine.maxVramGb,
      ready: unavailableReason === null,
      unavailableReason,
      ...(engine.fixedModelInstall ? {
        unavailableReasonByModelId: Object.fromEntries(models.map(({ id }) => [id, reasonForModel(id)])),
      } : {}),
    };
  });
  res.json({ engines, defaultEngine: capabilities.defaultEngine });
}));

function enqueuePipelineAudio(issueId, renders) {
  return serializeAudioAdmission(issueId, async () => {
    const owner = audioMusicJobOwner(issueId);
    const liveSlots = new Set(listJobs({ kind: 'audio', owner })
      .filter(({ status }) => status === 'queued' || status === 'running')
      .map(({ params }) => params.pipelineAudio?.cue?.index ?? null));
    if (renders.some(({ target }) => liveSlots.has(target?.index ?? null))) {
      throw new ServerError('A render is already queued for this audio target', {
        status: 409, code: 'PIPELINE_AUDIO_RENDER_PENDING',
      });
    }
    const jobs = await enqueueMediaBatch(renders.map(({ params, target }) => ({
      kind: 'audio', owner, params: { ...params, pipelineAudio: { issueId, cue: target ?? null } },
    })), { noun: 'cues' });
    return jobs.map(({ jobId }, index) => ({ cueIdx: renders[index].target?.index, jobId }));
  });
}

router.post('/issues/:id/stages/audio/music/generate', asyncHandler((req, res) => maintenance.run('pipeline-audio', req.params.id, async () => {
  validateRequest(emptyQuerySchema, req.query);
  const body = validateRequest(musicGenerateSchema, req.body ?? {});
  const issue = await issuesSvc.getIssue(req.params.id).catch((err) => { throw mapServiceError(err); });
  issuesSvc.assertStageUnlocked(issue, 'audio');
  const [{ jobId }] = await enqueuePipelineAudio(issue.id, [{ params: { ...body, engine: body.engine ?? DEFAULT_ENGINE_ID } }]);
  res.status(202).json({ jobId });
})));

router.post('/issues/:id/stages/audio/music/upload', musicUpload, asyncHandler(async (req, res) => {
  if (!req.file) {
    throw new ServerError('No audio file uploaded', {
      status: 400, code: 'PIPELINE_MUSIC_NO_FILE',
    });
  }
  const { path, originalname } = req.file;
  let importStarted = false;
  try {
    const { label } = validateRequest(musicUploadSchema, req.body ?? {});
    let sizeBytes;
    // Take backup admission before the issue write queue so the file and stage
    // publish together, with the lock checked before the library import.
    const { issue: updatedIssue, stage } = await withBackupAssetPublication(() => issuesSvc.updateStageWithLatest(
      req.params.id,
      'audio',
      async (current) => {
        importStarted = true;
        const imported = await importUploadedTrack(path, originalname);
        sizeBytes = imported.sizeBytes;
        return {
          status: audioStatusAfterMusicChange(current),
          audioMode: audioModeAfterTrackSet(),
          music: { source: MUSIC_SOURCE.UPLOAD, trackFilename: imported.filename, label: label || null },
          errorMessage: '',
        };
      },
      { requireUnlocked: true },
    )).catch((err) => { throw mapServiceError(err); });
    res.json({ ...await presentStage(updatedIssue, stage), music: stage.music, sizeBytes });
  } finally {
    // The importer owns temp cleanup once it starts.
    if (!importStarted) await unlink(path).catch(() => {});
  }
}));

router.post('/issues/:id/stages/audio/music/attach', asyncHandler(async (req, res) => {
  const body = validateRequest(musicAttachSchema, req.body ?? {});
  const { issue: updatedIssue, stage } = await issuesSvc.updateStageWithLatest(
    req.params.id,
    'audio',
    async (current) => {
      const found = await statMusicTrack(body.trackFilename);
      if (!found) {
        throw new ServerError('Music track not found in library', {
          status: 404, code: 'PIPELINE_MUSIC_NOT_FOUND',
        });
      }
      return {
        status: audioStatusAfterMusicChange(current),
        audioMode: audioModeAfterTrackSet(),
        music: {
          source: MUSIC_SOURCE.LIBRARY,
          trackFilename: body.trackFilename,
          label: body.label || found.label,
        },
        errorMessage: '',
      };
    },
    { requireUnlocked: true },
  ).catch((err) => { throw mapServiceError(err); });
  res.json({ ...await presentStage(updatedIssue, stage), music: stage.music });
}));

router.delete('/issues/:id/stages/audio/music', asyncHandler(async (req, res) => {
  const { issue: updatedIssue, stage } = await issuesSvc.updateStageWithLatest(
    req.params.id,
    'audio',
    (current) => ({
      status: audioStatusAfterMusicChange(current),
      audioMode: audioModeAfterTrackClear(current),
      music: null,
      errorMessage: '',
    }),
    { requireUnlocked: true },
  ).catch((err) => { throw mapServiceError(err); });
  res.json(await presentStage(updatedIssue, stage));
}));

// Whole-episode audio cues (issue #863, step 3). The 'generated' audioMode lays
// an ordered cues[] array — one cue per narrative arc beat — onto the episode
// timeline at stitch time. These two routes derive the cue list from the
// episode's own beats and render each cue's audio.

// Derive the per-arc cue list from the episode's OWN beat prose (stages.idea) +
// storyboard scene order. Replaces the existing cues[] unless force is false and
// cues already exist (mirrors the extract-lines / extract-scenes overwrite
// guard). Already-rendered cue audio is carried forward by label so re-deriving
// doesn't silently invalidate every rendered WAV.
router.post('/issues/:id/stages/audio/cues/generate', asyncHandler(async (req, res) => {
  const body = validateRequest(cuesGenerateSchema, req.body ?? {});
  const issue = await issuesSvc.getIssue(req.params.id).catch((err) => { throw mapServiceError(err); });
  issuesSvc.assertStageUnlocked(issue, 'audio');
  const existing = Array.isArray(issue.stages?.audio?.cues) ? issue.stages.audio.cues : [];
  if (existing.length > 0 && !body.force) {
    throw new ServerError(
      `Audio stage already has ${existing.length} cue${existing.length === 1 ? '' : 's'} — pass { force: true } to replace`,
      { status: 409, code: 'PIPELINE_AUDIO_CUES_EXIST' },
    );
  }
  const series = await seriesSvc.getSeries(issue.seriesId).catch((err) => { throw mapServiceError(err); });
  // Inherit the series LLM unless the client overrides — same provider/model
  // resolution as the other Pipeline LLM actions (extract-scenes / extract-canon).
  const { provider, model } = resolveSeriesLlmOverride(series, {
    overrideProvider: body.providerOverride,
    overrideModel: body.modelOverride,
  });
  const result = await deriveAudioCues(issue, {
    defaultEngine: body.engine ?? DEFAULT_ENGINE_ID,
    providerOverride: provider,
    modelOverride: model,
    series: { name: series.name, styleNotes: series.styleNotes },
  }).catch((err) => { throw mapServiceError(err); });
  // A queued render can finish during derivation. Carry forward its audio
  // by label from the stage inside the writer.
  const { issue: updatedIssue, stage } = await issuesSvc.updateStageWithLatest(
    req.params.id,
    'audio',
    (current) => ({
      audioMode: 'generated',
      cues: preserveRenderedCues(result.cues, current.cues ?? []),
      lastRunId: result.runId,
      errorMessage: '',
    }),
  ).catch((err) => { throw mapServiceError(err); });
  res.json({
    ...await presentStage(updatedIssue, stage),
    cues: stage.cues,
    cueCount: stage.cues.length,
    runId: result.runId,
    providerId: result.providerId,
    model: result.model,
  });
}));

function parseCueIndex(value) {
  const cueIdx = Number(value);
  if (!Number.isInteger(cueIdx) || cueIdx < 0) {
    throw new ServerError('cueIdx must be a non-negative integer', {
      status: 400, code: 'PIPELINE_AUDIO_BAD_INDEX',
    });
  }
  return cueIdx;
}

function getCue(stage, cueIdx) {
  const cues = stage?.cues ?? [];
  const cue = cues[cueIdx];
  if (!cue) {
    throw new ServerError(`cueIdx ${cueIdx} out of range (have ${cues.length})`, {
      status: 404, code: 'PIPELINE_AUDIO_CUE_NOT_FOUND',
    });
  }
  return cue;
}

function prepareCueRender(issue, cueIdx, body) {
  const stage = issue.stages?.audio;
  const cue = getCue(stage, cueIdx);
  if (!cue.prompt) {
    throw new ServerError('Cue has no prompt to render — derive cues first', {
      status: 400, code: 'PIPELINE_AUDIO_CUE_NO_PROMPT',
    });
  }
  const span = typeof cue.startSec === 'number' && typeof cue.endSec === 'number' && cue.endSec > cue.startSec
    ? cue.endSec - cue.startSec
    : undefined;
  return {
    params: {
      prompt: cue.prompt,
      engine: body.engine ?? cue.engine ?? DEFAULT_ENGINE_ID,
      durationSec: body.durationSec ?? span,
      modelId: body.modelId,
    },
    target: { index: cueIdx, id: cue.id, label: cue.label, runId: stage.lastRunId, prompt: cue.prompt },
  };
}

// Change one prompt inside the issue writer so an audio completion between
// the browser read and this request keeps its newly attached filename.
router.patch('/issues/:id/stages/audio/cues/:cueIdx/prompt', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const cueIdx = parseCueIndex(req.params.cueIdx);
  const { prompt } = validateRequest(cuePromptSchema, req.body ?? {});
  const result = await issuesSvc.updateStageWithLatest(req.params.id, 'audio', (stage) => {
    const cue = getCue(stage, cueIdx);
    const cues = [...stage.cues];
    cues[cueIdx] = { ...cue, prompt };
    return { cues };
  }).catch((err) => { throw mapServiceError(err); });
  res.json({ ...result, ...await presentStage(result.issue, result.stage) });
}));

router.post('/issues/:id/stages/audio/cues/:cueIdx/render', asyncHandler((req, res) => maintenance.run('pipeline-audio', req.params.id, async () => {
  validateRequest(emptyQuerySchema, req.query);
  const cueIdx = parseCueIndex(req.params.cueIdx);
  const body = validateRequest(cueRenderSchema, req.body ?? {});
  const issue = await issuesSvc.getIssue(req.params.id).catch((err) => { throw mapServiceError(err); });
  issuesSvc.assertStageUnlocked(issue, 'audio');
  const [{ jobId }] = await enqueuePipelineAudio(issue.id, [prepareCueRender(issue, cueIdx, body)]);
  res.status(202).json({ jobId });
})));

router.post('/issues/:id/stages/audio/cues/render', asyncHandler((req, res) => maintenance.run('pipeline-audio', req.params.id, async () => {
  validateRequest(emptyQuerySchema, req.query);
  const { cues } = validateRequest(cueBatchRenderSchema, req.body ?? {});
  const issue = await issuesSvc.getIssue(req.params.id).catch((err) => { throw mapServiceError(err); });
  issuesSvc.assertStageUnlocked(issue, 'audio');
  const renders = cues.map(({ cueIdx, ...body }) => prepareCueRender(issue, cueIdx, body));
  const jobs = await enqueuePipelineAudio(issue.id, renders);
  res.status(202).json({ jobs });
})));

// Deleting from the library leaves stale `music.trackFilename` pointers on
// issues so the user sees the broken playback and re-picks. Auto-purging
// would scan every issue on every delete; deferred until needed.
router.delete('/audio/music-library/:filename', asyncHandler(async (req, res) => {
  const { filename } = req.params;
  const existed = await deleteMusicTrack(filename);
  res.json({ filename, deleted: existed });
}));

export default router;
