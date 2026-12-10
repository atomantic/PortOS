/** CoS Feature Agent definition schemas. */

import { executionOptionsSchema } from '../aiToolkit/internal/executionOptionsValidation.js';
import { z } from '../schema/index.js';
import { EFFORT_LEVELS } from '../provider/providerModels.js';

// A feature agent's `status` is server-owned — stamped by the start/pause/
// complete routes, never accepted from a request body — so it has no request
// schema (#5730).
export const featureAgentScheduleModeSchema = z.enum(['continuous', 'interval']);
export const featureAgentAutonomySchema = z.enum(['standby', 'assistant', 'manager', 'yolo']);
export const featureAgentPrioritySchema = z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);

export const featureAgentSchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().min(1).max(2000),
  persona: z.string().max(5000).optional().default(''),
  appId: z.string().min(1),
  // .prefault({}) (not .default({})) so the nested field defaults still apply
  // when `schedule` is omitted — Zod 4's .default() no longer re-parses its
  // value, so a bare .default({}) would yield {} instead of the filled object.
  schedule: z.object({
    mode: featureAgentScheduleModeSchema.default('continuous'),
    intervalMs: z.number().int().min(30000).optional(),
    pauseBetweenRunsMs: z.number().int().min(0).default(60000)
  }).prefault({}),
  goals: z.array(z.string()).default([]),
  constraints: z.array(z.string()).default([]),
  providerId: z.string().optional().nullable(),
  model: z.string().optional().nullable(),
  effort: z.preprocess((value) => (value === '' ? undefined : value), z.enum(EFFORT_LEVELS).nullable().optional()),
  executionOptions: executionOptionsSchema.optional(),
  autonomyLevel: featureAgentAutonomySchema.default('assistant'),
  priority: featureAgentPrioritySchema.default('MEDIUM'),
  startOnCreate: z.boolean().optional()
});

// Update schema: all fields optional, no defaults (prevents overwriting existing values)
export const featureAgentUpdateSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  description: z.string().min(1).max(2000).optional(),
  persona: z.string().max(5000).optional(),
  appId: z.string().min(1).optional(),
  schedule: z.object({
    mode: featureAgentScheduleModeSchema.optional(),
    intervalMs: z.number().int().min(30000).optional(),
    pauseBetweenRunsMs: z.number().int().min(0).optional()
  }).optional(),
  goals: z.array(z.string()).optional(),
  constraints: z.array(z.string()).optional(),
  providerId: z.string().optional().nullable(),
  model: z.string().optional().nullable(),
  effort: z.preprocess((value) => (value === '' ? undefined : value), z.enum(EFFORT_LEVELS).nullable().optional()),
  executionOptions: executionOptionsSchema.optional(),
  autonomyLevel: featureAgentAutonomySchema.optional(),
  priority: featureAgentPrioritySchema.optional()
});
