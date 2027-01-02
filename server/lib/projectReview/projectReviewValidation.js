/**
 * Zod schemas for the director review routes: start a run, the agent's report or a session's suggestions, a finding decision and apply-with-agent.
 */

import { z } from '../schema/index.js';
import { shotFinishingSchema, shotTextPatchSchema } from '../film/shotEffectsValidation.js';
import { musicVideoShotCodePathSchema } from '../musicVideo/routeValidation/shotCode.js';
import {
  DIRECTOR_REVIEW_KINDS, DIRECTOR_REVIEW_MODES, FINDING_AREAS, FINDING_SEVERITIES, MAX_REVIEW_CHANGES, MAX_REVIEW_FINDINGS,
  MAX_REVIEW_LINKS, SHOT_TEXT_FIELDS,
} from './projectReviewRecords.js';
import { SHOT_SETTING_FIELDS } from './shotSettingFields.js';

const directorReviewKindSchema = z.enum(DIRECTOR_REVIEW_KINDS);
export const directorReviewParamsSchema = z.object({
  kind: directorReviewKindSchema,
  targetId: z.string().trim().min(1).max(128),
}).strict();

export const directorReviewIdSchema = z.string().regex(/^prv-[0-9a-f-]{36}$/, 'Invalid review id');
export const findingIdSchema = z.string().regex(/^f\d{1,3}$/, 'Invalid finding id');

const sceneId = z.string().trim().min(1).max(80);
const modelPick = {
  // Empty means the active provider and its own default model and effort.
  providerId: z.string().trim().max(256).optional(),
  model: z.string().trim().max(256).optional(),
  effort: z.string().trim().max(32).optional(),
};

export const startDirectorReviewSchema = z.object({
  mode: z.enum(DIRECTOR_REVIEW_MODES),
  note: z.string().trim().max(2000).optional(),
  // Only the code that draws a Music Video's shots, or one shot's. Left out, the whole project.
  scope: z.object({ type: z.literal('code'), sceneId: sceneId.optional() }).strict().optional(),
  ...modelPick,
}).strict();

export const applyFindingsWithAgentSchema = z.object({
  findingIds: z.array(z.string().trim().min(1).max(16)).min(1).max(MAX_REVIEW_FINDINGS),
  note: z.string().trim().max(2000).optional(),
  ...modelPick,
}).strict();

export const decideFindingSchema = z.object({
  decision: z.enum(['accept', 'dismiss', 'reopen']),
}).strict();

const directEdits = [
  z.object({ type: z.literal('shot-text'), sceneId, field: z.enum(SHOT_TEXT_FIELDS), value: z.string().trim().min(1).max(8000) }).strict(),
  z.object({ type: z.literal('retime-shot'), sceneId, startSec: z.number().min(0).max(36000), endSec: z.number().min(0).max(36000) }).strict()
    .refine((edit) => edit.endSec > edit.startSec, { message: 'endSec must be after startSec', path: ['endSec'] }),
  z.object({ type: z.literal('remove-shot'), sceneId }).strict(),
  z.object({ type: z.literal('reorder-shots'), sceneIds: z.array(sceneId).min(2).max(2000) }).strict(),
  z.object({ type: z.literal('script-replace'), find: z.string().min(1).max(8000), replace: z.string().max(8000) }).strict(),
  z.object({ type: z.literal('code-replace'), path: musicVideoShotCodePathSchema, find: z.string().min(1).max(8000), replace: z.string().max(8000) }).strict(),
];

// The finishing save's fields and ranges, as its PATCH takes them: null clears one and `textEffect` is merged into the saved
// text. A title design is left out: it is code, which the director could not judge on the card.
const shotSettingsEdit = z.object({
  type: z.literal('shot-settings'),
  shotId: z.string().trim().min(1).max(128),
  set: shotFinishingSchema.pick(Object.fromEntries(SHOT_SETTING_FIELDS.map((field) => [field, true])))
    .extend({ textEffect: shotTextPatchSchema.omit({ design: true }).nullable().optional() })
    .refine((set) => Object.keys(set).length > 0, 'Send at least one setting'),
}).strict();

const findingSchema = (edits) => z.object({
  area: z.enum(FINDING_AREAS),
  severity: z.enum(FINDING_SEVERITIES),
  title: z.string().trim().min(1).max(160),
  detail: z.string().trim().max(1500).optional(),
  recommendation: z.string().trim().min(1).max(1500),
  // Which shot, scene or moment it is about, in the project's own words ("Shot 12", "0:42-0:48"), or a code file and line.
  where: z.string().trim().max(200).optional(),
  edit: z.discriminatedUnion('type', edits).optional(),
}).strict();

const linkSchema = z.object({
  kind: z.enum(['issue', 'pull-request', 'page']),
  url: z.string().trim().url().max(500).refine((url) => /^https?:\/\//.test(url), 'Links must be http(s)'),
  title: z.string().trim().max(200).optional(),
}).strict();

const reportSchema = (edits) => z.object({
  summary: z.string().trim().max(4000).optional(),
  findings: z.array(findingSchema(edits)).max(MAX_REVIEW_FINDINGS).optional(),
  changes: z.array(z.object({
    title: z.string().trim().min(1).max(200),
    detail: z.string().trim().max(1500).optional(),
  }).strict()).max(MAX_REVIEW_CHANGES).optional(),
  links: z.array(linkSchema).max(MAX_REVIEW_LINKS).optional(),
  // An action run handed findings reports each one's outcome.
  findingResults: z.array(z.object({
    id: z.string().trim().min(1).max(16),
    status: z.enum(['applied', 'skipped']),
    note: z.string().trim().max(500).optional(),
  }).strict()).max(MAX_REVIEW_FINDINGS).optional(),
}).strict();

/** The agent's report, per project kind. */
export const directorReviewReportSchemas = Object.freeze({
  'music-video': reportSchema(directEdits),
  film: reportSchema([...directEdits, shotSettingsEdit]),
});

/** What a session outside any run may file: the findings of a report, and nothing it could claim to have done. */
export const sessionReviewSchemas = Object.freeze(Object.fromEntries(
  Object.entries(directorReviewReportSchemas).map(([kind, schema]) => [kind, schema.pick({ summary: true, findings: true })]),
));
