/**
 * Zod schemas for managed-app records, app integrations (Jira, DataDog), app task-type overrides and app icons.
 *
 * Moved out of the retired catch-all validation.js (#16828); the route family that consumes these schemas imports this module directly.
 */

import { z } from './schema/index.js';
import { validateAppLifecycleCommand, validateEditorCommand } from './commandSecurity.js';
import { APP_SANDBOX_MODES } from './apps/sandboxRules.js';
import { APP_FEATURE_IDS } from './instanceFeatureRegistry.js';
import { emptyToUndefined, presetProviderIdSchema, partialWithoutDefaults } from './zodCompat.js';
import { findCronExpressionError } from './cronValidation.js';
import { INTERVAL_TYPES, decodeIntervalType, isCronExpression, isKnownIntervalType } from './cos/scheduleCadence.js';
import { sanitizeTaskMetadata } from './cos/cosTaskMetadata.js';
import { CONTRIBUTION_MODES, MERGE_METHODS, TASK_PR_COMPLETION_VALUES } from './prDisposition.js';
import { WORK_TRACKERS } from './workTracker.js';
import { MAX_PR_REVIEWER_AUTHORS, isPrReviewerLogin, prReviewerLoginKey } from './prReviewerAuthors.js';
import { nullishString } from './sharedSchemas.js';
import { XCODE_SCRIPT_NAMES } from './xcodeScriptNames.js';
import {
  FEATURE_PRIORITY_MAX_ENTRIES, FEATURE_PRIORITY_MAX_LABEL, FEATURE_PRIORITY_MAX_NOTE, FEATURE_PRIORITY_MAX_PATH, FEATURE_PRIORITY_MAX_PATHS,
  auditPathConflict, hasUnsafePromptChar,
} from './appFeaturePriorityRules.js';

// These strings are written into audit prompts, so they must be prompt-safe (see appFeaturePriorityRules.js).
const promptSafeText = (max) => z.string().trim().min(1).max(max)
  .refine((value) => !hasUnsafePromptChar(value), { message: 'must not contain control characters, quotes or backticks' });

// Hand-written path priority for one slice of a managed app. P1 is the default for every path no entry names.
const appFeaturePrioritySchema = z.object({
  id: z.string().trim().min(1).max(64),
  label: promptSafeText(FEATURE_PRIORITY_MAX_LABEL),
  paths: z.array(promptSafeText(FEATURE_PRIORITY_MAX_PATH)).min(1).max(FEATURE_PRIORITY_MAX_PATHS),
  priority: z.enum(['P0', 'P1', 'P2', 'P3']),
  note: z.string().trim().max(FEATURE_PRIORITY_MAX_NOTE).optional(),
});

const appFeaturePrioritiesSchema = z.array(appFeaturePrioritySchema).max(FEATURE_PRIORITY_MAX_ENTRIES)
  .refine((entries) => new Set(entries.map((entry) => entry.id)).size === entries.length, { message: 'Feature priority ids must be unique' })
  .superRefine((entries, ctx) => {
    const message = auditPathConflict(entries);
    if (message) ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  });

const processCwdSchema = z.string().trim().min(1).max(200)
  .refine((value) => !/[\u0000\r\n]/.test(value), { message: 'cwd must not contain control characters or line breaks' })
  .refine((value) => !value.startsWith('/') && !value.startsWith('\\') && !/^[A-Za-z]:/.test(value), {
    message: 'cwd must be a relative path inside the repository',
  })
  .refine((value) => !value.split(/[\\/]+/).includes('..'), {
    message: 'cwd must not traverse outside the repository',
  });

const processCommandSchema = z.string().trim().min(1).max(500)
  .refine((value) => !/[\u0000\r\n]/.test(value), {
    message: 'command must not contain control characters or line breaks',
  });

const processEnvKeySchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Invalid environment variable name').max(100);
const processEnvValueSchema = z.union([z.string().max(1000), z.number().finite()]);
const processEnvSchema = z.record(processEnvKeySchema, processEnvValueSchema)
  .refine((env) => Object.keys(env).length <= 32, { message: 'At most 32 environment variables per process' });

export const processSchema = z.object({
  name: z.string().min(1),
  port: z.number().int().min(1).max(65535).nullable().optional(),
  // `ports` is an open-ended label→port map so app-specific keys derived from
  // *_PORT env vars (coinbaseIpc, geminiIpc, etc.) survive validation alongside
  // the well-known labels (api, ui, devUi, cdp, health).
  ports: z.record(z.number().int().min(1).max(65535)).optional(),
  description: z.string().optional(),
  // Optional PortOS-local process launch overrides for repositories that do not
  // carry an in-repo ecosystem.config (e.g. collaborator/upstream repos). Kept
  // operator-only on open reads (server/lib/apps/readAccess.js).
  cwd: processCwdSchema.optional(),
  command: processCommandSchema.optional(),
  env: processEnvSchema.optional(),
});

// JIRA integration config for apps
const jiraConfigSchema = z.object({
  enabled: z.boolean().default(false),
  instanceId: z.string().optional(),
  projectKey: z.string().optional(),
  boardId: z.string().optional(),
  issueType: z.string().optional().default('Task'),
  labels: z.array(z.string()).optional().default([]),
  assignee: z.string().optional(),
  epicKey: z.string().optional(),
  createPR: z.boolean().optional().default(true)
});

// DataDog integration config for apps
const datadogConfigSchema = z.object({
  enabled: z.boolean().default(false),
  instanceId: z.string().optional(),
  serviceName: z.string().optional(),
  environment: z.string().optional()
});

// Per-managed-app feature participation. An absent key or null means inherit
// the install-wide Settings > Features value; true/false is an app override.
// The app-level list intentionally excludes POST, which has no managed-app tab.
const appFeatureOverridesSchema = z.object(
  Object.fromEntries(APP_FEATURE_IDS.map((id) => [id, z.boolean().nullable().optional()]))
).strict();

// POST /api/datadog/instances. API keys may be empty when updating an
// existing instance because the route preserves the stored secret in that
// case.
export const datadogInstanceRequestSchema = z.object({
  // Preserve the exact key for updates. Older installs may have stored IDs
  // outside the current preferred length/whitespace convention, and changing
  // the lookup key here would make those instances impossible to edit.
  id: z.string().min(1),
  // 'create' refuses an id that already exists (409); 'update' (the default, so
  // existing API callers keep upsert behaviour) edits or creates it.
  mode: z.enum(['create', 'update']).default('update'),
  // Existing installs may have stored names longer than the current preferred
  // display length, and updates should not make those records uneditable.
  name: z.string().trim().min(1),
  site: z.string().trim().min(1).max(253),
  apiKey: z.string().max(512).optional(),
  appKey: z.string().max(512).optional(),
});

// POST /api/datadog/instances/:id/search-errors.
export const datadogSearchErrorsRequestSchema = z.object({
  serviceName: z.string().trim().min(1),
  environment: z.string().trim().optional(),
  fromTime: z.preprocess(emptyToUndefined, z.string().trim().refine(value => !Number.isNaN(Date.parse(value)), {
    message: 'fromTime must be a valid ISO 8601 date string',
  }).optional()),
});

// App schema for registration/update
// Workspace Context (#902) — the only input is an app id (the apps-registry
// key, or the fixed 'portos-default' baseline). Mirrors the apps-registry id
// shape: uuid-style ids plus the literal baseline id, so a hand-crafted path
// segment can't reach the service with a junk id.
export const workspaceContextParamsSchema = z.object({
  appId: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/, 'invalid app id')
});

const taskIntervalMsSchema = z.number().int().min(60_000);

const nativeLaunchSchema = z.object({
  label: z.string().trim().min(1).max(40),
  command: z.string().trim().min(1).max(500),
  processName: z.string().regex(/^[a-zA-Z0-9._-]+$/).max(120)
});

const lifecycleCommand = z.string().trim().min(1).max(500).refine(
  value => validateAppLifecycleCommand(value).valid,
  'Use one supported command with no shell operators'
);

export const appLifecycleSchema = z.object({
  start: lifecycleCommand,
  stop: lifecycleCommand,
  restart: lifecycleCommand,
  statusPort: z.number().int().min(1).max(65535),
  launchUrl: z.string().trim().max(2048).url().refine(value => {
    const url = URL.canParse(value) ? new URL(value) : null;
    return url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
  }, 'Enter an HTTP(S) URL without credentials').optional(),
});

// One per-app task-type override shape for PUT /api/apps/:id and
// PUT /api/apps/:id/task-types/:taskType. A cadence is null (inherit),
// 'on-demand', or a 5-field cron; retired names (rotation/daily/weekly/once/
// custom) are rewritten onto that model. Bare 'cron' and unknown strings are
// rejected (silently reading them as null/on-demand would drop the override).
// The cron walker returns null for a leap-day cron, which is still valid syntax (#6634).
function normalizeAppTaskInterval(interval, intervalMs) {
  if (isCronExpression(interval)) {
    const cronError = findCronExpressionError(interval);
    return cronError ? { error: `interval is invalid: ${cronError}` } : { value: interval.trim() };
  }
  if (interval === INTERVAL_TYPES.CRON || !isKnownIntervalType(interval)) {
    return { error: `interval must be '${INTERVAL_TYPES.ON_DEMAND}', a 5-field cron expression, or null` };
  }
  const decoded = decodeIntervalType(interval, { intervalMs });
  return { value: decoded.type === INTERVAL_TYPES.CRON ? decoded.cronExpression : INTERVAL_TYPES.ON_DEMAND };
}

const appTaskTypeOverrideFields = {
  enabled: z.boolean().optional(),
  interval: z.string().nullish(),
  // Per-app scheduling fields; nullable = "clear back to inherit/default".
  intervalMs: taskIntervalMsSchema.nullish(),
  // PRESET-ONLY: an app pin is read straight off `providers.json` by the task
  // walker, so a composite (`harness.method@service`) would name a record
  // that never exists there (#7564).
  providerId: z.union([z.literal(''), presetProviderIdSchema]).nullish(),
  model: nullishString,
  taskMetadata: z.record(z.string(), z.unknown()).nullish(),
};

// Normalizes interval and sanitizes taskMetadata so both routes persist the same shape.
const normalizeAppTaskTypeOverride = (value, ctx) => {
  const out = { ...value };
  if (typeof value.interval === 'string') {
    const result = normalizeAppTaskInterval(value.interval, value.intervalMs);
    if (result.error) {
      ctx.addIssue({ code: 'custom', path: ['interval'], message: result.error });
      return z.NEVER;
    }
    out.interval = result.value;
  }
  if (value.taskMetadata) {
    const clean = sanitizeTaskMetadata(value.taskMetadata);
    if (clean === null) {
      ctx.addIssue({ code: 'custom', path: ['taskMetadata'], message: 'Invalid taskMetadata: unrecognized keys or values' });
      return z.NEVER;
    }
    out.taskMetadata = clean;
  }
  return out;
};

const appTaskTypeOverrideSchema = z.object(appTaskTypeOverrideFields).transform(normalizeAppTaskTypeOverride);

export const appSchema = z.object({
  name: z.string().min(1).max(100),
  repoPath: z.string().min(1),
  companionRepoPaths: z.array(z.string().min(1)).max(8).optional(),
  type: z.string().optional().default('express'),
  uiPort: z.number().int().min(1).max(65535).nullable().optional(),
  devUiPort: z.number().int().min(1).max(65535).nullable().optional(),
  apiPort: z.number().int().min(1).max(65535).nullable().optional(),
  // Optional HTTPS port — set by the "Upgrade to TLS" action. When present,
  // the Launch button prefers `https://<host>:<tlsPort>/` over the plain
  // uiPort. See lib/tailscale-https.js for the helper apps use.
  tlsPort: z.number().int().min(1).max(65535).nullable().optional(),
  buildCommand: z.string().max(200).optional(),
  // Explicit lifecycle hook for managed-app updates. PortOS runs its own
  // update.sh/update.ps1; other apps must opt in instead of inheriting that
  // lifecycle from their package.json. Empty clears it.
  updateCommand: z.string().trim().max(500).optional(),
  lifecycle: appLifecycleSchema.nullable().optional(),
  uiUrl: z.string().url().optional(),
  startCommands: z.array(z.string()).optional(),
  pm2ProcessNames: z.array(z.string()).optional(),
  // Optional native/GUI action shown alongside the standard browser Launch.
  // Its PM2 process exits normally when the user closes the app window.
  nativeLaunch: nativeLaunchSchema.nullable().optional(),
  processes: z.array(processSchema).optional(), // Per-process port configs from ecosystem.config
  envFile: z.string().optional(),
  icon: z.string().nullable().optional(),
  appIconPath: z.string().nullable().optional(), // Absolute path to detected app icon image
  editorCommand: z.string().trim().max(64).refine(
    value => validateEditorCommand(value).valid,
    'Use an allowlisted editor name (optionally followed by ".") with no extra arguments'
  ).optional(),
  description: z.string().optional(),
  archived: z.boolean().optional(),
  pm2Home: z.string().optional(), // Custom PM2_HOME path for apps that run in their own PM2 instance
  disabledTaskTypes: z.array(z.string()).optional(), // Legacy: migrated to taskTypeOverrides
  taskTypeOverrides: z.record(appTaskTypeOverrideSchema).optional(), // Per-task overrides: { [taskType]: { enabled, interval, intervalMs, providerId, model, taskMetadata } }
  contributionMode: z.enum(CONTRIBUTION_MODES).optional(),
  // Where agents run this app's installs and tests. Null or unset follows the contribution mode (lib/apps/sandboxRules.js).
  sandbox: z.enum(APP_SANDBOX_MODES).nullable().optional(),
  // Existing repository labels PortOS should always attach when filing new
  // issues for this app (e.g. `conductor:skip` on a repo with an issue bridge).
  issueFilingLabels: z.array(
    z.string().trim().min(1).max(100)
      .refine(value => !/[\r\n\t"'`$\\]/.test(value), 'Label cannot contain quotes, backticks, variables, backslashes, or control characters')
  ).max(10).transform(values => {
    const seen = new Set();
    return values.filter(value => {
      const key = value.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }).optional(),
  // Opt-in for collaborator/upstream repos: create and attach PortOS's standard
  // category, severity, and dispatch labels when filing issues instead of the
  // body-only suggested-label format. Unset/false keeps shared repos label-safe.
  useStandardIssueLabels: z.boolean().optional(),
  defaultUseWorktree: z.boolean().optional(),
  defaultOpenPR: z.boolean().optional(),
  // Omitted inherits reviewed PortOS auto-merge for new tasks; PATCH must not
  // inject a default over an existing explicit draft/leave-open preference.
  defaultPrCompletion: z.enum(TASK_PR_COMPLETION_VALUES).optional(),
  mergeHandoffMinQueuedRuns: z.number().int().min(1).max(10000).nullable().optional(),
  // Agents enable GitHub native auto-merge once reviews pass. Unset = on for PortOS itself, off elsewhere (resolveUseAutoMerge).
  useAutoMerge: z.boolean().optional(),
  // Code-owner-blocked PRs (resolveAutoApprovePR / resolveAdminMerge). Unset = off everywhere, PortOS included.
  autoApprovePR: z.boolean().optional(),
  adminMerge: z.boolean().optional(),
  // Input only: apps.js binds each resulting policy to the resolved GitHub origin.
  prReviewerAuthors: z.array(z.string().max(80).refine(isPrReviewerLogin, 'Invalid GitHub username'))
    .max(MAX_PR_REVIEWER_AUTHORS).transform(values => [...new Set(values.map(prReviewerLoginKey))]).optional(),
  trustedIssueAuthors: z.array(z.string().max(80).refine(isPrReviewerLogin, 'Invalid GitHub username'))
    .max(MAX_PR_REVIEWER_AUTHORS).transform(values => [...new Set(values.map(prReviewerLoginKey))]).optional(),
  // Unset/false = off (default); true = land a `.quality.json` quality snapshot through an immediately-merged PR after each audit.
  publishQualitySnapshot: z.boolean().optional(),
  // Free-text deployment assumptions (who uses it, what runs beside the user)
  // every quality audit weighs reachability against. Empty clears it.
  deploymentModel: z.string().trim().max(2000).optional(),
  // Hand-written path priorities that scope this app's quality audits (see
  // resolveAuditPriorityScope). Optional local metadata: absent or [] means no scope.
  featurePriorities: appFeaturePrioritiesSchema.optional(),
  featureOverrides: appFeatureOverridesSchema.optional(),
  jira: jiraConfigSchema.optional().nullable(),
  datadog: datadogConfigSchema.optional().nullable(),
  // Where this app's autonomous work items live (single source per app).
  // 'auto' (default) resolves to a concrete tracker from the git origin host
  // — see server/lib/workTracker.js + the `claim-work` router in
  // cosTaskGenerator.js. WORK_TRACKERS is the single source of truth for the
  // value set.
  workTracker: z.enum(WORK_TRACKERS).optional(),
  // The `gh` account login PortOS authenticates AND commits as for this app's
  // repo — how one install drives repos belonging to several GitHub accounts.
  // Unset (the default) keeps the owner-match inference in services/forgeAuth.js
  // and leaves commit authorship to the machine's ambient git config; setting it
  // pins both the token and the GIT_AUTHOR/GIT_COMMITTER identity to that
  // account. Empty string clears the pin.
  forgeAccount: z.string().trim().max(120).optional(),
  // referenceRepos is INTENTIONALLY not part of the create/update API
  // surface. createApp() doesn't persist it and updateApp() (via the
  // omit() in appUpdateSchema) ignores it — the dedicated
  // /api/apps/:appId/reference-repos endpoints own the lifecycle so
  // server-managed fields (status, lastError, createdAt) can't be
  // clobbered through the generic apps API.
});

// Partial schema for updates. referenceRepos is intentionally absent
// from appSchema (see comment there) so it can't sneak in via PUT
// either — all ref CRUD goes through /api/apps/:appId/reference-repos.
export const appUpdateSchema = partialWithoutDefaults(appSchema);

export const appIconQuerySchema = z.object({
  size: z.enum(['64', '128', '256']).default('128').transform(Number),
});

// Jira issue key (ABC-123) or numeric id — the value is interpolated into upstream REST paths.
export const jiraTicketKeySchema = z.string().max(64).regex(/^([A-Za-z][A-Za-z0-9_]*-\d+|\d+)$/, 'Invalid Jira ticket id');

// Per-app task-type overrides (routes/apps/taskTypes.js)
export const appTaskTypeToggleBodySchema = z.object({ enabled: z.boolean() });
export const appTaskTypeOverrideBodySchema = z.object(appTaskTypeOverrideFields).transform(normalizeAppTaskTypeOverride).refine((body) => Object.values(body).some((value) => value !== undefined), {
  message: 'enabled (boolean), interval (string|null), intervalMs (number|null), providerId (string|null), model (string|null), or taskMetadata (object|null) required',
});

export const forgeAuthRefreshBodySchema = z.object({
  scopes: z.array(z.string().regex(/^[a-z][a-z0-9:_.-]*$/i)).min(1).max(8),
});

export const forgeAuthJobParamsSchema = z.object({ id: z.string().min(1), jobId: z.string().uuid() });

export const upstreamScreenAllowBodySchema = z.object({
  keys: z.array(z.string().regex(/^[a-f0-9]{32}$/)).min(1).max(5000),
}).strict();

export const pullRequestParamsSchema = z.object({
  number: z.coerce.number().int().positive(),
});

const contributionBoundedName = z.string().min(1).max(512);
export const upstreamContributionFollowUpSchema = z.object({
  headSha: z.string().length(40).regex(/^[a-f0-9]+$/i).toLowerCase(),
  headBranch: contributionBoundedName, baseBranch: contributionBoundedName,
  originRepo: contributionBoundedName, upstreamRepo: contributionBoundedName,
  originRepositoryId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  upstreamRepositoryId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
}).strict();

// The tab pins its displayed head; older callers may omit it. The merge
// service also keeps long-lived branches regardless of the requested deletion.
export const pullRequestMergeSchema = z.object({
  expectedPullRequestUrl: z.string().url().max(2048).optional(),
  method: z.enum(MERGE_METHODS).optional(),
  deleteBranch: z.boolean().optional(),
  expectedHeadSha: z.string().length(40).regex(/^[a-f0-9]+$/i).toLowerCase().optional(),
});

export const upgradeTlsSchema = z.object({
  tlsPort: z.number().int().min(1).max(65535),
  force: z.boolean().optional()
});

export const fixViteHostsSchema = z.object({
  mode: z.enum(['allow-all', 'ai']).default('allow-all'),
  host: z.string().trim().optional()
});

export const xcodeInstallScriptsSchema = z.object({
  scripts: z.array(z.enum(XCODE_SCRIPT_NAMES)).min(1).max(XCODE_SCRIPT_NAMES.length)
});

export const appRemovalQuerySchema = z.object({ acknowledgeWorktrees: z.enum(['true']).optional() });

export const upstreamContributionsQuerySchema = z.object({
  cursor: z.string().min(1).max(2048).optional(),
}).strict();


// Dedicated onboarding operations; a normal app edit cannot grant a network bind.
export const appOnboardingActionSchema = z.object({}).strict();
export const appOnboardingConfigureSchema = z.object({
  token: z.string().regex(/^[a-f0-9]{64}$/),
  reviewedExposure: z.literal(true),
}).strict();
export const appOnboardingPrSchema = z.object({
  destination: z.enum(['origin', 'upstream']),
}).strict();

// POST /api/apps/:id/setup — opt-in agent-driven local project setup.
export const appProjectSetupSchema = z.object({
  notes: z.preprocess(emptyToUndefined, z.string().trim().max(1000).optional()),
  providerId: z.preprocess(emptyToUndefined, presetProviderIdSchema.optional()),
  model: z.preprocess(emptyToUndefined, z.string().trim().max(200).optional()),
  startAfterSetup: z.boolean().optional().default(true),
});
