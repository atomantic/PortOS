// Validates Writers Room works, drafts, exercises and story-bible records.

import { filmStillRefineSchema } from './film/filmShotTagValidation.js';
import { musicVideoPlateReviewerSchema } from './musicVideo/routeValidation/project.js';
import { z } from './schema/index.js';
import { partialWithoutDefaults } from './zodCompat.js';
import { isSafeMusicFilename } from './musicFilename.js';
import { FRAME_ASPECTS, validFrameHeight } from './film/filmFrame.js';
import { voiceOverLineSchema } from './projectVoiceOver.js';
import { WORK_KINDS, WORK_STATUSES, ANALYSIS_KINDS, parseWorkStatusFilter } from './writersRoomPresets.js';
import { ALL_STYLE_IDS, STYLE_ID } from './writersRoomStylePresets.js';
import {
  BIBLE_LIMITS,
  RELATIONSHIP_LINK_TYPES,
  RELATIONSHIP_OPPOSITION_AXES,
  ATTACHMENT_ROLES,
  VOICE_CANON_SOURCE_POLICIES,
  IDENTITY_ASSET_ROLES,
} from './story/storyBible.js';
import {
  CHARACTER_ARC_TYPES,
  CHARACTER_FRAMEWORK_LIMITS,
  CHARACTER_PSYCHOLOGY_LIMITS,
  CHARACTER_PSYCHOLOGY_TEXT_FIELDS,
  CHARACTER_SLIDER_AXES,
  PSYCHOLOGY_ASSESSMENTS,
  PSYCHOLOGY_DRIVE_AXES,
} from './characterFramework.js';
import { characterEvolutionSchema } from './characterEvolutionValidation.js';
import { filmCueSourceSchema, filmTakeGenerationSchema } from './film/soundtrack/cueGenerationValidation.js';
import { FOLLOW_PIECES_MAX, canFollowShots } from './film/soundtrack/followShots.js';
import { FILM_AUDIO_ORIGINS, FILM_TAKES_MAX, trackFilenames } from './film/soundtrack/takes.js';
import { soundtrackGainLimit } from './film/soundtrack/cues.js';
import { filmLookSchema } from './film/filmLookValidation.js';
import { FILM_START_SIGNATURE_MAX, FILM_SHOT_PROMPT_MAX, SHOT_TEXT_EFFECT_DESCRIPTION, shotFinishingSchema, shotTextPatchSchema } from './film/shotEffectsValidation.js';
import { filmCamerasSchema } from './film/camera/filmCameraValidation.js';
import { FILM_PICTURE_FILE } from './film/shotFrames.js';
import { PHOTO_SEQUENCE_OVERLAP_MAX_FRAMES } from './musicVideo/musicVideoImageEffects.js';
import { imageTreatmentQueryField, musicVideoImageTreatmentSchema, photoLayoutSchema } from './musicVideo/musicVideoImageTreatmentValidation.js';
import { FRAME_LOOP_FRAMES, FRAME_LOOP_HOLD_SEC } from './film/frameLoop.js';
import { FILM_SHOT_ID_PATTERN } from './film/filmPrevizVocabulary.js';
import { IMAGE_GEN_MODES } from './generationModes.js';
import { FILM_CLIP_LANES } from './film/filmClipLanes.js';
import { httpUrlSchema, nullishString } from './sharedSchemas.js';

const writersRoomWorkKindSchema = z.enum(WORK_KINDS);
const writersRoomWorkStatusSchema = z.enum(WORK_STATUSES);

// IDs are either null (unfiled / unattached) or a non-empty trimmed string.
// Zod runs chain steps in declared order, so .trim() MUST come before .min(1)
// — otherwise a whitespace-only string passes min(1), then trim() collapses
// it to '' after the guard already accepted it. Same gotcha applies to all
// the .min(1).trim() pairs below.
const wrIdNullable = z.string().trim().min(1).max(100).nullable();

export const writersRoomFolderCreateSchema = z.object({
  name: z.string().trim().min(1).max(200),
  parentId: wrIdNullable.optional(),
  sortOrder: z.number().int().optional()
}).strict();

export const writersRoomWorkCreateSchema = z.object({
  title: z.string().trim().min(1).max(300),
  kind: writersRoomWorkKindSchema.optional().default('short-story'),
  folderId: wrIdNullable.optional(),
  universeId: wrIdNullable.optional(),
}).strict();

const writersRoomImageStyleSchema = z.object({
  // 'none' (no style applied), 'custom' (user-authored prompt with no preset),
  // or one of the curated preset ids. The resolved prompt text lives on the
  // work — picking a preset later doesn't retroactively change historical
  // works' rendering.
  presetId: z.enum(ALL_STYLE_IDS).default(STYLE_ID.NONE),
  prompt: z.string().max(2000).default(''),
  negativePrompt: z.string().max(2000).default(''),
}).strict();

// Phase 5 live-mode opt-in (per work). `enabled` gates the editor's
// background continuation suggestions; `debounceMs` is the client's
// idle-after-typing throttle before it asks; `dailyCallBudget` caps how many
// suggest calls the server will run per UTC day (0 = unlimited);
// `dailyRenderBudget` is the distinct cap on live render previews (renders cost
// materially more than text, so they get their own knob). The server-tracked
// `usage` / `renderUsage` counters are NOT user-editable — they're bumped by
// the suggest / render-reserve paths and reset on a new day — so they live
// outside this update schema (mirrors how `pipelineSeriesId` is set by
// linkToPipeline, not updateWork).
const writersRoomLiveModeSchema = z.object({
  enabled: z.boolean().default(false),
  debounceMs: z.number().int().min(800).max(30_000).default(2500),
  dailyCallBudget: z.number().int().min(0).max(10_000).default(100),
  dailyRenderBudget: z.number().int().min(0).max(10_000).default(20),
}).strict();

// Voice exemplar / anti-exemplar passages on a Writers Room work (#2179 Writers
// Room parity). Same shape + caps as the series style guide's voice fields
// (STYLE_GUIDE_LIMITS in styleGuide.js) — `passage` is the concrete prose
// anchor ("the tuning fork"), `note` a one-line gloss of what it demonstrates
// (exemplar) or what's wrong with it (anti-exemplar). `note` is optional; the
// service sanitizer (sanitizeVoiceExemplars) drops empty passages, trims to the
// caps, and caps the list at 3 — this wire gate just bounds the shape so a
// crafted PATCH can't ship an unbounded blob. An explicit `[]` clears the list.
const writersRoomVoiceExemplarSchema = z.object({
  passage: z.string().max(2000),
  note: z.string().max(200).optional(),
}).strict();
const writersRoomVoiceExemplarsSchema = z.array(writersRoomVoiceExemplarSchema).max(3);

/** A Film's chosen poster is a gallery still named like a `[[TAKE <file>]]` image: a plain filename, never a path. */
export const isFilmPosterFile = (value) => typeof value === 'string' && value.length <= 255 && /^[\w-][\w.-]*\.(png|webp|jpe?g)$/i.test(value);

// As for TAKE notes, image and video filenames are disjoint. No history ids or paths in stored ratings.
export const filmIngredientKind = filename => isFilmPosterFile(filename) ? 'image'
  : typeof filename === 'string' && filename.length <= 255 && /^[\w-][\w.-]*\.(mp4|mov|m4v|webm)$/i.test(filename) ? 'video' : null;
// A stored null is the last remaining link for a restored render whose original job expired.
const ingredientRating = z.enum(['good', 'bad']).nullable();
export const filmIngredientRatingsSchema = z.record(z.string().refine(filename => !!filmIngredientKind(filename)), ingredientRating);
export const filmIngredientRatingSchema = z.object({
  kind: z.enum(['image', 'video']),
  filename: z.string().min(1).max(255),
  rating: ingredientRating,
}).strict().refine(({ filename, kind }) => filmIngredientKind(filename) === kind, 'Expected a matching Film image or video filename');

export const writersRoomWorkUpdateSchema = z.object({
  title: z.string().trim().min(1).max(300).optional(),
  kind: writersRoomWorkKindSchema.optional(),
  status: writersRoomWorkStatusSchema.optional(),
  // Where a finished film was released; http(s) only because it renders as a link. '' clears it.
  releaseUrl: z.union([httpUrlSchema.max(500), z.literal('')]).optional(),
  // The gallery still Film shows as its cover instead of the first shot's. '' clears it.
  posterFile: z.union([z.string().refine(isFilmPosterFile, 'posterFile must be a gallery image filename'), z.literal('')]).optional(),
  folderId: wrIdNullable.optional(),
  // Links to a Mood Board and a universe (#25023); null unlinks. Existence is not checked: a synced or imported id may name a record this install lacks.
  moodBoardId: wrIdNullable.optional(),
  universeId: wrIdNullable.optional(),
  imageStyle: writersRoomImageStyleSchema.optional(),
  // partialWithoutDefaults (not .partial()) so a single-knob PATCH doesn't inject
  // the other knobs' defaults and clobber their stored values (Zod 4 .partial()
  // keeps inner defaults — see zodCompat.js). The service field-merges each knob.
  liveMode: partialWithoutDefaults(writersRoomLiveModeSchema).optional(),
  voiceExemplars: writersRoomVoiceExemplarsSchema.optional(),
  voiceAntiExemplars: writersRoomVoiceExemplarsSchema.optional(),
}).strict();

export const WRITERS_ROOM_CURSOR_CONTEXT_MAX = 12_000;

// Cursor-context payload for the live continuation suggest route. The three
// prose slices are bounded so a runaway editor can't ship a multi-MB body on
// every keystroke — the server only needs a window around the cursor, not the
// whole manuscript.
export const writersRoomLiveSuggestSchema = z.object({
  before: z.string().max(WRITERS_ROOM_CURSOR_CONTEXT_MAX).optional().default(''),
  after: z.string().max(WRITERS_ROOM_CURSOR_CONTEXT_MAX).optional().default(''),
  selection: z.string().max(8_000).optional().default(''),
}).strict();

// Live render-preview reservation takes no body — the work id is in the path
// and the budget is server-owned. A strict empty object rejects any crafted
// payload (e.g. an attempt to smuggle a usage counter) instead of ignoring it.
export const writersRoomLiveRenderPreviewSchema = z.object({}).strict();

// Cursor-context payload for the CD-bridge suggest route — identical shape to
// the live continuation suggest (the server only needs a window around the
// cursor, not the whole manuscript).
export const writersRoomCdBridgeSuggestSchema = z.object({
  before: z.string().max(WRITERS_ROOM_CURSOR_CONTEXT_MAX).optional().default(''),
  after: z.string().max(WRITERS_ROOM_CURSOR_CONTEXT_MAX).optional().default(''),
  selection: z.string().max(8_000).optional().default(''),
}).strict();

// The reviewed CD-bridge proposal the writer sends into a new Creative Director
// project. Caps align with creativeDirectorTreatmentSchema / creativeDirectorSceneSchema
// so a gate-passing proposal always validates again at setTreatment time. The
// scene shape here is the PROPOSAL subset (intent/prompt/duration); the service
// assigns sceneId/order before calling setTreatment.
export const writersRoomCdBridgeSendSchema = z.object({
  proposal: z.object({
    logline: z.string().trim().min(1).max(500),
    synopsis: z.string().trim().min(1).max(5000),
    styleSpec: z.string().max(5000).optional().default(''),
    scenes: z.array(z.object({
      intent: z.string().trim().min(1).max(1000),
      prompt: z.string().trim().min(1).max(8000),
      durationSeconds: z.number().int().min(1).max(10),
      // Opt-in: continue from the prior scene's last frame (one continuous camera).
      continueFromPrior: z.boolean().optional(),
    }).strict()).min(1).max(120),
  }).strict(),
}).strict();

const baseDraft = z.object({
  id: z.string().min(1).max(128),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict().optional();

export const writersRoomDraftSaveSchema = z.object({
  baseDraft,
  // The writer chose to save although the latest text has not arrived from their other machine (409 DRAFT_TEXT_PENDING).
  replacePendingText: z.boolean().optional(),
  body: z.string().max(5_000_000), // 5 MB ceiling — well over a long novel in plain text
  // Catalog ingredient ids this draft version references. Optional: when
  // absent the server scans the prose against the work's linked cast and
  // derives the list itself; when present (e.g. a client that already knows
  // the set) it's trusted as the snapshot. Bounded so a malformed body can't
  // balloon the manifest.
  referencedIngredientIds: z.array(z.string().trim().min(1).max(128)).max(500).optional(),
}).strict();

/**
 * `slotsFor`: the version whose Film settings the caller needs, or `active` when it does not know that one's id yet.
 * The route never read a query before, so other keys are still ignored.
 */
export const writersRoomWorkQuerySchema = z.object({ slotsFor: z.string().min(1).max(100).optional() });
export const filmVersionChangesQuerySchema = z.object({ since: z.string().min(1).max(100).optional() }).strict();
export const filmShotListQuerySchema = z.object({
  shot: z.string().trim().min(1).max(2000).optional(),
  chapter: z.string().trim().min(1).max(64).optional(),
}).strict();

export const writersRoomSnapshotSchema = z.object({
  baseDraft,
  label: z.string().trim().min(1).max(100).optional()
}).strict();

// Film soundtrack bindings for one draft version. A full-length master replaces
// the score and effects stems; dialogue and voiceover cues may accompany either.
// One spoken line of a rendered Dialogue stem with its exact place on the film clock.
const dialogueLine = z.object({
  shotId: z.string().min(1).max(128),
  speaker: z.string().min(1).max(80),
  text: z.string().min(1).max(2000),
  startSec: z.number().min(0).max(36_000),
  durationSec: z.number().min(0).max(36_000),
  // Which read of this line was chosen with Speak again; absent is the first.
  take: z.number().int().min(1).optional(),
}).strict();

// The part of a full-length sound one shot keeps (followShots.js). `inSec` is below 0 when the source starts inside the shot.
const followPiece = z.object({
  shotId: z.string().regex(FILM_SHOT_ID_PATTERN),
  inSec: z.number().min(-36_000).max(36_000),
  durationSec: z.number().gt(0).max(36_000),
  clipStartSec: z.number().min(0).max(36_000),
  // The take the clip start belongs to; another take leaves the piece where it is.
  take: z.string().min(1).max(255).optional(),
}).strict();

// The audio of one take: the one a track plays, or an alternative it keeps (#25167).
const soundtrackAudio = {
  filename: z.string().max(255).refine(isSafeMusicFilename, 'Invalid audio filename'),
  label: z.string().trim().max(200).default(''),
  origin: z.enum(FILM_AUDIO_ORIGINS).optional(),
  durationSec: z.number().gt(0).max(36_000).optional(),
  // Dialogue only: the signature of the script and voices it was spoken from, and its lines.
  // Tracks from before these existed have neither and count as unknown, not stale.
  source: z.string().regex(/^[a-f0-9]{1,32}$/).optional(),
  lines: z.array(dialogueLine).max(600).optional(),
  runwayCue: filmCueSourceSchema.optional(),
  generation: filmTakeGenerationSchema.optional(),
  // Without `pieces` the save reads them from the draft's saved shots.
  followShots: z.object({
    pieces: z.array(followPiece).max(FOLLOW_PIECES_MAX)
      .refine((pieces) => new Set(pieces.map((piece) => piece.shotId)).size === pieces.length, 'Each shot keeps one piece').optional(),
  }).strict().optional(),
};

const soundtrackTrack = z.object({
  ...soundtrackAudio,
  role: z.enum(['master', 'score', 'effects', 'dialogue', 'voiceover']),
  offsetSec: z.number().min(0).max(36_000).default(0),
  gain: z.number().min(0).default(1),
  muted: z.boolean().default(false),
  // Score, effects and voiceover cues. `id` names a cue among repeated roles. `anchorShotId` makes `offsetSec` count from that
  // shot's start; `anchorAtSec` is the shot's last known film second, kept so a cue whose shot left the script stays put.
  // `endSec` is the length to play, so a cue can stop before its file ends.
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
  anchorShotId: z.string().regex(FILM_SHOT_ID_PATTERN).optional(),
  anchorAtSec: z.number().min(0).max(36_000).optional(),
  endSec: z.number().gt(0).max(36_000).optional(),
  // The length the user set, kept while a shorter take holds `endSec` below it.
  fullEndSec: z.number().gt(0).max(36_000).optional(),
  takes: z.array(z.object(soundtrackAudio).strict()).max(FILM_TAKES_MAX).optional(),
}).strict().refine(track => track.gain <= soundtrackGainLimit(track.role), {
  path: ['gain'], message: 'Level exceeds the maximum for this soundtrack role',
});

// Speaker (parentheticals stripped) → catalog voice for the rendered Dialogue stem.
const filmSoundtrackVoicesSchema = z.record(z.string().min(1).max(80), voiceOverLineSchema.shape.voice)
  .refine((voices) => Object.keys(voices).length <= 200, 'At most 200 speakers');

export const writersRoomSoundtrackSchema = z.object({
  // The revision the client last saw; null when the draft had no bindings.
  baseRevision: z.string().max(128).nullable(),
  // Absent keeps the saved speaker voices; an empty map clears them.
  voices: filmSoundtrackVoicesSchema.optional(),
  tracks: z.array(soundtrackTrack).superRefine((tracks, ctx) => {
    const roles = tracks.map((track) => track.role);
    // Each repeated cue has an id. Film-wide bindings use their role as key.
    const keys = tracks.map((track) => track.id ?? track.role);
    if (new Set(keys).size !== keys.length) ctx.addIssue({ code: 'custom', message: 'Each soundtrack role can be bound once' });
    if (roles.filter((role) => role === 'master').length > 1 || roles.filter((role) => role === 'dialogue').length > 1) {
      ctx.addIssue({ code: 'custom', message: 'Each soundtrack role can be bound once' });
    }
    if (tracks.some((track) => new Set(trackFilenames(track)).size !== trackFilenames(track).length)) {
      ctx.addIssue({ code: 'custom', message: 'A track keeps each audio file once' });
    }
    if (tracks.some(track => track.role === 'voiceover' && !track.id)) {
      ctx.addIssue({ code: 'custom', message: 'Each voiceover needs a cue id' });
    }
    if (tracks.some((track) => (track.id || track.anchorShotId || track.endSec !== undefined) && track.role !== 'score' && track.role !== 'effects' && track.role !== 'voiceover')) {
      ctx.addIssue({ code: 'custom', message: 'Only score, effects and voiceover tracks can be cues' });
    }
    if (tracks.some(track => track.runwayCue && (!track.id || !track.anchorShotId || !['score', 'effects'].includes(track.role)))) {
      ctx.addIssue({ code: 'custom', message: 'Generated audio must be a shot-anchored score or effects cue' });
    }
    if (tracks.some((track) => !canFollowShots(track) && [track, ...(track.takes ?? [])].some((audio) => audio.followShots))) {
      ctx.addIssue({ code: 'custom', message: 'Only a score or effects track without an anchor shot can follow shots' });
    }
    if (roles.includes('master') && (roles.includes('score') || roles.includes('effects'))) {
      ctx.addIssue({ code: 'custom', message: 'A master track replaces the score and effects tracks' });
    }
  }),
}).strict();

const filmFrameSchema = z.object({
  aspect: z.enum(FRAME_ASPECTS),
  height: z.number().int(),
  sourceAspect: z.literal('16:9').optional(),
  fit: z.literal('crop').optional(),
}).strict().refine(({ aspect, height }) => validFrameHeight(aspect, height), { message: 'Unsupported frame height', path: ['height'] });

// Render the draft's spoken lines against the saved script and soundtrack the client last saw.
export const filmVoiceLinesRenderSchema = z.object({
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  baseRevision: z.string().max(128).nullable(),
  // The index of one stored line to speak again as a new take.
  respeak: z.number().int().min(0).max(599).optional(),
}).strict();

// Film finishing state (project-wide film look + per-shot looks, cut transitions,
// wipes, cut handovers and in-shot glitches) for one draft version, keyed by shot id.
export const writersRoomFinishingSchema = z.object({
  baseRevision: z.string().max(128).nullable(),
  filmLook: filmLookSchema.nullable().optional(),
  // The film's frame format; absent reads as the default (16:9 at 1080).
  frame: filmFrameSchema.nullable().optional(),
  shots: z.record(z.string().trim().min(1).max(128), shotFinishingSchema)
    .refine((shots) => Object.keys(shots).length <= 500, 'At most 500 shots')
    .optional()
    .default({}),
  // Named camera setups and the default its shots inherit (#25113); absent or null means none.
  cameras: filmCamerasSchema.nullable().optional(),
}).strict();

// A partial change to the same record: a missing key keeps the saved value and null clears it. A shot's `textEffect` is
// merged into the saved one, so it may carry only the fields that change.
export const writersRoomFinishingPatchSchema = writersRoomFinishingSchema.extend({
  baseRevision: z.string().max(128).nullable().optional(),
  shots: z.record(z.string().trim().min(1).max(128), shotFinishingSchema.extend({
    textEffect: shotTextPatchSchema.nullable().optional()
      .describe(SHOT_TEXT_EFFECT_DESCRIPTION),
  }).nullable())
    .refine((shots) => Object.keys(shots).length <= 500, 'At most 500 shots')
    .optional(),
});

// Film stills batch (#24606): the saved draft the confirm panel read, the shots to render
// (absent: every timed shot without a picture) and the renderer and model the director chose
// (absent: the install's Image Gen default).
export const writersRoomFilmStillsSchema = z.object({
  draftVersionId: z.string().regex(/^wr-draft-[0-9a-f-]+$/i),
  expectedContentHash: z.string().regex(/^[a-f0-9]{64}$/),
  shotIds: z.array(z.string().regex(FILM_SHOT_ID_PATTERN)).min(1).max(500).optional(),
  mode: z.enum(IMAGE_GEN_MODES).nullable().optional(),
  model: z.string().trim().min(1).max(128).nullable().optional(),
  // One shot's end frame, rendered from its own prompt with its start frame as the first reference; absent renders the shot's still.
  frame: z.enum(['end']).optional(),
  // Edit one of the shot's stills into a new take.
  refine: filmStillRefineSchema.optional(),
  // The shot settings the preview was made from: they hold the prompts and references.
  expectedFinishingRevision: z.string().max(128).nullable().optional(),
  // false leaves the owner's house rules out of these stills (#25770).
  houseRules: z.boolean().optional(),
}).strict()
  .refine(input => !input.frame || input.shotIds?.length === 1, { message: 'Choose exactly one shot for an end frame.', path: ['frame'] })
  .refine(input => !input.refine || input.shotIds?.length === 1, { message: 'Choose exactly one shot to edit a still.', path: ['refine'] })
  .refine(input => !input.refine || !input.frame, { message: 'Edit a still or render an end frame, not both.', path: ['refine'] });

// Check one still of a shot against its prompt and references; `reviewer` absent means the default one.
export const writersRoomFilmStillCheckSchema = z.object({
  draftVersionId: z.string().regex(/^wr-draft-[0-9a-f-]+$/i),
  expectedContentHash: z.string().regex(/^[a-f0-9]{64}$/),
  expectedFinishingRevision: z.string().max(128).nullable().optional(),
  shotId: z.string().regex(FILM_SHOT_ID_PATTERN),
  source: z.string().max(500).regex(FILM_PICTURE_FILE),
  reviewer: musicVideoPlateReviewerSchema.optional(),
}).strict();

// Save a clip head as a shot's start still (#27727): the saved draft and the comparison the start check returned.
export const writersRoomFilmStartFrameSchema = z.object({
  draftVersionId: z.string().regex(/^wr-draft-[0-9a-f-]+$/i),
  expectedContentHash: z.string().regex(/^[a-f0-9]{64}$/),
  signature: z.string().min(1).max(FILM_START_SIGNATURE_MAX),
}).strict();

// Join shots by their frames (services/writersRoom/film/handoff.js): the saved draft and shot settings the director saw.
export const writersRoomFilmNextFrameSchema = z.object({
  draftVersionId: z.string().regex(/^wr-draft-[0-9a-f-]+$/i),
  expectedContentHash: z.string().regex(/^[a-f0-9]{64}$/),
  expectedFinishingRevision: z.string().max(128).nullable(),
}).strict();

// Trading needs the start still on screen too, which may differ from the shot's default one.
export const writersRoomFilmTradeFramesSchema = writersRoomFilmNextFrameSchema.extend({
  startStill: z.string().max(500).regex(FILM_PICTURE_FILE),
});

// A loop of a shot's stills or other saved pictures (services/writersRoom/film/frameLoop.js): which ones in order, and how long each stays up.
export const writersRoomFilmLoopSchema = z.object({
  draftVersionId: z.string().regex(/^wr-draft-[0-9a-f-]+$/i),
  expectedContentHash: z.string().regex(/^[a-f0-9]{64}$/),
  frames: z.array(z.string().max(500).regex(FILM_PICTURE_FILE)).min(FRAME_LOOP_FRAMES.min).max(FRAME_LOOP_FRAMES.max),
  holdSec: z.number().min(FRAME_LOOP_HOLD_SEC.min).max(FRAME_LOOP_HOLD_SEC.max),
  pingPong: z.boolean().optional(),
  // A photo stack: how long a picture stays beneath the next, and where each one sits (null is full frame).
  overlapFrames: z.number().int().min(0).max(PHOTO_SEQUENCE_OVERLAP_MAX_FRAMES).optional(),
  layouts: z.array(photoLayoutSchema).max(FRAME_LOOP_FRAMES.max).optional(),
}).strict().refine((loop) => !loop.layouts || loop.layouts.length <= loop.frames.length, { message: 'A layout needs its picture', path: ['layouts'] });

// A shot's 3D blocking as a still of one moment (`at`, 0 to 1 of the shot) or as a clip (services/writersRoom/film/blockingRender.js).
// `expectedPrevizRevision` is the blocking on screen; without it the saved blocking is taken as it is.
export const writersRoomFilmBlockingRenderSchema = z.object({
  what: z.enum(['still', 'clip']),
  at: z.number().min(0).max(1).optional(),
  draftVersionId: z.string().regex(/^wr-draft-[0-9a-f-]+$/i),
  expectedContentHash: z.string().regex(/^[a-f0-9]{64}$/),
  expectedPrevizRevision: z.string().max(128).nullable().optional(),
}).strict();

// An image treatment such as a date stamp on one of the shot's stills (services/writersRoom/film/stillTreatment.js).
export const writersRoomFilmTreatmentPreviewSchema = z.object({ treatment: imageTreatmentQueryField }).strict();
export const writersRoomFilmTreatmentSchema = z.object({
  draftVersionId: z.string().regex(/^wr-draft-[0-9a-f-]+$/i),
  expectedContentHash: z.string().regex(/^[a-f0-9]{64}$/),
  treatment: musicVideoImageTreatmentSchema,
}).strict();

// Film clips batch (#24730): the saved draft the dialog read, the renderer lane and model the director
// chose (no default), which shots count (a still that is approved, an inclusive shot range) and, when the
// lane has no price, the tick that accepts an unpriced batch (queueing only).
export const writersRoomFilmClipsSchema = z.object({
  draftVersionId: z.string().regex(/^wr-draft-[0-9a-f-]+$/i),
  expectedContentHash: z.string().regex(/^[a-f0-9]{64}$/),
  shotIds: z.array(z.string().regex(FILM_SHOT_ID_PATTERN)).min(1).max(500).optional(),
  // A single-shot render may start from another still without moving that take into the cut.
  startStill: z.string().max(500).regex(/^[\w-][\w.-]*\.(png|webp|jpe?g)$/i).optional(),
  motionOverride: z.string().min(1).max(FILM_SHOT_PROMPT_MAX).refine(text => Boolean(text.trim()), { message: 'Write a motion prompt.' }).optional(),
  lane: z.enum(FILM_CLIP_LANES),
  model: z.string().trim().min(1).max(128).nullable().optional(),
  onlyApproved: z.boolean().default(true),
  fromShot: z.string().regex(FILM_SHOT_ID_PATTERN).optional(),
  toShot: z.string().regex(FILM_SHOT_ID_PATTERN).optional(),
  acceptUnpriced: z.boolean().default(false),
  // false leaves the owner's house rules out of these clips (#25770).
  houseRules: z.boolean().optional(),
  // The finishing the dialog previewed: a shot's speed and start offset set the length it was priced at.
  expectedFinishingRevision: z.string().max(128).nullable().optional(),
}).strict().refine(input => !input.startStill || (input.shotIds?.length === 1 && !input.fromShot && !input.toShot),
  { message: 'Choose exactly one shot for a start frame.', path: ['startStill'] })
  .refine(input => input.motionOverride === undefined || Boolean(input.startStill), { message: 'Choose a single shot and start frame for a clip-only prompt.', path: ['motionOverride'] });

export const writersRoomExerciseCreateSchema = z.object({
  workId: wrIdNullable.optional(),
  prompt: z.string().max(2000).optional().default(''),
  durationSeconds: z.number().int().min(60).max(3600).default(600),
  startingWords: z.number().int().min(0).default(0)
}).strict();

export const writersRoomExerciseFinishSchema = z.object({
  endingWords: z.number().int().min(0).optional(),
  appendedText: z.string().max(100000).nullable().optional()
}).strict();

export const writersRoomAnalysisCreateSchema = z.object({
  kind: z.enum(ANALYSIS_KINDS)
}).strict();

// Start options for the autonomous Polish loop (#2173). All bounds mirror the
// polish.js runtime clamps so a direct API call can't request an out-of-range
// run; the runner clamps again defensively.
export const writersRoomPolishStartSchema = z.object({
  cycles: z.number().int().min(1).max(3).optional(),
  plateauThreshold: z.number().min(0).max(100).optional(),
  cutTargetPercent: z.number().int().min(5).max(20).optional(),
  minCuts: z.number().int().min(1).max(50).optional(),
  maxCuts: z.number().int().min(1).max(50).optional(),
}).strict();

// Manual revert of a work body to an immutable Polish snapshot (#2173).
export const writersRoomPolishRevertSchema = z.object({
  snapshotId: z.string().trim().regex(/^wr-snap-[0-9a-f-]+$/i, 'Invalid snapshot id'),
}).strict();

// Character profile fields are all optional on update so the UI can PATCH
// one field at a time. `name` accepts trimmed non-empty when present; all
// other text fields tolerate '' so the writer can deliberately blank a field
// out and have the next analysis re-fill it.
const wrCharTextField = z.string().max(2000);
// Voice id namespace shared by writers-room + pipeline character routes:
// `engine:voiceName` (e.g. `kokoro:af_heart`). Nullable so a UI clear path
// can null it explicitly.
const wrVoiceIdField = z.string().trim().max(200).nullable();
// Portable production metadata. The nested schemas intentionally contain no
// provider/profile/path fields: those are machine-local voice/media concerns,
// not Universe canon and not wire-safe record data.
const voiceCanonField = z.object({
  version: z.number().int().min(1).max(BIBLE_LIMITS.VOICE_CANON_VERSION_MAX).optional(),
  description: z.string().max(BIBLE_LIMITS.VOICE_CANON_DESCRIPTION_MAX).optional(),
  defaultDelivery: z.string().max(BIBLE_LIMITS.VOICE_CANON_DELIVERY_MAX).optional(),
  emotionalRange: z.array(z.string().trim().min(1).max(BIBLE_LIMITS.VOICE_CANON_RANGE_ITEM_MAX)).max(BIBLE_LIMITS.VOICE_CANON_RANGE_MAX).optional(),
  avoid: z.array(z.string().trim().min(1).max(BIBLE_LIMITS.VOICE_CANON_AVOID_ITEM_MAX)).max(BIBLE_LIMITS.VOICE_CANON_AVOID_MAX).optional(),
  pronunciations: z.array(z.object({
    term: z.string().trim().min(1).max(BIBLE_LIMITS.VOICE_CANON_PRONUNCIATION_TERM_MAX),
    pronunciation: z.string().trim().min(1).max(BIBLE_LIMITS.VOICE_CANON_PRONUNCIATION_VALUE_MAX),
  }).strict()).max(BIBLE_LIMITS.VOICE_CANON_PRONUNCIATIONS_MAX).optional(),
  sourcePolicy: z.enum(VOICE_CANON_SOURCE_POLICIES).nullable().optional(),
  approved: z.boolean().optional(),
}).strict();
const identityPackField = z.object({
  assets: z.array(z.object({
    role: z.enum(IDENTITY_ASSET_ROLES),
    imageRef: z.string().trim().min(1).max(BIBLE_LIMITS.IMAGE_REF_MAX),
    approved: z.boolean().optional(),
  }).strict()).max(BIBLE_LIMITS.IDENTITY_PACK_ASSETS_MAX).optional(),
  avoid: z.array(z.string().trim().min(1).max(BIBLE_LIMITS.IDENTITY_PACK_AVOID_ITEM_MAX)).max(BIBLE_LIMITS.IDENTITY_PACK_AVOID_MAX).optional(),
}).strict();
// Wardrobe array (A2). `id` is omitted on POSTs by the UI — the sanitizer
// fills it from the server-side UUID factory. Limits sourced from
// BIBLE_LIMITS so bumping the constant updates Zod automatically.
const wrWardrobeField = z.array(z.object({
  id: z.string().trim().max(64).optional(),
  name: z.string().trim().min(1).max(BIBLE_LIMITS.WARDROBE_NAME_MAX),
  description: z.string().max(BIBLE_LIMITS.WARDROBE_DESCRIPTION_MAX).optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).strict()).max(BIBLE_LIMITS.WARDROBES_PER_CHARACTER_MAX);
// Structured relationship links (#1287). `id` is omitted on POSTs — the
// sanitizer mints it. `type` / `opposition.axis` accept the known enum tokens;
// an unrecognized value (legacy/peer payload) is coerced to `custom` by the
// sanitizer, not rejected here, so older clients never 400. Limits sourced
// from BIBLE_LIMITS so bumping a constant updates Zod automatically.
const wrOppositionField = z.object({
  axis: z.enum(RELATIONSHIP_OPPOSITION_AXES).or(z.string().trim().max(BIBLE_LIMITS.RELATIONSHIP_OPPOSITION_AXIS_MAX)),
  thisRole: z.string().max(BIBLE_LIMITS.RELATIONSHIP_OPPOSITION_ROLE_MAX).optional(),
  targetRole: z.string().max(BIBLE_LIMITS.RELATIONSHIP_OPPOSITION_ROLE_MAX).optional(),
  note: z.string().max(BIBLE_LIMITS.RELATIONSHIP_OPPOSITION_NOTE_MAX).optional(),
}).strict();
const wrRelationshipLinksField = z.array(z.object({
  id: z.string().trim().max(64).optional(),
  targetCharacterId: z.string().trim().min(1).max(BIBLE_LIMITS.RELATIONSHIP_TARGET_ID_MAX),
  type: z.enum(RELATIONSHIP_LINK_TYPES).or(z.string().trim().max(BIBLE_LIMITS.RELATIONSHIP_TYPE_MAX)).optional(),
  description: z.string().max(BIBLE_LIMITS.RELATIONSHIP_DESCRIPTION_MAX).optional(),
  opposition: wrOppositionField.nullable().optional(),
  locked: z.boolean().optional(),
}).strict()).max(BIBLE_LIMITS.RELATIONSHIP_LINKS_PER_CHARACTER_MAX);
// Optional psychology profile (#6414) and the Three Sliders (#2175) — the two
// structured surfaces the Universe cast editor already authors. Both are
// clearable: `psychology: null` (or an all-blank object) drops the profile so a
// character reads as unassessed again rather than keeping an empty husk, and a
// slider axis set to null un-rates it without disturbing the other two.
const wrPsychologyDriveField = z.object({
  desire: z.string().max(CHARACTER_PSYCHOLOGY_LIMITS.drive).nullable().optional(),
  fear: z.string().max(CHARACTER_PSYCHOLOGY_LIMITS.drive).nullable().optional(),
}).strict();
const wrPsychologyField = z.object({
  ...Object.fromEntries(CHARACTER_PSYCHOLOGY_TEXT_FIELDS.map((field) => [
    field, z.string().max(CHARACTER_PSYCHOLOGY_LIMITS[field]).nullable().optional(),
  ])),
  // '' and null both unset the assessment; the sanitizer's trimEnum maps an
  // unrecognized token to null rather than rejecting it.
  assessment: z.enum(PSYCHOLOGY_ASSESSMENTS).or(z.literal('')).nullable().optional(),
  assessmentNote: z.string().max(CHARACTER_PSYCHOLOGY_LIMITS.assessmentNote).nullable().optional(),
  drives: z.object(Object.fromEntries(
    PSYCHOLOGY_DRIVE_AXES.map((axis) => [axis, wrPsychologyDriveField.nullable().optional()]),
  )).strict().nullable().optional(),
}).strict();
const wrSlidersField = z.object(Object.fromEntries(CHARACTER_SLIDER_AXES.map((axis) => [
  axis,
  z.number().int().min(BIBLE_LIMITS.SLIDER_MIN).max(BIBLE_LIMITS.SLIDER_MAX).nullable().optional(),
]))).strict();
// Narrative character framework (#6417) — parity with what the Universe cast
// editor already authors and `sanitizeCharacter` already persists. Every field
// is optional AND tolerates its empty value ('' / [] / null) so a writer can
// deliberately clear one; absence leaves the stored value untouched, which is
// the absent-vs-intentionally-empty split the store relies on.
const wrCharFrameworkFields = Object.freeze({
  motivations: z.string().max(CHARACTER_FRAMEWORK_LIMITS.motivations).optional(),
  ghost: z.string().max(CHARACTER_FRAMEWORK_LIMITS.ghost).optional(),
  wound: z.string().max(CHARACTER_FRAMEWORK_LIMITS.wound).optional(),
  lie: z.string().max(CHARACTER_FRAMEWORK_LIMITS.lie).optional(),
  need: z.string().max(CHARACTER_FRAMEWORK_LIMITS.need).optional(),
  want: z.string().max(CHARACTER_FRAMEWORK_LIMITS.want).optional(),
  // '' and null both clear the declared arc; the sanitizer's trimEnum maps
  // anything it doesn't recognize to null rather than rejecting.
  arcType: z.enum(CHARACTER_ARC_TYPES).or(z.literal('')).nullable().optional(),
  secrets: z.array(z.string().trim().min(1).max(BIBLE_LIMITS.SECRET_MAX))
    .max(BIBLE_LIMITS.SECRETS_PER_CHARACTER_MAX).optional(),
  psychology: wrPsychologyField.nullable().optional(),
  sliders: wrSlidersField.nullable().optional(),
  // The optional five-stage evolution lens (#6445), reusing the SAME schema the
  // Pipeline series arc and the FableLoom plan validate against — a second
  // definition here would drift the stage vocabulary the moment one moved.
  // `null` (or an all-blank lens) is a real clear: `sanitizeCharacterEvolution`
  // collapses it to absent so the character reads as un-authored again.
  // Anything this object accepts must also appear in `editableFields` in
  // services/writersRoom/characters.js or the write is validated and dropped.
  evolution: characterEvolutionSchema.nullable().optional(),
});
// Shared between create and update — the two differ only in whether `name` is
// required, and drifting them apart is how `relationshipLinks` ended up
// accepted on one path and dropped on the other.
const wrCharacterFields = Object.freeze({
  aliases: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
  role: wrCharTextField.optional(),
  physicalDescription: wrCharTextField.optional(),
  personality: wrCharTextField.optional(),
  background: wrCharTextField.optional(),
  notes: wrCharTextField.optional(),
  voiceId: wrVoiceIdField.optional(),
  voiceCanon: voiceCanonField.optional(),
  identityPack: identityPackField.optional(),
  wardrobes: wrWardrobeField.optional(),
  relationshipLinks: wrRelationshipLinksField.optional(),
  ...wrCharFrameworkFields,
});
export const writersRoomCastGuideSheetSchema = z.object({
  ingredientId: z.string().trim().min(1).max(80),
  filename: z.string().trim().min(1).max(512),
}).strict();

export const writersRoomCharacterCreateSchema = z.object({
  name: z.string().trim().min(1).max(200),
  ...wrCharacterFields,
}).strict();
export const writersRoomCharacterUpdateSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  ...wrCharacterFields,
}).strict();

const wrPlaceTextField = z.string().max(2000);
// Inner ZodObject (without refine) — exposed so the Pipeline can `.extend()`
// it; `.refine()` returns a ZodEffects which has no `.extend()`.
const writersRoomPlaceCreateObject = z.object({
  name: z.string().trim().max(200).optional(),
  slugline: z.string().trim().max(200).optional(),
  description: wrPlaceTextField.optional(),
  palette: wrPlaceTextField.optional(),
  era: wrPlaceTextField.optional(),
  weather: wrPlaceTextField.optional(),
  recurringDetails: wrPlaceTextField.optional(),
  notes: wrPlaceTextField.optional(),
  // Cluster A — INT/EXT + time-of-day taxonomy. Case-insensitive accept
  // mirrors the sanitizer (`INT`/`int` both normalize to `INT`).
  intExt: z.preprocess(
    (v) => (typeof v === 'string' ? v.trim().toUpperCase() : v),
    z.enum(['INT', 'EXT']),
  ).nullable().optional(),
  timeOfDay: z.preprocess(
    (v) => (typeof v === 'string' ? v.trim().toLowerCase() : v),
    z.enum(['dawn', 'day', 'dusk', 'night']),
  ).nullable().optional(),
}).strict();
const placeHasIdentifier = (v) =>
  (v.name && v.name.trim()) || (v.slugline && v.slugline.trim());
export const writersRoomPlaceCreateSchema = writersRoomPlaceCreateObject.refine(
  placeHasIdentifier,
  { message: 'Place requires either a slugline or a name' },
);
export const writersRoomPlaceUpdateSchema = z.object({
  name: z.string().trim().max(200).optional(),
  slugline: z.string().trim().max(200).optional(),
  description: wrPlaceTextField.optional(),
  palette: wrPlaceTextField.optional(),
  era: wrPlaceTextField.optional(),
  weather: wrPlaceTextField.optional(),
  recurringDetails: wrPlaceTextField.optional(),
  notes: wrPlaceTextField.optional(),
  // Cluster A — INT/EXT + time-of-day taxonomy. Case-insensitive accept
  // mirrors the sanitizer (`INT`/`int` both normalize to `INT`).
  intExt: z.preprocess(
    (v) => (typeof v === 'string' ? v.trim().toUpperCase() : v),
    z.enum(['INT', 'EXT']),
  ).nullable().optional(),
  timeOfDay: z.preprocess(
    (v) => (typeof v === 'string' ? v.trim().toLowerCase() : v),
    z.enum(['dawn', 'day', 'dusk', 'night']),
  ).nullable().optional(),
}).strict();

const wrObjectTextField = z.string().max(2000);
// Structured object↔character attachment links (#1288). `id` is omitted on
// POSTs — the sanitizer mints it. `role` accepts the known archetype tokens; an
// unrecognized value (legacy/peer payload) is coerced to `custom` by the
// sanitizer, not rejected here, so older clients never 400. Limits sourced from
// BIBLE_LIMITS so bumping a constant updates Zod automatically.
const wrAttachmentsField = z.array(z.object({
  id: z.string().trim().max(64).optional(),
  characterId: z.string().trim().min(1).max(BIBLE_LIMITS.ATTACHMENT_CHARACTER_ID_MAX),
  emotion: z.string().max(BIBLE_LIMITS.ATTACHMENT_EMOTION_MAX).optional(),
  significance: z.string().max(BIBLE_LIMITS.ATTACHMENT_SIGNIFICANCE_MAX).optional(),
  origin: z.string().max(BIBLE_LIMITS.ATTACHMENT_ORIGIN_MAX).optional(),
  role: z.enum(ATTACHMENT_ROLES).or(z.string().trim().max(60)).optional(),
  locked: z.boolean().optional(),
}).strict()).max(BIBLE_LIMITS.ATTACHMENTS_PER_OBJECT_MAX);
export const writersRoomObjectCreateSchema = z.object({
  name: z.string().trim().min(1).max(200),
  aliases: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
  description: wrObjectTextField.optional(),
  significance: wrObjectTextField.optional(),
  attachments: wrAttachmentsField.optional(),
  notes: wrObjectTextField.optional(),
}).strict();
export const writersRoomObjectUpdateSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  aliases: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
  description: wrObjectTextField.optional(),
  significance: wrObjectTextField.optional(),
  attachments: wrAttachmentsField.optional(),
  notes: wrObjectTextField.optional(),
}).strict();

// Every story-bible route validates through the `writersRoom*` schemas above;
// there are no kind-neutral `*Bible*Schema` aliases beside them (#5730). If a
// Pipeline route needs one, add it next to that caller —
// `writersRoomPlaceCreateObject` is the un-refined ZodObject to `.extend()`.

// Query-less callers retain the legacy array. Filters and pagination opt into a snapshot.
export const writersRoomWorksQuerySchema = z.object({
  kind: writersRoomWorkKindSchema.optional(),
  q: z.string().trim().max(300).optional(),
  sort: z.enum(['recent', 'title']).optional(),
  status: z.string().trim().max(200).refine(value => parseWorkStatusFilter(value) !== null, {
    message: 'status must be `active` or a comma list of work statuses',
  }).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  cursor: z.string().regex(/^[0-9a-f-]{36}\.[0-9]+$/).max(80).optional(),
});
const writersRoomWorkSummarySchema = z.object({
  id: z.string(), folderId: z.string().nullable().optional(), title: z.string(),
  kind: z.string(), status: z.string(), activeDraftVersionId: z.string().nullable().optional(),
  wordCount: z.number(), draftCount: z.number(),
  film: z.object({
    shots: z.number(), runtimeSec: z.number(), poster: z.string().nullable(),
    clip: z.string().nullable().optional(),
    byStatus: z.record(z.string(), z.number()),
  }).optional(),
  pipelineSeriesId: z.string().nullable(), pipelineIssueId: z.string().nullable(),
  moodBoardId: z.string().nullable().optional(), universeId: z.string().nullable().optional(),
  // Present on a library search row matched by its script rather than its title.
  scriptMatch: z.string().optional(),
  createdAt: z.string(), updatedAt: z.string(),
});
export const writersRoomWorksResponseSchema = z.union([
  z.array(writersRoomWorkSummarySchema),
  z.object({
    items: z.array(writersRoomWorkSummarySchema), total: z.number().int(),
    limit: z.number().int(), offset: z.number().int(), nextCursor: z.string().nullable(),
  }),
]);

export const writersRoomSceneImageBodySchema = z.object({
  sceneId: nullishString, filename: nullishString, jobId: nullishString, prompt: nullishString,
});

export const promoteSchema = z.object({ force: z.boolean().optional() });
