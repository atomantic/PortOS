/** Request and persisted provenance schemas for Music Video schedule approval grants. */

import { z } from '../../schema/index.js';
import { musicVideoAutoApproveStagesSchema, musicVideoLlmSchema } from './shared.js';

// Other settings use the schedule's existing task-metadata normalizer.
export const autopilotGrantInputSchema = z.looseObject({
  autoApprove: musicVideoAutoApproveStagesSchema.optional(),
  orchestrator: musicVideoLlmSchema.nullable().optional(),
  standingGrant: z.never().optional(),
});

export const autopilotStandingGrantSchema = z.strictObject({
  authorizedBy: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('local') }),
    z.strictObject({ kind: z.literal('session'), sessionId: z.string().min(1) }),
  ]),
  authorizedAt: z.iso.datetime(),
});
