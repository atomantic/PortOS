/** Request schemas for starting and delivering a Cast MetaHuman model-building agent. */

import { z } from '../schema/index.js';
import { createCosTaskSchema } from '../cos/cosTaskValidation.js';
import { isCastMetaHumanBuildRunId } from './catalogMetaHumanBuildContract.js';
import { isTopLevelEntryName } from '../pathSafety.js';
import { isHumanoidAvatarId } from '../humanoidAvatars/humanoidAvatarSpec.js';

export const catalogMetaHumanBuildSchema = createCosTaskSchema.pick({ provider: true, model: true, effort: true }).extend({
  baseAvatarId: z.string().refine(isHumanoidAvatarId, 'Choose an imported MetaHuman avatar'),
  direction: z.string().trim().max(2000).optional(),
  refinement: z.object({ mediaKey: z.string().max(512).refine(isTopLevelEntryName), revision: z.string().min(1).max(128) }).strict().optional(),
}).strict();

export const catalogMetaHumanBuildRunSchema = z.string().refine(isCastMetaHumanBuildRunId, 'Invalid MetaHuman modeling run id');
export const catalogMetaHumanBuildCompleteSchema = z.object({
  report: z.string().trim().min(1).max(4000),
}).strict();
