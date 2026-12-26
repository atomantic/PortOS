/** Request schemas for the code files kept with a Music Video. */

import { z } from '../../schema/index.js';
import { SHOT_CODE_LIMITS, isShotCodePath, isShotCodeRef } from '../musicVideoShotCode.js';

export const musicVideoShotCodePathSchema = z.string().refine(isShotCodePath, 'must be a relative file path like scenes/s3/shot.py, without hidden names, caches or characters a file name cannot hold');

// With a shot's id, only the files that shot names, and its `code`.
export const musicVideoShotCodeListQuerySchema = z.object({ sceneId: z.string().trim().min(1).max(80).optional() }).strict();

export const musicVideoShotCodeFileQuerySchema = z.object({ path: musicVideoShotCodePathSchema }).strict();

// The revision of the file a write replaces, as last read. Left out, the file must not exist yet.
const baseRevision = z.string().max(80).nullable().optional();

// The text fields beside the multipart `file` part.
export const musicVideoShotCodeUploadSchema = z.object({ path: musicVideoShotCodePathSchema, baseRevision }).strict();

export const musicVideoShotCodeWriteSchema = z.object({
  path: musicVideoShotCodePathSchema,
  content: z.string().max(SHOT_CODE_LIMITS.textBytes, 'a text file can hold at most 2 MiB'),
  baseRevision,
}).strict();

// A file, or a folder ending in `/` with every file a listing shows in it.
const refSchema = z.string().refine(isShotCodeRef, 'must be a relative file path, or a folder path ending in /');

export const musicVideoShotCodeDeleteQuerySchema = z.object({ path: refSchema }).strict();

// A new version of a shot's code: a copy of version `from`, or of the one in use.
export const musicVideoShotCodeForkSchema = z.object({ from: z.string().min(1).max(SHOT_CODE_LIMITS.nameChars).optional() }).strict();

// The project's file or folder that a version gets its own copies of.
export const musicVideoShotCodeCopySchema = z.object({ path: refSchema }).strict();

// The command as the sender read it: one that changed meanwhile is not run.
export const musicVideoShotCodeRenderSchema = z.object({ run: z.string().min(1).max(SHOT_CODE_LIMITS.runChars) }).strict();
