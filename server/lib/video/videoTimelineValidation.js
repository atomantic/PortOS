// Zod request schemas for the video timeline routes.

import { z } from '../schema/index.js';
import { listViewSchema, paginationQuerySchema } from '../queryValidation.js';
import {
  IMAGE_ASSET_KINDS,
  AUDIO_ASSET_KINDS,
  TIMELINE_NAME_MAX,
  TRACK_LABEL_MAX,
  MAX_SEGMENTS,
  MAX_OVERLAYS,
  MAX_FADE_SEC,
  MAX_STILL_SEC,
  MAX_AUDIO_TRACK_SEC,
  MAX_VOLUME,
  MAX_HOLD_SEC,
  MAX_TIMELINE_FPS,
  OVERLAY_PLACE,
  validTimelineCanvas,
} from './videoTimelineConstraints.js';
import { PLACEMENT_ID_PATTERN } from './videoTimelineAttachments.js';
import { historyRecordIdSchema } from './videoHistoryReadValidation.js';
import { cropFields, effectPlacementSchema, shotCutEffectSchema, shotGlitchSchema, shotTextSchema, shotWipeSchema } from '../film/shotEffectsValidation.js';
import { filmLookWriteSchema } from '../film/filmLookValidation.js';
import { MUSIC_VIDEO_SHOT_GLITCH_LIMIT, MUSIC_VIDEO_TRANSITIONS } from '../musicVideo/musicVideoTransitions.js';
import { CLIP_SPEED_FPS_RANGE } from '../musicVideo/musicVideoLayers.js';
import { WAVEFORM_ASSET_KINDS, WAVEFORM_MAX_WINDOW } from './waveformWindows.js';

// `ref` is a library file name or a video-history id; the service resolves and contains it.
export const waveformQuerySchema = z.object({
  kind: z.enum(WAVEFORM_ASSET_KINDS),
  ref: z.string().min(1).max(255),
  window: z.coerce.number().int().min(0).max(WAVEFORM_MAX_WINDOW).default(0),
}).strict().refine((query) => query.kind !== 'video' || historyRecordIdSchema.safeParse(query.ref).success, {
  message: 'invalid history id', path: ['ref'],
});

const releaseSourceSchema = z.object({ timelineId: z.string().min(1).max(255), filename: z.string().min(1).max(255) }).strict();
export const releaseArchiveSchema = z.object({ archived: z.boolean(), source: releaseSourceSchema.optional() }).strict();
export const releasePartialFillSchema = z.object({ target: z.string().regex(/^[a-zA-Z]+$/).max(32), expectedRenderHistoryId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/) }).strict();
const releaseRenderEvidenceSchema = z.object({ timelineId: z.string().min(1).max(255), filename: z.string().min(1).max(255),
  renderedAt: z.string().min(1).max(128), timelineCutHash: z.string().regex(/^[a-f0-9]{64}$/),
  width: z.number().int().positive(), height: z.number().int().positive() }).strict();
export const releaseCurrentFilmSchema = z.object({ expectedRenderHistoryId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  latestReleaseId: z.string().regex(/^mp-[a-zA-Z0-9_-]{1,128}$/), expected: releaseRenderEvidenceSchema }).strict();
export const releaseNameSchema = z.object({ name: z.string().trim().min(1).max(TIMELINE_NAME_MAX), source: releaseSourceSchema }).strict();
export const releaseListQuerySchema = paginationQuerySchema.extend({ archived: z.enum(['true', 'false']).optional(), view: z.enum(['active', 'unprepared', 'completed', 'archived']).optional(), search: z.string().trim().max(120).optional() });
export const releaseNativeEditSchema = z.object({ orientation: z.enum(['vertical', 'horizontal']) }).strict();
export const releaseNativeRenderSchema = z.object({
  renderHistoryId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  expected: releaseRenderEvidenceSchema,
}).strict();
export const releaseSongSchema = z.object({ trackId: z.string().trim().min(1).max(160).nullable() }).strict();

// Lane schemas mirror server/services/videoTimeline/segments.js. Zod is the
// coarse shape/bounds gate at the edge; the service validators re-check the
// cross-field rules (fades fitting inside their own duration, asset
// containment under an allowlisted data/ subdirectory) that a schema can't
// express against the filesystem. That split is deliberate — but the kind
// lists and the numeric bounds come FROM the service, so a new asset kind or a
// raised cap can't be accepted by one layer and 400'd by the other.
const fadeFields = {
  fadeInSec: z.number().min(0).max(MAX_FADE_SEC).optional(),
  fadeOutSec: z.number().min(0).max(MAX_FADE_SEC).optional(),
};

// Which placement an entry is. Absent on an entry that was never saved with one; the service then gives it one.
const placementIdSchema = z.string().regex(PLACEMENT_ID_PATTERN);

// The picture an overlay or audio track moves with. The service derives `offsetSec` from `startSec` on every save.
const attachmentSchema = z.object({ parentId: placementIdSchema, offsetSec: z.number() }).strict();

const freeEntryFields = { placementId: placementIdSchema.optional(), attachment: attachmentSchema.optional() };

const outAfterIn = [
  (c) => c.outSec > c.inSec,
  { message: 'outSec must be > inSec', path: ['outSec'] },
];

const clipTrimFields = {
  // A clip names a video-history row, and that store holds more than this
  // install's UUID generations: uploads and Runway Creative imports mint
  // `upload-<hex8>` ids, and peers/downloads supply their own. Share the one
  // filename-safe history-id contract so every legitimate row can be placed
  // while a path segment or `..` still cannot parse; the render resolves the
  // real entry and contains its file under data/videos.
  clipId: historyRecordIdSchema,
  inSec: z.number().min(0),
  outSec: z.number().min(0),
};

const assetFields = (kinds) => ({
  assetKind: z.enum(kinds),
  // Basename only — the service resolves it under the kind's data/ root and
  // refuses anything that escapes.
  assetFile: z.string().min(1).max(255),
});

// A Film cut's per-shot effects on its segment (the shared segment normalizer re-checks them).
const segmentEffectFields = {
  textEffect: shotTextSchema.optional(),
  cutEffect: shotCutEffectSchema.optional(),
  transitionIn: z.enum(MUSIC_VIDEO_TRANSITIONS).optional(),
  transitionOut: z.enum(MUSIC_VIDEO_TRANSITIONS).optional(),
  transitionInPlacement: effectPlacementSchema.optional(),
  transitionOutPlacement: effectPlacementSchema.optional(),
  wipeIn: shotWipeSchema.optional(),
  wipeOut: shotWipeSchema.optional(),
  glitches: z.array(shotGlitchSchema).max(MUSIC_VIDEO_SHOT_GLITCH_LIMIT).optional(),
  // The shot's picture is flipped left to right (Film's Mirror).
  mirror: z.boolean().optional(),
  crop: z.object(cropFields).strict().optional(),
};

const clipSchema = z.object(clipTrimFields).refine(...outAfterIn);

const clipSegmentSchema = z.object({
  type: z.literal('clip'),
  ...clipTrimFields,
  volume: z.number().min(0).max(MAX_VOLUME).optional(),
  // Seconds the last frame is held after the trim (Film's Hold last frame); absent means none.
  holdSec: z.number().min(0).max(MAX_HOLD_SEC).optional(),
  // Film's hand-set speed (frames a second around 24) and reverse play.
  speedFps: z.number().int().min(CLIP_SPEED_FPS_RANGE.min).max(CLIP_SPEED_FPS_RANGE.max).optional(),
  reverse: z.boolean().optional(),
  ...fadeFields,
  filmLook: filmLookWriteSchema.optional(),
  placementId: placementIdSchema.optional(),
  ...segmentEffectFields,
}).refine(...outAfterIn);

const stillSegmentSchema = z.object({
  type: z.literal('still'),
  ...assetFields(IMAGE_ASSET_KINDS),
  durationSec: z.number().gt(0).max(MAX_STILL_SEC),
  ...fadeFields,
  filmLook: filmLookWriteSchema.optional(),
  placementId: placementIdSchema.optional(),
  ...segmentEffectFields,
});

const segmentSchema = z.discriminatedUnion('type', [clipSegmentSchema, stillSegmentSchema]);

const overlaySchema = z.object({
  type: z.literal('image').optional(),
  ...assetFields(IMAGE_ASSET_KINDS),
  startSec: z.number().min(0),
  durationSec: z.number().gt(0).max(MAX_STILL_SEC),
  // Normalized to the canonical canvas so placement survives a change of
  // canonical dimensions. Slight overscan lets a graphic bleed off-frame.
  x: z.number().min(OVERLAY_PLACE.min).max(OVERLAY_PLACE.max).optional(),
  y: z.number().min(OVERLAY_PLACE.min).max(OVERLAY_PLACE.max).optional(),
  width: z.number().gt(0).max(4).optional(),
  opacity: z.number().min(0).max(1).optional(),
  ...freeEntryFields,
  ...fadeFields,
});

const audioTrackSchema = z.object({
  ...assetFields(AUDIO_ASSET_KINDS),
  label: z.string().trim().max(TRACK_LABEL_MAX).optional(),
  startSec: z.number().min(0),
  offsetSec: z.number().min(0).optional(),
  durationSec: z.number().gt(0).max(MAX_AUDIO_TRACK_SEC),
  volume: z.number().min(0).max(MAX_VOLUME).optional(),
  ...freeEntryFields,
  ...fadeFields,
});

const audioSchema = z.object({
  clipVolume: z.number().min(0).max(MAX_VOLUME).optional(),
  tracks: z.array(audioTrackSchema).optional(),
});

// Where a Film cut came from: ids and a content hash only, so the film can list its cuts and flag stale ones.
export const timelineSourceSchema = z.object({
  kind: z.literal('film'),
  workId: z.string().min(1).max(128),
  draftId: z.string().regex(/^wr-draft-[0-9a-f-]+$/i),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  chapterId: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/).nullable(),
  // The slot revisions the cut was prepared from; absent on cuts made before they were recorded.
  soundtrackRevision: z.string().max(128).nullable().optional(),
  finishingRevision: z.string().max(128).nullable().optional(),
  // The settings of that finishing (`filmFinishingFingerprint`), which survive a change that is taken back; absent on older cuts.
  finishingFingerprint: z.string().regex(/^[a-f0-9]{16}$/).optional(),
  // Whether Film gave the cut its name: false once the user typed one, absent on cuts made before this was recorded.
  managed: z.boolean().optional(),
  independent: z.boolean().optional(),
  nativeReleaseId: z.string().regex(/^mp-[a-zA-Z0-9_-]{1,128}$/).optional(),
  nativeContentHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  adoptedTimeline: z.boolean().optional(),
  namedByFilm: z.boolean().optional(),
  // A duplicate of a Film cut, made to be edited by hand: Update cut refuses it.
  copy: z.boolean().optional(),
  // The shots a teaser was cut from, in play order; absent on a full or chapter cut.
  shotIds: z.array(z.string().min(1).max(128)).min(1).max(100).optional(),
  // The music files Film placed, so an update can take them out again; absent on cuts made before they were recorded.
  audioFiles: z.array(z.string().max(255)).optional(),
  // The placement ids of those tracks; absent on cuts made before placements had ids.
  audioPlacements: z.array(placementIdSchema).optional(),
}).strict();

// A Film cut's finishing (Writers Room → Prepare cut): the film's look plus the
// shots' own looks, each on its shot's window in cut time. The render hands it
// to the footage film-look pass (services/musicVideo/filmLookFinish.js), which
// reads exactly this `{ filmLook, scenes }` shape.
export const timelineFinishingSchema = z.object({
  filmLook: filmLookWriteSchema.nullable(),
  // Absent on a cut whose shot looks live on its segments (`segments[].filmLook`).
  scenes: z.array(z.object({
    startSec: z.number().min(0),
    endSec: z.number().gt(0),
    filmLook: filmLookWriteSchema,
  }).strict().refine((scene) => scene.endSec > scene.startSec, { message: 'endSec must be > startSec', path: ['endSec'] }))
    .max(MAX_SEGMENTS).optional(),
}).strict();

export const projectListQuerySchema = paginationQuerySchema.extend({
  view: listViewSchema.default('full'),
});

export const timelineAdoptionSchema = z.object({ revision: z.string().regex(/^[a-f0-9]{64}$/) }).strict();

export const createBodySchema = z.object({
  name: z.string().min(1).max(TIMELINE_NAME_MAX),
});

const PATCHABLE_KEYS = ['name', 'clips', 'segments', 'overlays', 'audio', 'finishing', 'canvas', 'fps'];

// `again` renders a cut that has not changed since its last render.
export const timelineDeleteQuerySchema = z.object({ preview: z.string().regex(/^[0-9a-f]{64}$/).optional() }).strict();
export const retireEarlierRendersSchema = timelineDeleteQuerySchema.required();
export const keepRenderSchema = z.object({ keep: z.boolean() }).strict();
export const renderBodySchema = z.object({ again: z.boolean().optional() });

export const updateBodySchema = z.object({
  name: z.string().min(1).max(TIMELINE_NAME_MAX).optional(),
  // `clips` is the v1 video lane. Still accepted so an older client (or an
  // older peer-authored payload) keeps working; the service upgrades it to
  // clip segments, and `segments` wins when both are present.
  clips: z.array(clipSchema).max(MAX_SEGMENTS).optional(),
  segments: z.array(segmentSchema).max(MAX_SEGMENTS).optional(),
  overlays: z.array(overlaySchema).max(MAX_OVERLAYS).optional(),
  audio: audioSchema.optional(),
  // null removes the Film finishing from this timeline; an object restores it (undo).
  finishing: timelineFinishingSchema.nullable().optional(),
  // The size and rate of the export. null lets the cut take them from its first clip once more.
  canvas: z.object({ width: z.number(), height: z.number() }).strict()
    .refine(({ width, height }) => validTimelineCanvas({ width, height }) && width % 2 === 0 && height % 2 === 0, {
      message: 'width and height must be even whole numbers from 2 to 8192',
    }).nullable().optional(),
  fps: z.number().gt(0).max(MAX_TIMELINE_FPS).nullable().optional(),
  // Says that the caller keeps `attachment` and `placementId` when it writes a lane back. Without it, a write that would
  // erase saved attachments is refused.
  supportsAttachments: z.literal(true).optional(),
  expectedUpdatedAt: z.string().optional(),
}).refine((b) => PATCHABLE_KEYS.some((k) => b[k] !== undefined), {
  message: `PATCH body must include at least one of: ${PATCHABLE_KEYS.join(', ')}`,
});
