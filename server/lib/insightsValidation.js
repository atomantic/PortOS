/** Zod schemas for insight refreshes and weekly goal scorecards. */

import { z } from './schema/index.js';
import { calendarDateSchema } from './sharedSchemas.js';
import { providerRefSchema } from './zodCompat.js';

export const insightRefreshSchema = z.object({
  providerId: providerRefSchema.optional(),
  model: z.string().optional()
});

// Goal effectiveness scorecard (#2157).
export const scorecardComputeSchema = z.object({
  weekStart: calendarDateSchema.optional()
});

export const scorecardSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  provider: providerRefSchema.nullable().optional(),
  model: z.string().nullable().optional(),
  feedBrainDigest: z.boolean().optional(),
  weekStartsOn: z.number().int().min(1).max(7).optional()
});

// Per-goal mapping overrides: { [goalId]: { keywords?, personIds?, subcalendarIds?, enabled? } }.
const scorecardRuleOverrideSchema = z.object({
  keywords: z.array(z.string()).optional(),
  personIds: z.array(z.string()).optional(),
  subcalendarIds: z.array(z.string()).optional(),
  enabled: z.boolean().optional()
});
export const scorecardRulesSchema = z.record(z.string(), scorecardRuleOverrideSchema);

// Optional Stitch Loop reporting of the PortOS Metrics report. The id shape
// mirrors STITCH_WORKSPACE_ID_PATTERN in server/services/portosMetrics/stitchReporting.js;
// null clears the workspace.
const stitchWorkspaceIdSchema = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/, 'Workspace id has letters, numbers, - or _ only');
export const stitchWorkspaceSchema = z.union([
  z.object({ workspaceId: stitchWorkspaceIdSchema.nullable() }).strict(),
  z.object({ reportingEnabled: z.literal(true), expectedWorkspaceId: stitchWorkspaceIdSchema }).strict(),
  z.object({ reportingEnabled: z.literal(false) }).strict(),
]);

export const stitchSendSchema = z.object({
  dryRun: z.boolean().optional(),
}).strict();

export const stitchLoginSchema = z.object({}).strict();
