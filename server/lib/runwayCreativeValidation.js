/** Operator inputs for the separately billed Runway Creative MCP lane. */
import { z } from './schema/index.js';

const kind = z.enum(['image', 'video']);
const origin = z.string().max(253).url();
export const runwayCreativeStartSchema = z.object({ origin }).strict();
export const runwayCreativeCallbackSchema = z.object({ origin, state: z.string().regex(/^[A-Za-z0-9_-]{32}$/), code: z.string().min(1).max(4096) }).strict();
export const runwayCreativeGenerateSchema = z.object({ kind, model: z.string().min(1).max(64), prompt: z.string().trim().min(1).max(1000) }).strict();
export const runwayCreativeTaskSchema = z.object({ kind, id: z.string().regex(/^[a-zA-Z0-9_-]{8,120}$/) }).strict();
