/**
 * API client for system info (CPU, memory, ports, alerts, activity) and atomic partial settings saves
 * via `patchSettingsSlice`.
 */

import { request, API_BASE, rawFetch, throwApiError, singleFlightRead, invalidateReads } from './apiCore.js';
import { invalidateVivixCatalog } from './apiVivixCatalog.js';
import { downloadBlob } from '../lib/downloadBlob.js';

const enc = encodeURIComponent;

export {
  getShellBootstrap,
  getSystemBuild,
  getSystemActivity,
  getCapabilities,
  getUpdateStatus,
  ignoreUpdateVersion,
  getSettings,
  getInstanceFeatures,
  updateInstanceFeature,
  updateNavDomains,
  updateSettings,
  getNotifications,
  getNotificationCount,
  getNotificationSnapshot,
  markNotificationRead,
  markAllNotificationsRead,
  deleteNotification,
  clearNotifications,
  getSelfInstance,
  getMaintenanceStatus,
} from './apiAppShell.js';

export const rectifyModelDuplicates = (payload, options = {}) => request('/system-resources/duplicates/rectify', {
  method: 'POST', body: JSON.stringify(payload), ...options,
});

// Health
export const checkHealth = (options) => request('/system/health', options);
export const getSystemHealth = (options) => request('/system/health/details', options);
export const getFileDescriptorPressureDetails = (options = {}) => request('/system/health/file-descriptors', { silent: true, hostControlOptional: true, ...options });
export const recheckFolderAccessHealth = (options) => request('/system/health/folder-access/recheck', {
  method: 'POST', ...options,
});
// Concurrent mounts share one read; a write drops any read still in flight.
export const getGpuQuietHours = (options = {}) => {
  const { signal, ...shared } = options;
  return singleFlightRead('/system/gpu-quiet-hours', () => request('/system/gpu-quiet-hours', shared), options, { signalSafe: true });
};
// Dropped before and after: the server announces the change before it answers.
const aroundQuietHoursWrite = (write) => {
  invalidateReads('/system/gpu-quiet-hours');
  return write().finally(() => invalidateReads('/system/gpu-quiet-hours'));
};
export const saveGpuQuietHours = (schedule, options) => aroundQuietHoursWrite(() => request('/system/gpu-quiet-hours', {
  method: 'PUT', body: JSON.stringify({ schedule }), ...options,
}));
export const reserveGpu = (reservedUntil, options) => aroundQuietHoursWrite(() => request('/system/gpu-quiet-hours/reserve', {
  method: 'POST', body: JSON.stringify({ reservedUntil }), ...options,
}));
export const resumeGpu = (options) => aroundQuietHoursWrite(() => request('/system/gpu-quiet-hours/resume', { method: 'POST', ...options }));

export const runSystemResourceReport = (options = {}) => request('/system-resources/report', {
  method: 'POST',
  ...options,
});
// The last low-space check. Reading it starts no scan; `scanSpaceRecovery` does.
export const getSpaceRecovery = (options = {}) => request('/system-resources/recovery', options);
export const scanSpaceRecovery = (options = {}) => request('/system-resources/recovery/scan', { method: 'POST', ...options });
export const recoverSpace = (ids, options = {}) => request('/system-resources/recovery', {
  method: 'POST',
  body: JSON.stringify({ ids }),
  ...options,
});
// Scans the categories Free up space can clear, with sizes. Only on an explicit tap.
export const scanDiskReclaim = (options = {}) => request('/system-resources/reclaim/scan', { method: 'POST', ...options });
// Clears one listed category by its server-issued id.
export const freeDiskReclaimCategory = (id, options = {}) => request('/system-resources/reclaim', {
  method: 'POST',
  body: JSON.stringify({ id }),
  ...options,
});
// Runs one Spotlight index query per code/data folder (macOS), so only on an explicit tap.
export const checkSpotlightIndexing = (options = {}) => request('/system-resources/spotlight', {
  method: 'POST',
  ...options,
});
export const checkTimeMachineExclusions = (options = {}) => request('/system-resources/time-machine/check', {
  method: 'POST', ...options,
});
export const addTimeMachineExclusions = (ids, options = {}) => request('/system-resources/time-machine/exclusions', {
  method: 'POST', body: JSON.stringify({ ids }), ...options,
});
export const includeInTimeMachine = (id, options = {}) => request('/system-resources/time-machine/inclusions', {
  method: 'POST', body: JSON.stringify({ id }), ...options,
});
// The tracked downloaded-model inventory, read from the manifest PortOS keeps at
// install/uninstall time. A GET because it runs no scan — that is what makes it
// safe to call on page load, unlike `runSystemResourceReport`.
export const getTrackedModelInventory = (options = {}) => request('/system-resources/models/manifest', options);
export const triageSystemResources = (payload, options = {}) => request('/system-resources/triage', {
  method: 'POST',
  body: JSON.stringify(payload),
  ...options,
});
export const getActiveProcessing = (options) => request('/system/processing', options);
// nvidia-smi samples. Polled only while the live-activity inspector is visible.
export const getGpuTelemetry = (options) => request('/system/gpu-telemetry', options);
export const getNetworkExposure = (options) => request('/network-exposure/status', options);
// Machine-local hardware facts used for UI fit and recommendation surfaces.
// This endpoint deliberately stays outside peer-synced health payloads.
export const getSystemCapabilities = (options) => request('/system/capabilities', options);
export const updateHealthThresholds = (thresholds, options = {}) => request('/system/health/thresholds', {
  method: 'PUT',
  body: JSON.stringify(thresholds),
  ...options
});
// Dismiss/undo a dashboard health warning as resolved. `message` must be the
// warning's current `message` field — the server keys the dismissal on the
// (type, message) pair so an unrelated recurrence isn't silently hidden.
export const dismissHealthWarning = (type, message, options = {}) => request(`/system/health/warnings/${encodeURIComponent(type)}/dismiss`, {
  method: 'POST',
  body: JSON.stringify({ message }),
  ...options
});
export const undismissHealthWarning = (type, options = {}) => request(`/system/health/warnings/${encodeURIComponent(type)}/dismiss`, {
  method: 'DELETE',
  ...options
});

// Update
export const checkForUpdate = () => request('/update/check', { method: 'POST' });
// Automatic-update config + what the scheduler is currently waiting on. Its own
// route because it walks git status, which /update/status must not do on the
// Update tab's poll interval.
export const getAutoUpdateStatus = (options) => request('/update/auto', options);
export const clearIgnoredVersions = () => request('/update/ignore', { method: 'DELETE' });
export const executePortosUpdate = (opts) => {
  const body = opts && Object.keys(opts).length ? JSON.stringify(opts) : undefined;
  return request('/update/execute', body ? { method: 'POST', body } : { method: 'POST' });
};
// Node.js runtime: version, newer stable/security releases, nvm, pm2 and the
// boot script; the two actions restart PortOS through the update lifecycle.
export const getNodeRuntimeStatus = (options) => request('/update/node-runtime', options);
export const getBrowserUpdateStatus = (options) => request('/update/browser', options);
// Settings › Software: every additional component PortOS manages, one row each.
export const getSoftwareInventory = ({ fresh = false, ...options } = {}) =>
  request(`/update/software${fresh ? '?fresh=1' : ''}`, options);
export const getSoftwareHistory = (options) => request('/update/software/history', options);
export const getSoftwareAutoMaintenanceStatus = (options) => request('/update/software/auto', options);
// `acknowledgeBusy` proceeds although PortOS is busy (the owner override).
export const updateNodeRuntime = (version, { acknowledgeBusy = false, ...options } = {}) => request('/update/node-runtime', {
  method: 'POST',
  body: JSON.stringify({ version, ...(acknowledgeBusy ? { acknowledgeBusy } : {}) }),
  ...options,
});
export const updatePm2Runtime = ({ acknowledgeBusy = false, applyPrivacy = false, ...options } = {}) => request('/update/pm2', {
  method: 'POST',
  ...(acknowledgeBusy || applyPrivacy ? { body: JSON.stringify({ acknowledgeBusy, applyPrivacy }) } : {}),
  ...options,
});
export const repairPm2BootPrivacy = (options) => request('/update/pm2/boot-privacy', { method: 'POST', ...options });
// Managed Blender (macOS): download, verify, select for Code Animation, re-check.
export const installManagedBlender = ({ acknowledgeBusy = false, expectedVersion, ...options } = {}) => request('/update/software/blender', {
  method: 'POST',
  body: JSON.stringify({ ...(acknowledgeBusy ? { acknowledgeBusy } : {}), expectedVersion }),
  ...options,
});
// Docker through the platform package manager (progress on `software:docker`).
export const installDocker = (options) => request('/update/software/docker', { method: 'POST', ...options });
// The GitHub CLI through the platform package manager (progress on `software:gh`).
export const installGhCli = (options) => request('/update/software/gh', { method: 'POST', ...options });
// FFmpeg through the platform package manager (progress on `software:ffmpeg`).
export const installFfmpeg = (options) => request('/update/software/ffmpeg', { method: 'POST', ...options });
// The managed SuperCollider image for this PortOS (progress on `software:supercollider`).
export const rebuildSuperCollider = (options) => request('/update/software/supercollider', { method: 'POST', ...options });
// Homebrew upgrade manager (macOS): outdated packages with their risk for PortOS,
// upgrades and the post-upgrade check-and-repair (progress on `software:homebrew`).
export const getHomebrewStatus = ({ fresh = false, ...options } = {}) =>
  request(`/update/software/homebrew${fresh ? '?fresh=1' : ''}`, options);
export const upgradeHomebrewPackages = (names, { acknowledgeRisk = false, acknowledgeBusy = false, ...options } = {}) => request('/update/software/homebrew/upgrade', {
  method: 'POST',
  body: JSON.stringify({ names, ...(acknowledgeRisk ? { acknowledgeRisk } : {}), ...(acknowledgeBusy ? { acknowledgeBusy } : {}) }),
  ...options,
});
export const repairHomebrewFallout = ({ acknowledgeBusy = false, ...options } = {}) => request('/update/software/homebrew/repair', {
  method: 'POST',
  body: JSON.stringify(acknowledgeBusy ? { acknowledgeBusy } : {}),
  ...options,
});
export const setHomebrewIgnored = ({ name, kind, ignored }, options = {}) => request('/update/software/homebrew/ignore', {
  method: 'POST',
  body: JSON.stringify({ name, kind, ignored }),
  ...options,
});
export const holdHomebrewPackages = (names, hold, options = {}) => request('/update/software/homebrew/hold', {
  method: 'POST',
  body: JSON.stringify({ names, hold }),
  ...options,
});
export const repairNodeStartup = () => request('/update/node-runtime/startup', { method: 'POST' });
export const syncPortosFork = (opts = {}, requestOpts = {}) => request('/update/sync-fork', {
  method: 'POST',
  body: JSON.stringify(opts),
  ...requestOpts
});

export const getCredentialInventory = (options) => request('/settings/credentials', options);
export const updateInstanceFeatureGroup = (groupId, enabled, options = {}) => request(`/settings/features/groups/${encodeURIComponent(groupId)}`, {
  method: 'PUT',
  body: JSON.stringify({ enabled }),
  ...options,
});
export const installEidoverseFeature = (worldsRepoUrl, options = {}, worldsBranch = '') => request('/settings/features/eidoverse/install', {
  method: 'POST',
  body: JSON.stringify({ worldsRepoUrl, worldsBranch }),
  ...options,
});
export const updateEidoverseWorldsSource = (worldsRepoUrl, options = {}, worldsBranch) => request('/settings/features/eidoverse/source', {
  method: 'PUT',
  body: JSON.stringify({ worldsRepoUrl, worldsBranch }),
  ...options,
});
export const startEidoverseHost = (options = {}) => request('/settings/features/eidoverse/host', {
  method: 'POST',
  ...options,
});
export const getEidoverseWorldStatus = (options) => request('/eidoverse/world/status', options);
export const getEidoverseWorldProjectionStatus = (options) => request('/eidoverse/world/projection/status', options);
export const updateEidoverseWorldConfig = (payload, options = {}) => request('/eidoverse/world/config', {
  method: 'PUT',
  body: JSON.stringify(payload),
  ...options,
});
export const connectEidoverseResident = (world, options = {}) => request('/eidoverse/world/resident/connect', {
  method: 'POST',
  body: JSON.stringify({ world }),
  ...options,
});
export const reclaimEidoverseWorldOwner = (options = {}) => request('/eidoverse/world/reclaim-owner', {
  method: 'POST',
  body: JSON.stringify({}),
  ...options,
});
export const projectEidoverseWorld = (options = {}) => request('/eidoverse/world/project', {
  method: 'POST',
  ...options,
});

// Eidoverse world foundations — the local-vs-baseline ownership ledger and its
// promote gate (#7455). Packaging and promoting both return a 200 carrying a
// refusal verdict when a gate says no, so callers read `outcome` rather than
// treating a rejection as the failure signal.
export const listEidoverseFoundations = (options) => request('/eidoverse/world/foundations', options);
export const recordEidoverseFoundation = (payload, options = {}) => request('/eidoverse/world/foundations', {
  method: 'POST',
  body: JSON.stringify(payload),
  ...options,
});
export const packageEidoverseFoundationCandidate = (id, options = {}) => request(`/eidoverse/world/foundations/${encodeURIComponent(id)}/candidate`, {
  method: 'POST',
  ...options,
});
export const promoteEidoverseFoundation = (id, options = {}) => request(`/eidoverse/world/foundations/${encodeURIComponent(id)}/promote`, {
  method: 'POST',
  ...options,
});
// Withdrawal (#7632) — retract a promoted foundation so peers that inherited it
// DROP their copy. Like promote, a refusal ("this is an inherited copy", "it was
// never promoted") is a 200 carrying `outcome` + `reasons`.
export const withdrawEidoverseFoundation = (id, options = {}) => request(`/eidoverse/world/foundations/${encodeURIComponent(id)}/withdraw`, {
  method: 'POST',
  ...options,
});

// Eidoverse world controllers — the install/arm/retire surface beside the
// `eidoverse.controllers` mind-tool group (#7456, #7488). An install/arm
// refusal (unknown `controllerId`, a bad config, an unknown install id) is a
// 200 carrying its `outcome`/`reasons`, the same shape as the foundations
// promote gate: callers read `outcome`, not the HTTP status, for a refusal.
export const listEidoverseControllers = (options) => request('/eidoverse/world/controllers', options);
// The INSPECT the list route deliberately omits (#7629) — config and state
// only ever come back from this call, never from a list row.
export const getEidoverseControllerInstall = (id, options) => request(`/eidoverse/world/controllers/${encodeURIComponent(id)}`, options);
export const installEidoverseController = (payload, options = {}) => request('/eidoverse/world/controllers', {
  method: 'POST',
  body: JSON.stringify(payload),
  ...options,
});
export const setEidoverseControllerArmed = (id, armed, options = {}) => request(`/eidoverse/world/controllers/${encodeURIComponent(id)}`, {
  method: 'PATCH',
  body: JSON.stringify({ armed }),
  ...options,
});
export const updateEidoverseControllerConfig = (id, config, options = {}) => request(`/eidoverse/world/controllers/${encodeURIComponent(id)}/config`, {
  method: 'PATCH',
  body: JSON.stringify({ config }),
  ...options,
});
export const retireEidoverseController = (id, options = {}) => request(`/eidoverse/world/controllers/${encodeURIComponent(id)}`, {
  method: 'DELETE',
  ...options,
});
export const getAiAssignments = (options) => request('/settings/ai-assignments', options);
// Local image/video models this instance could offer as a federated media
// provider — what the Sharing tab lets you pick from. Local-only inventory;
// the peer-facing status endpoint only ever reports already-shared models.
export const getMediaShareCandidates = (options) => request('/settings/media-share-candidates', options);

// API Access — the OpenAPI 3.0.3 spec for the public API surface (built from the
// exposed entries in apiAccess settings). Rendered by the API Access settings tab
// and the API Explorer REST Reference "Exposed" surface.
export const getOpenApiSpec = (options) => request('/api-docs/openapi.json', options);
export const getApiCatalog = (options) => request('/api-docs/catalog.json', options);
export const getSocketEventCatalog = (options) => request('/api-docs/events.json', options);
export const updateAiAssignment = (id, data, options) => request(`/settings/ai-assignments/${encodeURIComponent(id)}`, {
  method: 'PUT',
  body: JSON.stringify(data),
  ...options
});

const isPlainObject = (v) =>
  v != null && typeof v === 'object' && !Array.isArray(v);

// The server merges this partial into the freshest persisted slice inside its
// write queue. No browser-side snapshot can overwrite an independent save.
export const patchSettingsSlice = async (slicePath, partial, options = {}) => {
  if (typeof slicePath !== 'string' || !slicePath) {
    throw new Error('patchSettingsSlice: slicePath required');
  }
  if (!isPlainObject(partial)) {
    throw new Error('patchSettingsSlice: partial must be a plain object');
  }
  if (!slicePath.split('.').every(Boolean)) {
    throw new Error('patchSettingsSlice: slicePath has empty segments');
  }
  return request('/settings/slice', {
    ...options,
    method: 'PATCH',
    body: JSON.stringify({ slicePath, partial }),
  });
};

// Usage. `params` selects the cost-report window: { period } (7d|30d|90d|all)
// or { from, to } (YYYY-MM-DD).
const usageQuery = (params) => {
  const qs = new URLSearchParams(
    Object.entries(params).filter(([, v]) => v != null && v !== '')
  ).toString();
  return qs ? `?${qs}` : '';
};
export const getUsage = (params = {}, options = {}) => request(`/usage${usageQuery(params)}`, options);
// Per-model token totals for every Claude Code session on this machine, read
// from the CLI transcripts. Same { period } | { from, to } params as getUsage.
export const getClaudeCodeModelUsage = (params = {}, options = {}) =>
  request(`/usage/claude-code/models${usageQuery(params)}`, options);
// Trailing-30-day estimated API cost across every instance, stacked by plan.
// `range` is the chart span: 1m|3m|6m|1y|all.
export const getUsageRollingCost = (params = {}, options = {}) =>
  request(`/usage/rolling-cost${usageQuery(params)}`, options);
export const previewUsageHarnessBackup = (data, options = {}) => request('/usage/harness-backup/preview', { method: 'POST', body: JSON.stringify(data), ...options });
export const getUsageBackfillStatus = (options = {}) => request('/usage/backfill', options);
// The Subscriptions page's own model: one row per manageable plan (enabled
// state, plan tier, monthly price, the provider records a toggle fans out to).
// Deliberately separate from `getUsage().subscriptionSavings`, which answers
// what those plans SPENT over a report window — this answers what they are.
// PortOS-side enablement and plan-tier tracking only, never vendor billing.
export const getSubscriptions = (options = {}) => request('/usage/subscriptions', options);
// Save plan prices and/or plan tiers in ONE request, and get the refreshed rows
// back — so an editor applies a save without a follow-up GET. Both maps are
// patches: an omitted family keeps its stored value, `null` (or `0` / `''`)
// clears it.
export const updateSubscriptions = ({ costs, tiers } = {}, options = {}) =>
  request('/usage/subscriptions', {
    method: 'PUT',
    body: JSON.stringify({ ...(costs ? { costs } : {}), ...(tiers ? { tiers } : {}) }),
    ...options,
  });
// Switch one subscription on or off — PortOS-side enablement only (it flips
// `enabled` across that family's provider records). Never touches vendor
// billing. A priced family with no providers answers `applied: false`. The
// refreshed rows come back with the outcome.
export const setSubscriptionEnabled = ({ family, enabled }, options = {}) =>
  request('/usage/subscriptions/enabled', {
    method: 'PUT',
    body: JSON.stringify({ family, enabled }),
    ...options,
  });
// Mark one federated instance as paying API rates (`usesSubscriptions: false`)
// or riding this install's subscriptions (`true`). The Across Instances
// combined total skips API-billed rows; the row itself stays listed.
export const updateUsageFleetBilling = ({ instanceId, usesSubscriptions }, options = {}) =>
  request('/usage/fleet-billing', {
    method: 'PUT',
    body: JSON.stringify({ instanceId, usesSubscriptions }),
    ...options,
  });
// The owner's billing class for a provider id this machine no longer configures
// (deleted or renamed), so its past usage is priced instead of left unpriced.
export const setUsageProviderClass = ({ providerId, free }, options = {}) =>
  request('/usage/provider-classes', {
    method: 'PUT',
    body: JSON.stringify({ providerId, free }),
    ...options,
  });
// Retention settings this machine's CLIs still need so their session history
// stays readable. Dismissing is the user's word that it's handled.
export const getUsageTips = (options = {}) => request('/usage/tips', options);
export const dismissUsageTip = (id, options = {}) =>
  request(`/usage/tips/${encodeURIComponent(id)}/dismiss`, { method: 'POST', ...options });
export const startUsageBackfill = (options = {}) => request('/usage/backfill', { method: 'POST', ...options });

// Subscription-quota status for every enabled provider family (claude, codex,
// agy, grok). Callers own their inline error UI — silent by default. `family`
// narrows the read to a single card (the usage page's per-card Refresh) so one
// provider's multi-second scrape isn't paid for all of them. `scope: 'peers'`
// reads only saved eligible peer observations, without a local provider scrape.
export const getProviderUsage = ({ refresh = false, family = null, period = null, scope = null, ...options } = {}) => {
  const qs = new URLSearchParams();
  if (refresh) qs.set('refresh', '1');
  if (family) qs.set('family', family);
  if (period) qs.set('period', period);
  if (scope) qs.set('scope', scope);
  const query = qs.toString();
  return request(`/usage/providers${query ? `?${query}` : ''}`, { silent: true, ...options });
};

// Backup
export const getBackupStatus = (options) => request('/backup/status', options);
export const triggerBackup = (options) => request('/backup/run', { method: 'POST', ...options });
export const getBackupSnapshots = (options) => request('/backup/snapshots', options);
export const restoreBackup = (data, options = {}) => request('/backup/restore', { method: 'POST', body: JSON.stringify(data), ...options });
export const dismissFileRestore = (id, options) => request(`/backup/restore/${encodeURIComponent(id)}`, { method: 'DELETE', ...options });
export async function downloadBackupSnapshot(snapshotId, source) {
  // The server names the file the same way; deriving it here too lets the save
  // picker open BEFORE the fetch, while the click's transient user activation is
  // still valid. Waiting for response headers first — as this used to — routinely
  // outlives that window on a cold external drive, Chromium then refuses the
  // picker, and the download falls back to buffering a multi-gigabyte archive in
  // tab memory: exactly the case the streaming path exists to avoid.
  const filename = `portos-snapshot-${source ? `${source}-` : ''}${snapshotId}.tar.gz`;

  let writable = null;
  if (typeof window !== 'undefined' && typeof window.showSaveFilePicker === 'function') {
    // A dismissed picker is the user declining; it propagates as AbortError and
    // callers treat it as a cancel, not a failure. Any other picker error (an
    // unsupported context, say) falls through to the Blob path below.
    try {
      const handle = await window.showSaveFilePicker({ suggestedName: filename });
      writable = await handle.createWritable();
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
    }
  }

  let writableAborted = false;
  const abortWritable = async () => {
    if (!writable || writableAborted) return;
    writableAborted = true;
    await writable.abort?.().catch(() => {});
  };

  try {
    const query = source ? `?source=${encodeURIComponent(source)}` : '';
    const response = await rawFetch(`/backup/snapshots/${encodeURIComponent(snapshotId)}/download${query}`);
    if (!response.ok) {
      // The catch below closes the handle before propagating the API error, so
      // the picker doesn't leave a 0-byte file behind.
      await throwApiError(response);
    }

    if (writable && response.body?.pipeTo) {
      await response.body.pipeTo(writable);
    } else {
      // No File System Access API (Firefox, Safari): the Blob path is the only
      // one available, and it is why the server caps nothing — the browser
      // holds it all. Abort the unused picker stream before falling back.
      await abortWritable();
      downloadBlob(await response.blob(), filename);
    }
  } catch (error) {
    // Fetch, response parsing, and pipeTo can all fail after the picker has
    // created its stream. Abort it on every failure path so the destination is
    // immediately available for a retry.
    await abortWritable();
    throw error;
  }
  return { filename };
}
export const restoreDatabase = (data, options) => request('/backup/restore-db', { method: 'POST', body: JSON.stringify(data), ...options });
// Resume a committed database restore awaiting recovery (#9725). Never replays the dump.
export const recoverDatabaseRestore = (id, options) => request('/backup/restore-db/recover', { method: 'POST', body: JSON.stringify({ id }), ...options });
export const deleteBackupSnapshot = (snapshotId, source, options = {}) => {
  const query = source ? `?source=${encodeURIComponent(source)}` : '';
  return request(`/backup/snapshots/${encodeURIComponent(snapshotId)}${query}`, { method: 'DELETE', ...options });
};

export const backupRehearsalUrl = (snapshotId, source) => {
  const query = source ? `?source=${encodeURIComponent(source)}` : '';
  return `${API_BASE}/backup/snapshots/${encodeURIComponent(snapshotId)}/rehearse${query}`;
};
export const cancelBackupRehearsal = (snapshotId, runId, options) =>
  request(`/backup/snapshots/${encodeURIComponent(snapshotId)}/rehearse/${encodeURIComponent(runId)}`, { method: 'DELETE', ...options });

// Retired-training storage (allowlisted server-side; the caller names an operation id, never a path).
export const getRetiredDataInventory = (options = {}) =>
  request('/data-maintenance', { silent: true, hostControlOptional: true, ...options });
export const deleteRetiredData = (operationId) =>
  request(`/data-maintenance/${encodeURIComponent(operationId)}`, { method: 'DELETE' });

// Data Manager
export const getDataOverview = ({ refresh = false, ...options } = {}) =>
  request(`/data${refresh ? '?refresh=1' : ''}`, options);
export const getDataCategory = (key, options = {}) => request(`/data/${enc(key)}${options.measure ? '?measure=1' : ''}`, options);
export const archiveDataCategory = (key, opts) => request(`/data/${enc(key)}/archive`, { method: 'POST', body: JSON.stringify(opts || {}) });
export const purgeDataCategory = (key, opts, options = {}) => request(`/data/${enc(key)}`, {
  method: 'DELETE',
  body: JSON.stringify(opts || {}),
  ...options,
});
export const getDataBackups = (options) => request('/data/backups', options);
export const getRetiredFeatureData = (options) => request('/data/retired', options);
export const removeRetiredFeatureData = (featureId, options = {}) => request(`/data/retired/${encodeURIComponent(featureId)}`, { method: 'DELETE', ...options });
export const deleteDataBackup = (filename) => request(`/data/backups/${enc(filename)}`, { method: 'DELETE' });


// Telegram
export const getTelegramStatus = (options) => request('/telegram/status', options);
export const updateTelegramConfig = (data, options) => request('/telegram/config', {
  method: 'PUT',
  body: JSON.stringify(data),
  ...options
});
export const deleteTelegramConfig = (options) => request('/telegram/config', { method: 'DELETE', ...options });
export const testTelegram = (message, options) => request('/telegram/test', {
  method: 'POST',
  body: JSON.stringify({ message }),
  ...options
});
export const updateTelegramForwardTypes = (forwardTypes, options) => request('/telegram/forward-types', {
  method: 'PUT',
  body: JSON.stringify({ forwardTypes }),
  ...options
});
export const updateTelegramMethod = (method, options) => request('/telegram/method', {
  method: 'PUT',
  body: JSON.stringify({ method }),
  ...options
});

// Browser - CDP browser management
export const getBrowserStatus = ({ fresh, ...options } = {}) => request(fresh ? '/browser?fresh=1' : '/browser', options);
export const getBrowserConfig = (options) => request('/browser/config', options);
export const updateBrowserConfig = (config, options = {}) => request('/browser/config', {
  method: 'PUT',
  body: JSON.stringify(config),
  ...options
});
export const launchBrowser = (options = {}) => request('/browser/launch', { method: 'POST', ...options });
export const stopBrowser = (options = {}) => request('/browser/stop', { method: 'POST', ...options });
export const getBrowserUpdatePreflight = (options) => request('/browser/update-preflight', options);
export const restartBrowser = ({ ticket, ...options } = {}) => request('/browser/restart', {
  method: 'POST', ...options, ...(ticket ? { body: JSON.stringify({ ticket }) } : {}),
});
export const getBrowserLogs = (lines = 50, options) => request(`/browser/logs?${new URLSearchParams({ lines })}`, options);
export const deleteBrowserDownload = (name, options = {}) =>
  request(`/browser/downloads/${encodeURIComponent(name)}`, { method: 'DELETE', ...options });
export const browserDownloadUrl = (name) =>
  `/api/browser/downloads/${encodeURIComponent(name)}`;
export const getBrowserHelpRequests = (options) => request('/browser/help-requests', options);
export const navigateBrowser = (url, options = {}) => request('/browser/navigate', {
  method: 'POST',
  body: JSON.stringify({ url }),
  ...options
});

// Tools Registry
export const getToolsList = (options) => request('/tools', options);
export const registerTool = (data, options) => request('/tools', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
});
export const updateTool = (id, data, options) => request(`/tools/${enc(id)}`, {
  method: 'PUT',
  body: JSON.stringify(data),
  ...options
});

// Insights
export const getInsightNarrative = (options) => request('/insights/narrative', options);
export const refreshInsightNarrative = (providerId, model, options = {}) => request('/insights/narrative/refresh', {
  method: 'POST',
  body: JSON.stringify({ providerId, model }),
  ...options
});

// Goal effectiveness scorecard (#2157)
export const getGoalScorecard = (options) => request('/insights/goal-scorecard', options);
export const getPortosMetrics = (options) => request('/insights/portos-metrics', options);
export const getStitchReporting = (options) => request('/insights/portos-metrics/stitch', options);
export const saveStitchWorkspace = (workspaceId, options = {}) => request('/insights/portos-metrics/stitch', {
  method: 'PUT',
  body: JSON.stringify({ workspaceId }),
  ...options,
});
export const saveStitchReportingEnabled = (reportingEnabled, workspaceId, options = {}) => request('/insights/portos-metrics/stitch', {
  method: 'PUT',
  body: JSON.stringify({ reportingEnabled, ...(reportingEnabled ? { expectedWorkspaceId: workspaceId } : {}) }),
  ...options,
});
export const sendStitchReport = (dryRun = false, options = {}) => request('/insights/portos-metrics/stitch/send', {
  method: 'POST',
  body: JSON.stringify({ dryRun }),
  ...options,
});
export const startStitchLogin = (options = {}) => request('/insights/portos-metrics/stitch/login', {
  method: 'POST',
  body: JSON.stringify({}),
  ...options,
});
export const getStitchWorkspaces = (options) => request('/insights/portos-metrics/stitch/workspaces', options);
export const computeGoalScorecard = (weekStart) => request('/insights/goal-scorecard/compute', {
  method: 'POST',
  body: JSON.stringify(weekStart ? { weekStart } : {})
});
export const refreshGoalScorecardNarrative = (providerId, model, options = {}) => request('/insights/goal-scorecard/narrative', {
  method: 'POST',
  body: JSON.stringify({ providerId, model }),
  ...options
});
export const getGoalScorecardRules = (options) => request('/insights/goal-scorecard/rules', options);
export const saveGoalScorecardRules = (overrides) => request('/insights/goal-scorecard/rules', {
  method: 'PUT',
  body: JSON.stringify(overrides ?? {})
});
export const getGoalScorecardSettings = (options) => request('/insights/goal-scorecard/settings', options);
export const updateGoalScorecardSettings = (partial) => request('/insights/goal-scorecard/settings', {
  method: 'PUT',
  body: JSON.stringify(partial ?? {})
});

export const getEidoverseDestinations = (options) => request('/eidoverse/travel/destinations', options);
export const departEidoverse = (peerId, options) => request('/eidoverse/travel/depart', { method: 'POST', body: JSON.stringify({ peerId }), ...options });

// Write-only: the value is sent and never returned. Presence and source come from
// getCredentialInventory, never a value.
export const saveCredential = (id, value, options) => request(`/settings/credentials/${encodeURIComponent(id)}`, {
  ...options,
  method: 'PUT',
  body: JSON.stringify({ value }),
}).then((result) => {
  if (id === 'vivix') invalidateVivixCatalog();
  return result;
});

// CoS raw recordings; metadata, prompts and parsed output are retained.
export const getCosStorage = (options) => request('/data/cos/storage', options);
export const previewCosStorage = (filter, offset = 0, options) => request(`/data/cos/storage/preview?${new URLSearchParams({ offset })}`, { ...options, method: 'POST', body: JSON.stringify(filter) });
export const runCosStorage = (input, options) => request('/data/cos/storage/run', { ...options, method: 'POST', body: JSON.stringify(input) });
export const cancelCosStorage = (options) => request('/data/cos/storage/cancel', { ...options, method: 'POST' });
export const saveCosStoragePolicy = (policy, options) => request('/data/cos/storage/policy', { ...options, method: 'PUT', body: JSON.stringify(policy) });
export const pinCosRecording = (input, options) => request('/data/cos/storage/pin', { ...options, method: 'PUT', body: JSON.stringify(input) });

export const beginMaintenance = (reason, options = {}) => request('/system/maintenance', {
  method: 'POST', body: JSON.stringify({ reason }), ...options,
});
export const resumeMaintenance = (hold, options = {}) => request('/system/maintenance/resume', {
  method: 'POST', body: JSON.stringify({ id: hold.id, revision: hold.revision }), ...options,
});

