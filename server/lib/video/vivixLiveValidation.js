/** Zod schemas for the Vivix live avatar routes (`routes/vivixLive.js`). */

import { z } from '../schema/index.js';

// Session length caps what one session can spend: A1 streaming bills 2.5 A credits a second.
export const VIVIX_LIVE_MIN_SECONDS = 30;
export const VIVIX_LIVE_MAX_SECONDS = 1200;
export const VIVIX_LIVE_DEFAULT_SECONDS = 300;

export const vivixLiveStartSchema = z.object({
  imageFile: z.string().trim().min(1).max(512),
  persona: z.string().trim().min(1).max(4000),
  voiceId: z.string().trim().min(1).max(200),
  aspectRatio: z.enum(['9:16', '16:9']).default('16:9'),
  resolution: z.enum(['480p', '720p']).default('720p'),
  maxDurationSeconds: z.number().int().min(VIVIX_LIVE_MIN_SECONDS).max(VIVIX_LIVE_MAX_SECONDS).default(VIVIX_LIVE_DEFAULT_SECONDS),
}).strict();

export const vivixLiveSessionIdSchema = z.string().trim().regex(/^[A-Za-z0-9_-]{1,128}$/, 'Invalid Vivix session id');

export const vivixLiveRecordingSchema = z.object({
  sessionId: vivixLiveSessionIdSchema.optional(),
  persona: z.string().trim().max(4000).optional(),
  script: z.string().trim().max(8000).optional(),
  aspectRatio: z.enum(['9:16', '16:9']).optional(),
  sourceImageFile: z.string().trim().max(512).optional(),
}).strict();
