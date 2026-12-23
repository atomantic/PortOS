/** Request schema for the read-only look comparison (#25118): a source, a target and an optional candidate take. */
import { z } from '../../schema/index.js';
import { LOOK_SAMPLE_COUNT_MAX } from './lookCompare.js';

// A gallery file name or a Media History id; resolvers reduce it to a basename under their own root.
const mediaIdSchema = z.string().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'must be a media id or file name');

const trimSchema = z.object({
  startSec: z.number().finite().min(0).max(36000).optional(),
  endSec: z.number().finite().min(0).max(36000).optional(),
  // Both bounds count back from the end of the file: the window a reversed clip plays.
  fromEnd: z.boolean().optional(),
}).strict().refine((t) => t.startSec === undefined || t.endSec === undefined || t.endSec > t.startSec, { message: 'endSec must be after startSec', path: ['endSec'] });

export const lookCompareRefSchema = z.object({
  kind: z.enum(['image', 'video']),
  id: mediaIdSchema,
  trim: trimSchema.optional(),
  // Echoed so the editor can say what was measured; the server does not render anything.
  stage: z.enum(['original', 'rendered']).default('original'),
}).strict();

export const lookCompareBodySchema = z.object({
  source: lookCompareRefSchema,
  target: lookCompareRefSchema,
  candidate: lookCompareRefSchema.optional(),
  samples: z.number().int().min(1).max(LOOK_SAMPLE_COUNT_MAX).optional(),
}).strict();
