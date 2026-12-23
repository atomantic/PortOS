/**
 * Schemas for World Builder: the project requests of routes/worldBuilder/, and the World Project record the store checks before each write.
 *
 * The stored record already names the parts later stages fill (concepts, assets,
 * scenes, roles, runs, shots). No request accepts them until its stage has a
 * route. Stored objects are loose, so a stage can add fields without breaking
 * older records.
 */
import { z } from '../schema/index.js';
import { IMAGE_GEN_MODE } from '../generationModes.js';

const id = z.string().trim().min(1).max(128);
const name = z.string().trim().min(1).max(120);
const description = z.string().trim().max(2000);

/** Who makes a concept's depth map: Gemini image in the concept's own job, or an open model on this machine. */
const depthProvider = z.enum([IMAGE_GEN_MODE.GEMINI, IMAGE_GEN_MODE.LOCAL]);
export const DEFAULT_WORLD_DEPTH_PROVIDER = IMAGE_GEN_MODE.GEMINI;

// `moodBoardId`: null follows the universe's linked board, '' means no board, any other string names one
// (the contract Creative Commissions store).
const styleLinks = { universeId: id.nullable(), moodBoardId: z.string().trim().max(128).nullable() };

export const createWorldProjectSchema = z.object({
  name, description: description.optional(), depthProvider: depthProvider.optional(),
}).strict();

// `style` is sent whole: the server copies the linked sources' style each time, so sending the same links again refreshes the copy.
export const patchWorldProjectSchema = z.object({
  name: name.optional(),
  description: description.optional(),
  depthProvider: depthProvider.optional(),
  style: z.object(styleLinks).strict().optional(),
}).strict().refine((patch) => Object.keys(patch).length > 0, 'nothing to change');

const styleSource = z.looseObject({ id, name: z.string(), text: z.string() });
const styleSnapshot = z.looseObject({
  universe: styleSource.nullable(),
  moodBoard: styleSource.nullable(),
  capturedAt: z.string(),
});

const conceptView = z.looseObject({
  view: z.enum(['front', 'side', 'back', 'three_quarter', 'wide', 'plan', 'elevation']),
  imageFilename: z.string().min(1),
  // The provider that made this map, which a fallback can make differ from the project's setting.
  depth: z.looseObject({ filename: z.string().min(1), provider: depthProvider }).nullable(),
});
const conceptSubject = z.looseObject({
  id, name,
  kind: z.enum(['actor', 'prop', 'environment']),
  status: z.enum(['draft', 'approved']),
  views: z.array(conceptView),
});

const meters = z.number().finite().positive();
const asset = z.looseObject({
  id, name,
  kind: z.enum(['prop', 'actor', 'architecture']),
  conceptId: id.nullable(),
  blenderModelId: id.nullable(),
  sizeMeters: z.object({ x: meters, y: meters, z: meters }).nullable(),
  triangleBudget: z.number().int().positive().nullable(),
});

const coordinate = z.number().finite();
const vector = z.tuple([coordinate, coordinate, coordinate]);
const scene = z.looseObject({
  id, name,
  anchors: z.array(z.looseObject({ id, position: vector, rotation: vector })),
});

const agent = z.looseObject({ providerId: id, model: z.string().nullable(), effort: z.string().nullable() });
const roles = z.partialRecord(
  z.enum(['concept', 'modeler', 'assembler', 'rigger', 'animator', 'director', 'reviewer', 'editor']),
  agent,
);

const run = z.looseObject({
  id,
  kind: z.enum(['concept', 'build', 'assemble', 'rig', 'animate', 'direct', 'review', 'improve']),
  status: z.enum(['queued', 'running', 'complete', 'failed', 'canceled']),
  agent: agent.nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  error: z.string().nullable(),
});

const shot = z.looseObject({ id, label: name, action: z.string().max(4000), durationSeconds: z.number().finite().positive() });

export const worldProjectSchema = z.looseObject({
  id,
  schemaVersion: z.number().int().positive(),
  name,
  description,
  depthProvider,
  style: z.looseObject({ ...styleLinks, styleSnapshot: styleSnapshot.nullable() }),
  concepts: z.array(conceptSubject),
  assets: z.array(asset),
  scenes: z.array(scene),
  roles,
  runs: z.array(run),
  shots: z.array(shot),
});
