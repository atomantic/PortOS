/** Zod schemas for X accounts, local drafts, reviews, browser handoffs, and the saved-post (likes and bookmarks) watch. */

import { z } from './schema/index.js';
import { instantSchema } from './sharedSchemas.js';
import { X_REFERENCE_AGE, X_REFERENCE_RELEVANCE, X_SAVED_ACTIONS, X_SAVED_INTERVALS, X_SAVED_REPLY_LIKE_MODES, X_SAVED_SOURCES, X_SAVED_STATES, X_SAVED_TRIAGE_MODES } from './xSavedPosts.js';

export const xIdSchema = z.string().uuid();
const username = z.preprocess((value) => typeof value === 'string' ? value.trim().replace(/^@/, '') : value, z.string().regex(/^[A-Za-z0-9_]{1,15}$/, 'must be an X username'));
export const xAccountSchema = z.object({
  label: z.string().trim().min(1).max(120),
  username,
  enabled: z.boolean().optional(),
  notes: z.string().max(4_000).optional(),
}).strict();
export const xAccountUpdateSchema = xAccountSchema.partial();

const xObservationMetricSchema = z.number().int().min(0).max(2_147_483_647).nullable().optional();
export const xObservationSchema = z.object({
  remoteId: z.string().regex(/^\d{1,25}$/),
  observedAt: instantSchema,
  impressions: xObservationMetricSchema,
  replies: xObservationMetricSchema,
  reposts: xObservationMetricSchema,
  bookmarks: xObservationMetricSchema,
}).strict().refine(value => [value.impressions, value.replies, value.reposts, value.bookmarks].some(metric => metric != null), 'Enter at least one observed count');

export const X_DRAFT_MAX_IMAGES = 4;
export const X_DRAFT_ALT_TEXT_MAX = 1_000;
const X_DRAFT_MAX_VIDEOS = 1;
export const X_DRAFT_IMAGE_EXTENSIONS = Object.freeze(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
export const X_DRAFT_VIDEO_EXTENSIONS = Object.freeze(['.mp4', '.m4v', '.mov', '.webm']);
const VIDEO_HISTORY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const hasSupportedImageExtension = (filename) => {
  const lower = filename.toLowerCase();
  return X_DRAFT_IMAGE_EXTENSIONS.some((ext) => lower.endsWith(ext) && lower.length > ext.length);
};

const xDraftBodySchema = z.string().trim().min(1).max(4_000).refine((body) => !body.includes('\0'), 'must not contain null characters');

const xDraftTagSchema = z.preprocess(
  (value) => {
    if (value === null || value === undefined || typeof value !== 'string') return value;
    const trimmed = value.trim();
    return trimmed.length === 0 ? null : trimmed;
  },
  z.string().max(80).refine((tag) => !tag.includes('\0'), 'must not contain null characters').nullable().optional(),
);

const X_STATUS_URL_CAPTURE = /^https:\/\/(?:x|twitter)\.com\/(?:(?:[A-Za-z0-9_]{1,15}|i)\/)?status\/(\d{1,25})(?:[/?#].*)?$/i;

const xPublishedRemoteIdSchema = z.preprocess(
  (value) => {
    if (value === null || value === undefined) return value;
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    if (!trimmed) return null;
    const urlMatch = X_STATUS_URL_CAPTURE.exec(trimmed);
    return urlMatch ? urlMatch[1] : trimmed;
  },
  z.string().regex(/^\d{1,25}$/, 'must be an X post ID or status URL').nullable(),
);

export const xDraftLinkSchema = z.object({
  publishedRemoteId: xPublishedRemoteIdSchema,
}).strict();

const xDraftAttachmentRefSchema = z.object({
  kind: z.enum(['image', 'video']),
  ref: z.string().trim().min(1).max(256),
  altText: z.string().trim().max(X_DRAFT_ALT_TEXT_MAX).refine((text) => !text.includes('\0'), 'must not contain null characters').optional(),
}).strict().superRefine((value, ctx) => {
  if (value.ref === '.' || value.ref === '..' || value.ref.includes('/') || value.ref.includes('\\') || value.ref.includes(':') || value.ref.includes('\0')) {
    ctx.addIssue({ code: 'custom', path: ['ref'], message: 'must be a local PortOS media reference, not a path or URL' });
    return;
  }
  if (value.kind === 'image' && !hasSupportedImageExtension(value.ref)) {
    ctx.addIssue({ code: 'custom', path: ['ref'], message: 'must reference a supported PNG, JPEG, WebP, or GIF gallery image' });
  }
  if (value.kind === 'video' && value.altText) {
    ctx.addIssue({ code: 'custom', path: ['altText'], message: 'alt text is supported on image attachments only' });
  }
  if (value.kind === 'video' && !VIDEO_HISTORY_ID_PATTERN.test(value.ref)) {
    ctx.addIssue({ code: 'custom', path: ['ref'], message: 'must reference a PortOS video history ID' });
  }
});

const xDraftAttachmentsSchema = z.array(xDraftAttachmentRefSchema).max(X_DRAFT_MAX_IMAGES).superRefine((items, ctx) => {
  const seen = new Set();
  let videos = 0;
  let images = 0;
  items.forEach((item, index) => {
    const key = `${item.kind}:${item.ref}`;
    if (seen.has(key)) {
      ctx.addIssue({ code: 'custom', path: [index], message: 'duplicate media attachment' });
    }
    seen.add(key);
    if (item.kind === 'video') videos += 1;
    else images += 1;
  });
  if (videos > X_DRAFT_MAX_VIDEOS) {
    ctx.addIssue({ code: 'custom', message: 'An X draft can attach at most 1 video' });
  }
  if (videos > 0 && images > 0) {
    ctx.addIssue({ code: 'custom', message: 'An X draft cannot mix images and a video' });
  }
});

export const xDraftUpdateSchema = z.object({
  body: xDraftBodySchema.optional(),
  attachments: xDraftAttachmentsSchema.optional(),
  pillar: xDraftTagSchema,
  format: xDraftTagSchema,
  hookType: xDraftTagSchema,
}).strict().refine(
  (value) => value.body !== undefined || value.attachments !== undefined || value.pillar !== undefined || value.format !== undefined || value.hookType !== undefined,
  'body, attachments, or a tag field is required',
);

export const xDraftCreateSchema = z.object({
  accountId: xIdSchema,
  body: xDraftBodySchema,
  attachments: xDraftAttachmentsSchema.optional(),
  pillar: xDraftTagSchema,
  format: xDraftTagSchema,
  hookType: xDraftTagSchema,
}).strict();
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
  replyLikes: z.enum(X_SAVED_REPLY_LIKE_MODES).optional(),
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
  q: z.string().trim().min(1).max(200).optional(),
  media: z.enum(['video', 'images', 'software']).optional(),
  source: z.enum(['like', 'bookmark', 'manual']).optional(),
  reference: z.enum(['any', ...X_REFERENCE_RELEVANCE]).optional(),
  ageBand: z.enum(X_REFERENCE_AGE).optional(),
  minRatio: z.enum(['1', '5', '10']).optional(),
}).strict();
export const xSavedAddSchema = z.object({ url: z.string().trim().min(1).max(2_000) }).strict();
const xCreatorReferenceSchema = z.object({
  relevance: z.enum(X_REFERENCE_RELEVANCE),
  note: z.string().trim().max(1000).refine(value => !value.includes('\0'), 'must not contain null characters'),
  source: z.enum(['x-public', 'other-public']),
  approximate: z.boolean(),
  views: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  followers: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  publishedAt: instantSchema.nullable(),
  observedAt: instantSchema.nullable(),
}).strict().refine(value => value.publishedAt === null || value.observedAt === null || Date.parse(value.publishedAt) <= Date.parse(value.observedAt),
  'Publication cannot be after observation');

export const xSavedUpdateSchema = z.object({
  state: z.enum(X_SAVED_STATES).optional(),
  note: z.string().max(2_000).optional(),
  creatorReference: xCreatorReferenceSchema.nullable().optional(),
}).strict().refine((value) => value.creatorReference !== undefined
  ? value.state === undefined && value.note === undefined
  : value.state !== undefined || value.note !== undefined, 'Update the creator reference or triage state and note separately');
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
