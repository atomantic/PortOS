// Zod request schemas for the tracks routes.

import { z } from './schema/index.js';
import * as tracks from './trackLimits.js';
import { assertSafeMusicFilename } from './musicFilename.js';
import { YOUTUBE_VIDEO_URL_RE, YOUTUBE_URL_INVALID_MESSAGE } from './youtubeUrl.js';
import { SUNO_SONG_URL_RE, SUNO_URL_INVALID_MESSAGE } from './sunoSong.js';
import { PAINTED_CANVAS_LIMITS } from './paintedCanvas.js';
import { STEM_MODES } from './music/demucsStemModes.js';
import { MUSIC_CODE_MAX } from './musicCodeLimits.js';
import { musicVideoLyricCueSchema } from './musicVideo/musicVideoValidation.js';
import { MUSCRIPTOR_MODELS } from './muscriptorModels.js';
import { listViewSchema, paginationQuerySchema } from './queryValidation.js';

const titleField = z.string().trim().min(1).max(tracks.TITLE_MAX);

const albumIdField = z.string().trim().max(tracks.ALBUM_ID_MAX);

const artistIdField = z.string().trim().max(tracks.ARTIST_ID_MAX);

const artistNameField = z.string().trim().max(tracks.ARTIST_NAME_MAX);

const conceptField = z.string().max(tracks.CONCEPT_MAX);

const lyricsField = z.string().max(tracks.LYRICS_MAX);

const promptField = z.string().max(tracks.PROMPT_MAX);

const engineField = z.string().trim().max(tracks.ENGINE_MAX);

const modelIdField = z.string().trim().max(tracks.MODEL_ID_MAX);

// On the generic save path, `audioFilename` must be a bare, safe music-library
// basename — same guard `/audio/attach` enforces — so a direct POST/PATCH can't
// persist a path-ish (`../x.mp3`) or wrong-extension pointer that the player
// would later render. '' is allowed (clears the pointer). Existence is NOT
// checked here (a create may set the name before the file lands); the dedicated
// attach route verifies the file is in the library.
const audioFilenameField = z.string().trim().max(tracks.AUDIO_FILENAME_MAX).refine(
  (v) => {
    if (v === '') return true;
    try { assertSafeMusicFilename(v); return true; } catch { return false; }
  },
  { message: 'audioFilename must be a bare music-library filename (mp3/wav/m4a/ogg/flac), no path separators' },
);

const durationField = z.number().int().min(tracks.DURATION_MIN_SEC).max(tracks.DURATION_MAX_SEC).nullable();

export const createSchema = z.object({
  title: titleField,
  albumId: albumIdField.optional().default(''),
  artistId: artistIdField.optional().default(''),
  artist: artistNameField.optional().default(''),
  concept: conceptField.optional().default(''),
  lyrics: lyricsField.optional().default(''),
  prompt: promptField.optional().default(''),
  engine: engineField.optional().default(''),
  modelId: modelIdField.optional().default(''),
  durationSec: durationField.optional().default(null),
  audioFilename: audioFilenameField.optional().default(''),
});

export const patchSchema = z.object({
  title: titleField.optional(),
  albumId: albumIdField.optional(),
  artistId: artistIdField.optional(),
  artist: artistNameField.optional(),
  concept: conceptField.optional(),
  lyrics: lyricsField.optional(),
  prompt: promptField.optional(),
  engine: engineField.optional(),
  modelId: modelIdField.optional(),
  durationSec: durationField.optional(),
  audioFilename: audioFilenameField.optional(),
}).refine((p) => Object.keys(p).length > 0, { message: 'patch must include at least one field' });

export const attachSchema = z.object({
  filename: z.string().trim().min(1).max(tracks.AUDIO_FILENAME_MAX),
});

export const trackBeatsQuerySchema = attachSchema.strict();

// Text fields riding a per-track audio upload. `source` is the take's
// provenance: a plain file, or a song exported from Suno. prompt/lyrics describe
// that take on its render card (for Suno: the style prompt and lyrics used there).
export const audioUploadSchema = z.object({
  source: z.enum([tracks.RENDER_SOURCES.UPLOAD, tracks.RENDER_SOURCES.SUNO]).optional().default(tracks.RENDER_SOURCES.UPLOAD),
  prompt: promptField.optional().default(''),
  lyrics: lyricsField.optional().default(''),
});

const trackIdField = z.string().trim().regex(tracks.TRACK_ID_RE, 'Expected a library track id');

// `trackId` imports the song as a new take of that track instead of a new track.
export const youtubeImportSchema = z.object({
  url: z.string().trim().regex(YOUTUBE_VIDEO_URL_RE, YOUTUBE_URL_INVALID_MESSAGE),
  trackId: trackIdField.optional(),
});

export const sunoImportSchema = z.object({
  url: z.string().trim().regex(SUNO_SONG_URL_RE, SUNO_URL_INVALID_MESSAGE),
  trackId: trackIdField.optional(),
});

export const trackMergeSchema = z.strictObject({ intoTrackId: trackIdField });

// The owner's judgement of one take. An absent field keeps the stored value;
// `rating: null` and an empty note or title clear it.
export const trackRenderPatchSchema = z.strictObject({
  rating: z.enum(tracks.RENDER_RATINGS).nullable().optional(),
  note: z.string().max(tracks.RENDER_NOTE_MAX).optional(),
  title: z.string().trim().max(tracks.TITLE_MAX).optional(),
}).refine((p) => Object.values(p).some((value) => value !== undefined), { message: 'patch must include at least one field' });

export const chiptuneGenerateSchema = z.object({
  prompt: z.string().trim().min(1, 'prompt is required').max(tracks.PROMPT_MAX),
  providerId: z.string().trim().max(200).optional(),
  model: z.string().trim().max(120).optional(),
  effort: z.string().trim().max(64).optional(),
  // true = ignore the track's existing score and compose from scratch
  // (default is to iterate on it when one exists).
  fresh: z.boolean().optional(),
});

export const chiptunePublishSchema = z.object({
  appId: z.string().trim().min(1).max(120),
  subdir: z.string().trim().max(200).optional(),
  slug: z.string().trim().max(64).optional(),
});

// --- Drawn waveform takes — the Music Designer's LLM-painted spectrogram
// canvas (server/lib/paintedCanvas.js, #8464). `draw` persists the painting on
// the track (`waveSketch`/`waveSketchPrompt`, #8376); `render` renders that
// STORED sketch with the same deterministic synth the browser previewed.
// Painting is one explicit user action per call (AI Provider Usage Policy).
const optionalPick = (max) => z.string().max(max).optional().transform((v) => v?.trim() || undefined);

export const waveformDrawSchema = z.object({
  description: z.string().trim().min(1, 'description is required').max(tracks.PROMPT_MAX),
  lyrics: z.string().trim().max(tracks.LYRICS_MAX).optional(),
  guidance: z.string().trim().max(4000).optional(),
  durationSec: z.number().min(PAINTED_CANVAS_LIMITS.DURATION_MIN_SEC).max(PAINTED_CANVAS_LIMITS.DURATION_MAX_SEC).optional(),
  // true = revise the track's stored painting instead of painting from scratch.
  revise: z.boolean().optional(),
  // true = show the model a spectrogram of each passage for one repaint pass.
  review: z.boolean().optional(),
  providerId: optionalPick(128),
  model: optionalPick(256),
  effort: optionalPick(64),
});

export const waveformRenderSchema = z.object({
  prompt: z.string().trim().max(tracks.PROMPT_MAX).optional(),
  title: z.string().trim().max(200).optional(),
});

// --- Code takes: the Music Designer's code engine runs LLM-written Strudel in
// a sandboxed browser frame and records it there. The server stores the
// recorded WAV and never runs the code.
const optionalBoundedInt = (max) => z.preprocess(
  (value) => (value === '' || value === undefined || value === null ? undefined : value),
  z.coerce.number().int().min(0).max(max).optional(),
);

// Browser code takes: the recorded WAV plus the language and the code that was
// playing, so the take carries the same provenance shape as a SuperCollider
// render and the song can be found and reopened from the code library. The
// server pins the version of a runtime PortOS ships itself.
export const codeRenderSchema = z.object({
  prompt: z.string().trim().max(tracks.PROMPT_MAX).optional(),
  title: z.string().trim().max(200).optional(),
  codeLanguage: z.string().trim().regex(/^[a-z0-9]{1,20}$/).optional(),
  codeSource: z.string().max(MUSIC_CODE_MAX).optional(),
  runtimeVersion: z.string().trim().max(40).optional(),
  seed: optionalBoundedInt(2 ** 31),
  tempoBpm: optionalBoundedInt(1000),
});

// Save a finished SuperCollider preview as the active take (#9414). The preview
// id comes from the render job; the audio and provenance are read back from the
// host-written preview store, so the client cannot supply either.
export const superColliderTakeSchema = z.object({
  jobId: z.string().regex(/^[A-Za-z0-9_-]{8,80}$/),
  prompt: z.string().trim().max(tracks.PROMPT_MAX).optional(),
  title: z.string().trim().max(200).optional(),
});

// GET /api/tracks/code-songs: the code library's search and page.
export const codeSongsQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  language: z.string().trim().regex(/^[a-z0-9]{1,20}$/).optional(),
  limit: z.string().optional(),
  offset: z.string().optional(),
});

export const chimeraSchema = z.object({
  lyrics: z.string().trim().min(1).max(512),
  melody: z.string().trim().min(1).max(2048),
  body: z.enum(['male', 'female', 'child']),
  bpm: z.number().min(40).max(240),
  vibrato: z.number().min(0).max(100),
});

// Picker-sized rows (id, title, artist, durationSec, audioFilename, createdAt) unless
// `view=full` asks for the records; `view=takes` is one row per rated take, narrowed by `rating`.
export const trackListQuerySchema = paginationQuerySchema.extend({
  view: z.enum([...listViewSchema.options, 'takes']).default('summary'),
  rating: z.enum(tracks.RENDER_RATINGS).optional(),
  q: z.string().trim().max(200).optional(),
});

// `all=1` adds every other dependent to the usage read, for the delete confirm.
export const trackUsageQuerySchema = z.strictObject({ all: z.literal('1').optional() });
export const trackRenderQuerySchema = z.object({ renderId: z.string().trim().min(1).max(tracks.RENDER_ID_MAX).optional() }).strict();
export const trackAnalyzeSchema = z.object({ refresh: z.boolean().optional() }).strict();
// The session tempo lets a mix check report loudness section by section.
export const trackMixCheckSchema = z.object({ bpm: z.number().min(30).max(300).optional(), beats: z.number().min(0.5).max(16).optional() }).strict();
// MuScriptor audio → MIDI for the active take or `renderId` (services/trackAudioIntel/midi.js).
export const trackTranscribeMidiSchema = z.object({
  model: z.enum(MUSCRIPTOR_MODELS).optional(),
  renderId: z.string().trim().min(1).max(tracks.RENDER_ID_MAX).optional(),
}).strict();

const stemRenderId = z.string().min(1).max(tracks.RENDER_ID_MAX).regex(/^[A-Za-z0-9_-]+$/).optional();

export const trackStemsQuerySchema = z.strictObject({ renderId: stemRenderId });

export const trackStemSeparationSchema = trackStemsQuerySchema.extend({ mode: z.enum(STEM_MODES) });

// ---- Synced lyrics (#23603) ----

const MAX_TRACK_LYRIC_CUES = 2000;

const lyricRenderId = z.string().trim().min(1).max(tracks.RENDER_ID_MAX);

/** `?renderId=` on the cue read/write and export routes; absent selects the active take. */
export const trackLyricsQuerySchema = z.object({ renderId: lyricRenderId.optional() }).strict();

export const trackLyricsExportQuerySchema = trackLyricsQuerySchema.extend({
  format: z.enum(['lrc', 'srt', 'vtt']),
  words: z.enum(['0', '1']).optional(),
}).strict();

/** `POST /:id/lyrics/align`: `separateVocals` demands a cached vocal stem instead of the Whisper fallback. */
export const trackLyricsAlignSchema = z.object({
  separateVocals: z.boolean().optional(),
  renderId: lyricRenderId.optional(),
}).strict();

/**
 * `PUT /:id/lyrics/cues`: `cues` replaces the whole stored list; `line` changes only the given
 * field (`text` or `startSec`) of one stored line. `startSet` marks a line start set by hand,
 * which a new alignment keeps; it is not part of a Music Video cue.
 */
export const trackLyricsCuesSchema = z.object({
  cues: z.array(musicVideoLyricCueSchema.extend({ startSet: z.boolean().optional() }).strict()).max(MAX_TRACK_LYRIC_CUES).optional(),
  line: z.object({
    id: z.string().min(1).max(64),
    text: z.string().trim().min(1).max(500).optional(),
    startSec: z.number().finite().min(0).max(36000).optional(),
  }).strict().refine((line) => line.text !== undefined || line.startSec !== undefined, { message: 'line needs text or startSec' }).optional(),
}).strict().refine((body) => (body.cues === undefined) !== (body.line === undefined), { message: 'send either cues or line' });
