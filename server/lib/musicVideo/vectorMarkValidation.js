/** Validates project mark records and portable mark collections before drawing or import. */
import { z } from '../schema/index.js';
import { MARK_LIMIT, MARK_MAX_BYTES } from './vectorMarkLimits.js';
import { compileVectorMark } from './vectorMarkSvg.js';

export const vectorMarkNameSchema = z.object({ name: z.string().trim().min(1).max(100) }).strict();
export const vectorMarkUploadSchema = vectorMarkNameSchema.extend({ svg: z.string().min(1).max(MARK_MAX_BYTES).superRefine((value, ctx) => {
  try { compileVectorMark(value); }
  catch (error) { ctx.addIssue({ code: 'custom', message: error.message }); }
}) });
const record = vectorMarkUploadSchema.extend({ id: z.string().regex(/^mark-[A-Za-z0-9_-]{1,64}$/) });
export const vectorMarkListSchema = z.array(record).max(MARK_LIMIT).refine(marks => new Set(marks.map(mark => mark.id)).size === marks.length, 'Duplicate mark id');
