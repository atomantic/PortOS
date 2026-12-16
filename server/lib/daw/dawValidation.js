/** Validate DAW session edits, music-library references, and bounce requests. */
import { z } from '../schema/index.js';
import { LOCAL_MUSIC_SCHEMA_VERSIONS } from '../schemaVersions/music.js';
import { extname } from 'node:path';
import { isSafeMusicFilename } from '../musicFilename.js';
import { AUDIO_FILENAME_MAX, TITLE_MAX, TRACK_ID_RE } from '../trackLimits.js';
import { LOCAL_SYNTH_MAX_SOURCE_BYTES } from '../songSynth/songSynthRestrictedSource.js';

export const DAW_SAMPLE_RATE = 48000;
export const DAW_MAX_SECONDS = 6 * 3600;
export const dawSessionId = z.string().regex(/^daw-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
const id = z.string().min(1).max(100).regex(/^[a-zA-Z0-9_-]+$/);
const trackId = z.string().max(100).regex(TRACK_ID_RE);
const title = z.string().trim().min(1).max(TITLE_MAX);
export const isDawAudioFilename = (name) => isSafeMusicFilename(name) && extname(name) !== '' && !/[:\x00-\x1f]/.test(name);
const filename = z.string().max(AUDIO_FILENAME_MAX).refine(isDawAudioFilename, 'Expected a music-library audio filename');
const second = z.number().min(0).max(DAW_MAX_SECONDS);
const span = z.number().min(1 / DAW_SAMPLE_RATE).max(DAW_MAX_SECONDS);
const hasRange = (r) => r.endSec - r.startSec >= 1 / DAW_SAMPLE_RATE;
const rangeFields = { startSec: second, endSec: second };
const range = z.strictObject(rangeFields).refine(hasRange, 'Range must span at least one sample');
const color = z.string().max(40);
const level = z.number().min(-24).max(12).default(0);
const eq = z.strictObject({ lowDb: level, midDb: level, highDb: level }).default({ lowDb: 0, midDb: 0, highDb: 0 });
const strip = {
  id, name: title, pan: z.number().min(-1).max(1).default(0), eq,
  muted: z.boolean().default(false), solo: z.boolean().default(false),
};
const master = z.strictObject({
  gainDb: level,
  limiterTruePeak: z.boolean().default(true),
  targetLufs: z.number().min(-24).max(-6).nullable().default(null),
  preserveDynamics: z.boolean().default(false),
  eq,
});
const clip = z.strictObject({
  id, label: title, audioFilename: filename,
  sourceTrackId: trackId.optional(), sourceRenderId: id.optional(), stemRole: id.optional(),
  startSec: second, durationSec: span, inSec: second.default(0), outSec: second,
  fadeInSec: second.default(0), fadeOutSec: second.default(0),
  gainDb: z.number().min(-60).max(12).default(0),
  playbackRate: z.number().min(0.25).max(4).default(1), loop: z.boolean().default(false),
}).refine((c) => c.outSec - c.inSec >= 1 / DAW_SAMPLE_RATE && c.startSec + c.durationSec <= DAW_MAX_SECONDS
  && c.fadeInSec <= c.durationSec && c.fadeOutSec <= c.durationSec,
'Clip trim, placement and fades must fit within their time bounds');

const unique = (items) => new Set(items).size === items.length;
const records = (schema, max) => z.array(schema).max(max).refine((items) => unique(items.map((item) => item.id)), 'IDs must be unique');
const laneIds = z.array(id).max(32).refine(unique, 'Lane IDs must be unique');
const group = z.strictObject({ ...strip, gainDb: level });
const synthSource = z.string().max(LOCAL_SYNTH_MAX_SOURCE_BYTES)
  .refine((source) => Buffer.byteLength(source) <= LOCAL_SYNTH_MAX_SOURCE_BYTES, 'Synth source is too large');
const lane = z.strictObject({
  ...strip, kind: z.enum(['audio', 'synth', 'supercollider', 'ai', 'midi', 'lyrics']), color: color.optional(),
  groupId: id.nullish(), gainDb: z.number().min(-60).max(12).default(0),
  duckByLaneId: id.nullish(), duckAmount: z.number().min(0).max(1).default(0),
  clips: records(clip, 128).default([]),
  synthSource: synthSource.optional(),
  scSource: z.string().max(128 * 1024).optional(),
  midiFilename: z.string().max(AUDIO_FILENAME_MAX).regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_. -]*\.midi?$/i).optional(),
});
const section = z.strictObject({ id, label: title, ...rangeFields, color: color.optional() }).refine(hasRange, 'Invalid section range');
const ingredient = z.strictObject({
  id, audioFilename: filename, range, laneIds, target: z.enum(['suno', 'ai', 'export']),
  externalSongId: z.string().min(1).max(200).optional(), createdAt: z.string().datetime(),
  // A Suno upload of this ingredient: the exact style sent, its retry key and the drafts it made.
  style: z.string().max(1000).optional(), submissionId: z.string().uuid().optional(),
  songIds: z.array(z.string().uuid()).max(24).optional(),
});

const sessionFields = z.strictObject({
  title, trackId: trackId.nullish(),
  bpm: z.number().min(30).max(300),
  timeSignature: z.tuple([z.number().int().min(1).max(32), z.union([1, 2, 4, 8, 16, 32].map((n) => z.literal(n)))]),
  key: z.string().max(40).nullable(),
  bars: z.number().int().min(1).max(2048),
  sampleRate: z.literal(DAW_SAMPLE_RATE),
  loopRange: range.nullable(),
  sections: records(section, 256), master,
  groups: records(group, 8), lanes: records(lane, 32),
  ingredients: records(ingredient, 64),
});
const fields = sessionFields.shape;
const createFields = sessionFields.extend({
  bpm: fields.bpm.default(120), timeSignature: fields.timeSignature.default([4, 4]),
  key: fields.key.optional(), bars: fields.bars.default(8), sampleRate: fields.sampleRate.default(DAW_SAMPLE_RATE),
  loopRange: fields.loopRange.default(null), sections: fields.sections.default([]), master: master.prefault({}),
  groups: fields.groups.default([]), lanes: fields.lanes.default([]), ingredients: fields.ingredients.default([]),
});

export function hasValidDawRouting({ lanes, groups }) {
  const groupIds = new Set(groups.map((g) => g.id));
  const byId = new Map(lanes.map((l) => [l.id, l]));
  return lanes.every((lane) => {
    if (lane.groupId && !groupIds.has(lane.groupId)) return false;
    const seen = new Set([lane.id]);
    for (let key = lane.duckByLaneId; key; key = byId.get(key).duckByLaneId) {
      if (seen.has(key) || !byId.has(key)) return false;
      seen.add(key);
    }
    return true;
  });
}

export const dawSessionSchema = createFields.refine(hasValidDawRouting, 'Invalid mix group or circular or missing sidechain source');
export const dawCreateSchema = createFields;
export const dawPatchSchema = sessionFields.partial().refine((patch) => Object.keys(patch).length > 0, 'Provide a session field to update');

// `laneId` places one take as the only clip of an existing lane (a generated lane's
// new take) instead of adding a lane, keeping that lane's kind, source and strip.
export const dawImportSchema = z.strictObject({
  trackId, renderId: id.optional(),
  stems: z.array(z.strictObject({ audioFilename: filename, stemRole: id, sourceRenderId: id.optional() })).min(1).max(32).optional(),
  laneId: id.optional(),
}).refine((value) => !value.renderId || !value.stems, 'Choose a take or a set of stems')
  .refine((value) => !value.laneId || !value.stems, 'Place one take, not stems, on an existing lane');

export const dawBounceSchema = z.strictObject({
  range: range.optional(),
  laneIds: laneIds.refine((ids) => ids.length > 0, 'Select at least one lane').optional(),
  format: z.enum(['wav', 'flac', 'mp3']).default('wav'),
  scope: z.enum(['mix', 'stems']).default('mix'),
  saveToTrackId: trackId.optional(), createTrackTitle: title.optional(),
}).refine((value) => !value.saveToTrackId || !value.createTrackTitle, 'Choose an existing or a new output track');

export const dawBounceJobSchema = z.strictObject({
  arrangementVersion: z.literal(LOCAL_MUSIC_SCHEMA_VERSIONS.dawSessions),
  arrangement: dawSessionSchema,
  bounceOptions: dawBounceSchema,
});

/** Preview one Synth lane through the bounce's own restricted renderer. */
export const dawSynthRenderSchema = z.strictObject({
  source: synthSource.refine((source) => source.trim().length > 0, 'Provide PortOS Synth source'),
});
