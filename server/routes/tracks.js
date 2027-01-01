/**
 * Music track routes.
 *
 *   GET    /api/tracks                 → row[]     (live, creation order; picker rows
 *                                                   { id, title, artist, durationSec, audioFilename, createdAt };
 *                                                   `?view=full` returns Track[]; `?view=takes[&rating=up|down]`
 *                                                   returns rated takes with style and lyrics, newest first;
 *                                                   `?limit`/`?offset`
 *                                                   switch it to the bounded
 *                                                   `{ items, total, limit, offset }` envelope)
 *   POST   /api/tracks                 → Track
 *   GET    /api/tracks/library         → { tracks } (shared music library list)
 *   POST   /api/tracks/import/youtube  → { jobId }  (download + extract audio from a YouTube URL; { trackId } adds a take)
 *   POST   /api/tracks/import/suno     → { jobId }  (a Suno song's audio, title, lyrics and style; { trackId } adds a take)
 *   POST   /api/tracks/:id/merge       → { track, renderIds } (move takes and references to { intoTrackId }, delete :id)
 *   PATCH  /api/tracks/:id/renders/:renderId → { track } (a take's rating, note, title)
 *   GET    /api/tracks/import/:jobId/events → SSE progress for a YouTube or Suno import job
 *   POST   /api/tracks/import/:jobId/cancel → { ok }
 *   GET    /api/tracks/:id              → Track
 *   PATCH  /api/tracks/:id              → Track
 *   DELETE /api/tracks/:id              → { id }     (soft delete)
 *   GET    /api/tracks/:id/usage        → { users: [{ kind, id, name }] } (Music Videos and games that use the track; ?all=1 names every dependent, releases included)
 *   GET    /api/tracks/:id/intel        → local cached audio intelligence or null
 *   POST   /api/tracks/:id/analyze      → measure the active take (or ?renderId=); { refresh: true } recomputes it
 *   POST   /api/tracks/:id/analyze/manual → set { bpm, offsetSec } on the selected take
 *   POST   /api/tracks/:id/mix-check   → meter the active take (or ?renderId=): loudness, true peak, spectral balance, stereo, notes; { bpm } adds per-8-bar loudness
 *   PATCH  /api/tracks/:id/analyze/sections → replace section boundaries on the selected take
 *   POST   /api/tracks/:id/audio/upload → Track      (multipart 'track' file + optional
 *                                                   source/prompt/lyrics provenance fields)
 *   GET    /api/tracks/:id/stems → cached stems and active jobs for the active render or ?renderId=
 *   POST   /api/tracks/:id/stems/separate → { jobId, reused?, cached?, stems? }
 *   GET    /api/tracks/stems/separate/:jobId/events → SSE progress and result
 *   POST   /api/tracks/stems/separate/:jobId/cancel → { ok }
 *   POST   /api/tracks/:id/audio/attach → Track      (attach a library filename)
 *   POST   /api/tracks/:id/waveform/draw   → { sketch, llm, track } (LLM-drawn sketch, stored on the track)
 *   POST   /api/tracks/:id/waveform/render → { track, filename, durationSec } (drawn-waveform take)
 *   POST   /api/tracks/:id/supercollider/take → { track, filename, durationSec } (a finished SuperCollider preview saved as the take, with provenance)
 *   GET/PUT /api/tracks/:id/lyrics/cues, POST /api/tracks/:id/lyrics/align (+ jobs), GET /api/tracks/:id/lyrics/export → routes/trackLyrics.js
 *   GET    /api/tracks/code-songs     → { items, total, limit, offset } (songs saved as code takes; ?q= &language=)
 *   POST   /api/tracks/:id/code/render → { track, filename, durationSec } (multipart 'track' WAV recorded from code)
 *   …/transcribe-midi and GET /:id/midi → audio → MIDI transcription (routes/trackMidi.js)
 *
 * Tracks store only a pointer (`audioFilename`) into the shared music library
 * (services/pipeline/musicLibrary.js, `data/music/`); the bytes are uploaded /
 * generated there. Bounds come from services/tracks/logic.js. Mirrors the
 * artists/albums routes plus the audio-attach surface from the pipeline audio
 * stage. Deleting a track does NOT delete its library audio (it may be shared).
 *
 * The YouTube import (#1945) is a library-level action (not per-track) — it
 * lands a new Track in the library, same as an upload, so any project's track
 * picker can attach it afterward without re-downloading.
 *
 * Suno (#8967) arrives through the per-track upload: `source=suno` marks audio
 * the user exported from Suno, and the style prompt + lyrics ride along onto
 * that take. It is a manual import — no Suno API is called and no credential is
 * involved — so it works regardless of hosted API access and never claims to be
 * a hosted integration.
 */

import {
  trackRenderQuerySchema,
  trackUsageQuerySchema,
  trackListQuerySchema,
  trackAnalyzeSchema,
  trackMixCheckSchema,
  createSchema,
  patchSchema,
  attachSchema,
  trackBeatsQuerySchema,
  audioUploadSchema,
  youtubeImportSchema,
  sunoImportSchema,
  chiptuneGenerateSchema,
  chiptunePublishSchema,
  waveformDrawSchema,
  waveformRenderSchema,
  codeRenderSchema,
  codeSongsQuerySchema,
  chimeraSchema,
  superColliderTakeSchema,
  trackStemsQuerySchema,
  trackStemSeparationSchema,
  trackMergeSchema,
  trackRenderPatchSchema,
} from '../lib/trackValidation.js';
import { musicVideoManualAnalysisSchema, musicVideoSectionsEditSchema } from '../lib/musicVideo/routeValidation/project.js';
import { STEM_MODES } from '../lib/music/demucsStemModes.js';
import { isSafeMusicFilename } from '../lib/musicFilename.js';
import { resolveContainedRegularFile } from '../lib/pathSafety.js';
import { Router } from '../lib/http/index.js';
import { assertCancelResult } from '../lib/cancelResponse.js';
import { emptyQuerySchema, paginationQuerySchema, isPaginationRequested, paginateArray } from '../lib/queryValidation.js';
import { getTrackUsage } from '../services/tracks/usage.js';
import { renderChimera } from '../services/tracks/chimera.js';
import { withLibraryNames } from '../services/tracks/libraryNames.js';
import { readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { SYNTH_WAV_MAX_BYTES } from '../lib/musicCodeLimits.js';
import { uploadSingle } from '../lib/multipart.js';
import { SOUNDTRACK_UPLOAD_MAX_BYTES } from '../lib/uploadLimits.js';
import { PATHS } from '../lib/fileUtils.js';
import { probeVideoDuration } from '../lib/ffmpeg.js';
import * as tracks from '../services/tracks/index.js';
import { attachAudioAsRender } from '../services/trackAudioAttach.js';
import { createTrackWithAlbum, updateTrackWithAlbum, deleteTrackWithAlbum } from '../services/trackAlbumMembership.js';
import {
  listMusicLibrary, importUploadedTrack, statMusicTrack,
  isSupportedMusicUpload, assertSafeMusicFilename, MUSIC_UPLOAD_MAX_BYTES,
} from '../services/pipeline/musicLibrary.js';
import {
  startYoutubeImport, attachImportSseClient, cancelYoutubeImport,
} from '../services/trackYoutubeImport.js';
import { startSunoImport, attachSunoImportSseClient, cancelSunoImport } from '../services/trackSunoImport.js';
import { generateChiptuneScore, renderChiptuneTrack, publishChiptuneTrack } from '../services/chiptune.js';
import { drawWaveSketchForTrack, renderWaveSketchToTrack } from '../services/musicWaveform.js';
import { saveCodeTakeToTrack, saveSuperColliderTakeToTrack } from '../services/musicCode.js';
import trackLyricsRouter from './trackLyrics.js';
import trackMidiRoutes from './trackMidi.js';

const router = Router();

// Synced lyrics (#23603): alignment job, cues and export; its own module.
router.use(trackLyricsRouter);

// Reuse the pipeline audio stage's multipart upload contract (audio MIME); the cap is per route.
const audioUpload = (fileSize) => uploadSingle('track', {
  limits: { fileSize },
  fileFilter: (_req, file, cb) => {
    if (isSupportedMusicUpload(file)) {
      cb(null, true);
    } else {
      cb(new ServerError(
        'Unsupported audio format — accepted: MP3, WAV, M4A, OGG, FLAC',
        { status: 400, code: 'TRACK_AUDIO_UNSUPPORTED_FORMAT' },
      ));
    }
  },
});

const soundtrackUpload = audioUpload(SOUNDTRACK_UPLOAD_MAX_BYTES);
const codeUpload = audioUpload(SYNTH_WAV_MAX_BYTES);

// Run a multipart route's pre-import checks. A rejection deletes the temp
// upload first, so a refused request can't strand the file in os.tmpdir().
function checkBeforeImport(req, check) {
  return Promise.resolve().then(check).catch(async (err) => {
    if (req.file?.path) await unlink(req.file.path).catch(() => {});
    throw err;
  });
}

// Import audio into the shared library without creating a Track record, for
// surfaces (Film soundtrack) that bind a library file directly.
router.post('/library/upload', soundtrackUpload, asyncHandler(async (req, res) => {
  if (!req.file) throw new ServerError('No audio file uploaded', { status: 400, code: 'TRACK_AUDIO_MISSING_FILE' });
  res.status(201).json(await importUploadedTrack(req.file.path, req.file.originalname));
}));

// Load a track or 404 — shared by the audio mutation routes.
async function requireTrack(id) {
  const track = await tracks.getTrack(id);
  if (!track) throw new ServerError('Track not found', { status: 404, code: 'NOT_FOUND' });
  return track;
}

router.use(trackMidiRoutes);

// Dependents of a track: the track page's "Used in" list, or with `all=1` the delete confirm's.
router.get('/:id/usage', asyncHandler(async (req, res) => {
  const { all } = validateRequest(trackUsageQuerySchema, req.query);
  res.json(await getTrackUsage(req.params.id, { all: all === '1' }));
}));

router.get('/:id/intel', asyncHandler(async (req, res) => {
  const { renderId } = validateRequest(trackRenderQuerySchema, req.query);
  const { getTrackIntel } = await import('../services/trackAudioIntel/index.js');
  res.json(await getTrackIntel(req.params.id, renderId));
}));

router.post('/:id/analyze', asyncHandler(async (req, res) => {
  const { renderId } = validateRequest(trackRenderQuerySchema, req.query);
  const { refresh } = validateRequest(trackAnalyzeSchema, req.body ?? {});
  const { analyzeTrack } = await import('../services/trackAudioIntel/index.js');
  res.json(await analyzeTrack(req.params.id, { renderId, refresh }));
}));

// A mastering engineer's meter readings for a take: loudness, peaks, balance, stereo and notes.
router.post('/:id/mix-check', asyncHandler(async (req, res) => {
  const { renderId } = validateRequest(trackRenderQuerySchema, req.query);
  const { bpm, beats } = validateRequest(trackMixCheckSchema, req.body ?? {});
  const { checkTrackMix } = await import('../services/trackAudioIntel/index.js');
  res.json(await checkTrackMix(req.params.id, renderId, { bpm, beats }));
}));

router.post('/:id/analyze/manual', asyncHandler(async (req, res) => {
  const { renderId } = validateRequest(trackRenderQuerySchema, req.query);
  const tempo = validateRequest(musicVideoManualAnalysisSchema, req.body ?? {});
  const { setManualTempo } = await import('../services/trackAudioIntel/index.js');
  res.json(await setManualTempo(req.params.id, renderId, tempo));
}));

router.patch('/:id/analyze/sections', asyncHandler(async (req, res) => {
  const { renderId } = validateRequest(trackRenderQuerySchema, req.query);
  const { sections } = validateRequest(musicVideoSectionsEditSchema, req.body ?? {});
  const { setSections } = await import('../services/trackAudioIntel/index.js');
  res.json(await setSections(req.params.id, renderId, sections));
}));

// Returns picker rows; `?view=full` returns the tracks. When a client
// passes `limit`/`offset`, the response becomes the bounded
// `{ items, total, limit, offset }` envelope every paginated PortOS list shares.
router.get('/', asyncHandler(async (req, res) => {
  const { view, q, rating, ...page } = validateRequest(trackListQuerySchema, req.query);
  let list;
  if (view === 'summary') list = await tracks.listTrackSummaries();
  else if (view === 'takes') list = await tracks.listRatedTakeRows({ rating });
  else list = await tracks.listTracks();
  const words = q?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
  const matches = words.length ? list.filter(({ title, trackTitle, artist }) => {
    const name = `${title} ${trackTitle || ''} ${artist || ''}`.toLowerCase();
    return words.every((word) => name.includes(word));
  }) : list;
  if (!isPaginationRequested(page)) return res.json(matches);
  res.json(paginateArray(matches, page, { defaultLimit: 50, maxLimit: 500 }));
}));

// On-demand local DSP. Keep missing audio distinct from a decoded track with no measurable pulse.
router.get('/library/beats', asyncHandler(async (req, res) => {
  const { filename } = validateRequest(trackBeatsQuerySchema, req.query);
  assertSafeMusicFilename(filename);
  const { resolveMusicTrackPath } = await import('../services/pipeline/audioMux.js');
  const path = await resolveMusicTrackPath(filename);
  if (!path) throw new ServerError('Track not found in the music library', { status: 404, code: 'TRACK_AUDIO_NOT_IN_LIBRARY' });
  const { getBeatGrid } = await import('../lib/beatGrid.js');
  const grid = await getBeatGrid(path);
  if (!grid) throw new ServerError('Could not decode this track', { status: 422, code: 'TRACK_BEATS_UNAVAILABLE' });
  res.json(grid);
}));

// Shared music library — every uploaded/generated track sits here. The studio
// uses it to attach an existing track to a record without re-uploading. Routed
// before /:id so the literal `library` segment can't be read as a track id.
router.get('/library', asyncHandler(async (req, res) => {
  const page = validateRequest(paginationQuerySchema, req.query);
  const libraryTracks = await withLibraryNames(await listMusicLibrary(), () => tracks.listTrackLibraryNames());
  if (!isPaginationRequested(page)) return res.json({ tracks: libraryTracks });
  res.json(paginateArray(libraryTracks, page, { maxLimit: 500 }));
}));

router.post('/code/chimera', asyncHandler(async (req, res) => {
  const phrase = validateRequest(chimeraSchema, req.body);
  const wav = await renderChimera(phrase);
  res.set('Cache-Control', 'no-store').type('audio/wav').send(wav);
}));

// Songs saved as code takes, for the code studio's library picker. Rows carry no
// source; the picker loads the one track it opens. Routed before /:id.
router.get('/code-songs', asyncHandler(async (req, res) => {
  const query = validateRequest(codeSongsQuerySchema, req.query);
  const rows = await tracks.listCodeSongRows(query);
  res.json(paginateArray(rows, query, { defaultLimit: 50, maxLimit: 200 }));
}));

// YouTube audio import (#1945): download + extract a track's audio via yt-dlp,
// land it in the shared library, and create a Track pointing at it. Two-segment
// paths ('import/...') can't collide with the single-segment GET/:id below.
router.post('/import/youtube', asyncHandler(async (req, res) => {
  const { url, trackId } = validateRequest(youtubeImportSchema, req.body ?? {});
  res.status(202).json(await startYoutubeImport(url, { trackId }));
}));

// Suno song import: the song's audio plus the title, lyrics and style its page
// carries, as a Track. Its jobs share the events/cancel routes below.
router.post('/import/suno', asyncHandler(async (req, res) => {
  const { url, trackId } = validateRequest(sunoImportSchema, req.body ?? {});
  res.status(202).json(await startSunoImport(url, { trackId }));
}));

router.get('/import/:jobId/events', (req, res) => {
  if (!attachImportSseClient(req.params.jobId, res) && !attachSunoImportSseClient(req.params.jobId, res)) {
    throw new ServerError('Import job not found or expired', { status: 404, code: 'NOT_FOUND' });
  }
});

router.post('/import/:jobId/cancel', (req, res) => {
  res.json(assertCancelResult(cancelYoutubeImport(req.params.jobId) || cancelSunoImport(req.params.jobId), { notFoundMessage: 'Track import not found' }));
});

router.post('/', asyncHandler(async (req, res) => {
  const body = validateRequest(createSchema, req.body ?? {});
  const { track } = await createTrackWithAlbum(body);
  res.status(201).json(track);
}));

router.get('/:id', asyncHandler(async (req, res) => {
  res.json(await requireTrack(req.params.id));
}));

router.patch('/:id', asyncHandler(async (req, res) => {
  const body = validateRequest(patchSchema, req.body ?? {});
  const track = await updateTrackWithAlbum({ id: req.params.id }, body);
  res.json(track);
}));

router.delete('/:id', asyncHandler(async (req, res) => {
  const result = await deleteTrackWithAlbum(req.params.id);
  res.json(result);
}));

router.post('/:id/merge', asyncHandler(async (req, res) => {
  const { intoTrackId } = validateRequest(trackMergeSchema, req.body ?? {});
  const { mergeTracks } = await import('../services/trackMerge.js');
  res.json(await mergeTracks(req.params.id, intoTrackId));
}));

// Upload an audio file into the shared library and attach it to this track.
// `source=suno` records the take as a Suno export (see the header note).
router.post('/:id/audio/upload', soundtrackUpload, asyncHandler(async (req, res) => {
  const { track, take } = await checkBeforeImport(req, async () => ({
    take: validateRequest(audioUploadSchema, req.body ?? {}),
    track: await requireTrack(req.params.id),
  }));
  if (!req.file) throw new ServerError('No audio file uploaded', { status: 400, code: 'TRACK_AUDIO_MISSING_FILE' });
  const { filename, sizeBytes } = await importUploadedTrack(req.file.path, req.file.originalname);
  const durationSec = await probeVideoDuration(join(PATHS.music, filename)).catch(() => null);
  const updated = await attachAudioAsRender(track.id, filename, { ...take, durationSec });
  res.json({ track: updated, filename, sizeBytes });
}));

// Attach an existing library track (by stored filename) to this track.
router.post('/:id/audio/attach', asyncHandler(async (req, res) => {
  const track = await requireTrack(req.params.id);
  const { filename } = validateRequest(attachSchema, req.body ?? {});
  assertSafeMusicFilename(filename);
  const found = await statMusicTrack(filename);
  if (!found) throw new ServerError('Track not found in the music library', { status: 404, code: 'TRACK_AUDIO_NOT_IN_LIBRARY' });
  res.json({ track: await attachAudioAsRender(track.id, filename) });
}));

// --- Chiptune scores (#2911) — prompt-based looping 8-bit background music.
// Generation is synchronous (a single LLM call, seconds) and strictly
// user-triggered from the Track editor, per the AI-provider usage policy.

// Generate (or iterate on) the track's chiptune score with an AI provider.
router.post('/:id/chiptune/generate', asyncHandler(async (req, res) => {
  await requireTrack(req.params.id);
  const body = validateRequest(chiptuneGenerateSchema, req.body ?? {});
  res.json(await generateChiptuneScore({ trackId: req.params.id, ...body }));
}));

// Render the current score into the shared music library as a looping take.
router.post('/:id/chiptune/render', asyncHandler(async (req, res) => {
  await requireTrack(req.params.id);
  res.json(await renderChiptuneTrack({ trackId: req.params.id }));
}));

// Publish the current score into a managed app's repo (OGG + score JSON).
router.post('/:id/chiptune/publish', asyncHandler(async (req, res) => {
  await requireTrack(req.params.id);
  const body = validateRequest(chiptunePublishSchema, req.body ?? {});
  res.json(await publishChiptuneTrack({ trackId: req.params.id, ...body }));
}));

router.post('/:id/waveform/draw', asyncHandler(async (req, res) => {
  const body = validateRequest(waveformDrawSchema, req.body ?? {});
  res.json(await drawWaveSketchForTrack({ trackId: req.params.id, ...body }));
}));

router.post('/:id/waveform/render', asyncHandler(async (req, res) => {
  const body = validateRequest(waveformRenderSchema, req.body ?? {});
  res.json(await renderWaveSketchToTrack({ trackId: req.params.id, ...body }));
}));

router.post('/:id/code/render', codeUpload, asyncHandler(async (req, res) => {
  if (!req.file) throw new ServerError('No recorded take uploaded', { status: 400, code: 'TRACK_AUDIO_MISSING_FILE' });
  const body = await checkBeforeImport(req, () => validateRequest(codeRenderSchema, req.body ?? {}));
  const { path, size } = req.file;
  const save = async () => {
    if (size > MUSIC_UPLOAD_MAX_BYTES) {
      if (body.codeLanguage !== 'synth' || !body.codeSource?.trim()) {
        throw new ServerError('Large takes require PortOS Synth source.', { status: 413, code: 'TRACK_AUDIO_TOO_LARGE' });
      }
      return saveCodeTakeToTrack({ trackId: req.params.id, ...body, wavFile: { path, size } });
    }
    return saveCodeTakeToTrack({ trackId: req.params.id, ...body, wav: await readFile(path) });
  };
  res.json(await save().finally(() => unlink(path).catch(() => {})));
}));

router.post('/:id/supercollider/take', asyncHandler(async (req, res) => {
  const body = validateRequest(superColliderTakeSchema, req.body ?? {});
  res.json(await saveSuperColliderTakeToTrack({ trackId: req.params.id, ...body }));
}));

// Legacy tracks can have an active filename without a render id.
async function requireStemSource(trackId, renderId) {
  const track = await requireTrack(trackId);
  const render = renderId
    ? track.renders?.find((item) => item.id === renderId)
    : track.renders?.find((item) => item.audioFilename === track.audioFilename);
  if (renderId && !render) throw new ServerError('Render not found', { status: 404, code: 'TRACK_RENDER_NOT_FOUND' });
  const filename = render?.audioFilename ?? track.audioFilename;
  if (!isSafeMusicFilename(filename)) throw new ServerError('This track has no available audio', { status: 404, code: 'TRACK_AUDIO_NOT_IN_LIBRARY' });
  const audioPath = await resolveContainedRegularFile(PATHS.music, join(PATHS.music, filename));
  if (!audioPath) throw new ServerError('Track audio is missing from the music library', { status: 404, code: 'TRACK_AUDIO_NOT_IN_LIBRARY' });
  return {
    audioPath,
    renderId: render?.id ?? null,
    ownerKey: (mode) => JSON.stringify([trackId, render?.id ?? null, filename, mode]),
  };
}

router.get('/:id/stems', asyncHandler(async (req, res) => {
  const query = validateRequest(trackStemsQuerySchema, req.query);
  const source = await requireStemSource(req.params.id, query.renderId);
  const { listSeparatedStems, getActiveStemJobId } = await import('../services/stemSeparation/index.js');
  const modes = await listSeparatedStems(source.audioPath);
  const active = STEM_MODES.map((mode) => ({ mode, jobId: getActiveStemJobId(source.ownerKey(mode)) }))
    .filter(({ jobId }) => jobId);
  res.json({ renderId: source.renderId, modes, active });
}));

// The global host-control route gate protects POST kickoff and cancel.
router.post('/:id/stems/separate', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { renderId, mode } = validateRequest(trackStemSeparationSchema, req.body ?? {});
  const source = await requireStemSource(req.params.id, renderId);
  const { startStemSeparation } = await import('../services/stemSeparation/index.js');
  res.status(202).json(await startStemSeparation({ audioPath: source.audioPath, mode, ownerKey: source.ownerKey(mode) }));
}));

router.get('/stems/separate/:jobId/events', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { attachStemSeparationSseClient } = await import('../services/stemSeparation/index.js');
  if (!attachStemSeparationSseClient(req.params.jobId, res)) {
    throw new ServerError('Stem separation job not found or expired', { status: 404, code: 'NOT_FOUND' });
  }
}));

router.post('/stems/separate/:jobId/cancel', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const { cancelStemSeparation } = await import('../services/stemSeparation/index.js');
  res.json(assertCancelResult(cancelStemSeparation(req.params.jobId), { notFoundMessage: 'Stem separation job not found' }));
}));

function mutateRender(buildPatch) {
  return asyncHandler(async (req, res) => {
    const track = await tracks.mutateTrackRenders(req.params.id, (current) => {
      const patch = buildPatch(current, req.params.renderId);
      if (!patch) throw new ServerError('Render not found', { status: 404, code: 'TRACK_RENDER_NOT_FOUND' });
      const { renders, ...fields } = patch;
      return { renders, patch: fields };
    });
    if (!track) throw new ServerError('Track not found', { status: 404, code: 'NOT_FOUND' });
    res.json({ track });
  });
}

// The owner's thumb, note and name for one take; absent fields keep their value.
router.patch('/:id/renders/:renderId', (req, res, next) => {
  const changes = validateRequest(trackRenderPatchSchema, req.body ?? {});
  return mutateRender((current, renderId) => tracks.annotateRenderPatch(current, renderId, changes))(req, res, next);
});

// Re-point playback and generation badges without changing authoring text.
router.post('/:id/renders/:renderId/select', mutateRender(tracks.selectRenderPatch));

// Re-point playback if needed and leave the audio bytes in the shared library.
router.delete('/:id/renders/:renderId', asyncHandler(async (req, res, next) => {
  const { listTakeUsers } = await import('../services/tracks/usage.js');
  const users = await listTakeUsers(req.params.id, req.params.renderId);
  if (users.length) {
    throw new ServerError(`This take is the song of ${users.map(({ kind, name }) => `${kind} "${name}"`).join(', ')}.`, { status: 409, code: 'TRACK_TAKE_IN_USE' });
  }
  return mutateRender(tracks.deleteRenderPatch)(req, res, next);
}));

export default router;
