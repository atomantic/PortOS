/** Zod schemas for X accounts, local drafts, reviews, browser handoffs, and the saved-post (likes and bookmarks) watch. */

import { z } from './schema/index.js';
import { instantSchema } from './sharedSchemas.js';
import { X_SAVED_ACTIONS, X_SAVED_INTERVALS, X_SAVED_SOURCES, X_SAVED_STATES, X_SAVED_TRIAGE_MODES } from './xSavedPosts.js';

export const xIdSchema = z.string().uuid();
const username = z.preprocess((value) => typeof value === 'string' ? value.trim().replace(/^@/, '') : value, z.string().regex(/^[A-Za-z0-9_]{1,15}$/, 'must be an X username'));
export const xAccountSchema = z.object({
  label: z.string().trim().min(1).max(120),
  username,
  enabled: z.boolean().optional(),
  notes: z.string().max(4_000).optional(),
}).strict();
export const xAccountUpdateSchema = xAccountSchema.partial();

export const xDraftUpdateSchema = z.object({
  body: z.string().trim().min(1).max(4_000).refine((body) => !body.includes('\0'), 'must not contain null characters'),
}).strict();
export const xDraftCreateSchema = xDraftUpdateSchema.extend({ accountId: xIdSchema });
export const xReviewSchema = z.object({ state: z.enum(['pending_review', 'approved', 'rejected']), reviewNote: z.string().max(2_000).optional() }).strict();
export const xHandoffSchema = z.object({ kind: z.enum(['profile', 'latest', 'people', 'settings']) }).strict();

// Saved-post watch (likes and bookmarks) and its triage actions.
export const xSavedRemoteIdSchema = z.string().regex(/^\d{1,25}$/, 'must be an X post id');
export const xSavedWatchSchema = z.object({
  enabled: z.boolean().optional(),
  sources: z.array(z.enum(X_SAVED_SOURCES)).min(1).max(X_SAVED_SOURCES.length).optional(),
  intervalMinutes: z.number().int().refine((value) => X_SAVED_INTERVALS.includes(value), 'must be a supported interval').optional(),
  triage: z.enum(X_SAVED_TRIAGE_MODES).optional(),
  allowMindRenders: z.boolean().optional(),
  allowMindHostedRenders: z.boolean().optional(),
  ignoreReplyLikes: z.boolean().optional(),
  ignoreOwnReplyLikes: z.boolean().optional(),
}).strict();
const xSavedBeforeSchema = z.string().max(53)
  .transform((value) => value.split('/'))
  .pipe(z.tuple([instantSchema, xSavedRemoteIdSchema]))
  .transform(([at, id]) => ({ at, id }));

export const xSavedListQuerySchema = z.object({
  state: z.enum([...X_SAVED_STATES, 'pending']).optional(),
  remoteId: xSavedRemoteIdSchema.optional(),
  before: xSavedBeforeSchema.optional(),
}).strict();
export const xSavedAddSchema = z.object({ url: z.string().trim().min(1).max(2_000) }).strict();
export const xSavedUpdateSchema = z.object({
  state: z.enum(X_SAVED_STATES).optional(),
  note: z.string().max(2_000).optional(),
}).strict().refine((value) => value.state !== undefined || value.note !== undefined, 'state or note is required');
export const xSavedExternalVideoSchema = z.object({
  provider: z.literal('youtube'),
  url: z.string().regex(/^https:\/\/www\.youtube\.com\/watch\?v=[A-Za-z0-9_-]{11}$/),
}).strict();

export const xSavedActionSchema = z.object({
  action: z.enum(X_SAVED_ACTIONS),
  note: z.string().max(500).optional(),
  boardId: z.string().regex(/^mb-[A-Za-z0-9-]{1,80}$/).optional(),
  boardName: z.string().trim().min(1).max(120).optional(),
}).strict();
// A style study's structured result. The render id must also resolve in Video Gen history (checked by the service).
export const xSavedStudyIdSchema = z.string().uuid('must be a style study id');
export const xSavedStudyResultSchema = z.object({
  prompt: z.string().trim().min(1).max(2_000),
  videoHistoryId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/, 'must be a Video Gen history id'),
}).strict();
