/** Validate explicit consent to queue idea work and review its result. */
import { z } from './schema/index.js';

export const ideaWorkbenchDraftIdSchema = z.object({ draftId: z.string().uuid() }).strict();
export const ideaWorkbenchIdeaIdSchema = z.object({ ideaId: z.string().min(1).max(200) }).strict();

const providerId = z.string().trim().min(1).max(120);
const model = z.string().trim().min(1).max(200);
export const ideaWorkbenchQueueSchema = z.object({
  providerId,
  model,
  kind: z.enum(['story', 'visual', 'research', 'plan']),
  direction: z.string().trim().max(5000).default(''),
}).strict();

export const ideaWorkbenchDecisionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.enum(['keep', 'park']) }).strict(),
  z.object({ action: z.literal('revise'), feedback: z.string().trim().min(1).max(3000) }).strict(),
]);
