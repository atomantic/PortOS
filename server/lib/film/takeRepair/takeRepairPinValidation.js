/**
 * Request schemas for the Film and Music Video take repair pin routes (#25126): write, check and compare.
 */

import { z } from '../../schema/index.js';
import {
  TAKE_REPAIR_DETAIL_MAX, TAKE_REPAIR_DETAIL_RESULTS, TAKE_REPAIR_FAULT_MAX, TAKE_REPAIR_FAULT_RESULTS,
  TAKE_REPAIR_FULL_IMAGE_RESULTS, TAKE_REPAIR_MEDIA_KINDS, TAKE_REPAIR_PRESERVE_MAX, TAKE_REPAIR_PROMPT_MAX,
  TAKE_REPAIR_REFERENCES_MAX, TAKE_REPAIR_SETTINGS_MAX,
} from './takeRepairPin.js';

const id = z.string().trim().min(1).max(256);
const label = z.string().trim().max(200);
const field = z.string().max(500).nullable().optional();

// Every field is optional or null: a field the pinned take never recorded stays unknown.
export const takeRepairRequestSchema = z.object({
  prompt: z.string().max(TAKE_REPAIR_PROMPT_MAX).nullable().optional(),
  // The sender read the take without its prompt (#25799); a Music Video pin takes it from the stored take.
  promptOmitted: z.boolean().optional(),
  promptAdditions: z.array(z.string().max(500)).max(32).nullable().optional(),
  references: z.array(z.object({ id, role: z.string().max(80).nullable().optional() }).strict())
    .max(TAKE_REPAIR_REFERENCES_MAX).nullable().optional(),
  model: field,
  camera: field,
  audio: field,
  settings: z.record(z.string().min(1).max(80), z.union([z.string().max(500), z.number(), z.boolean()]))
    .refine((value) => Object.keys(value).length <= TAKE_REPAIR_SETTINGS_MAX, `At most ${TAKE_REPAIR_SETTINGS_MAX} settings`)
    .nullable().optional(),
}).strict();

const detail = z.string().trim().min(1).max(TAKE_REPAIR_DETAIL_MAX);

export const takeRepairPinInputSchema = z.object({
  media: z.object({ kind: z.enum(TAKE_REPAIR_MEDIA_KINDS), id, takeId: id.nullable().optional(), label }).strict(),
  // The draft version (Film) or project revision the take was pinned from; null when not tracked.
  version: z.string().trim().max(128).nullable().optional(),
  // The useful part of a clip, in seconds from the take's start; null keeps the whole take.
  range: z.object({ inSec: z.number().min(0).max(3600), outSec: z.number().min(0).max(3600) }).strict()
    .refine((range) => range.outSec > range.inSec, 'outSec must be after inSec').nullable().optional(),
  preserve: z.array(detail).max(TAKE_REPAIR_PRESERVE_MAX)
    .refine((items) => new Set(items.map((item) => item.toLowerCase())).size === items.length, 'Each protected detail once')
    .default([]),
  fault: z.string().trim().max(TAKE_REPAIR_FAULT_MAX).default(''),
  request: takeRepairRequestSchema.default({}),
}).strict();

// `baseRevision` is the pin's revision the editor read (null when the shot had none): a stale write is refused.
export const takeRepairPinWriteSchema = z.object({
  baseRevision: z.string().max(128).nullable(),
  pin: takeRepairPinInputSchema.nullable(),
}).strict();

export const takeRepairCheckSchema = z.object({
  baseRevision: z.string().min(1).max(128),
  check: z.object({
    candidateId: id,
    candidateLabel: label.optional().default(''),
    details: z.record(detail, z.enum(TAKE_REPAIR_DETAIL_RESULTS)).default({}),
    fault: z.enum(TAKE_REPAIR_FAULT_RESULTS),
    fullImage: z.enum(TAKE_REPAIR_FULL_IMAGE_RESULTS).nullable().optional(),
    note: z.string().trim().max(TAKE_REPAIR_FAULT_MAX).optional().default(''),
  }).strict(),
}).strict();

export const takeRepairCompareSchema = z.object({
  proposed: takeRepairRequestSchema,
  candidateId: id.nullable().optional(),
  baselineSec: z.number().positive().max(3600).nullable().optional(),
  candidateSec: z.number().positive().max(3600).nullable().optional(),
}).strict();
