/** Request schemas for starting and delivering a Cast MetaHuman model-building agent. */

import { z } from '../schema/index.js';
import { createCosTaskSchema } from '../cos/cosTaskValidation.js';
import { isCastMetaHumanBuildRunId } from './catalogMetaHumanBuildContract.js';
import { isTopLevelEntryName } from '../pathSafety.js';
import { isHumanoidAvatarId } from '../humanoidAvatars/humanoidAvatarSpec.js';

export const catalogMetaHumanBuildSchema = createCosTaskSchema.pick({ provider: true, model: true, effort: true }).extend({
  baseAvatarId: z.string().refine(isHumanoidAvatarId, 'Choose an imported MetaHuman avatar'),
  likenessTarget: z.enum(['standard', 'high', 'production']).optional(),
  direction: z.string().trim().max(2000).optional(),
  refinement: z.object({ mediaKey: z.string().max(512).refine(isTopLevelEntryName), revision: z.string().min(1).max(128) }).strict().optional(),
}).strict();

export const catalogMetaHumanBuildRunSchema = z.string().refine(isCastMetaHumanBuildRunId, 'Invalid MetaHuman modeling run id');
// Optional, bounded agent-reported diagnostics. A renderer or an importer
// passing its tests does not independently verify the numerical fit.
const fitMetricSchema = z.object({
  sourceMediaKey: z.string().min(1).max(512),
  region: z.string().trim().min(1).max(120),
  regionScope: z.enum(['face', 'body']).optional(),
  metric: z.enum(['landmark-mean', 'landmark-rmse', 'contour-mean-absolute']),
  normalizer: z.enum(['image-height', 'face-width', 'body-height']),
  split: z.enum(['fit', 'holdout']),
  // Distances are normalized by a visible reference dimension. These very
  // generous bounds reject malformed telemetry, not ordinary poor fits, and
  // keep percent display and counts finite and meaningful.
  sampleCount: z.number().int().positive().max(10_000_000),
  before: z.number().nonnegative().max(1000),
  after: z.number().nonnegative().max(1000),
}).strict();
const method = z.string().trim().min(1).max(1000);
const limitations = z.string().trim().min(1).max(2000);
const metrics = z.array(fitMetricSchema).max(40);
export const catalogMetaHumanFitEvidenceSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('measured'), method, metrics: metrics.min(1), limitations: limitations.optional() }).strict(),
  z.object({ status: z.literal('limited'), method, limitations, metrics }).strict(),
  z.object({ status: z.literal('unavailable'), reason: limitations }).strict(),
]);

// What the agent saw in its own renders. PortOS keeps these apart from what it measures.
const visualCheck = z.object({ result: z.enum(['passed', 'failed', 'not-run']), note: z.string().trim().min(1).max(500).optional() }).strict().optional();
const qualityChecksSchema = z.object({
  startedFrom: z.enum(['selected', 'clean-baseline']).optional(),
  reliefRenders: visualCheck, texture: visualCheck, blink: visualCheck, lipContact: visualCheck, facialAnimation: visualCheck,
}).strict();

export const catalogMetaHumanBuildCompleteSchema = z.object({
  report: z.string().trim().min(1).max(4000),
  fitEvidence: catalogMetaHumanFitEvidenceSchema.optional(),
  likenessIteration: z.object({
    stop: z.enum(['target-met', 'plateau', 'unverifiable', 'resource-limit']),
    iterationCount: z.number().int().nonnegative().max(10_000_000),
    visualChecksPassed: z.boolean(),
    reason: limitations,
  }).strict().optional(),
  qualityChecks: qualityChecksSchema.optional(),
}).strict();
