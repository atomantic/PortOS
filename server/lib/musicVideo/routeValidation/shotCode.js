/** Request schemas for the code files kept with a Music Video. */

import { z } from '../../schema/index.js';
import { SHOT_CODE_LIMITS, isShotCodePath, isShotCodeRef } from '../musicVideoShotCode.js';

const codePath = z.string().refine(isShotCodePath, 'must be a relative file path like scenes/s3/shot.py, without hidden names, caches or characters a file name cannot hold');

export const musicVideoShotCodeFileQuerySchema = z.object({ path: codePath }).strict();

// The text field beside the multipart `file` part.
export const musicVideoShotCodeUploadSchema = z.object({ path: codePath }).strict();

export const musicVideoShotCodeWriteSchema = z.object({
  path: codePath,
  content: z.string().max(SHOT_CODE_LIMITS.textBytes, 'a text file can hold at most 2 MiB'),
  // The revision the edit started from; null for a file that must not exist yet. Left out, the write replaces whatever is there.
  baseRevision: z.string().max(80).nullable().optional(),
}).strict();

// A file, or a folder ending in `/` with everything in it.
export const musicVideoShotCodeDeleteQuerySchema = z.object({
  path: z.string().refine(isShotCodeRef, 'must be a relative file path, or a folder path ending in /'),
}).strict();
