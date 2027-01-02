// Zod schemas for the message inbox, accounts, drafts, sync, actions, and token providers.

import { z } from './schema/index.js';
import { listViewSchema } from './queryValidation.js';
import { isValidComposePattern, MESSAGE_COMPOSE_PATTERN_DEFAULTS } from './messageSelectorDefaults.js';
import { isSingleLineEmailHeader } from './messageReplySubject.js';
import { MESSAGE_ACCOUNT_TYPES, MESSAGE_TRIAGE_FILTERS, SLACK_APP_TOKEN_PATTERN, SLACK_CHANNEL_ID_PATTERN, SLACK_CHANNEL_SELECTION_LIMIT } from './messageTransport.js';

// Express turns a repeated `?k=a&k=b` into an array; every field must be scalar
// before any cache read (#13150). Value leniency (bad/absent limit) stays in parsePagination.
export const messageInboxQuerySchema = z.object({
  accountId: z.string().optional(),
  search: z.string().optional(),
  summary: z.string().optional(),
  view: listViewSchema.optional(),
  triage: z.enum(MESSAGE_TRIAGE_FILTERS).optional(),
  limit: z.string().optional(),
  offset: z.string().optional()
});

export const messageParamsSchema = z.object({
  accountId: z.string().guid(),
  messageId: z.string().min(1)
});

export const MESSAGE_TOKEN_PROVIDERS = ['outlook', 'teams'];
export const messageSyncBodySchema = z.object({ mode: z.enum(['unread', 'full']).optional() });
export const messageFetchFullBodySchema = z.object({ force: z.boolean().default(false) });
export const messageActionBodySchema = z.object({ action: z.enum(['archive', 'delete']) });
export const newsletterScanSchema = z.object({ accountId: z.string().guid() });
export const newsletterListSchema = z.object({ accountId: z.string().guid(), listKey: z.string().min(1).max(600) });
export const newsletterUnsubscribeSchema = newsletterListSchema.extend({
  messageId: z.string().min(1).max(200),
  previousRequestId: z.string().guid().nullish(),
});
export const newsletterClearSchema = newsletterListSchema.extend({
  action: z.enum(['archive', 'trash']),
  messageIds: z.array(z.string().min(1).max(200)).min(1).max(10_000),
});
export const newsletterDismissRecordSchema = newsletterListSchema.extend({
  requestId: z.string().guid(),
});
export const newsletterDismissSchema = z.union([
  newsletterDismissRecordSchema,
  z.object({
    records: z.array(newsletterDismissRecordSchema).min(1).max(1000),
  }),
]);
export const messageTokenProviderBodySchema = z.object({ provider: z.enum(MESSAGE_TOKEN_PROVIDERS).optional() });

const slackAppProfileSchema = z.string().trim().regex(/^[a-zA-Z0-9_-]{1,40}$/);
const slackChannelsSchema = z.array(z.string().regex(SLACK_CHANNEL_ID_PATTERN)).max(SLACK_CHANNEL_SELECTION_LIMIT);

const slackAppSchema = z.object({
  name: slackAppProfileSchema,
  clientId: z.string().regex(/^\d+\.\d+$/),
  clientSecret: z.string().regex(/^[a-f\d]{32}$/i),
}).strict();

const slackAppsSchema = z.array(slackAppSchema).min(1).max(20).refine(apps =>
  new Set(apps.map(app => app.name)).size === apps.length
  && new Set(apps.map(app => app.clientId)).size === apps.length);

export function parseSlackApps(value) {
  try {
    return slackAppsSchema.safeParse(JSON.parse(value)).data ?? [];
  } catch {
    return [];
  }
}

// One step of pairing a bridge account (#22244). Values are login secrets: never logged or echoed.
export const messageBridgePairBodySchema = z.discriminatedUnion('step', [
  z.object({
    step: z.literal('start'),
    phone: z.string().trim().regex(/^\+?[0-9 ()-]{6,24}$/, 'Enter the phone number in international format, like +15551234567')
      .transform(value => value.replace(/[ ()-]/g, '')),
  }).strict(),
  z.object({ step: z.literal('qr') }).strict(),
  z.object({ step: z.literal('finish') }).strict(),
  z.object({ step: z.literal('code'), code: z.string().trim().regex(/^[0-9]{4,8}$/, 'Enter the numeric login code') }).strict(),
  z.object({ step: z.literal('password'), password: z.string().min(1).max(256) }).strict(),
  z.object({
    step: z.literal('slack-start'),
    origin: z.string().max(512),
    profile: slackAppProfileSchema.default('default'),
    appToken: z.string().trim().regex(SLACK_APP_TOKEN_PATTERN, 'Enter the app-level token from Slack.'),
  }).strict(),
  z.object({
    step: z.literal('slack-callback'),
    origin: z.string().max(512),
    code: z.string().regex(/^[a-zA-Z0-9._-]{1,512}$/),
    state: z.string().regex(/^[a-zA-Z0-9_-]{32}$/),
  }).strict(),
]);

export const createAccountSchema = z.object({
  name: z.string().min(1),
  type: z.enum(MESSAGE_ACCOUNT_TYPES),
  email: z.union([z.string().email(), z.literal('')]).optional().default(''),
  syncConfig: z.object({
    maxMessages: z.number().int().positive().optional(),
    // Per-account reply-detection ingestion (Gmail sent mail → timeline). #2796.
    ingestSent: z.boolean().optional()
  }).optional()
});

export const updateAccountSchema = z.object({
  name: z.string().min(1).optional(),
  email: z.union([z.string().email(), z.literal('')]).optional(),
  enabled: z.boolean().optional(),
  // Gmail send-as aliases (#2831). Server-populated on sync, not typically set by the
  // client; accepted here for schema parity so a round-tripped account payload validates.
  sendAsAliases: z.array(z.string()).optional(),
  syncConfig: z.object({
    maxMessages: z.number().int().positive().optional(),
    slackChannelIds: slackChannelsSchema.optional(),
    // Per-account reply-detection ingestion (Gmail sent mail → timeline). #2796.
    ingestSent: z.boolean().optional()
  }).optional()
});

const draftHeaderSchema = z.string().refine(isSingleLineEmailHeader, 'Use a single line without NUL characters.');

export const createDraftSchema = z.object({
  accountId: z.string().guid(),
  replyToMessageId: z.string().nullish(),
  threadId: z.string().nullish(),
  to: z.array(draftHeaderSchema).optional().default([]),
  cc: z.array(draftHeaderSchema).optional().default([]),
  subject: draftHeaderSchema.optional().default(''),
  body: z.string().optional().default(''),
  generatedBy: z.enum(['ai', 'manual']).optional().default('manual'),
  sendVia: z.enum(['api', 'playwright', 'bridge']).optional()
});

export const updateDraftSchema = z.object({
  to: z.array(draftHeaderSchema).optional(),
  cc: z.array(draftHeaderSchema).optional(),
  subject: draftHeaderSchema.optional(),
  body: z.string().optional(),
  status: z.enum(['draft', 'pending_review', 'approved']).optional()
});

export const bridgeDraftAddressingSchema = z.object({
  to: z.never().optional(),
  cc: z.never().optional(),
  subject: z.never().optional()
});

export const approveDraftSchema = z.object({
  chatId: z.string().min(1).optional()
});

export const scheduleDraftSchema = z.object({
  sendAt: z.string().datetime({ offset: true }).transform(value => new Date(value).toISOString())
});

export const reconcileDraftSchema = z.object({
  attemptId: z.string().guid(),
  outcome: z.enum(['sent', 'not_sent'])
});

export const generateDraftSchema = z.object({
  accountId: z.string().guid(),
  replyToMessageId: z.string().trim().min(1),
  threadId: z.string().nullish(),
  context: z.string().optional().default(''),
  instructions: z.string().optional().default(''),
  useVoice: z.boolean().optional()
});

export const evaluateMessagesSchema = z.object({
  accountId: z.string().guid().optional(),
  messageIds: z.array(z.string().trim().min(1).max(1024)).min(1).max(100).optional()
});

export const updateSelectorsSchema = z.object({
  selectors: z.record(z.string()).superRefine((selectors, ctx) => {
    for (const key of Object.keys(MESSAGE_COMPOSE_PATTERN_DEFAULTS)) {
      if (Object.hasOwn(selectors, key) && !isValidComposePattern(selectors[key])) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'Enter a valid regular expression.' });
      }
    }
  })
});

export const draftListQuerySchema = z.object({ accountId: z.string().optional(), status: z.string().optional() });

export const testTokenQuerySchema = z.object({ top: z.string().optional() });
