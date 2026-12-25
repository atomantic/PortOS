/** Validate DAW session edits, music-library references, and bounce requests. */
import { z } from '../schema/index.js';
import { LOCAL_MUSIC_SCHEMA_VERSIONS } from '../schemaVersions/music.js';
import { extname } from 'node:path';
import { isSafeMusicFilename } from '../musicFilename.js';
import { AUDIO_FILENAME_MAX, TITLE_MAX, TRACK_ID_RE } from '../trackLimits.js';
import { DAW_AUTOMATION_MAX_POINTS, DAW_CODE_SOURCE_MAX, DAW_MAX_CLIPS_PER_LANE, DAW_MAX_SECONDS, DAW_SAMPLE_RATE, DAW_SYNTH_SOURCE_MAX, DAW_SUPERCOLLIDER_SOURCE_MAX } from './dawLimits.js';

import { DAW_DELAY_BEATS, DAW_MAX_RETURNS, DAW_MAX_RETURN_TAIL_SEC, DAW_RETURN_PARAMETERS } from './dawReturnEffects.js';
import { orderDawReturns } from './dawReturnRouting.js';

export const dawSessionId = z.string().regex(/^daw-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
export const dawClientId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/, 'Expected a valid client identifier');
export const dawRevision = z.number().int().min(1);
export const dawExternalEditSchema = z.strictObject({
  client: dawClientId,
  op: z.string().trim().min(1).max(80),
  at: z.string().datetime(),
});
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
const levelValue = z.number().min(-24).max(12);
const level = levelValue.default(0);
const eq = z.strictObject({ lowDb: level, midDb: level, highDb: level }).default({ lowDb: 0, midDb: 0, highDb: 0 });
const eqPatch = z.strictObject({
  lowDb: levelValue.optional(),
  midDb: levelValue.optional(),
  highDb: levelValue.optional(),
}).refine((patch) => Object.keys(patch).length > 0, 'Provide an EQ band to update');
const isStrictlyIncreasingPoints = (points) => points.every((point, index) => index === 0 || point.atSec > points[index - 1].atSec);
const automationLaneSchema = (valueSchema, { holdOnly = false } = {}) => z.strictObject({
  enabled: z.boolean().default(true),
  points: z.array(z.strictObject({
    atSec: second,
    value: valueSchema,
    shape: holdOnly ? z.literal('hold').default('hold') : z.enum(['linear', 'hold']).default('linear'),
  })).max(DAW_AUTOMATION_MAX_POINTS).refine(isStrictlyIncreasingPoints, 'Automation point times must be strictly increasing'),
});
const panValue = z.number().min(-1).max(1);
const laneGainValue = z.number().min(-60).max(12);
const muteValue = z.union([z.literal(0), z.literal(1)]);
const laneAutomation = z.strictObject({
  gainDb: automationLaneSchema(laneGainValue).optional(),
  pan: automationLaneSchema(panValue).optional(),
  muted: automationLaneSchema(muteValue, { holdOnly: true }).optional(),
});
const groupAutomation = z.strictObject({
  gainDb: automationLaneSchema(levelValue).optional(),
  pan: automationLaneSchema(panValue).optional(),
  muted: automationLaneSchema(muteValue, { holdOnly: true }).optional(),
});
const masterAutomation = z.strictObject({
  gainDb: automationLaneSchema(levelValue).optional(),
  pan: automationLaneSchema(panValue).optional(),
});
const returnId = id.refine((value) => value !== '__proto__', 'Invalid return ID');
const sends = z.preprocess(
  // Zod drops this special property when it parses a record. Reject it before that can hide a bad target.
  (value) => (value && Object.hasOwn(value, '__proto__') ? null : value),
  z.record(returnId, z.number().min(0).max(1))
    .refine((map) => Object.keys(map).length <= DAW_MAX_RETURNS, 'Too many return sends'),
).optional();
const strip = {
  id, name: title, sends, pan: panValue.default(0), eq,
  muted: z.boolean().default(false), solo: z.boolean().default(false),
};
const master = z.strictObject({
  gainDb: level,
  limiterTruePeak: z.boolean().default(true),
  targetLufs: z.number().min(-24).max(-6).nullable().default(null),
  preserveDynamics: z.boolean().default(false),
  eq,
  automation: masterAutomation.default({}),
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
const group = z.strictObject({ ...strip, gainDb: level, automation: groupAutomation.default({}) });
const effectParameters = (kind) => Object.fromEntries(Object.entries(DAW_RETURN_PARAMETERS[kind])
  .map(([key, { min, max }]) => [key, z.number().min(min).max(max)]));
const effect = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('reverb'), ...effectParameters('reverb') }),
  z.strictObject({
    kind: z.literal('delay'), ...effectParameters('delay'), pingPong: z.boolean(),
    beats: z.union(DAW_DELAY_BEATS.map((beats) => z.literal(beats))).optional(),
  }),
]);
const returnBus = z.strictObject({ ...strip, id: returnId, gainDb: level, effect });
const synthSource = z.string().max(DAW_SYNTH_SOURCE_MAX);
const synthTrackName = z.string().min(1).max(60);
const synthMix = z.strictObject({
  intensity: z.number().min(0).max(1).optional(),
  levels: z.record(synthTrackName, z.number().min(0).max(2))
    .refine((levels) => Object.keys(levels).length <= 64, 'At most 64 Synth track levels').optional(),
  muted: z.array(synthTrackName).max(64).refine(unique, 'Synth muted track names must be unique').optional(),
  solo: z.array(synthTrackName).max(64).refine(unique, 'Synth solo track names must be unique').optional(),
});
const lane = z.strictObject({
  ...strip, kind: z.enum(['audio', 'synth', 'supercollider', 'tonejs', 'strudel', 'ai', 'midi', 'lyrics']), color: color.optional(),
  groupId: id.nullish(), gainDb: laneGainValue.default(0),
  automation: laneAutomation.default({}),
  duckByLaneId: id.nullish(), duckAmount: z.number().min(0).max(1).default(0),
  clips: records(clip, DAW_MAX_CLIPS_PER_LANE).default([]),
  synthSource: synthSource.optional(),
  synthMix: synthMix.optional(),
  scSource: z.string().max(DAW_SUPERCOLLIDER_SOURCE_MAX).optional(),
  codeSource: z.string().max(DAW_CODE_SOURCE_MAX).optional(),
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
const maxBounceSeconds = DAW_MAX_SECONDS + DAW_MAX_RETURN_TAIL_SEC;
const bounceRange = z.strictObject({
  startSec: second,
  endSec: z.number().min(0).max(maxBounceSeconds),
}).refine(hasRange, 'Range must span at least one sample');
const bounce = z.strictObject({
  id, audioFilename: filename, durationSec: z.number().min(1 / DAW_SAMPLE_RATE).max(maxBounceSeconds), format: z.enum(['wav', 'flac', 'mp3']),
  scope: z.enum(['mix', 'stems']), range: bounceRange, laneIds, createdAt: z.string().datetime(),
  trackId: trackId.optional(), renderId: id.optional(),
  stems: z.array(z.strictObject({ id, kind: z.enum(['lane', 'group', 'return']), audioFilename: filename })).max(32 + DAW_MAX_RETURNS).default([]),
}).refine(value => !value.renderId || value.trackId, 'A bounce render requires its track');

const sessionFields = z.strictObject({
  title, trackId: trackId.nullish(),
  bpm: z.number().min(30).max(300),
  timeSignature: z.tuple([z.number().int().min(1).max(32), z.union([1, 2, 4, 8, 16, 32].map((n) => z.literal(n)))]),
  key: z.string().max(40).nullable(),
  bars: z.number().int().min(1).max(2048),
  sampleRate: z.literal(DAW_SAMPLE_RATE),
  loopRange: range.nullable(),
  sections: records(section, 256), master,
  groups: records(group, 8), returns: records(returnBus, DAW_MAX_RETURNS).optional(), lanes: records(lane, 32),
  ingredients: records(ingredient, 64),
  bounces: records(bounce, 512),
});
const fields = sessionFields.shape;
const createFields = sessionFields.extend({
  importedCodeInert: z.boolean().default(false),
  bpm: fields.bpm.default(120), timeSignature: fields.timeSignature.default([4, 4]),
  key: fields.key.optional(), bars: fields.bars.default(8), sampleRate: fields.sampleRate.default(DAW_SAMPLE_RATE),
  loopRange: fields.loopRange.default(null), sections: fields.sections.default([]), master: master.prefault({}),
  groups: fields.groups.default([]), returns: fields.returns.default([]), lanes: fields.lanes.default([]), ingredients: fields.ingredients.default([]), bounces: fields.bounces.default([]),
});

export function hasValidDawRouting({ lanes, groups, returns }) {
  const groupIds = new Set(groups.map((g) => g.id));
  const byId = new Map(lanes.map((l) => [l.id, l]));
  return orderDawReturns({ lanes, groups, returns }) !== null && lanes.every((lane) => {
    if (lane.groupId && !groupIds.has(lane.groupId)) return false;
    const seen = new Set([lane.id]);
    for (let key = lane.duckByLaneId; key; key = byId.get(key).duckByLaneId) {
      if (seen.has(key) || !byId.has(key)) return false;
      seen.add(key);
    }
    return true;
  });
}

const routingError = 'Invalid mix group, missing or circular sidechain source, or missing or circular return send';
export const dawSessionSchema = createFields.refine(hasValidDawRouting, routingError);
const librarySource = z.strictObject({ libraryFilename: filename });
export const dawOpenTrackSchema = z.strictObject({ trackId, renderId: id.optional() });
const takeSource = dawOpenTrackSchema;
export const dawCreateSchema = createFields.extend({ source: z.union([takeSource, librarySource]).optional() })
  .refine(hasValidDawRouting, routingError)
  .refine(({ trackId: outputTrackId, source }) => !outputTrackId || !source, 'Choose one initial audio source');
const patchableSessionFields = sessionFields.omit({ bounces: true }).partial();
export const dawPatchSchema = patchableSessionFields.extend({
  expectedRevision: dawRevision.optional(),
  client: dawClientId.optional(),
}).refine(
  ({ expectedRevision: _expectedRevision, client: _client, ...patch }) => Object.keys(patch).length > 0,
  'Provide a session field to update',
);

const laneAddSchema = lane.extend({ id: id.optional() });
const hasFields = (omitKeys) => (value) => Object.keys(value).some((key) => !omitKeys.includes(key));

const mixLaneOp = z.strictObject({
  op: z.literal('mix-lane'),
  laneId: id,
  name: title.optional(),
  color: color.nullable().optional(),
  gainDb: z.number().min(-60).max(12).optional(),
  pan: z.number().min(-1).max(1).optional(),
  muted: z.boolean().optional(),
  solo: z.boolean().optional(),
  eq: eqPatch.optional(),
  groupId: id.nullable().optional(),
  sends,
  duckByLaneId: id.nullable().optional(),
  duckAmount: z.number().min(0).max(1).optional(),
  synthMix: synthMix.nullable().optional(),
  automation: laneAutomation.optional(),
}).refine(hasFields(['op', 'laneId']), 'Provide at least one lane field to update');

const moveClipOp = z.strictObject({
  op: z.literal('move-clip'),
  laneId: id,
  clipId: id,
  startSec: second,
  toLaneId: id.optional(),
});

const trimClipOp = z.strictObject({
  op: z.literal('trim-clip'),
  laneId: id,
  clipId: id,
  label: title.optional(),
  startSec: second.optional(),
  durationSec: span.optional(),
  inSec: second.optional(),
  outSec: second.optional(),
  fadeInSec: second.optional(),
  fadeOutSec: second.optional(),
  gainDb: z.number().min(-60).max(12).optional(),
  playbackRate: z.number().min(0.25).max(4).optional(),
  loop: z.boolean().optional(),
}).refine(hasFields(['op', 'laneId', 'clipId']), 'Provide at least one clip field to update');

const splitClipOp = z.strictObject({
  op: z.literal('split-clip'),
  laneId: id,
  clipId: id,
  atSec: second,
  newClipId: id.optional(),
});

const duplicateClipOp = z.strictObject({
  op: z.literal('duplicate-clip'),
  laneId: id,
  clipId: id,
  startSec: second.optional(),
  newClipId: id.optional(),
});

const deleteClipOp = z.strictObject({
  op: z.literal('delete-clip'),
  laneId: id,
  clipId: id,
});

const addLaneOp = z.strictObject({
  op: z.literal('add-lane'),
  lane: laneAddSchema,
  index: z.number().int().min(0).max(32).optional(),
});

const removeLaneOp = z.strictObject({
  op: z.literal('remove-lane'),
  laneId: id,
});

const reorderLanesOp = z.strictObject({
  op: z.literal('reorder-lanes'),
  laneIds,
});

const updateGroupOp = z.strictObject({
  op: z.literal('update-group'),
  groupId: id,
  name: title.optional(),
  gainDb: levelValue.optional(),
  pan: z.number().min(-1).max(1).optional(),
  muted: z.boolean().optional(),
  solo: z.boolean().optional(),
  eq: eqPatch.optional(),
  automation: groupAutomation.optional(),
  sends,
}).refine(hasFields(['op', 'groupId']), 'Provide at least one group field to update');

const updateMasterOp = z.strictObject({
  op: z.literal('update-master'),
  gainDb: levelValue.optional(),
  limiterTruePeak: z.boolean().optional(),
  targetLufs: z.number().min(-24).max(-6).nullable().optional(),
  preserveDynamics: z.boolean().optional(),
  eq: eqPatch.optional(),
  automation: masterAutomation.optional(),
}).refine(hasFields(['op']), 'Provide at least one master field to update');

export const dawEditOpSchema = z.discriminatedUnion('op', [
  mixLaneOp,
  moveClipOp,
  trimClipOp,
  splitClipOp,
  duplicateClipOp,
  deleteClipOp,
  addLaneOp,
  removeLaneOp,
  reorderLanesOp,
  updateGroupOp,
  updateMasterOp,
]);

export const dawEditsSchema = z.strictObject({
  expectedRevision: dawRevision,
  client: dawClientId.optional(),
  edits: z.array(dawEditOpSchema).min(1).max(64),
});

// `laneId` places one take as the only clip of an existing lane (a generated lane's
// new take) instead of adding a lane, keeping that lane's kind, source and strip.
const trackImport = z.strictObject({
  trackId, renderId: id.optional(),
  stems: z.array(z.strictObject({ audioFilename: filename, stemRole: id, sourceRenderId: id.optional() })).min(1).max(32).optional(),
  laneId: id.optional(),
}).refine((value) => !value.renderId || !value.stems, 'Choose a take or a set of stems')
  .refine((value) => !value.laneId || !value.stems, 'Place one take, not stems, on an existing lane');
export const dawImportSchema = z.union([trackImport, librarySource]);

export const dawBounceSchema = z.strictObject({
  range: range.optional(),
  laneIds: laneIds.refine((ids) => ids.length > 0, 'Select at least one lane').optional(),
  format: z.enum(['wav', 'flac', 'mp3']).default('wav'),
  scope: z.enum(['mix', 'stems']).default('mix'),
  saveToTrackId: trackId.optional(), createTrackTitle: title.optional(),
  // The score the browser compiled for each Synth lane, by lane ID. The server
  // compiles an absent one (`compileMissingSynthScores`). Each is checked
  // against its lane's source (`checkDawSynthScore`) before it renders.
  synthScores: z.record(id, z.custom((score) => !!score && typeof score === 'object' && !Array.isArray(score), 'Expected a compiled Synth score'))
    .refine((scores) => Object.keys(scores).length <= 32, 'At most one Synth score per lane').optional(),
}).refine((value) => !value.saveToTrackId || !value.createTrackTitle, 'Choose an existing or a new output track');

export const dawBounceJobSchema = z.strictObject({
  arrangementVersion: z.union([z.literal(1), z.literal(LOCAL_MUSIC_SCHEMA_VERSIONS.dawSessions)]),
  arrangement: dawSessionSchema,
  bounceOptions: dawBounceSchema,
  sessionId: dawSessionId.optional(),
});
