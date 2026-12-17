/**
 * Zod fragments shared by several CoS validation modules (split from
 * cosValidation.js, #23750). Leaf module: imports nothing from its siblings.
 */

import { z } from '../schema/index.js';
import { emptyToNull } from '../zodCompat.js';
import { EFFORT_LEVELS } from '../provider/providerModels.js';
import { isReviewer } from '../reviewerConfig.js';

export const effortUpdateSchema = z.preprocess(emptyToNull, z.enum(EFFORT_LEVELS).nullable().optional());
export const reviewerSchema = z.string().refine(isReviewer, 'Unknown reviewer');
