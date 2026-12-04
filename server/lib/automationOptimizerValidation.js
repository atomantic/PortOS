/**
 * Route-boundary schemas for the automation optimizer: owner settings patches and agent plans
 * (`optimizerSettingsPatchSchema`, `optimizerPlanSchema`, `optimizerRunParamsSchema`).
 */

import { z } from './schema/index.js';
import { OPTIMIZER_APPLY_MODES, OPTIMIZER_MIN_GAP_BOUNDS } from './automationOptimizerPolicy.js';

const runWindowSchema = z.object({
  startHour: z.number().int().min(0).max(23),
  endHour: z.number().int().min(1).max(24),
}).strict();

export const optimizerSettingsPatchSchema = z.object({
  // Legacy clients may clear the choice with null; that now means off.
  portosMaintainer: z.boolean().nullable().optional(),
  excludedAppIds: z.array(z.string().trim().min(1).max(200)).max(500).optional(),
  runWindow: runWindowSchema.nullable().optional(),
  weekdaysOnly: z.boolean().optional(),
  avoidOverlap: z.boolean().optional(),
  minGapMinutes: z.number().int().min(OPTIMIZER_MIN_GAP_BOUNDS.min).max(OPTIMIZER_MIN_GAP_BOUNDS.max).optional(),
  applyMode: z.enum([...OPTIMIZER_APPLY_MODES]).optional(),
}).strict();

const planChangeSchema = z.object({
  appId: z.string().trim().min(1).max(200),
  taskType: z.string().trim().min(1).max(100),
  enabled: z.boolean().optional(),
  interval: z.string().trim().min(1).max(120).nullable().optional(),
  reason: z.string().trim().min(1).max(500),
}).strict();

export const optimizerPlanSchema = z.object({
  summary: z.string().trim().min(1).max(2000),
  changes: z.array(planChangeSchema).max(500),
  // Overlap the agent could not resolve, or anything the owner should look at.
  notes: z.array(z.string().trim().min(1).max(500)).max(50).optional(),
  dryRun: z.boolean().optional(),
}).strict();

export const optimizerRunParamsSchema = z.object({
  runId: z.string().regex(/^aor-[a-z0-9-]{4,64}$/),
});
