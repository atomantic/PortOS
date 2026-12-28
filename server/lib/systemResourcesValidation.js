// Zod request schemas for the system resources routes.

import { z } from './schema/index.js';
import { EFFORT_LEVELS } from './provider/providerModels.js';

export const duplicatePairsSchema = z.object({
  pairs: z.array(z.object({
    sourcePath: z.string().min(1).max(4096).refine((path) => !path.includes('\0'), 'Invalid model path'),
    targetPath: z.string().min(1).max(4096).refine((path) => !path.includes('\0'), 'Invalid model path'),
  }).strict()).min(1).max(200),
  mode: z.enum(['hardlink', 'clone']).default('hardlink'),
}).strict();

const timeMachineFolderId = z.string().regex(/^[a-f0-9]{64}$/);
export const timeMachineExclusionsSchema = z.object({
  ids: z.array(timeMachineFolderId).min(1).max(16),
}).strict();
export const timeMachineInclusionSchema = z.object({ id: timeMachineFolderId }).strict();

// Ids name entries in the server's own allowlist; they are never paths.
export const spaceRecoverySchema = z.object({
  ids: z.array(z.string().max(120).regex(/^(?:cache|simulators):[A-Za-z0-9:-]+$/)).min(1).max(40),
}).strict();

// One id from the server's own reclaim list; never a path.
export const diskReclaimSchema = z.object({
  id: z.string().max(160).regex(/^(?:cache:[a-z0-9-]+|data:[a-z0-9-]+|data-cache:[A-Za-z0-9._-]+|partials:orphaned|simulators:[A-Za-z0-9:.-]+)$/),
}).strict();

export const emptyBodySchema = z.object({}).strict();

const blankToUndefined = (value) => {
  const trimmed = (value ?? '').trim();
  return trimmed || undefined;
};

export const systemResourceTriageSchema = z.object({
  providerId: z.string().trim().min(1).max(200),
  model: z.string().max(256).optional().transform(blankToUndefined),
  effort: z.string().max(64).optional().transform(blankToUndefined)
    .refine((value) => value === undefined || EFFORT_LEVELS.includes(value), 'Unsupported effort level'),
}).strict();
