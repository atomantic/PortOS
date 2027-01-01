/**
 * Schemas for native Blender checks: the request (a staged file and named operations, never a path, script or setting) and the worker's report.
 */
import { z } from './schema/index.js';
import { BLENDER_CHECK_EXPRESSIONS, BLENDER_CHECK_LOOKS, BLENDER_CHECK_VIEWS } from './blenderCheckRecipes.js';

const once = (list) => new Set(list).size === list.length;
const recipe = {
  views: z.array(z.enum(BLENDER_CHECK_VIEWS)).max(BLENDER_CHECK_VIEWS.length).refine(once, 'name each view once').default([...BLENDER_CHECK_VIEWS]),
  looks: z.array(z.enum(BLENDER_CHECK_LOOKS)).min(1).max(BLENDER_CHECK_LOOKS.length).refine(once, 'name each look once').default(['textured']),
  expressions: z.array(z.enum(BLENDER_CHECK_EXPRESSIONS)).max(BLENDER_CHECK_EXPRESSIONS.length).refine(once, 'name each expression once').default([]),
  size: z.number().int().min(128).max(1024).default(512),
};

export const blenderCheckIdSchema = z.string().regex(/^bj-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, 'Invalid Blender check id');

export const blenderCheckSchema = z.object({
  source: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('upload'), filename: z.string().max(255).regex(/^[^./\\\0][^/\\\0]*\.(?:glb|fbx)$/i, 'filename must name one uploaded .glb or .fbx file') }).strict(),
    z.object({
      kind: z.literal('blender-model'),
      modelId: z.string().regex(/^bmodel-[0-9a-f-]{36}$/, 'modelId must name a Blender model'),
      buildId: z.string().regex(/^build-\d{8}T\d{6}Z-[0-9a-f]{8}$/, 'buildId must name a build'),
    }).strict(),
  ]),
  ...recipe,
}).strict();

/** A Cast modeling run checks its own workspace: the candidate it is making, or the base it started from. */
export const catalogMetaHumanCheckSchema = z.object({ file: z.enum(['candidate', 'base']).default('candidate'), ...recipe }).strict();

const text = z.string().max(200);
const count = z.number().int().nonnegative();
const point = z.array(z.number()).length(3);

// Written inside the sandbox from a file PortOS did not make, so every field is checked before it is kept or shown.
export const blenderCheckReportSchema = z.object({
  blender: z.string().regex(/^\d+\.\d+\.\d+$/),
  counts: z.object({ objects: count, meshes: count, materials: count, armatures: count, actions: count, triangles: count, vertices: count }),
  bounds: z.object({ min: point, max: point, size: point }),
  meshes: z.array(z.object({
    name: text, vertices: count, triangles: count, uvLayers: count, materials: z.array(text).max(200), min: point, max: point,
    skin: z.object({ armature: text, joints: count, unweightedVertices: count, unevenVertices: count, maxInfluences: count }).nullable(),
    morphCount: count, morphs: z.array(text).max(200),
  })).max(100),
  materials: z.array(z.object({
    name: text, metallic: z.number().nullable(), roughness: z.number().nullable(),
    images: z.array(z.object({ name: text, width: count, height: count, embedded: z.boolean() })).max(16),
  })).max(200),
  armatures: z.array(z.object({ name: text, bones: count, roots: z.array(text).max(16), boneNames: z.array(text).max(200) })).max(16),
  truncated: z.boolean(),
  views: z.array(z.enum(BLENDER_CHECK_VIEWS)),
  expressions: z.array(z.object({
    id: z.enum(BLENDER_CHECK_EXPRESSIONS), shapes: z.array(text).max(200), missing: z.array(text).max(8), maxMoveMeters: z.number().nonnegative(), moves: z.boolean(),
  })),
  faceFraming: z.enum(['head-bone', 'top-of-model']).nullable(),
});
