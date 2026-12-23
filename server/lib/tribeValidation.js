// Zod request schemas for the tribe routes.

import { paginationQuerySchema } from './queryValidation.js';
import { EARLIEST_ZONE_OFFSET_HOURS, LATEST_ZONE_OFFSET_HOURS } from './tribeCadence.js';
import { z } from './schema/index.js';
import { calendarDateSchema, instantSchema } from './sharedSchemas.js';
import { partialWithoutDefaults } from './zodCompat.js';

const ringSchema = z.enum(['support', 'core', 'tribe', 'village', 'external']);

const energySchema = z.enum(['nourishing', 'steady', 'complex', 'draining']);

export const personSchema = z.object({
  id: z.string().guid().optional(),
  name: z.string().min(1).max(200),
  relationship: z.string().max(200).optional().default(''),
  ring: ringSchema.optional().default('tribe'),
  cadenceDays: z.number().int().min(1).max(3650).optional(),
  lastContact: calendarDateSchema.nullable().optional(),
  channel: z.string().max(200).optional().default(''),
  energy: energySchema.optional().default('steady'),
  tags: z.array(z.string().max(80)).max(50).optional().default([]),
  // Known emails/handles used to auto-match calendar attendees / message
  // counterparts to this person (#2033). Service-side `normalizeEmails` lowercases
  // and de-duplicates; the UI splits its single-line input to an array like tags.
  emails: z.array(z.string().max(320)).max(100).optional().default([]),
  // Known phone handles used to auto-match iMessage/Signal counterparts to this
  // person (#2151). Service-side `normalizePhones` E.164-normalizes and
  // de-duplicates; the UI splits its single-line input to an array like tags.
  phones: z.array(z.string().max(40)).max(100).optional().default([]),
  nextMove: z.string().max(2000).optional().default(''),
  notes: z.string().max(10000).optional().default(''),
});

export const personUpdateSchema = partialWithoutDefaults(personSchema).extend({
  id: z.never().optional(),
});

const CLOCK_TOLERANCE_MS = 5 * 60_000;
const HOUR_MS = 3_600_000;
const dayAt = (ms) => new Date(ms).toISOString().slice(0, 10);

// A touchpoint already happened, and `localDate` is the sender's calendar day for
// it. The sender's zone need not be the configured one, so any day that some
// timezone has at that instant agrees.
function checkTouchpointTime({ happenedAt, localDate }, ctx) {
  const at = happenedAt === undefined ? Date.now() : Date.parse(happenedAt);
  if (at > Date.now() + CLOCK_TOLERANCE_MS) {
    ctx.addIssue({ code: 'custom', path: ['happenedAt'], message: 'happenedAt is in the future' });
  }
  if (localDate !== undefined
    && (localDate < dayAt(at + EARLIEST_ZONE_OFFSET_HOURS * HOUR_MS) || localDate > dayAt(at + LATEST_ZONE_OFFSET_HOURS * HOUR_MS))) {
    ctx.addIssue({ code: 'custom', path: ['localDate'], message: 'localDate is not the day of happenedAt' });
  }
}

export const touchpointListQuerySchema = paginationQuerySchema.extend({
  // `<happenedAt>_<id>` of the last row already loaded.
  before: z.string().refine((value) => {
    const [at, id, ...rest] = value.split('_');
    return !rest.length && instantSchema.safeParse(at).success && z.string().guid().safeParse(id).success;
  }, { message: 'Invalid cursor' }).optional(),
});

export const touchpointSchema = z.object({
  happenedAt: instantSchema.optional(),
  localDate: calendarDateSchema.optional(),
  channel: z.string().max(200).optional().default(''),
  summary: z.string().max(2000).optional().default(''),
  source: z.enum(['user', 'calendar', 'message', 'import']).optional().default('user'),
  calendarAccountId: z.string().max(200).nullable().optional(),
  calendarEventId: z.string().max(500).nullable().optional(),
  metadata: z.record(z.unknown()).optional().default({}),
}).superRefine(checkTouchpointTime);

// Edit of a logged touchpoint. `localDate` is the browser's calendar day for `happenedAt`.
export const touchpointUpdateSchema = z.object({
  happenedAt: instantSchema.optional(),
  localDate: calendarDateSchema.optional(),
  summary: z.string().max(2000).optional(),
}).refine((d) => d.happenedAt !== undefined || d.summary !== undefined, {
  message: 'Provide a summary or a date to change',
}).refine((d) => d.localDate === undefined || d.happenedAt !== undefined, {
  message: 'localDate needs happenedAt', path: ['localDate'],
}).superRefine(checkTouchpointTime);

export const memoryLinkSchema = z.object({
  memoryId: z.string().guid(),
  note: z.string().max(1000).optional().default(''),
});

// Outreach draft generation (#2158). The seed fields come from a detected
// unanswered thread; the LLM call happens only on this explicit POST (user action)
// per the AI-provider policy — never from the detection sweep.
export const outreachDraftSchema = z.object({
  personId: z.string().guid().nullable().optional(),
  source: z.string().max(60).nullable().optional(),
  // Message-account id (#2820) — scopes the email grounding query so a threadId
  // shared across accounts can't merge conversations. Optional/back-compat.
  accountId: z.string().max(200).nullable().optional(),
  threadId: z.string().max(500).nullable().optional(),
  chatGuid: z.string().max(500).nullable().optional(),
  conversationId: z.string().max(500).nullable().optional(),
  handle: z.string().max(320).nullable().optional(),
  lastInboundAt: z.string().datetime().nullable().optional(),
  instructions: z.string().max(2000).optional().default(''),
  useVoice: z.boolean().optional(),
}).refine(
  // Require a conversation key — without one, generateOutreachDraft would query
  // the whole timeline and draft a reply to an unrelated conversation.
  (d) => Boolean(d.threadId || d.chatGuid || d.conversationId || d.handle),
  { message: 'An outreach draft needs one of threadId, chatGuid, conversationId, or handle' },
);

export const listQuerySchema = paginationQuerySchema.extend({
  search: z.string().max(200).optional(),
  ring: ringSchema.or(z.literal('all')).optional(),
});

export const tribeGuidSchema = z.string().guid();
