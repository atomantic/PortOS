// Shared project voice-over line and render request contracts.
import { z } from './schema/index.js';

export const voiceOverLineSchema = z.object({
  id: z.string().min(1).max(80),
  text: z.string().max(2000).refine(text => text.trim().length > 0, 'Write a spoken line'),
  voice: z.string().max(180).regex(/^[a-z0-9-]+:[\w.-]+$/, 'Select a catalog voice'),
  startSec: z.number().finite().min(0).max(86400),
  gainDb: z.number().finite().min(-60).max(12).default(0),
  duck: z.boolean().default(true),
});
export const voiceOverLinesSchema = z.array(voiceOverLineSchema).max(64)
  .refine(lines => new Set(lines.map(line => line.id)).size === lines.length, 'Line IDs must be unique');
export const voiceOverRenderSchema = z.object({
  lines: voiceOverLinesSchema,
  regenerateId: z.string().min(1).max(80).optional(),
  inspect: z.boolean().optional(),
});

export const voiceOverPreviewSchema = z.object({ startSec: z.number().finite().min(0).max(86400).default(0) });
