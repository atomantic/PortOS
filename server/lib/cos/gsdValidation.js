/** Schemas for the GSD project routes (`/api/cos/gsd`) and the planning files they read. */
import { z } from '../schema/index.js';

/** `.planning/config.json` is agent-written; only the fields the UI renders are constrained. */
export const gsdConfigSchema = z.looseObject({
  mode: z.string().nullish(),
  depth: z.string().nullish()
});

export const concernIdsSchema = z.object({
  concernIds: z.array(z.string()).optional(),
  all: z.boolean().optional()
}).refine(data => data.all || (data.concernIds && data.concernIds.length > 0), {
  message: 'Either concernIds or all:true is required'
});

export const phaseActionSchema = z.object({
  action: z.enum(['plan', 'execute', 'verify'])
});
