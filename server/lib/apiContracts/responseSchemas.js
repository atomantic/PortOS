/**
 * Success-response schemas for the core control-plane HTTP operations.
 *
 * Each schema names only the fields its handler provably returns (read from the
 * route and the service it calls) and stays open to additions, because a
 * response may grow a field without breaking a reader. A field a handler can
 * omit is optional here, so a published `required` list is a promise a client
 * can rely on. The operation contracts in this folder publish these objects
 * through `shared.js#jsonResponse`; route tests parse real responses with the
 * same objects.
 */

import { z } from '../schema/index.js';

const open = (shape) => z.looseObject(shape);

export const successFlag = open({ success: z.boolean() });
export const okFlag = open({ ok: z.boolean() });

// --- Auth (`routes/auth.js`) -------------------------------------------------

export const authStatusResponse = open({ enabled: z.boolean() });
export const passwordRiskResponse = open({ enabled: z.boolean(), revision: z.string() });
export const whoamiResponse = open({ authenticated: z.boolean(), required: z.boolean() });
export const loginResponse = open({ authenticated: z.boolean() });
export const passwordStateResponse = open({ enabled: z.boolean() });
export const authSessionsResponse = open({
  sessions: z.array(open({ id: z.string(), label: z.string().nullable().optional(), expiresAt: z.number(), createdAt: z.number().optional(), current: z.boolean().optional() })),
  count: z.number(),
});
export const revokedSessionsResponse = open({ ok: z.boolean(), revoked: z.number() });
export const agentKeyStatusResponse = open({
  enabled: z.boolean(),
  authEnabled: z.boolean(),
  path: z.string().optional(),
  url: z.string().optional(),
  active: z.boolean(),
  expiresAt: z.number().nullable(),
});

// --- System (`routes/systemHealth.js`, `routes/shellBootstrap.js`) ----------

export const systemHealthResponse = open({
  status: z.literal('ok'),
  timestamp: z.string(),
  uptime: z.number(),
  hostname: z.string(),
  instanceId: z.string().nullable(),
  name: z.string(),
  authRequired: z.boolean(),
  scheme: z.enum(['http', 'https']),
});
export const buildIdentityResponse = open({
  commit: z.string().nullable(),
  shortCommit: z.string().nullable(),
  branch: z.string().nullable(),
  dirty: z.boolean().nullable(),
});
export const healthThresholdsResponse = open({
  memoryWarn: z.number(), memoryCritical: z.number(), diskWarn: z.number(), diskCritical: z.number(),
});
export const dismissedWarningResponse = open({ message: z.string(), dismissedAt: z.string() });
// A slice that failed to read is absent so its owner can recover through its own endpoint.
export const shellBootstrapResponse = open({
  settings: open({ theme: z.unknown().optional(), themeMode: z.unknown().optional(), themeEffects: z.unknown().optional(), timezone: z.unknown().optional(), instanceAppIcon: z.unknown().optional() }).optional(),
  selfInstance: open({ name: z.string().optional() }).optional(),
  activeProvider: open({
    id: z.string(),
    name: z.string().optional(),
    defaultModel: z.string().optional(),
    effort: z.string().optional(),
  }).optional(),
  passwordRisk: passwordRiskResponse.optional(),
  build: buildIdentityResponse.optional(),
});

// --- Settings (`routes/settings.js`) ----------------------------------------

export const settingsResponse = open({ theme: z.unknown().optional(), timezone: z.unknown().optional() });
export const instanceFeaturesResponse = open({ features: z.array(z.unknown()), groups: z.array(z.unknown()) });

// --- Notifications (`routes/notifications.js`) -------------------------------

export const notificationRecord = open({
  id: z.string(),
  type: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  priority: z.string().optional(),
  timestamp: z.string().optional(),
  link: z.string().nullable().optional(),
  read: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
/** A bare array, or the snapshot object when the caller asks for `includeCount`. */
export const notificationListResponse = z.union([
  z.array(notificationRecord),
  open({ notifications: z.array(notificationRecord), count: z.number() }),
]);
export const notificationCountResponse = open({ count: z.number() });
export const notificationChangeResponse = open({ success: z.boolean(), notification: notificationRecord });
export const notificationsReadAllResponse = open({ success: z.boolean(), updated: z.number() });
export const notificationsClearedResponse = open({ success: z.boolean(), cleared: z.number() });

// --- Apps (`routes/apps/crud.js`) --------------------------------------------

// Operator-only fields (paths, commands) are absent for a caller without host control.
export const appRecord = open({
  id: z.string(),
  name: z.string(),
  archived: z.boolean().optional(),
  type: z.string().optional(),
  icon: z.string().nullable().optional(),
  overallStatus: z.string().optional(),
  uiPort: z.number().nullable().optional(),
  apiPort: z.number().nullable().optional(),
});
export const appListResponse = z.array(appRecord);
export const appDetailResponse = appRecord.extend({
  degraded: z.boolean(),
  pm2Status: z.record(z.string(), z.unknown()),
  appVersion: z.string().nullable(),
  hasSubmodules: z.boolean(),
});

// --- Providers (`routes/providers/management.js`) ---------------------------

/** A provider as `presentProvider` sends it: the key is replaced by `hasApiKey` and secret env values are redacted. */
export const providerRecord = open({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  enabled: z.boolean().optional(),
  models: z.array(z.unknown()).optional(),
  defaultModel: z.string().nullable().optional(),
  hasApiKey: z.boolean(),
  envVars: z.record(z.string(), z.string()),
  secretEnvVars: z.array(z.string()),
  runnerCommandAllowed: z.boolean().optional(),
});
export const providerListResponse = open({
  activeProvider: z.string().nullable(),
  providers: z.array(providerRecord),
  runnerAllowedCommands: z.array(z.string()),
});
export const providerSamplesResponse = open({ providers: z.array(providerRecord) });

// --- Chief of Staff (`routes/cosStatusRoutes.js`, `cosAgentRoutes.js`, `cosTaskRoutes.js`, `cosJobRoutes.js`) ----

export const cosStatusResponse = open({
  running: z.boolean(),
  paused: z.boolean(),
  pausedAt: z.string().nullable().optional(),
  pauseReason: z.string().nullable().optional(),
  config: z.record(z.string(), z.unknown()),
  stats: open({ tasksCompleted: z.number() }),
  activeAgents: z.number(),
  pausedAgents: z.number(),
  pendingTasks: z.number(),
  completionRecovery: open({ blockedReason: z.string().nullable(), nextRunAt: z.unknown().nullable(), batchSize: z.number() }),
  provider: open({ id: z.string(), name: z.string() }).nullable(),
});
export const cosLifecycleResponse = open({ success: z.boolean(), unchanged: z.boolean().optional() });
export const cosPauseResponse = open({ success: z.boolean(), unchanged: z.boolean().optional(), pausedAt: z.string().optional() });
export const cosHealthResponse = open({
  lastCheck: z.string().nullable().optional(),
  issues: z.array(open({ category: z.string().optional(), message: z.string().optional() })),
});
export const cosAgentListItem = open({
  id: z.string(),
  taskId: z.string().optional(),
  status: z.string(),
  startedAt: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export const cosAgentListResponse = z.array(cosAgentListItem);
export const cosAgentResponse = cosAgentListItem.extend({ output: z.array(z.unknown()).optional() });
export const cosAgentStatsResponse = open({ active: z.boolean(), pid: z.number().nullable().optional() });
export const cosTask = open({ id: z.string(), status: z.string().optional(), description: z.string().optional() });
export const cosTaskSource = open({ grouped: z.record(z.string(), z.array(open({ id: z.string() }))).optional() });
export const cosTaskViewResponse = open({ user: cosTaskSource.optional(), cos: cosTaskSource.optional() });
export const cosJob = open({
  id: z.string(),
  builtIn: z.boolean().optional(),
  hasGate: z.boolean().optional(),
  nextRunAt: z.string().nullable().optional(),
});
export const cosJobListResponse = open({ jobs: z.array(cosJob), stats: z.record(z.string(), z.unknown()) });
export const cosJobResponse = cosJob.extend({ builtIn: z.boolean() });
export const cosJobWriteResponse = open({ success: z.boolean(), job: open({ id: z.string() }) });

// --- Voice (`routes/voicePublic.js`) ----------------------------------------

export const voiceEnginesResponse = open({
  engines: z.array(z.string()),
  active: z.string().nullable().optional(),
  defaults: z.record(z.string(), z.string().nullable()),
});

// --- Local LLM runtimes (`routes/localLlmRuntimes.js`) -----------------------

// Every runtime reports its serving endpoint; the rest varies by runtime and platform.
export const localRuntimeStatusResponse = open({
  endpoint: z.string().nullable(),
  state: z.string().optional(),
  installed: z.boolean().optional(),
  running: z.boolean().optional(),
  recentLogs: z.array(z.unknown()).optional(),
});
