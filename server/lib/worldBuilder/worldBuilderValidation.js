/**
 * Schemas for World Builder: the project requests of routes/worldBuilder/, and the World Project record the store checks before each write.
 *
 * The stored record already names the parts later stages fill (concepts, assets,
 * scenes, roles, runs, shots). No request accepts them until its stage has a
 * route. Stored objects are loose, so a stage can add fields without breaking
 * older records.
 */
import { z } from '../schema/index.js';
import { IMAGE_GEN_MODE, IMAGE_GEN_MODES } from '../generationModes.js';
import { LOCAL_SURFACE_MAP_MODE, VIEW_SLOTS } from '../catalog/catalogSurfaceMaps.js';
import { STARTABLE_RUN_KINDS, WORLD_CONCEPT_TYPES, sizeEstimateSchema } from './worldBuilderRuns.js';
import { WORLD_ROLES } from './worldRoles.js';
import { beatsSchema } from './sceneBeats.js';
import { directionSchema } from './sceneDirection.js';
import { MAX_SCENE_PLACEMENTS, placementSchema } from './sceneLayout.js';

export { WORLD_CONCEPT_TYPES };

const id = z.string().trim().min(1).max(128);
const name = z.string().trim().min(1).max(120);
const description = z.string().trim().max(2000);

export const WORLD_PROJECT_SCHEMA_VERSION = 2;

/**
 * The default source for a concept's surface maps (#25638): any image mode
 * (the image model edits the view image) or `local-depth` (Depth Anything V2
 * Small on this machine). Each map on the catalog item records its own source.
 */
const WORLD_MAP_SOURCES = Object.freeze([...IMAGE_GEN_MODES, LOCAL_SURFACE_MAP_MODE]);
const depthProvider = z.enum(WORLD_MAP_SOURCES);

// An agent as a person picks it: blank model or effort means the provider's default.
const agentInput = z.object({
  providerId: id,
  model: z.string().trim().max(200).nullable().optional(),
  effort: z.string().trim().max(40).nullable().optional(),
}).strict();
// The one agent for every job that has none of its own; null leaves it to PortOS.
const worldAgent = agentInput.nullable().optional();

// `moodBoardId`: null follows the universe's linked board, '' means no board, any other string names one
// (the contract Creative Commissions store).
const styleLinks = { universeId: id.nullable(), moodBoardId: z.string().trim().max(128).nullable() };

export const createWorldProjectSchema = z.object({
  name, description: description.optional(), depthProvider: depthProvider.optional(), agent: worldAgent,
}).strict();

// `style` is sent whole: the server copies the linked sources' style each time, so sending the same links again refreshes the copy.
export const patchWorldProjectSchema = z.object({
  name: name.optional(),
  description: description.optional(),
  depthProvider: depthProvider.optional(),
  agent: worldAgent,
  style: z.object(styleLinks).strict().optional(),
}).strict().refine((patch) => Object.keys(patch).length > 0, 'nothing to change');

const styleSource = z.looseObject({ id, name: z.string(), text: z.string() });
const styleSnapshot = z.looseObject({
  universe: styleSource.nullable(),
  moodBoard: styleSource.nullable(),
  capturedAt: z.string(),
});

// A concept is a catalog item (#25638): its views, maps, size and finished model live there.
const conceptRef = z.looseObject({
  catalogId: id,
  type: z.enum(WORLD_CONCEPT_TYPES),
  // False leaves the item out of Build all; its own Build still works.
  approved: z.boolean(),
  // The build run that made the model saved on the catalog item, once one has.
  modelBuildId: id.nullable(),
  // The Blender model workspace its builds use (#25620), kept so a rebuild continues there.
  blenderModelId: id.nullable().optional(),
  // The model was made elsewhere (another world, Create > 3D): a build or rig makes this concept its own (#25624).
  modelShared: z.boolean().optional(),
  // Its own model a build or rig of a shared one works in until that run publishes.
  ownModelId: id.nullable().optional(),
});

const asset = z.looseObject({
  id, name,
  kind: z.enum(['prop', 'actor', 'architecture']),
  // The catalog concept it was built from; its real-world size is that item's measured size.
  catalogId: id.nullable(),
  blenderModelId: id.nullable(),
  triangleBudget: z.number().int().positive().nullable(),
});

const coordinate = z.number().finite();
const vector = z.tuple([coordinate, coordinate, coordinate]);
const scene = z.looseObject({
  id, name,
  anchors: z.array(z.looseObject({ id, position: vector, rotation: vector })),
});

const agent = z.looseObject({ providerId: id, model: z.string().nullable(), effort: z.string().nullable() });
const role = z.enum(Object.keys(WORLD_ROLES));
const roles = z.partialRecord(role, agent);

// What a run works on: one linked concept for now; later stages add assets and scenes.
const runTarget = z.looseObject({ type: z.literal('concept'), catalogId: id });

const run = z.looseObject({
  id,
  kind: z.enum(STARTABLE_RUN_KINDS),
  status: z.enum(['queued', 'running', 'complete', 'failed', 'canceled']),
  agent: agent.nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  error: z.string().nullable(),
  target: runTarget.nullable().optional(),
  // The run this one follows up: the review an improve run acts on, or the run a review re-checks.
  parentRunId: id.nullable().optional(),
});

const shot = z.looseObject({ id, label: name, action: z.string().max(4000), durationSeconds: z.number().finite().positive() });

export const worldProjectSchema = z.looseObject({
  id,
  schemaVersion: z.number().int().positive(),
  name,
  description,
  depthProvider,
  style: z.looseObject({ ...styleLinks, styleSnapshot: styleSnapshot.nullable() }),
  concepts: z.array(conceptRef).refine((list) => new Set(list.map((c) => c.catalogId)).size === list.length, 'a catalog item is in the project once'),
  assets: z.array(asset),
  scenes: z.array(scene),
  // The world's scene film (#25621): a Code Animation film whose src/world.json holds the layout.
  scene: z.looseObject({ filmId: id, createdAt: z.string() }).nullable().optional(),
  // The world's agent for every job; `roles` holds the jobs that have their own.
  agent: agent.nullable().optional(),
  roles,
  runs: z.array(run),
  shots: z.array(shot),
});

const dataBase64 = z.string().min(1).max(32 * 1024 * 1024);
const dimensions = sizeEstimateSchema.partial().strict().refine((value) => Object.keys(value).length > 0, 'Give at least one measurement');
export const addWorldConceptSchema = z.union([
  z.object({ catalogId: id }).strict(),
  z.object({ type: z.enum(WORLD_CONCEPT_TYPES), name, description: description.optional(), dimensions: dimensions.optional(), dataBase64: dataBase64.optional() }).strict(),
]);
export const editWorldItemSchema = z.union([
  z.object({ view: z.enum(VIEW_SLOTS), dataBase64 }).strict(),
  z.object({ description: description.optional(), dimensions: dimensions.nullable().optional() }).strict().refine((input) => Object.keys(input).length > 0, 'nothing to change'),
]);
export const patchWorldConceptSchema = z.object({ approved: z.boolean() }).strict();
export const setWorldConceptModelSchema = z.object({ blenderModelId: id }).strict();

/**
 * Bring a stored record up to the current shape. v1 (#25617) kept concept
 * images in the project; no route ever wrote them, so they are dropped. Its
 * `local` depth source meant the on-machine depth model.
 */
export function upgradeWorldProject(record) {
  if (!record || record.schemaVersion >= WORLD_PROJECT_SCHEMA_VERSION) return record;
  return {
    ...record,
    schemaVersion: WORLD_PROJECT_SCHEMA_VERSION,
    depthProvider: record.depthProvider === IMAGE_GEN_MODE.LOCAL ? LOCAL_SURFACE_MAP_MODE : record.depthProvider,
    concepts: [],
    assets: (Array.isArray(record.assets) ? record.assets : []).map(({ conceptId: _concept, sizeMeters: _size, ...rest }) => ({ ...rest, catalogId: null })),
  };
}

/** Roles to change: an agent assigns the role, null clears it; a role not named stays as it is. */
export const putWorldRolesSchema = z.partialRecord(role, agentInput.nullable())
  .refine((patch) => Object.keys(patch).length > 0, 'nothing to change');

/** Start a run. `agent` overrides the role's assigned agent for this run only. */
const WORLD_BRIEF_MAX = 2000;
const brief = z.string().trim().min(1).max(WORLD_BRIEF_MAX);
// A concept run designs new subjects from a brief (optionally of one type); the others act on a linked concept.
const conceptRunInput = z.object({
  kind: z.literal('concept'),
  brief,
  conceptType: z.enum(WORLD_CONCEPT_TYPES).optional(),
  agent: agentInput.optional(),
}).strict();
// An assemble run lays out the whole scene, so it names no concept. Without a brief it goes by the pictures alone.
const assembleRunInput = z.object({
  kind: z.literal('assemble'),
  brief: brief.optional(),
  agent: agentInput.optional(),
}).strict();
// An animate run turns a brief into the scene's beats; a direct run an instruction into its shots and lights.
const animateRunInput = z.object({
  kind: z.enum(['animate', 'direct']),
  brief,
  agent: agentInput.optional(),
}).strict();
// A film run renders the scene's film as a quick preview, or in full quality as one video. No AI works on it.
const filmRunInput = z.object({ kind: z.literal('film'), final: z.boolean().optional() }).strict();
const target = z.object({ type: z.literal('concept'), catalogId: id }).strict();
const prepareInput = z.object({
  kind: z.literal('prepare'), target, agent: agentInput.optional(),
  rebuild: z.boolean().optional(), redraw: z.enum(VIEW_SLOTS).optional(),
}).strict();
const targetRunInput = z.object({
  kind: z.enum(STARTABLE_RUN_KINDS.filter((kind) => !['prepare', 'concept', 'assemble', 'animate', 'direct', 'film'].includes(kind))),
  target,
  agent: agentInput.optional(),
  // What a build should change about the model there is. Without it, a build starts over from the pictures.
  brief: brief.optional(),
  // An improve run acts on this review's findings.
  parentRunId: id.optional(),
}).strict().refine((input) => input.kind !== 'improve' || input.parentRunId, { path: ['parentRunId'], message: 'Choose the check to improve from' })
  .refine((input) => !input.brief || input.kind === 'build', { path: ['brief'], message: 'Only a model can be changed in your own words' });
const agentRunInputs = [conceptRunInput, assembleRunInput, animateRunInput, targetRunInput, prepareInput];
export const startWorldRunSchema = z.union([...agentRunInputs, filmRunInput]);
/** The runs that send a prompt, for a preview of it. */
export const composeWorldRunSchema = z.union(agentRunInputs);

/** Build every concept that has no up-to-date model and is not left out; `agent` overrides the modeler for these runs. */
export const buildAllWorldConceptsSchema = z.object({ kind: z.literal('prepare').optional(), agent: agentInput.optional() }).strict();

// The world.json an edit was made on, from the scene it was read in.
const sceneRevision = z.string().trim().min(1).max(128);
/** How the scene is shot and lit (#25623): the whole direction, or null to clear it. */
export const putWorldDirectionSchema = z.object({ direction: directionSchema.nullable(), revision: sceneRevision.optional() }).strict();
/** Where everything in the scene stands (#28677), as the scene answers it: every model that is placed, and the others are not. */
export const putWorldPlacementsSchema = z.object({ placements: z.array(placementSchema).max(MAX_SCENE_PLACEMENTS), revision: sceneRevision.optional() }).strict();
/** What happens in the scene (#25622): every beat, or none. */
export const putWorldBeatsSchema = z.object({ beats: beatsSchema, revision: sceneRevision.optional() }).strict();

/** Whether the scene is outdoors: open sky and land out to the horizon in place of walls. */
export const patchWorldSceneRoomSchema = z.object({ outdoors: z.boolean() }).strict();

/** Scene actions (make, add new models, update one model) take no body. */
export const worldSceneActionSchema = z.object({}).strict();

/** A follow-up review of a finished run's target, optionally with another agent. */
export const followUpWorldRunSchema = z.object({ agent: agentInput.optional() }).strict();
