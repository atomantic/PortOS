/** Request schema for saving a named Music Video cut. */
import { z } from '../../schema/index.js';

export const CUT_LABEL_MAX = 120;

export const musicVideoCutCreateSchema = z.object({
  label: z.string().trim().min(1).max(CUT_LABEL_MAX),
  note: z.string().trim().max(1000).optional(),
}).strict();
