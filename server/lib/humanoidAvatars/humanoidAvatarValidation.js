/** Zod request schemas for /api/humanoid-avatars query and JSON body validation. */
import { z } from '../schema/index.js';
import { AVATAR_BACKENDS } from './humanoidAvatarSpec.js';

const backendEnum = z.enum(AVATAR_BACKENDS);

export const listHumanoidAvatarsQuerySchema = z.object({
  castIngredientId: z.string().trim().min(1).max(128).optional(),
});

export const createHumanoidAvatarBodySchema = z.object({
  spec: z.record(z.string(), z.unknown()).optional(),
  instructions: z.string().max(1000).nullable().optional(),
  castIngredientId: z.string().trim().min(1).max(128).nullable().optional(),
  attachToCast: z.boolean().optional(),
  backend: backendEnum.optional(),
  allowDownload: z.boolean().optional(),
});

export const updateHumanoidAvatarBodySchema = z.object({
  spec: z.record(z.string(), z.unknown()).nullable().optional(),
  instructions: z.string().max(1000).nullable().optional(),
  castIngredientId: z.string().trim().min(1).max(128).nullable().optional(),
  attachToCast: z.boolean().optional(),
  backend: backendEnum.optional(),
  allowDownload: z.boolean().optional(),
});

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
