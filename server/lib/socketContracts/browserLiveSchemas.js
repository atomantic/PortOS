/** Inbound live browser-tab view payloads, shared by the view service and the Socket.IO contract catalog. */

import { z } from '../schema/index.js';

const viewId = z.string().uuid();

export const openSchema = z.object({
  viewId,
  targetId: z.string().regex(/^[A-Za-z0-9-]{1,64}$/, 'targetId must be a browser tab id'),
}).strict();

export const ackSchema = z.object({ viewId, seq: z.number().int().positive() }).strict();

export const pauseSchema = z.object({ viewId, paused: z.boolean() }).strict();

export const closeSchema = z.object({ viewId }).strict();
