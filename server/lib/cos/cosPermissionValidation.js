/** CoS Zod schemas: structured permission requests raised by a provider hook, and the operator's decision on one. */

import { z } from '../schema/index.js';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const channel = {
  agentId: z.string().regex(/^agent-[A-Za-z0-9-]{1,120}$/),
  channel: z.string().min(32).max(128),
  invocationId: z.string().uuid(),
};

export const openPermissionRequestSchema = z.object({
  ...channel,
  // Only the structured request event is accepted. A tool failure or any other event is not a request.
  event: z.literal('PermissionRequest'),
  sessionId: z.string().min(1).max(200),
  promptId: z.string().min(1).max(200).optional(),
  cwd: z.string().max(4096).optional(),
  toolName: z.string().min(1).max(200),
  toolInput: z.record(z.string(), z.unknown()),
  clippedFields: z.array(z.string().max(200)).max(100).default([]),
  inputHash: hash,
}).strict();

export const pollPermissionRequestSchema = z.object(channel).strict();

export const decidePermissionRequestSchema = z.object({
  decision: z.enum(['allow-once', 'deny']),
  // Echoes the request the operator was shown, so a decision cannot land on a different one.
  fingerprint: hash,
}).strict();
