/** Request schemas for the Jira routes (`/api/jira`). */
import { z } from './schema/index.js';
import { calendarDateSchema } from './sharedSchemas.js';

// Scalar-only query strings (Express turns a repeated key into an array); values keep the services' own handling.
export const boardColumnsQuerySchema = z.object({ boardId: z.string().optional() });
export const epicSearchQuerySchema = z.object({ q: z.string().optional() });
export const reportListQuerySchema = z.object({ appId: z.string().optional() });

export const jiraCommentSchema = z.object({ comment: z.string().min(1).max(32768) });
export const jiraTransitionSchema = z.object({
  transitionId: z.union([z.string().min(1).max(64), z.number().int()])
});

const customFieldIdSchema = z.union([z.literal(''), z.string().regex(/^customfield_\d+$/, 'Use a field id such as customfield_10101')]);

export const jiraInstanceSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  baseUrl: z.string().url(),
  email: z.string().email(),
  apiToken: z.string().min(1).optional(),
  // 'create' refuses an id that already exists (409); 'update' (the default,
  // so existing API callers keep upsert behaviour) edits or creates it.
  mode: z.enum(['create', 'update']).default('update'),
  // Absent keeps the stored value; an empty field id resets that field to its default.
  customFields: z.object({
    epic: customFieldIdSchema.optional(),
    storyPoints: customFieldIdSchema.optional(),
  }).optional(),
  allowSelfSigned: z.boolean().optional(),
});

export const jiraTicketCreateSchema = z.object({
  projectKey: z.string().min(1),
  summary: z.string().min(1),
  description: z.string().optional(),
  issueType: z.string().optional(),
  priority: z.string().optional(),
  labels: z.array(z.string()).optional(),
  epicKey: z.string().optional(),
  sprintId: z.union([z.string(), z.number()]).optional(),
  storyPoints: z.number().optional(),
  assignee: z.string().optional(),
  components: z.array(z.string()).optional(),
  customFields: z.record(z.unknown()).optional(),
}).passthrough();

// An update accepts every create key EXCEPT the two that name nothing writable on
// an existing issue: a ticket cannot change project, and sprint membership moves
// through POST /sprints/:sprintId/issues. Advertising them would accept a write
// the service then silently drops and still answers 200.
// An update also takes JIRA-shaped `priority`/`components` values (`{ name }`, `{ id }`).
const jiraRefSchema = z.record(z.unknown());
export const jiraTicketUpdateSchema = jiraTicketCreateSchema.partial().omit({ projectKey: true, sprintId: true }).extend({
  priority: z.union([z.string(), jiraRefSchema]).optional(),
  components: z.array(z.union([z.string(), jiraRefSchema])).optional(),
});

// A write with an empty list is a no-op request, not a valid one — reject it at
// the edge rather than issuing a JIRA call that changes nothing.
const nonEmptyStringList = z.array(z.string().min(1)).min(1);

export const jiraLabelsSchema = z.object({ labels: nonEmptyStringList });
export const jiraSprintIssuesSchema = z.object({ issueKeys: nonEmptyStringList });

const appIdSchema = z.string().regex(/^[A-Za-z0-9._-]+$/, 'appId contains invalid characters');

export const reportParamsSchema = z.object({
  appId: appIdSchema,
  date: calendarDateSchema
});

export const generateReportSchema = z.object({
  appId: appIdSchema.optional()
});
