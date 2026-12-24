// Zod request schemas for the rounds routes.

import { z } from './schema/index.js';
import { listViewSchema, paginationQuerySchema } from './queryValidation.js';
import * as limits from './roundsValidation.js';
import { MUSCRIPTOR_MODELS } from './muscriptorModels.js';

// Summary card/picker rows unless `view=full` asks for complete sanitized records.
export const roundListQuerySchema = paginationQuerySchema.extend({
  view: listViewSchema.default('summary'),
});

// Trim then cap, allowing empty (the client clears a field by sending '').
const str = (max) => z.string().trim().max(max);

const sectionSchema = z.object({
  id: str(limits.ID_MAX_LENGTH).optional(),
  label: str(limits.LABEL_MAX_LENGTH).optional().default(''),
  lyrics: str(limits.FIELD_MAX_LENGTH).optional().default(''),
});

const layerSchema = z.object({
  id: str(limits.ID_MAX_LENGTH).optional(),
  label: str(limits.LABEL_MAX_LENGTH).optional().default(''),
  part: str(limits.PART_MAX_LENGTH).optional().default(''),
  notes: str(limits.FIELD_MAX_LENGTH).optional().default(''),
});

// One downsampled tuner sample from a take's pitch trace (#1027). hz/cents/
// clarity are nullable so a silent frame round-trips; the service clamps tMs.
const pitchSampleSchema = z.object({
  tMs: z.number().optional(),
  hz: z.number().nullable().optional(),
  cents: z.number().nullable().optional(),
  clarity: z.number().nullable().optional(),
});

// Per-take color-match accuracy summary (#1027), mirroring colorMatch's
// summarizeAccuracy output. All fields optional/absent-tolerant; the service
// clamps the percentage and drops unrecognized grades.
const accuracySchema = z.object({
  percentInTune: z.number().optional(),
  graded: z.number().optional(),
  counts: z.object({
    'in-tune': z.number().optional(),
    close: z.number().optional(),
    off: z.number().optional(),
    missed: z.number().optional(),
  }).optional(),
  perNote: z.array(z.string()).max(limits.PER_NOTE_GRADES_MAX).optional(),
});

// A saved vocal take. `filename` is the /api/uploads file the audio is served
// from (the client uploads the WAV first, then PATCHes the round with the returned
// filename). Numbers are accepted for the mixer; the service clamps them.
// `pitchTrack`/`accuracy` are optional per-take pitch analysis (#1027) — absent
// on legacy/unscored takes, persisted so the tuner history isn't recomputed.
const recordingSchema = z.object({
  id: str(limits.ID_MAX_LENGTH).optional(),
  layerId: str(limits.ID_MAX_LENGTH).optional().default(''),
  label: str(limits.LABEL_MAX_LENGTH).optional().default(''),
  filename: str(limits.URL_MAX_LENGTH),
  durationMs: z.number().nonnegative().optional(),
  peak: z.number().min(0).max(1).optional(),
  muted: z.boolean().optional(),
  createdAt: z.string().optional(),
  pitchTrack: z.array(pitchSampleSchema).max(limits.PITCH_TRACK_MAX).optional(),
  accuracy: accuracySchema.optional(),
});

// One training attempt — a graded take of one scope (#1028). The service clamps
// the percent and drops zero-note attempts; the schema only types the fields.
const attemptSchema = z.object({
  percentInTune: z.number().optional(),
  graded: z.number().optional(),
  at: z.string().optional(),
});

// Training progress (#1028): `{ history: { <scope>: [attempt…] } }`. A record
// of the scope → recent graded attempts; the service bounds both the per-scope
// history and the number of scopes, and recomputes derived stats client-side.
// `.passthrough()` is NOT used — only `history` is meaningful, and the service
// re-sanitizes regardless, but typing it keeps the contract explicit.
const progressSchema = z.object({
  history: z.record(z.string(), z.array(attemptSchema).max(limits.PROGRESS_HISTORY_MAX)).optional(),
}).optional();

// A sheet-music part — a harmony variation of the base score, in the same
// lead-sheet DSL. `score` is required (a part without notation is meaningless);
// `role` is a HARMONY_PARTS id when known but free-text-safe.
const scorePartSchema = z.object({
  id: str(limits.ID_MAX_LENGTH).optional(),
  label: str(limits.LABEL_MAX_LENGTH).optional().default(''),
  role: str(limits.ID_MAX_LENGTH).optional().default(''),
  score: str(limits.SCORE_MAX_LENGTH),
});

// One labeled time range on a reference's attached audio (#2106). The service
// clamps times and drops zero/negative-length spans; the schema only types the
// fields (startMs/endMs required — a span without both selects nothing).
// `bgStartMs`/`bgEndMs` are the optional stacked-mix backing window (#2121) —
// a slice just before the voice enters, used to spectral-subtract the earlier
// layers; the service drops the pair unless it forms a valid positive range.
const refSegmentSchema = z.object({
  layerId: str(limits.ID_MAX_LENGTH).optional().default(''),
  startMs: z.number(),
  endMs: z.number(),
  bgStartMs: z.number().optional(),
  bgEndMs: z.number().optional(),
});

// A reference link/video (e.g. a TikTok performance). `url` is required; the
// client renders TikTok urls as embeds and everything else as a link.
// `audioFilename`/`segments` are the optional reference-audio analysis fields
// (#2106) — absent on legacy references; the service omits empty values so
// pre-feature records round-trip unchanged.
const referenceSchema = z.object({
  id: str(limits.ID_MAX_LENGTH).optional(),
  url: str(limits.URL_MAX_LENGTH),
  label: str(limits.LABEL_MAX_LENGTH).optional().default(''),
  note: str(limits.FIELD_MAX_LENGTH).optional().default(''),
  audioFilename: str(limits.URL_MAX_LENGTH).optional(),
  segments: z.array(refSegmentSchema).max(limits.REF_SEGMENTS_MAX).optional(),
  // MuScriptor audio → MIDI transcription of the attached audio (an
  // /api/uploads .mid pointer). The service persists it only alongside an
  // audioFilename — same structural invariant as segments.
  midiFilename: str(limits.URL_MAX_LENGTH).optional(),
});

// No `.default('')` on these fields: `.partial()` (used for PATCH) materializes a
// default for an *omitted* key, which would turn a single-field PATCH into a
// wipe of every other field via updateRound's `'key' in patch` merge. Leaving
// them plain-optional keeps omitted keys absent (preserve) vs present-empty
// (clear); the service's `trimField` coerces a present `undefined`/'' anyway.
export const roundInputSchema = z.object({
  title: str(limits.TITLE_MAX_LENGTH).optional(),
  artist: str(limits.ARTIST_MAX_LENGTH).optional(),
  key: str(limits.KEY_MAX_LENGTH).optional(),
  // null clears the tempo; a number is clamped server-side into the band.
  tempo: z.number().int().min(limits.TEMPO_MIN).max(limits.TEMPO_MAX).nullable().optional(),
  rhythmShapeId: str(limits.ID_MAX_LENGTH).optional(),
  notation: str(limits.FIELD_MAX_LENGTH).optional(),
  // Sheet-music notation (PortOS lead-sheet DSL) — bounded free text; the client
  // parses/renders it. Longer cap than `notation` since a full score is verbose.
  score: str(limits.SCORE_MAX_LENGTH).optional(),
  // Harmony variations of the base score (bass, mid/high harmonies). The service
  // drops parts with no notation and defaults the label; the schema bounds the list.
  scoreParts: z.array(scorePartSchema).max(limits.SCORE_PARTS_MAX).optional(),
  notes: str(limits.FIELD_MAX_LENGTH).optional(),
  learned: z.boolean().optional(),
  // Training progress (#1028) — per-scope rolling accuracy history. Optional and
  // absent-tolerant: a legacy/untrained round omits it; the service bounds + clamps.
  progress: progressSchema,
  sections: z.array(sectionSchema).max(limits.SECTIONS_MAX).optional(),
  layers: z.array(layerSchema).max(limits.LAYERS_MAX).optional(),
  recordings: z.array(recordingSchema).max(limits.RECORDINGS_MAX).optional(),
  references: z.array(referenceSchema).max(limits.REFERENCES_MAX).optional(),
  // Ids of other rounds sung together with this one (round-stack partners). The
  // service dedupes and drops self-references; the schema only bounds the list.
  partnerRoundIds: z.array(str(limits.ID_MAX_LENGTH)).max(limits.PARTNERS_MAX).optional(),
});

// AI generate/evaluate inputs. providerId/model are optional overrides; the
// service falls back to the active provider. Empty-string providerId (a UI
// "use default" sentinel) is coerced to undefined so it doesn't pin a bogus id.
const optProvider = z.preprocess((v) => (v === '' ? undefined : v), z.string().optional());

export const generateSchema = z.object({
  title: str(limits.TITLE_MAX_LENGTH).optional(),
  artist: str(limits.ARTIST_MAX_LENGTH).optional(),
  brief: str(limits.FIELD_MAX_LENGTH).optional(),
  mood: str(limits.FIELD_MAX_LENGTH).optional(),
  // When true, the target round (route :id) is folded into the prompt so
  // "generate" expands the existing draft instead of starting blank.
  expandExisting: z.boolean().optional(),
  providerId: optProvider,
  model: optProvider,
});

export const evaluateSchema = z.object({
  providerId: optProvider,
  model: optProvider,
});

// Derive harmony parts from the round's base score. `partIds` optionally restricts
// which harmony parts to generate (a HARMONY_PARTS id list); the service defaults
// to the full derivable set and only ever derives harmony (never the melody).
export const derivePartsSchema = z.object({
  partIds: z.array(str(limits.ID_MAX_LENGTH)).max(limits.SCORE_PARTS_MAX).optional(),
  providerId: optProvider,
  model: optProvider,
  effort: optProvider,
});

// --- Reference-audio import (#2120) -----------------------------------------
// Download + extract audio from a URL via yt-dlp into the uploads dir, so it can
// be attached to a round reference and analyzed exactly like an upload/mic
// capture (the deferred convenience path from #2106; upload/mic stay primary).
// Two-segment `reference-audio/...` paths are registered before `/:id` so the
// literal segment can't be read as a round id. The kickoff returns 202 + a
// jobId; progress streams over SSE; the client persists the returned filename
// on the reference via the normal PATCH on Save.
// `roundId` + `referenceId` (both or neither) name the saved reference the file is
// for, so the server attaches it when the download finishes instead of leaving
// it in the editor's draft until Save (#9943).
export const referenceAudioImportSchema = z.object({
  url: str(2048).min(1),
  roundId: str(limits.ID_MAX_LENGTH).min(1).optional(),
  referenceId: str(limits.ID_MAX_LENGTH).min(1).optional(),
}).refine((v) => !v.roundId === !v.referenceId, { message: 'roundId and referenceId must be sent together' });

// --- Reference-audio → MIDI transcription (MuScriptor) ------------------------
// Transcribe an already-attached reference audio file (an /api/uploads basename)
// into a .mid via the local MuScriptor sidecar. Same job/SSE shape as the import
// above: kickoff returns 202 + a jobId (503 with the install hint when the venv
// isn't provisioned); progress streams over SSE; the client persists the
// returned midiFilename on the reference via the normal PATCH on Save.
export const transcribeMidiSchema = z.object({
  filename: str(limits.URL_MAX_LENGTH).min(1),
  model: z.enum(MUSCRIPTOR_MODELS).optional(),
});
