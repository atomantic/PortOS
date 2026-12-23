/**
 * Request schemas for the read-only Plan coverage API (#25122): the range, takes, cameras, holds, cues and preferences, and a plan to check.
 */
import { z } from '../schema/index.js';
import { SHOT_TYPES } from '../shotGrammar.js';
import { CAMERA_MOVEMENT_VALUES } from '../cameraMovements.js';
import { COVERAGE_CUE_KINDS, COVERAGE_CUE_SOURCES, COVERAGE_EDITORS } from './coveragePlan.js';

const LIMITS = Object.freeze({ takes: 200, excluded: 1000, cameras: 64, holds: 200, cues: 5000, cuts: 500, segments: 1000 });
const sec = z.number().finite().min(0).max(36000);
const id = z.string().trim().min(1).max(160);
const label = z.string().max(500);
const frame = z.number().int().min(-1e8).max(1e8);
const after = (start, end) => (item) => item[end] == null || item[end] >= item[start];

const takeSchema = z.object({
  id,
  label: label.optional(),
  cameraId: id.nullable().optional(),
  framing: z.enum(SHOT_TYPES).nullable().optional(),
  move: z.enum(CAMERA_MOVEMENT_VALUES).nullable().optional(),
  subjects: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
  // Timeline time of the take's source frame 0: fixed, so the soundtrack and performance never slide.
  syncSec: z.number().finite().min(-36000).max(36000),
  // The usable source span after trims, in source seconds.
  inSec: sec,
  outSec: sec,
}).strict().refine((take) => take.outSec > take.inSec, { message: 'A take needs usable media: outSec must be after inSec' });

const cueSchema = z.object({
  kind: z.enum(COVERAGE_CUE_KINDS),
  startSec: sec,
  endSec: sec.optional(),
  text: label.optional(),
  speaker: z.string().trim().min(1).max(120).optional(),
  // observed = measured or marked on real media (transcript, contact sheet); suggested = estimated.
  source: z.enum(COVERAGE_CUE_SOURCES).optional(),
}).strict().refine(after('startSec', 'endSec'), { message: 'A cue must end after it starts' });

const preferencesSchema = z.object({
  singleShot: z.boolean(),
  speechFraming: z.enum(SHOT_TYPES),
  minShotSec: z.number().finite().min(0).max(60),
  maxShotSec: z.number().finite().min(0.5).max(600).nullable(),
  maxLargeMoves: z.number().int().min(0).max(50),
  minPauseSec: z.number().finite().min(0).max(10),
  keepAuthoredCuts: z.boolean(),
}).partial().strict();

const exceptionSchema = z.object({ codes: z.array(z.string().min(1).max(40)).max(20), note: z.string().max(500).optional() }).strict();

// A planned segment as preview returns it; display-only fields are kept so a locked segment round-trips.
const segmentSchema = z.object({
  index: z.number().int().min(0).max(LIMITS.segments),
  startFrame: frame,
  endFrame: frame,
  takeId: id.nullable().optional(),
  cameraId: id.nullable().optional(),
  framing: z.enum(SHOT_TYPES).nullable().optional(),
  move: z.string().max(80).nullable().optional(),
  sourceInFrame: frame.nullable().optional(),
  sourceOutFrame: frame.nullable().optional(),
  locked: z.boolean().optional(),
  manual: z.boolean().optional(),
  exception: exceptionSchema.optional(),
  reason: z.string().max(2000).optional(),
  cue: z.object({
    kind: z.string().max(40), atFrame: frame, atTc: z.string().max(20), source: z.string().max(40),
    text: label.nullable().optional(), pacing: z.string().max(20).optional(),
  }).strict().nullable().optional(),
  focus: z.object({ subject: z.string().max(120).nullable(), framing: z.string().max(40).nullable(), role: z.string().max(40).nullable() }).strict().nullable().optional(),
  available: z.array(id).max(LIMITS.takes).optional(),
});

export const coveragePlanInputSchema = z.object({
  editor: z.enum(COVERAGE_EDITORS),
  // The source state this plan was made from (a project's updatedAt, a draft's hash); a changed revision makes a plan stale.
  revision: z.string().trim().min(1).max(200),
  fps: z.number().int().min(1).max(120).optional(),
  window: z.object({ startSec: sec, endSec: sec }).strict().refine((w) => w.endSec > w.startSec, { message: 'The range must end after it starts' }),
  takes: z.array(takeSchema).max(LIMITS.takes).optional(),
  // Takes the editor left out of `takes`, with why; echoed on the plan as `leftOut`.
  excluded: z.array(z.object({ id, label: label.optional(), reason: label }).strict()).max(LIMITS.excluded).optional(),
  cameras: z.array(z.object({ id, label: label.optional() }).strict()).max(LIMITS.cameras).optional(),
  holds: z.array(z.object({ startSec: sec, endSec: sec, reason: label.optional() }).strict().refine(after('startSec', 'endSec'), { message: 'A hold must end after it starts' })).max(LIMITS.holds).optional(),
  cues: z.array(cueSchema).max(LIMITS.cues).optional(),
  // Existing (authored) cuts inside the range; kept unless preferences.keepAuthoredCuts is false.
  cuts: z.array(z.object({ atSec: sec }).strict()).max(LIMITS.cuts).optional(),
  preferences: preferencesSchema.optional(),
  locks: z.array(segmentSchema).max(LIMITS.segments).optional(),
}).strict();

export const coveragePlanCheckSchema = z.object({
  input: coveragePlanInputSchema,
  plan: z.object({
    revision: z.string().trim().min(1).max(200),
    fps: z.number().int().min(1).max(120),
    segments: z.array(segmentSchema).max(LIMITS.segments),
  }),
}).strict();

// A gallery video a take plays (Film TAKE notes, a Music Video clip) and where its source 0 sits on the timeline.
const coverageMediaSchema = {
  filename: z.string().trim().min(1).max(255).regex(/^[\w.-]+$/, 'A gallery video filename'),
  syncSec: z.number().finite().min(-36000).max(36000),
};

export const coverageTranscribeSchema = z.object({
  ...coverageMediaSchema,
  window: z.object({ startSec: sec, endSec: sec }).strict().refine((w) => w.endSec > w.startSec, { message: 'The range must end after it starts' }),
}).strict();

export const coverageContactSheetSchema = z.object({ ...coverageMediaSchema, study: z.boolean().optional() }).strict();
