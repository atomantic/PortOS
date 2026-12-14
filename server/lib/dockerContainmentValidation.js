/** Request schemas for Docker containment runs and explicit image pulls. */

import { z } from './schema/index.js';
import { DOCKER_CONTAINMENT_PHASES } from './dockerContainment.js';

export const dockerContainmentRunSchema = z.object({
  worktree: z.string().min(1).max(4096).refine((path) => path.startsWith('/'), 'worktree must be an absolute path'),
  phase: z.enum(DOCKER_CONTAINMENT_PHASES),
  command: z.string().trim().min(1).max(4000),
  timeoutMinutes: z.number().int().min(1).max(240).optional(),
}).strict();

export const dockerContainmentPullSchema = z.object({
  major: z.number().int().min(1).max(999),
}).strict();
