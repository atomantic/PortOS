/** Zod request schemas for /api/humanoid-avatars query and JSON body validation. */
import { z } from '../schema/index.js';
import { AVATAR_BACKENDS } from './humanoidAvatarSpec.js';
import { PORTRAIT_FIT_KEYS, PORTRAIT_IRIS_OPTIONS } from './portraitLook.js';

const backendEnum = z.enum(AVATAR_BACKENDS);
const level = z.number().finite().min(0).max(1);
const fitAmount = z.number().finite().min(-1).max(1).optional();
export const portraitLookSchema = z.object({
  studio: z.boolean(),
  brows: level,
  iris: z.enum(PORTRAIT_IRIS_OPTIONS),
  finish: level,
  light: level,
  fit: z.object(Object.fromEntries(PORTRAIT_FIT_KEYS.map(key => [key, fitAmount]))).strict().optional(),
});

export const listHumanoidAvatarsQuerySchema = z.object({
  castIngredientId: z.string().trim().min(1).max(128).optional(),
});

export const humanoidAvatarModelQuerySchema = z.object({ v: z.string().max(64).optional() });

export const createHumanoidAvatarBodySchema = z.object({
  spec: z.record(z.string(), z.unknown()).optional(),
  instructions: z.string().max(1000).nullable().optional(),
  castIngredientId: z.string().trim().min(1).max(128).nullable().optional(),
  attachToCast: z.boolean().optional(),
  backend: backendEnum.optional(),
  allowDownload: z.boolean().optional(),
});

export const updateHumanoidAvatarBodySchema = z.object({
  rebuild: z.boolean().optional(),
  // Geometry fields keep their existing per-backend normalization.
  spec: z.object({ portraitLook: portraitLookSchema.partial().optional() }).passthrough().nullable().optional(),
  instructions: z.string().max(1000).nullable().optional(),
  castIngredientId: z.string().trim().min(1).max(128).nullable().optional(),
  attachToCast: z.boolean().optional(),
  backend: backendEnum.optional(),
  allowDownload: z.boolean().optional(),
}).refine(body => !body.rebuild || Object.keys(body).length === 1, 'Save edits separately before rebuilding the saved avatar.');

export const instructHumanoidAvatarBodySchema = z.object({
  instructions: z.string().trim().min(1).max(1000),
  // The editor's current draft, so unsaved edits are kept and the instruction
  // is applied on top of them rather than on the last saved spec.
  spec: z.record(z.string(), z.unknown()).nullable().optional(),
  attachToCast: z.boolean().optional(),
  backend: backendEnum.optional(),
  allowDownload: z.boolean().optional(),
});

export const attachHumanoidAvatarCastBodySchema = z.object({
  castIngredientId: z.string().trim().min(1).max(128).nullable().optional(),
});

export const importMetaHumanBodySchema = z.object({
  name: z.string().trim().min(1).max(120).nullable().optional(),
  filename: z.string().trim().min(1).max(255).nullable().optional(),
  dataBase64: z.string().min(1).nullable().optional(),
  sourcePath: z.string().trim().min(1).max(1024).nullable().optional(),
  castIngredientId: z.string().trim().min(1).max(128).nullable().optional(),
  attachToCast: z.boolean().optional(),
}).refine(
  (v) => Boolean(v.dataBase64) !== Boolean(v.sourcePath),
  { message: 'Provide either dataBase64 (uploaded file) or sourcePath (local file path), not both.' },
).refine(
  (v) => !v.dataBase64 || Boolean(v.filename),
  { message: 'filename is required when uploading a MetaHuman file via dataBase64.' },
);

export const installMpfb2BodySchema = z.object({
  includeStarterPacks: z.boolean().optional(),
});
