/** Request schemas for take reasons and house rules. */
import { z } from '../schema/index.js';
import { TAKE_REASONS, normalizeTakeReasons } from './takeReasons.js';

export const takeReasonIdSchema = z.enum(TAKE_REASONS.map(({ id }) => id));
export const takeReasonsSchema = z.array(takeReasonIdSchema).max(TAKE_REASONS.length).transform(normalizeTakeReasons);
