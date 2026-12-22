// Zod request schemas for the export review routes (Film cuts and Music Video finals).

import { z } from '../schema/index.js';
import { historyRecordIdSchema } from './videoHistoryReadValidation.js';
import { EXPORT_REVIEW_EVIDENCE_KINDS, EXPORT_REVIEW_ITEM_KINDS, EXPORT_REVIEW_VERDICTS } from './exportReviewItems.js';

const seconds = z.number().finite().min(0).max(86400);
// Every write names the export revision (SHA-256 of its bytes) it was judged on.
const mediaRevision = z.string().regex(/^[0-9a-f]{64}$/, 'mediaRevision must be the SHA-256 of the export');
const range = { startSec: seconds, endSec: seconds };

export const exportReviewListQuerySchema = z.strictObject({ historyId: historyRecordIdSchema });
export const exportReviewStartSchema = z.strictObject({ historyId: historyRecordIdSchema });

export const exportReviewVerdictSchema = z.strictObject({
  mediaRevision,
  verdict: z.enum(EXPORT_REVIEW_VERDICTS),
  // A verdict is the reviewer's: an automated measurement can inform it but never be it.
  evidenceKind: z.enum(EXPORT_REVIEW_EVIDENCE_KINDS.filter((kind) => kind !== 'measurement')),
  observation: z.string().trim().min(1, 'Describe what you saw or heard').max(2000),
  ...range,
  deliberate: z.boolean().optional(),
});

export const exportReviewTimingSchema = z.strictObject({
  mediaRevision, ...range, note: z.string().trim().max(500).optional(),
});

export const exportReviewMotionScanSchema = z.strictObject({ mediaRevision });

export const exportReviewAddItemSchema = z.strictObject({
  mediaRevision, ...range,
  kind: z.enum(EXPORT_REVIEW_ITEM_KINDS.filter((kind) => !['join', 'hold', 'motion'].includes(kind))),
  label: z.string().trim().min(1).max(200),
});
