/**
 * World Builder runs (#25618): the kinds a person can start, the reviewer's
 * structured findings, and the editor's actions. Pure.
 *
 * A reviewer looks at a target and returns findings. An improve run hands
 * those findings to the editor, whose actions are limited to what PortOS can
 * carry out for that target; for a concept that is queuing new candidate maps
 * or view images on its catalog item. A concept run designs new subjects from
 * a brief and the world's style; the person saves the ones they want to the
 * catalog (#25619).
 */
import { z } from '../schema/index.js';
import { DIMENSION_MAX_M, REFERENCE_SLOTS, SURFACE_MAP_TYPES, VIEW_SLOTS } from '../catalog/catalogSurfaceMaps.js';
import { MAX_SCENE_BEATS } from './sceneBeats.js';
import { MAX_ROOM_OPENINGS, MAX_SCENE_ANCHORS, MAX_SCENE_PLACEMENTS, anchorSchema, openingSchema, placementSchema } from './sceneLayout.js';

/** Catalog record types a world can hold as concepts. */
export const WORLD_CONCEPT_TYPES = Object.freeze(['character', 'object', 'place']);

/** The kinds a person can start today; the others arrive with their stages. */
export const STARTABLE_RUN_KINDS = Object.freeze(['concept', 'prepare', 'build', 'rig', 'assemble', 'animate', 'direct', 'film', 'review', 'improve']);

// Runs kept on a project, newest last. A queued or running one is never dropped: its record is how it starts, stops and reports.
const MAX_WORLD_RUNS = 40;
// Design runs kept on top of those while one of their proposals is not saved to the catalog, newest first.
const MAX_UNSAVED_DESIGN_RUNS = 20;
const hasUnsavedProposal = (run) => run.kind === 'concept' && (run.proposals || []).some((proposal) => !proposal.catalogId);
export function trimWorldRuns(runs) {
  const held = new Set(runs.filter(hasUnsavedProposal).slice(-MAX_UNSAVED_DESIGN_RUNS));
  let excess = runs.length - held.size - MAX_WORLD_RUNS;
  return runs.filter((run) => {
    if (excess <= 0 || held.has(run) || run.status === 'queued' || run.status === 'running') return true;
    excess -= 1;
    return false;
  });
}

export const FINDING_SEVERITIES = Object.freeze(['blocker', 'major', 'minor']);
const findingSchema = z.object({
  severity: z.enum(FINDING_SEVERITIES),
  // What the finding is about, such as "front view" or "side depth map".
  target: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(1000),
  suggestedFix: z.string().trim().max(1000),
});
export const reviewResponseSchema = z.object({
  verdict: z.enum(['pass', 'needs-work']),
  findings: z.array(findingSchema).max(30),
});

const makeMapAction = z.object({
  action: z.literal('make-map'),
  slot: z.enum(REFERENCE_SLOTS),
  type: z.enum(SURFACE_MAP_TYPES),
  reason: z.string().trim().max(500),
});
// A missing or poor view image, made to match the front view (the front from the cover image).
const makeViewAction = z.object({
  action: z.literal('make-view'),
  slot: z.enum(VIEW_SLOTS),
  reason: z.string().trim().max(500),
});
export const editorResponseSchema = z.object({ actions: z.array(z.discriminatedUnion('action', [makeMapAction, makeViewAction])).max(12) });

// Lenient predicates for the prompt runner's JSON extraction and schema retry.
export const isReviewResponse = (value) => reviewResponseSchema.safeParse(value).success;
export const isEditorResponse = (value) => editorResponseSchema.safeParse(value).success;

/** The reviewer findings as the editor reads them, most severe first. */
export function findingsBrief(findings) {
  const order = Object.fromEntries(FINDING_SEVERITIES.map((s, i) => [s, i]));
  return [...(findings || [])]
    .sort((a, b) => order[a.severity] - order[b.severity])
    .map((f, i) => `${i + 1}. [${f.severity}] ${f.target}: ${f.summary}${f.suggestedFix ? ` Fix: ${f.suggestedFix}` : ''}`)
    .join('\n');
}

// The concept agent's design for one new subject, before the person saves it.
const meters = z.number().finite().positive().max(DIMENSION_MAX_M);
export const sizeEstimateSchema = z.object({ heightM: meters, widthM: meters, depthM: meters });
export const MAX_CONCEPT_PROPOSALS = 4;
const conceptProposalSchema = z.object({
  type: z.enum(WORLD_CONCEPT_TYPES),
  name: z.string().trim().min(1).max(120),
  // How it looks, written so an image model can draw it.
  description: z.string().trim().min(1).max(2000),
  dimensions: z.object({ heightM: meters.optional(), widthM: meters.optional(), depthM: meters.optional() }).optional(),
});
export const conceptResponseSchema = z.object({ concepts: z.array(conceptProposalSchema).min(1).max(MAX_CONCEPT_PROPOSALS) });
export const isConceptResponse = (value) => conceptResponseSchema.safeParse(value).success;

// The modeler's answer (#25620): the whole src/model.py in a ```python fence, then a
// ```json fence naming the candidate map it used per view and map type.
export const MAX_BUILD_ATTEMPTS = 3;
// Rebuilds after the reviewer finds blocker or major problems in a clean build's renders.
export const MAX_REVIEW_ROUNDS = 2;
const MAX_MODEL_SOURCE_BYTES = 200_000;
const mapKey = z.string().trim().min(1).max(512).nullable().optional();
const modelerChoicesSchema = z.object({
  mapsUsed: z.partialRecord(z.enum(REFERENCE_SLOTS), z.object({ depth: mapKey, normals: mapKey, mask: mapKey })).optional(),
  notes: z.string().trim().max(2000).optional(),
  // The rigger's word on whether a cast member has hands.
  hands: z.boolean().optional(),
});

/** `{ modelPy, mapsUsed, notes, hands }` from a modeler answer, or null when it has no usable model.py. */
export function parseModelerAnswer(text) {
  const source = String(text || '');
  const fence = source.match(/```(?:python|py)\s*\n([\s\S]*?)```/);
  const modelPy = fence?.[1]?.trim();
  if (!modelPy || Buffer.byteLength(modelPy) > MAX_MODEL_SOURCE_BYTES) return null;
  if (!/^def describe\(/m.test(modelPy) || !/^def build\(/m.test(modelPy)) return null;
  const json = source.slice(fence.index + fence[0].length).match(/```json\s*\n([\s\S]*?)```/)?.[1];
  let choices = {};
  if (json) {
    try {
      const parsed = modelerChoicesSchema.safeParse(JSON.parse(json));
      if (parsed.success) choices = parsed.data;
    } catch {
      // The choices are a record of the agent's reasoning; a model.py without them still builds.
    }
  }
  return { modelPy: `${modelPy}\n`, mapsUsed: choices.mapsUsed || {}, notes: choices.notes || '', hands: choices.hands !== false };
}

// The assembler's answer (#25621): where every asset stands, the named anchors and optionally the wide camera, whether
// the scene is outdoors and the plain room's doors, windows and ceiling, as world.json takes them. PortOS checks it before saving.
export const MAX_ASSEMBLE_ATTEMPTS = 3;
export const assemblerResponseSchema = z.object({
  placements: z.array(placementSchema).max(MAX_SCENE_PLACEMENTS),
  anchors: z.array(anchorSchema).max(MAX_SCENE_ANCHORS),
  camera: z.object({
    cameraHeightM: z.number().finite().min(0).max(1000).optional(),
    fovDeg: z.number().finite().min(1).max(179).optional(),
  }).optional(),
  outdoors: z.boolean().optional(),
  // The plain room's doors and windows, and its ceiling; given, they replace the room's own.
  openings: z.array(openingSchema).max(MAX_ROOM_OPENINGS).optional(),
  ceiling: z.boolean().optional(),
  // What a person placed or took out by hand and their brief asks to change; the rest of it stays as it is.
  moved: z.array(z.string().max(40)).max(MAX_SCENE_PLACEMENTS).optional(),
  notes: z.string().trim().max(2000).optional(),
});
export const isAssemblerResponse = (value) => assemblerResponseSchema.safeParse(value).success;

// The animator's beats (#25622) for world.json, and the anchors it adds for them. Each is checked when it is saved
// (`saveWorldBeats`), so a malformed one goes back to the agent as a finding to fix.
export const animatorResponseSchema = z.object({
  beats: z.array(z.record(z.string(), z.unknown())).max(MAX_SCENE_BEATS),
  anchors: z.array(z.record(z.string(), z.unknown())).max(MAX_SCENE_ANCHORS).optional(),
  notes: z.string().trim().max(2000).optional(),
});
export const isAnimatorResponse = (value) => animatorResponseSchema.safeParse(value).success;

// The director's direction (#25623) for world.json, or null for the scene's own shots and lights.
// It is checked when it is saved (`applyWorldDirection`), so a malformed one goes back as a finding.
export const directorResponseSchema = z.object({
  direction: z.record(z.string(), z.unknown()).nullable(),
  notes: z.string().trim().max(2000).optional(),
});
export const isDirectorResponse = (value) => directorResponseSchema.safeParse(value).success;

// The rigger's rig (#25622): the built model's model.py again, with controls on its moving
// parts and named actions posing them. A cast member with hands needs the actions scene beats are
// made of and a part per hand to hold things with; one without only gets about; an object declares what moves on it.
const CAST_ACTIONS = Object.freeze(['walk', 'sit', 'reach', 'carry']);
export const HAND_PARTS = Object.freeze(['hand_left', 'hand_right']);
// How far a rig may change the declared size of the model it rigs.
const RIG_SIZE_TOLERANCE = 0.02;
const AXES = ['x', 'y', 'z'];
const partIds = (report) => new Set((report?.describe?.parts || []).map((part) => part.id));
const playable = (report) => new Set((report?.checks?.motion?.actions || []).filter((action) => !action.error).map((action) => action.id));

/**
 * The errors a clean rig build still has for World Builder, as build findings:
 * what a cast member or object must declare, and the size it must keep. `report`
 * is the rig build's report, `size` the published model's declared sizeMeters,
 * and `hands` false when the rigger says this cast member has none.
 */
export function rigFindings({ type, report, size, hands = true }) {
  const findings = [];
  const add = (code, message) => findings.push({ severity: 'error', code, message });
  const described = report?.describe;
  const motion = report?.checks?.motion;
  if (!motion?.controls?.length) add('rig-no-controls', 'describe() declares no control the build could rig, so nothing on the model moves.');
  const actions = playable(report);
  if (type === 'character') {
    const needed = hands ? CAST_ACTIONS : ['walk'];
    const missing = needed.filter((id) => !actions.has(id));
    if (missing.length) add('rig-actions-missing', `A cast member ${hands ? 'with' : 'without'} hands needs ${needed.join(', ')}; missing or not evaluated: ${missing.join(', ')}.`);
    const parts = partIds(report);
    const absent = hands ? HAND_PARTS.filter((id) => !parts.has(id)) : [];
    if (absent.length) add('rig-hands-missing', `A cast member needs a part per hand, named ${HAND_PARTS.join(' and ')}; missing: ${absent.join(', ')}. If it has no hands, answer "hands": false.`);
  } else if (!actions.size) add('rig-actions-missing', 'Declare at least one action that uses what moves on it, such as open.');
  const now = described?.sizeMeters;
  const changed = size && now ? AXES.filter((axis) => Math.abs(now[axis] - size[axis]) > size[axis] * RIG_SIZE_TOLERANCE) : [];
  if (changed.length) {
    add('rig-size-changed', `Rigging must keep the model's size; sizeMeters changed on ${changed.join(', ')} (was ${AXES.map((a) => size[a]).join(' x ')} m).`);
  }
  return findings;
}

/** The errors a clean build of a changed model still has: an action it could play, or a hand scenes use, is gone. */
export function changeFindings(before, after) {
  const [actions, parts] = [playable(after), partIds(after)];
  const lost = [...[...playable(before)].filter((id) => !actions.has(id)), ...HAND_PARTS.filter((id) => partIds(before).has(id) && !parts.has(id))];
  return lost.length ? [{ severity: 'error', code: 'change-lost-motion', message: `The model had ${lost.join(', ')} before the change. Keep its actions, its controls and its hand parts.` }] : [];
}
