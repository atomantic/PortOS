/**
 * Music Video Audio, Lyrics, Vocal Stem, Song Revision, and MIDI Routes.
 *
 * Mounted on `/api/music-video` from `routes/musicVideo/index.js`.
 */

import { assertCancelResult } from '../../lib/cancelResponse.js';
import {
  musicVideoAudioLayerDuplicateSchema,
  musicVideoAudioLayerSplitSchema,
  musicVideoAudioLayerUploadQuerySchema,
  musicVideoAudioTimingApplySchema,
  musicVideoAudioTimingPreviewSchema,
  musicVideoAudioTimingRemoveRangeSchema,
  musicVideoLyricsAlignSchema,
  musicVideoLyricsImportSchema,
  musicVideoLyricsImportTrackSchema,
  musicVideoLyricsVerifySchema,
  musicVideoProjectPatchQuerySchema,
  musicVideoSongActionSchema,
  musicVideoSongDraftSchema,
  musicVideoSongFromTrackSchema,
  musicVideoSongPrepareSchema,
  musicVideoSongSceneActionSchema,
  musicVideoSongSelectSchema,
  musicVideoSongStyleSunoSchema,
  musicVideoTranscribeMidiRequestSchema,
} from '../../lib/musicVideo/routeValidation/project.js';
import { Router } from '../../lib/http/index.js';
import { asyncHandler, ServerError } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { uploadSingle } from '../../lib/multipart.js';
import { offsetLyricMarkers } from '../../lib/lyricMarkers.js';
import { isSupportedMusicUpload, MUSIC_UPLOAD_MAX_BYTES } from '../../services/pipeline/musicLibrary.js';
import { attachVocalStem, detachVocalStem } from '../../services/musicVideo/vocalStem.js';
import { addAudioLayer } from '../../services/musicVideo/audioLayerUpload.js';
import { updateProject } from '../../services/musicVideo/projects/projects.js';
import { updateProject as updateProjectEdit } from '../../services/musicVideo/projects/projectBoardEdits.js';
import { refreshSongStyleFromSuno } from '../../services/musicVideo/projects/projectFilmActions.js';
import { requireProject } from '../../services/musicVideo/requireProject.js';
import { presentProjectForRead } from '../../services/musicVideo/projects/projectPresentation.js';
import { openProjectView } from '../../services/musicVideo/projects/openProjectView.js';
import { attachMidiTranscriptionSseClient, getActiveMidiTranscriptionJobId, cancelMidiTranscription } from '../../services/audioMidiTranscription.js';
import { projectMidiPlanningFacts } from '../../services/musicVideo/songMidiDigest.js';
import { startProjectMidiTranscription } from '../../services/musicVideo/projects/projectMidi.js';
import { parseLyricCues } from '../../services/musicVideo/timedText.js';
import { attachLyricAlignSseClient, cancelLyricAlign, getActiveLyricAlignJobId, startLyricAlign } from '../../services/musicVideo/lyrics/lyricAlignJob.js';
import { startLyricVerify, attachLyricVerifySseClient, cancelLyricVerify } from '../../services/musicVideo/lyrics/lyricVerifyJob.js';
import { importTrackLyrics, MAX_LYRIC_CUES } from '../../services/musicVideo/trackLyrics.js';

const router = Router();

const createAudioUpload = (fieldName) => uploadSingle(fieldName, {
  limits: { fileSize: MUSIC_UPLOAD_MAX_BYTES },
  fileFilter: (_req, file, cb) => {
    if (isSupportedMusicUpload(file)) cb(null, true);
    else cb(new ServerError('Unsupported audio format — accepted: MP3, WAV, M4A, OGG, FLAC', { status: 400, code: 'VALIDATION_ERROR' }));
  },
});

const vocalStemUpload = createAudioUpload('stem');
const audioLayerUpload = createAudioUpload('file');

router.post('/:id/song-revision', asyncHandler(async (req, res) => {
  const fields = validateRequest(musicVideoSongDraftSchema, req.body);
  const { saveSongRevision } = await import('../../services/musicVideo/songRevision.js');
  res.json(await saveSongRevision(req.params.id, fields));
}));
router.post('/:id/song-revision/generate', asyncHandler(async (req, res) => {
  const { revisionId } = validateRequest(musicVideoSongActionSchema, req.body);
  const { generateSongRevision } = await import('../../services/musicVideo/songRevision.js');
  res.status(202).json(await generateSongRevision(req.params.id, revisionId));
}));
router.post('/:id/song-revision/cancel', asyncHandler(async (req, res) => {
  const { revisionId } = validateRequest(musicVideoSongActionSchema, req.body);
  const { cancelSongRevision } = await import('../../services/musicVideo/songRevision.js');
  res.json(await cancelSongRevision(req.params.id, revisionId));
}));
router.post('/:id/song-revision/select', asyncHandler(async (req, res) => {
  const { revisionId, songId } = validateRequest(musicVideoSongSelectSchema, req.body);
  const { selectSongRevision } = await import('../../services/musicVideo/songRevision.js');
  res.json(await selectSongRevision(req.params.id, revisionId, songId));
}));
router.post('/:id/song-revision/track', asyncHandler(async (req, res) => {
  const { trackId } = validateRequest(musicVideoSongFromTrackSchema, req.body);
  const { reviseSongFromTrack } = await import('../../services/musicVideo/songRevision.js');
  res.status(201).json(await reviseSongFromTrack(req.params.id, { trackId }));
}));
router.post('/:id/song-revision/scenes', asyncHandler(async (req, res) => {
  const body = validateRequest(musicVideoSongSceneActionSchema, req.body);
  const { resolveSongRevisionScenes } = await import('../../services/musicVideo/songRevision.js');
  res.json(await resolveSongRevisionScenes(req.params.id, body));
}));

// Preview is read-only; Apply rechecks audio and the serialized project basis.
router.post('/:id/audio-timing/preview', asyncHandler(async (req, res) => {
  const input = validateRequest(musicVideoAudioTimingPreviewSchema, req.body);
  const { previewAudioTiming } = await import('../../services/musicVideo/audioTiming.js');
  res.json(await previewAudioTiming(req.params.id, input));
}));
router.post('/:id/audio-timing/apply', asyncHandler(async (req, res) => {
  const input = validateRequest(musicVideoAudioTimingApplySchema, req.body);
  const { applyAudioTiming } = await import('../../services/musicVideo/audioTiming.js');
  res.json(await applyAudioTiming(req.params.id, input));
}));
router.post('/:id/audio-timing/remove-range', asyncHandler(async (req, res) => {
  const input = validateRequest(musicVideoAudioTimingRemoveRangeSchema, req.body);
  const { removeSongRange } = await import('../../services/musicVideo/audioTiming.js');
  res.json(await removeSongRange(req.params.id, input));
}));

// Optional vocal stem (#8977) and timeline audio layers.
router.post('/:id/vocal-stem', vocalStemUpload, asyncHandler(async (req, res) => {
  if (!req.file) throw new ServerError('No vocal stem file uploaded', { status: 400, code: 'VALIDATION_ERROR' });
  res.json(await attachVocalStem(req.params.id, { tempPath: req.file.path, originalName: req.file.originalname }));
}));
router.delete('/:id/vocal-stem', asyncHandler(async (req, res) => {
  res.json(await detachVocalStem(req.params.id));
}));

// Validate query before accepting upload so refused requests leave no temp file behind.
router.post('/:id/audio-layers', (req, res, next) => {
  res.locals.audioLayerQuery = validateRequest(musicVideoAudioLayerUploadQuerySchema, req.query);
  next();
}, audioLayerUpload, asyncHandler(async (req, res) => {
  if (!req.file) throw new ServerError('No audio file uploaded', { status: 400, code: 'VALIDATION_ERROR' });
  const { project, layer } = await addAudioLayer(req.params.id, {
    tempPath: req.file.path, originalName: req.file.originalname, startSec: res.locals.audioLayerQuery.startSec ?? 0,
  });
  res.json({ project: openProjectView(await presentProjectForRead(project)), layer });
}));

// Layer edits answer with the board edit result (undoable with Undo). Split shares the stored file between
// the halves; the file goes only when no layer of any project still names it (see the PATCH route).
router.post('/:id/audio-layers/:layerId/split', asyncHandler(async (req, res) => {
  const { atSec } = validateRequest(musicVideoAudioLayerSplitSchema, req.body ?? {});
  const { splitProjectAudioLayer } = await import('../../services/musicVideo/audioLayerEdits/audioLayerEdits.js');
  res.json(await splitProjectAudioLayer(req.params.id, req.params.layerId, atSec));
}));
router.post('/:id/audio-layers/:layerId/duplicate', asyncHandler(async (req, res) => {
  const { atSec } = validateRequest(musicVideoAudioLayerDuplicateSchema, req.body ?? {});
  const { duplicateProjectAudioLayer } = await import('../../services/musicVideo/audioLayerEdits/audioLayerEdits.js');
  res.status(201).json(await duplicateProjectAudioLayer(req.params.id, req.params.layerId, atSec ?? null));
}));
router.post('/:id/audio-layers/:layerId/use-original', asyncHandler(async (req, res) => {
  const { useOriginalProjectAudioLayer } = await import('../../services/musicVideo/audioLayerEdits/audioLayerEdits.js');
  res.json(await useOriginalProjectAudioLayer(req.params.id, req.params.layerId));
}));
// User-started voice isolation of one layer (Demucs, provisioned on demand like the song's): a tracked job with progress and cancel.
router.post('/:id/audio-layers/:layerId/isolate-voice', asyncHandler(async (req, res) => {
  const { startLayerVoiceIsolation } = await import('../../services/musicVideo/audioLayerEdits/audioLayerIsolation.js');
  res.status(202).json(await startLayerVoiceIsolation(req.params.id, req.params.layerId));
}));
router.get('/audio-layer-isolation/:jobId/events', asyncHandler(async (req, res) => {
  const { attachLayerIsolationSseClient } = await import('../../services/musicVideo/audioLayerEdits/audioLayerIsolation.js');
  if (!attachLayerIsolationSseClient(req.params.jobId, res)) {
    throw new ServerError('Voice isolation job not found or expired', { status: 404, code: 'NOT_FOUND' });
  }
}));
router.post('/audio-layer-isolation/:jobId/cancel', asyncHandler(async (req, res) => {
  const { cancelLayerIsolation } = await import('../../services/musicVideo/audioLayerEdits/audioLayerIsolation.js');
  res.json(assertCancelResult(cancelLayerIsolation(req.params.jobId), { notFoundMessage: 'Voice isolation job not found' }));
}));

// Lazy import: the demucs runner pulls spawn/venv helpers only this endpoint needs.
router.post('/:id/vocal-stem/separate', asyncHandler(async (req, res) => {
  const { startVocalSeparation } = await import('../../services/musicVideo/vocalSeparation.js');
  res.status(202).json(await startVocalSeparation(req.params.id));
}));
router.get('/vocal-stem/separate/:jobId/events', asyncHandler(async (req, res) => {
  const { attachVocalSeparationSseClient } = await import('../../services/musicVideo/vocalSeparation.js');
  if (!attachVocalSeparationSseClient(req.params.jobId, res)) {
    throw new ServerError('Vocal separation job not found or expired', { status: 404, code: 'NOT_FOUND' });
  }
}));
router.post('/vocal-stem/separate/:jobId/cancel', asyncHandler(async (req, res) => {
  const { cancelVocalSeparation } = await import('../../services/musicVideo/vocalSeparation.js');
  res.json(assertCancelResult(cancelVocalSeparation(req.params.jobId), { notFoundMessage: 'Vocal separation job not found' }));
}));

// Timed lyric cues (#8964): import pasted LRC/SRT/WebVTT/plain text or linked track lyrics.
router.post('/:id/lyrics/import', asyncHandler(async (req, res) => {
  const { format = 'auto', text, mode = 'replace' } = validateRequest(musicVideoLyricsImportSchema, req.body);
  const project = await requireProject(req.params.id);
  const { format: detected, cues, markers } = parseLyricCues(text, format);
  if (cues.length === 0) {
    throw new ServerError(`No lyric lines found in the ${detected} text`, { status: 422, code: 'NO_LYRICS' });
  }
  const existing = project.lyricCues || [];
  const append = mode === 'append';
  const lyricCues = append ? [...existing, ...cues] : cues;
  if (lyricCues.length > MAX_LYRIC_CUES) {
    throw new ServerError(`A project holds at most ${MAX_LYRIC_CUES} lyric cues`, { status: 400, code: 'VALIDATION_ERROR' });
  }
  const lyricMarkers = append
    ? [...(project.lyricMarkers || []), ...offsetLyricMarkers(markers, existing.length)]
    : markers;
  const answerEdit = validateRequest(musicVideoProjectPatchQuerySchema, req.query).edit === '1';
  const patch = { lyricCues, lyricMarkers };
  const updated = await (answerEdit ? updateProjectEdit(project.id, patch) : updateProject(project.id, patch));
  res.json(answerEdit ? { ...updated, imported: cues.length, format: detected } : { project: updated, imported: cues.length, format: detected });
}));
router.post('/:id/lyrics/import-track', asyncHandler(async (req, res) => {
  const { mode = 'replace' } = validateRequest(musicVideoLyricsImportTrackSchema, req.body || {});
  const answerEdit = validateRequest(musicVideoProjectPatchQuerySchema, req.query).edit === '1';
  res.json(await importTrackLyrics(req.params.id, { mode, edit: answerEdit }));
}));

// Word-level alignment (#9074, #10155) and lyric verification jobs.
router.post('/:id/lyrics/align', asyncHandler(async (req, res) => {
  const { cueId, separateVocals, retimeSong } = validateRequest(musicVideoLyricsAlignSchema, req.body || {});
  const retime = retimeSong ? (await import('../../services/musicVideo/songRevision.js')).retimeRevisedSong : null;
  res.status(202).json(await startLyricAlign(req.params.id, { cueId, separateVocals, retimeSong, retime }));
}));
router.post('/:id/lyrics/verify', asyncHandler(async (req, res) => {
  validateRequest(musicVideoLyricsVerifySchema, req.body ?? {});
  res.status(202).json(await startLyricVerify(req.params.id));
}));
router.get('/lyrics/verify/:jobId/events', (req, res) => {
  if (!attachLyricVerifySseClient(req.params.jobId, res)) throw new ServerError('Verification job not found or expired', { status: 404, code: 'NOT_FOUND' });
});
router.post('/lyrics/verify/:jobId/cancel', (req, res) => {
  res.json(assertCancelResult(cancelLyricVerify(req.params.jobId), { notFoundMessage: 'Lyric verification job not found' }));
});

router.post('/:id/song-style/suno', asyncHandler(async (req, res) => {
  const { url } = validateRequest(musicVideoSongStyleSunoSchema, req.body ?? {});
  res.json(await refreshSongStyleFromSuno(req.params.id, url));
}));
router.post('/:id/song/prepare', asyncHandler(async (req, res) => {
  const { refresh } = validateRequest(musicVideoSongPrepareSchema, req.body ?? {});
  const { autoPrepareSong } = await import('../../services/musicVideo/songAutoPrepare.js');
  res.json(await autoPrepareSong(req.params.id, { refresh }));
}));
router.post('/:id/song/keep-timing', asyncHandler(async (req, res) => {
  const { keepSongTiming } = await import('../../services/musicVideo/songAudio.js');
  res.json(openProjectView(await presentProjectForRead(await keepSongTiming(req.params.id))));
}));
router.get('/:id/lyrics/overlay/preview', asyncHandler(async (req, res) => {
  const { buildLyricPlaythroughPreview } = await import('../../services/musicVideo/lyrics/lyricPlaythrough.js');
  res.json(await buildLyricPlaythroughPreview(await requireProject(req.params.id), { overlay: true }));
}));

router.get('/lyrics/align/:jobId/events', (req, res) => {
  if (!attachLyricAlignSseClient(req.params.jobId, res)) {
    throw new ServerError('Alignment job not found or expired', { status: 404, code: 'NOT_FOUND' });
  }
});
router.post('/lyrics/align/:jobId/cancel', (req, res) => {
  res.json(assertCancelResult(cancelLyricAlign(req.params.jobId), { notFoundMessage: 'Lyric alignment job not found' }));
});

// Live alignment, vocal-separation, and MIDI jobs on this instance for page re-attach.
router.get('/:id/active-jobs', asyncHandler(async (req, res) => {
  const { getActiveVocalSeparationJobId } = await import('../../services/musicVideo/vocalSeparation.js');
  res.json({
    alignment: getActiveLyricAlignJobId(req.params.id),
    separation: getActiveVocalSeparationJobId(req.params.id),
    midi: getActiveMidiTranscriptionJobId(req.params.id),
  });
}));

// Audio → MIDI transcription (MuScriptor) and planning facts.
router.post('/:id/transcribe-midi', asyncHandler(async (req, res) => {
  const { model } = validateRequest(musicVideoTranscribeMidiRequestSchema, req.body || {});
  const project = await requireProject(req.params.id);
  res.status(202).json(await startProjectMidiTranscription(project, { model }));
}));
router.get('/:id/midi-planning', asyncHandler(async (req, res) => {
  const project = await requireProject(req.params.id);
  const facts = await projectMidiPlanningFacts(project);
  const jobId = getActiveMidiTranscriptionJobId(project.id);
  const error = project.midiTranscriptionError || null;
  const status = jobId ? 'running' : error ? 'failed' : project.midiTranscription ? 'ready' : 'never-run';
  res.json({ facts, status, jobId, error: status === 'failed' ? error : null });
}));
router.get('/transcribe-midi/:jobId/events', (req, res) => {
  if (!attachMidiTranscriptionSseClient(req.params.jobId, res)) {
    throw new ServerError('Transcription job not found or expired', { status: 404, code: 'NOT_FOUND' });
  }
});
router.post('/transcribe-midi/:jobId/cancel', (req, res) => {
  res.json(assertCancelResult(cancelMidiTranscription(req.params.jobId), { notFoundMessage: 'MIDI transcription job not found' }));
});

export default router;
