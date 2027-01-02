/**
 * The bounded contract of an AI edit proposal for a Video Timeline: what a model may answer, and the bodies of the routes that stage and accept one.
 *
 * The answer is data only: a reason and a list of allowlisted operations, each aimed at one clip of the cut it was
 * asked about. Every object is strict, so a path, a URL, an asset id, a command or any other extra field refuses the
 * whole answer. `applyTimelineOperations` (timelineProposal.js) checks what a schema cannot: that each target exists
 * and that its source is long enough.
 */

import { z } from '../schema/index.js';
import { providerRefSchema } from '../zodCompat.js';
import { MAX_FADE_SEC, MAX_SEGMENTS, MAX_STILL_SEC, MAX_VOLUME, TIMELINE_PROPOSAL_DIRECTION_MAX } from './videoTimelineConstraints.js';

export const MAX_PROPOSAL_OPERATIONS = 40;
const MAX_REASON_CHARS = 2000;
// Longer than any source clip; `applyTimelineOperations` holds a trim to the real source.
const MAX_SOURCE_SEC = 86_400;

/** Hex characters of the content hash that identify a clip in an answer. */
export const FINGERPRINT_CHARS = 12;

const target = {
  // The clip's place in the cut the request was made from, whatever earlier operations moved or split.
  index: z.number().int().min(0).max(MAX_SEGMENTS - 1),
  fingerprint: z.string().length(FINGERPRINT_CHARS).regex(/^[0-9a-f]+$/),
  part: z.enum(['first', 'second']).optional(),
};
const operation = (op, fields) => z.object({ op: z.literal(op), ...target, ...fields }).strict();
const someOf = (...keys) => [
  (value) => keys.some((key) => value[key] !== undefined),
  { message: `needs ${keys.join(' or ')}` },
];

export const timelineOperationSchema = z.discriminatedUnion('op', [
  operation('move', { after: z.object(target).strict().nullable() }),
  operation('trim', {
    inSec: z.number().min(0).max(MAX_SOURCE_SEC).optional(),
    outSec: z.number().gt(0).max(MAX_SOURCE_SEC).optional(),
    durationSec: z.number().gt(0).max(MAX_STILL_SEC).optional(),
  }).refine(...someOf('inSec', 'outSec', 'durationSec')),
  operation('split', { atSec: z.number().gt(0).max(MAX_SOURCE_SEC) }),
  operation('remove', {}),
  operation('volume', { volume: z.number().min(0).max(MAX_VOLUME) }),
  operation('fades', {
    fadeInSec: z.number().min(0).max(MAX_FADE_SEC).optional(),
    fadeOutSec: z.number().min(0).max(MAX_FADE_SEC).optional(),
  }).refine(...someOf('fadeInSec', 'fadeOutSec')),
]);

/** The one JSON object a model answers with. */
export const timelineProposalAnswerSchema = z.object({
  reason: z.string().trim().min(1).max(MAX_REASON_CHARS),
  operations: z.array(timelineOperationSchema).min(1).max(MAX_PROPOSAL_OPERATIONS),
}).strict();

const revision = z.string().min(1).max(64);

const requestFields = {
  direction: z.string().trim().min(1).max(TIMELINE_PROPOSAL_DIRECTION_MAX),
  // The revision the caller is looking at: the prompt and the proposal are made from it or not at all.
  expectedUpdatedAt: revision,
  selectedIndex: z.number().int().min(0).max(MAX_SEGMENTS - 1).optional(),
};

export const proposalPromptBodySchema = z.object(requestFields).strict();

export const proposalBodySchema = z.object({
  ...requestFields,
  // Required: this call never falls back to another provider than the one the user saw.
  providerId: providerRefSchema,
  model: z.string().trim().max(200).optional(),
  effort: z.string().trim().max(64).optional(),
}).strict();

export const acceptProposalBodySchema = z.object({ expectedUpdatedAt: revision }).strict();
