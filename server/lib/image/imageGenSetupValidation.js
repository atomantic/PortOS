// Zod request schemas for the image gen setup routes.

import { z } from '../schema/index.js';
export const checkSchema = z.object({ pythonPath: z.string().min(1) });

export const venvSchema = z.object({
  basePython: z.string().min(1).optional(),
});

export const installSchema = z.object({
  pythonPath: z.string().min(1),
  packages: z.array(z.string().min(1)).min(1).max(40),
});

export const installQuerySchema = z.object({ pythonPath: z.string().optional(), packages: z.string().optional() });

export const flux2QuerySchema = z.object({ modelId: z.string().optional() });

export const flux3RuntimeQuerySchema = z.object({ runtime: z.literal('flux3') }).strict();

export const mossRuntimeQuerySchema = z.object({ runtime: z.literal('moss-swift').optional() }).strict();
