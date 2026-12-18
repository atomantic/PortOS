/** Operator inputs for the separately billed Runway Creative MCP lane. */
import { z } from './schema/index.js';

const kind = z.enum(['image', 'video']);
export const runwayCreativeModelIdSchema = z.string().max(64).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
const prompt = z.string().trim().min(1).max(1000).refine(value => !value.includes('\0') && value.isWellFormed(), 'Invalid prompt text');
const origin = z.string().max(253).url();
export const runwayCreativeStartSchema = z.object({ origin }).strict();
export const runwayCreativeCallbackSchema = z.object({ origin, state: z.string().regex(/^[A-Za-z0-9_-]{32}$/), code: z.string().min(1).max(4096) }).strict();
export const runwayCreativeGenerateSchema = z.object({ kind, model: runwayCreativeModelIdSchema, prompt }).strict();
const task = { kind, id: z.string().regex(/^[a-zA-Z0-9_-]{8,120}$/) };
export const runwayCreativeTaskSchema = z.object(task).strict();
export const runwayCreativeImportSchema = z.object({ ...task, prompt: prompt.optional() }).strict();
