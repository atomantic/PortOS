/** Inbound generated-preview session payloads, shared by the session handlers and the Socket.IO contract catalog. */

import { z } from '../schema/index.js';

export const openSchema = z.object({
  requestId: z.string().uuid(),
  kind: z.enum(['music-video', 'music-video-code', 'code-animation']),
  projectId: z.string().min(1).max(80).optional(),
  jobId: z.string().min(1).max(80).optional(),
  draft: z.boolean().optional(),
  lyrics: z.boolean().optional(),
  withAudio: z.boolean().optional(),
  revision: z.string().max(500).optional(),
  documentVersion: z.string().min(1).max(300).optional(),
  html: z.string().max(700_000).optional(),
  audioUrl: z.string().max(200).optional(),
  audioGlobal: z.string().max(64).optional(),
  width: z.number().int().min(16).max(1920).optional(),
  height: z.number().int().min(16).max(1080).optional(),
  look: z.record(z.string(), z.unknown()).nullable().optional(),
  card: z.record(z.string(), z.unknown()).nullable().optional(),
}).strict();

export const seekSchema = z.object({
  requestId: z.string().uuid(),
  sessionId: z.string().uuid(),
  generation: z.number().int().nonnegative(),
  t: z.number().min(0).max(86400),
  playing: z.boolean().optional(),
}).strict();

export const commandSchema = z.object({
  requestId: z.string().uuid(),
  sessionId: z.string().uuid(),
  generation: z.number().int().nonnegative().optional(),
  action: z.enum(['film-look', 'title-card', 'record']),
  look: z.record(z.string(), z.unknown()).nullable().optional(),
  card: z.record(z.string(), z.unknown()).nullable().optional(),
  message: z.object({ type: z.string().min(1).max(80) }).strict().optional(),
  title: z.string().max(200).optional(),
}).strict();

export const closeSchema = z.object({
  requestId: z.string().uuid().optional(),
  sessionId: z.string().uuid().optional(),
}).strict();
