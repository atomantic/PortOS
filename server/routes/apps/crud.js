import { appListQuerySchema, appQualityQuerySchema, appQualityHistoryQuerySchema, appQualityFederationQuerySchema } from '../../lib/auditQuality.js';
import { exportPortosQuality } from '../../services/appQualityFederation.js';
import { enrichAppsWithQuality, getAppQualityHistory } from '../../services/appQuality.js';
import { getAppLaneHealth, readLaneIssues } from '../../services/appLaneHealth.js';
import { publishAppQualitySnapshot } from '../../services/appQualitySnapshotFile.js';
/**
 * App CRUD + status enrichment + archive lifecycle.
 *
 *   GET    /                     → App[]  (PM2-status-enriched)
 *   GET    /:id                  → App    (PM2-status-enriched, + appVersion)
 *   POST   /                     → App
 *   PUT    /:id                  → App    (ports written back to ecosystem config)
 *   DELETE /:id                  → 204  (removes the PortOS registry association only)
 *   POST   /:id/archive          → App
 *   POST   /:id/unarchive        → App
 *   POST   /:id/quality-snapshot → commits the app's `.quality.json` snapshot
 */

import { Router } from '../../lib/http/index.js';
import { join } from 'node:path';
import { readJSONFile } from '../../lib/fileUtils.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { PRIVATE_LAUNCH_IDENTITY_FIELDS, privateLaunchIdentityDiffers } from '../../lib/privateLaunchState.js';
import { openApp } from '../../lib/apps/readAccess.js';
import { isAppSandboxed } from '../../lib/apps/sandboxRules.js';
import * as appsService from '../../services/apps.js';
import { notifyAppsChanged, PORTOS_APP_ID } from '../../services/apps.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { requestHasHostControl } from '../../lib/requestOrigin.js';
import { refreshQuerySchema } from '../../lib/queryValidation.js';
import { asyncHandler, ServerError } from '../../lib/errorHandler.js';
import { readAppLifecycleStatus } from '../../services/appRuntime/lifecycleCommands.js';
import { canUseAppLifecycle, usesAppLifecycle, usesAppPm2 } from '../../services/appProcessTypes.js';
import { detectAppIcon } from '../../services/appIconDetect.js';
import { hasDeployScript } from '../../services/appDeployer.js';
import { checkScripts } from '../../services/xcodeScripts.js';
import { applyEcosystemPortEdits } from '../../services/appPortConfig.js';
import { isRepo } from '../../services/git/status.js';
import { enrichAppsMetadata, enrichAppsWithPm2Status, INTERACTIVE_PM2_READ_TIMEOUT_MS } from '../../services/appListEnrichment.js';
import { loadApp, pathExists, deriveAppPorts } from './shared.js';
import { computeOverallStatus, readPm2HomeMaps, deriveProcessStatuses } from '../../services/appRuntime/appPm2Status.js';
import { EIDOVERSE_PROCESS_NAME } from '../../lib/eidoverse/eidoversePort.js';
import { appRemovalQuerySchema, appSchema, appUpdateSchema } from '../../lib/appValidation.js';
import { getAppRemovalPreview } from '../../services/appRemovalPreview.js';
import { removeAppBranchReconcileTracking } from '../../services/branchReconcileOutcome.js';

const router = Router();

// Lets the task form disable worktree/PR for a non-git app before submit (the
// create route refuses it with NOT_A_GIT_REPO). Left undefined — i.e. unknown,
// not "not a repo" — when the directory is missing or its probe cannot run.
// Only a positive answer is remembered, so `git init` shows at once; without it every
// list read spawns one git process per app. Spawn and create still ask git themselves.
const GIT_REPO_TTL_MS = 5 * 60_000;
const GIT_REPO_PROBE_CONCURRENCY = 16;
const knownGitRepos = new Map(); // repoPath -> expiry
async function withGitRepoFlag(app) {
  if (!app.repoPath || !(await pathExists(app.repoPath))) return app;
  if ((knownGitRepos.get(app.repoPath) ?? 0) > Date.now()) return { ...app, isGitRepo: true };
  const isGitRepo = await isRepo(app.repoPath, { unknownOnError: true });
  if (isGitRepo) knownGitRepos.set(app.repoPath, Date.now() + GIT_REPO_TTL_MS);
  else knownGitRepos.delete(app.repoPath);
  return { ...app, isGitRepo };
}

// A list scores every app, so it reads each saved tracker snapshot and starts no forge call.
const LIST_QUALITY = { readLaneIssues: (app, options) => readLaneIssues(app, { ...options, saved: true }) };

// Numeric local evidence only. This endpoint never invokes aggregate reads or forwards peer data.
router.get('/quality-federation', asyncHandler(async (req, res) => {
  const { days, repository, repositories, categories } = validateRequest(appQualityFederationQuerySchema, req.query);
  // `repository` keeps the v1 body. `repositories` is the list pull; older callers omit it.
  // Same caller gate as every other peer pull, so a paired peer's id is honored only with its verified pair credential.
  const { authorizePeerPull } = await import('../../services/sharing/peerPullAuthorization.js');
  const { callerId } = await authorizePeerPull(req, { route: 'quality-federation', alwaysEnforce: true });
  const payload = await exportPortosQuality(callerId, days, {}, repository, categories, repositories);
  if (!payload) throw new ServerError('Quality sharing requires a registered enabled sync peer and a known repository', {
    status: 403,
    code: 'PEER_PULL_FORBIDDEN',
    severity: 'warning',
  });
  res.json(payload);
}));

// Keep the dashboard's optional scores independent of PM2 and Git status reads.
router.get('/quality/summaries', asyncHandler(async (_req, res) => {
  const apps = await enrichAppsWithQuality(await appsService.getAllApps(), LIST_QUALITY);
  res.json(apps.map(({ id, quality }) => ({
    id,
    quality: {
      score: quality.score,
      ratedCategories: quality.ratedCategories,
      hasAssessments: quality.categories?.some(category => category.assessedAt) ?? false,
      unavailable: quality.unavailable,
    },
  })));
}));

// Keep live PM2/lifecycle status reads decoupled from registered app metadata.
router.get('/status', asyncHandler(async (_req, res) => {
  const rawApps = await appsService.getAllApps();
  const enriched = await enrichAppsWithPm2Status(rawApps, {
    timeoutMs: INTERACTIVE_PM2_READ_TIMEOUT_MS,
    includeScripts: false,
  });
  res.json(enriched.map(({ id, overallStatus, degraded = false, pm2Status = {}, uiPort, devUiPort, apiPort }) => ({
    id, overallStatus, degraded, pm2Status, uiPort, devUiPort, apiPort,
  })));
}));

const projectPickerApp = ({
  id, name, icon, appIconPath, archived, type, repoPath, jira, workTracker,
  defaultUseWorktree, defaultOpenPR, defaultPrCompletion,
  useAutoMerge, autoApprovePR, adminMerge, nativeLaunch,
}) => ({
  id, name, icon, appIconPath, archived, type, repoPath,
  jira: jira == null ? jira : { enabled: jira.enabled },
  workTracker, defaultUseWorktree, defaultOpenPR, defaultPrCompletion,
  useAutoMerge, autoApprovePR, adminMerge, nativeLaunch,
});

// GET /api/apps - List all apps with PM2 status. `view=nav` is the cheap
// sidebar projection; `view=picker` serves static picker fields in memory
// (with optional `includeGit=true` for task forms); `view=metadata` serves
// registered app records without waiting on PM2; `view=probe` returns only
// the fields the peer UI consumes.
router.get('/', asyncHandler(async (req, res) => {
  const { includeQuality, includeGit, view } = validateRequest(appListQuerySchema, req.query);
  const rawApps = await appsService.getAllApps();
  if (view === 'nav') {
    res.json(rawApps.map(({ id, name, icon, archived, type }) => ({ id, name, icon, archived, type })));
    return;
  }

  if (view === 'picker') {
    const pickerApps = rawApps.map(projectPickerApp);
    if (!requestHasHostControl(req)) {
      res.json(pickerApps.map(openApp));
      return;
    }
    const apps = includeGit === 'true'
      ? await mapWithConcurrency(pickerApps, GIT_REPO_PROBE_CONCURRENCY, withGitRepoFlag)
      : pickerApps;
    res.json(apps);
    return;
  }

  if (view === 'metadata') {
    const metaApps = await enrichAppsMetadata(rawApps);
    if (!requestHasHostControl(req)) {
      res.json(metaApps.map(app => openApp({ ...app, ...(app.privateLaunchPolicy ? { privateLaunchEnabled: true } : {}) })));
      return;
    }
    const apps = await mapWithConcurrency(metaApps, GIT_REPO_PROBE_CONCURRENCY, async app => ({
      ...await withGitRepoFlag(app),
      ...(app.privateLaunchPolicy ? await (await import('../../services/appOnboarding.js')).privateLaunchPresentation(app) : {}),
    }));
    res.json(includeQuality === 'true' ? await enrichAppsWithQuality(apps, LIST_QUALITY) : apps);
    return;
  }

  const pm2Apps = await enrichAppsWithPm2Status(rawApps, {
    timeoutMs: INTERACTIVE_PM2_READ_TIMEOUT_MS,
    includeScripts: view !== 'probe',
  });
  if (view === 'probe') {
    // The probe projection drops isGitRepo, so skip the per-checkout Git calls.
    res.json(pm2Apps.map(({ id, name, icon, overallStatus, uiPort, apiPort, type, pm2ProcessNames, privateLaunchPolicy }) => ({
      // A null uiPort keeps peers from linking to a port only this machine can reach.
      id, name, icon, overallStatus, apiPort, type,
      uiPort: privateLaunchPolicy || pm2ProcessNames?.includes(EIDOVERSE_PROCESS_NAME) ? null : uiPort,
    })));
    return;
  }

  if (!requestHasHostControl(req)) {
    res.json(pm2Apps.map(app => openApp({ ...app, ...(app.privateLaunchPolicy ? { privateLaunchEnabled: true } : {}) })));
    return;
  }

  const apps = await mapWithConcurrency(pm2Apps, GIT_REPO_PROBE_CONCURRENCY, async app => ({
    ...await withGitRepoFlag(app),
    ...(app.privateLaunchPolicy ? await (await import('../../services/appOnboarding.js')).privateLaunchPresentation(app) : {}),
  }));
  res.json(includeQuality === 'true' ? await enrichAppsWithQuality(apps, LIST_QUALITY) : apps);
}));

router.get('/:id/quality-history', loadApp, asyncHandler(async (req, res) => {
  const { days } = validateRequest(appQualityHistoryQuerySchema, req.query);
  res.json(await getAppQualityHistory(req.loadedApp, days));
}));

// GET /api/apps/:id/lane-health - What became of each audit lane's filed issues
// (#12088): a forge read on request, cached briefly in memory (`?refresh=1` bypasses), never stored on the app record.
router.get('/:id/lane-health', loadApp, asyncHandler(async (req, res) => {
  const { refresh } = validateRequest(refreshQuerySchema, req.query);
  res.json(await getAppLaneHealth(req.loadedApp, { refresh: refresh === '1' || refresh === 'true' }));
}));

// POST /api/apps/:id/quality-snapshot - Land this app's numeric snapshot as
// `.quality.json` through an immediately-merged PR. Deliberately NOT gated on
// publishQualitySnapshot: the toggle automates the audit hook, a manual call
// here is explicit intent.
router.post('/:id/quality-snapshot', loadApp, asyncHandler(async (req, res) => {
  res.json({ success: true, ...await publishAppQualitySnapshot(req.loadedApp) });
}));

// GET /api/apps/:id - Get single app
router.get('/:id', loadApp, asyncHandler(async (req, res) => {
  const app = req.loadedApp;
  const { includeQuality } = validateRequest(appQualityQuerySchema, req.query);

  // Non-PM2 apps skip PM2 status
  let statuses = {};
  let overallStatus = 'n/a';

  let degraded = false;
  if (usesAppLifecycle(app)) {
    overallStatus = await readAppLifecycleStatus(app);
    degraded = overallStatus === 'unknown';
  } else if (usesAppPm2(app)) {
    // A failed PM2 read is genuinely unknown, not "not running" — mark
    // `degraded` so the detail UI offers refresh-to-retry rather than a
    // misleading Start. Same derivation as the list endpoint.
    const { procMaps, failedHomes } = await readPm2HomeMaps([app]);
    const home = app.pm2Home || null;
    degraded = failedHomes.has(home);
    statuses = deriveProcessStatuses(app, procMaps.get(home), degraded);
    overallStatus = computeOverallStatus(Object.values(statuses), degraded);
  }

  // Auto-derive uiPort/apiPort/devUiPort from processes when not explicitly set
  const { uiPort, apiPort, devUiPort } = deriveAppPorts(app, usesAppLifecycle(app) ? [] : app.processes || []);

  // Read version from app's package.json if available, flag whether the repo
  // declares git submodules, and probe deploy/Xcode scripts in parallel.
  const [pkg, gitmodules, deployScript, xcodeScripts] = await Promise.all([
    app.repoPath ? readJSONFile(join(app.repoPath, 'package.json'), null, { logError: false }) : null,
    app.repoPath ? pathExists(join(app.repoPath, '.gitmodules')) : false,
    hasDeployScript(app),
    checkScripts(app),
  ]);
  const appVersion = pkg?.version || null;
  const hasSubmodules = gitmodules;

  // The detail read alone scans the checkout for applicability (cached per repo),
  // so the Quality tab's denominator and runner skip audits that cannot apply.
  const [enrichedApp] = includeQuality === 'true'
    ? await enrichAppsWithQuality([app], {
      // A detail read is the explicit retry: drop the list's sleeping-peer backoff.
      freshPeerPull: true,
      resolveApplicability: async (target) => (await import('../../services/appQualitySchedule.js')).inapplicableAuditReasons(target),
      readLaneIssues,
    })
    : [app];
  const { readManagedDependencyState } = await import('../../services/worktree/managedDependencyState.js');
  const dependencyState = await readManagedDependencyState(app).catch(error => {
    if (!['ENOTDIR', 'ENOENT'].includes(error.code)) console.warn(`⚠️ Dependency state unavailable: ${error.code || 'read failed'}`);
    return null;
  });
  const privateLaunch = app.privateLaunchPolicy ? await (await import('../../services/appOnboarding.js')).privateLaunchPresentation(app) : {};
  res.json({ ...enrichedApp, ...privateLaunch, dependencyState, uiPort, devUiPort, apiPort, overallStatus, degraded, pm2Status: statuses, appVersion, hasSubmodules, hasDeployScript: deployScript, xcodeScripts });
}));

const changesSandbox = (data) => data.sandbox !== undefined || data.contributionMode !== undefined;

// Docker starts and pulls in the background. The app is already saved, so a failure here is logged and the
// Workflow tab shows what Docker still needs. An app that neither was nor is sandboxed leaves Docker alone: moving the
// last one off removes a Docker that PortOS installed, which may be there for something else.
async function applySandboxChange(app, data, previous = null) {
  if (!changesSandbox(data)) return;
  if (!isAppSandboxed(app) && !(previous && isAppSandboxed(previous))) return;
  const { allowContainment, reconcileAppSandbox } = await import('../../services/appSandbox.js');
  const allowed = data.sandbox === 'docker' ? allowContainment() : Promise.resolve();
  await allowed.then(() => reconcileAppSandbox(app))
    .catch((err) => console.error(`❌ Applying the sandbox setting for ${app.name} failed: ${err.message}`));
}

// POST /api/apps - Create new app
router.post('/', asyncHandler(async (req, res, next) => {
  const data = validateRequest(appSchema, req.body);

  // Detect app icon before creation to avoid a double write
  if (data.repoPath) {
    const detectedIcon = await detectAppIcon(data.repoPath, data.type);
    if (detectedIcon) data.appIconPath = detectedIcon;
  }

  const app = await appsService.createApp(data);
  await applySandboxChange(app, data);
  notifyAppsChanged('create', app.id);
  res.status(201).json(app);
}));

// PUT /api/apps/:id - Update app
router.put('/:id', asyncHandler(async (req, res, next) => {
  const data = validateRequest(appUpdateSchema, req.body);

  // Only port edits need the canonical-config write-back; snapshot the
  // pre-update app just for those so ordinary updates (rename, archive,
  // jira/datadog) don't pay the extra read + fs stat. tlsPort is omitted: it's
  // synthetic (derived from cert presence / upgradeAppTls), never a literal in
  // ecosystem.config.cjs, so there's nothing to rewrite for it.
  const PORT_KEYS = ['apiPort', 'uiPort', 'devUiPort'];
  const hasPortUpdate = PORT_KEYS.some(key => key in data);
  const existing = hasPortUpdate || PRIVATE_LAUNCH_IDENTITY_FIELDS.some(key => key in data) ? await appsService.getAppById(req.params.id) : null;
  if (existing?.privateLaunchPolicy && privateLaunchIdentityDiffers(existing, data)) {
    throw new ServerError('Stop and disable private launch before changing the managed app identity or ports.', { status: 409, code: 'PRIVATE_LAUNCH_ACTIVE' });
  }

  if (data.lifecycle && existing && (!canUseAppLifecycle(existing) || !canUseAppLifecycle({ ...existing, ...data }))) {
    throw new ServerError('This built-in runtime requires its original update and recovery controls', { status: 422, code: 'APP_LIFECYCLE_UNSUPPORTED' });
  }

  // Port fields in apps.json are *derived* from ecosystem.config.cjs (the source
  // of truth PM2 reads). Persist the change to the canonical config FIRST,
  // before the derived registry: an unreadable/unwritable config then surfaces
  // as a failed request instead of a 200 that leaves apps.json and PM2
  // disagreeing (the write throws and bubbles to the error middleware).
  if (existing && usesAppPm2(existing) && !data.lifecycle && await pathExists(existing.repoPath)) {
    const { persistFailed, uiPortOverride, portCollision } = await applyEcosystemPortEdits(existing, data);

    // Pin the stored uiPort to the derived value for served-by-API apps. This
    // both overwrites the drawer's echoed/stale UI field and keeps the stored
    // value tracking apiPort — deleting `data.uiPort` would NOT be enough, since
    // updateApp merges omitted fields over the existing record, so a stale
    // explicit `uiPort` would survive (truthy) and block re-derivation. Writing
    // the derived value self-corrects on every save.
    if (uiPortOverride !== undefined) {
      data.uiPort = uiPortOverride;
    }

    // Collision gate: the edit would give one process a port another process in
    // the same ecosystem config already holds. Nothing was written; reject so the
    // user fixes the conflict rather than discovering it as a failed PM2 restart.
    if (portCollision) {
      throw new ServerError(
        `Port ${portCollision.newPort} is already used by the ${portCollision.heldBy} process (${portCollision.heldLabel}) in ${existing.name}'s ecosystem config — pick a port no other process claims.`,
        { status: 422, code: 'PORT_COLLISION' }
      );
    }

    // Honesty gate: if the user changed a port we could NOT write to the
    // source-of-truth config, reject the whole update rather than persist a
    // registry value PM2 will contradict (and the next refresh will revert).
    if (persistFailed) {
      throw new ServerError(
        `Could not persist port change to ${existing.name}'s ecosystem config — the port is derived from process config or is not a literal value. Edit the ecosystem.config.cjs directly to change this port.`,
        { status: 422, code: 'PORT_NOT_PERSISTABLE' }
      );
    }
  }

  // updateApp shallow-REPLACES nested objects, so the overrides go through their
  // merge helper instead: a partial patch must not turn off the app's other task
  // schedules. The helper also re-times parked work and clears disabled watchers.
  const { taskTypeOverrides, ...rest } = data;
  const previous = existing ?? (changesSandbox(data) ? await appsService.getAppById(req.params.id) : null);
  let app = await appsService.updateApp(req.params.id, rest);

  if (!app) {
    throw new ServerError('App not found', { status: 404, code: 'NOT_FOUND' });
  }

  if (taskTypeOverrides !== undefined) {
    app = await appsService.updateAppTaskTypeOverrides(req.params.id, taskTypeOverrides) || app;
  }

  await applySandboxChange(app, data, previous);
  notifyAppsChanged('update', req.params.id);
  res.json(app);
}));

// GET /api/apps/:id/removal-preview - Check for remaining local Git work.
router.get('/:id/removal-preview', loadApp, asyncHandler(async (req, res) => {
  res.json(await getAppRemovalPreview(req.loadedApp));
}));

// DELETE /api/apps/:id - Remove the registration, never the repository.
router.delete('/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (id === PORTOS_APP_ID) {
    throw new ServerError('PortOS baseline app cannot be deleted', { status: 403, code: 'PROTECTED' });
  }

  const { acknowledgeWorktrees } = validateRequest(appRemovalQuerySchema, req.query);
  const app = await appsService.getAppById(id);
  if (!app) throw new ServerError('App not found', { status: 404, code: 'NOT_FOUND' });
  if (app.privateLaunchPolicy) throw new ServerError('Stop and disable private launch before removing this app registration.', { status: 409, code: 'PRIVATE_LAUNCH_ACTIVE' });
  if (!acknowledgeWorktrees) {
    const preview = await getAppRemovalPreview(app);
    if (preview.remainingCount || preview.inventoryUnavailable) {
      throw new ServerError('Review remaining worktrees or explicitly remove the app anyway.', {
        status: 409, code: 'APP_REMOVAL_WORKTREES_PENDING', context: preview
      });
    }
  }

  const deleted = await appsService.deleteApp(id);
  if (!deleted) throw new ServerError('App not found', { status: 404, code: 'NOT_FOUND' });

  // The app is already removed. Never report that the registration survived
  // if schedule storage is unavailable; the read side excludes missing apps.
  await removeAppBranchReconcileTracking(id).catch(error => {
    console.error(`❌ Could not clear branch reconciliation tracking for removed app ${id}: ${error.message}`);
  });
  notifyAppsChanged('delete', id);
  res.status(204).send();
}));

// POST /api/apps/:id/archive - Archive app (exclude from COS tasks)
router.post('/:id/archive', asyncHandler(async (req, res) => {
  if (req.params.id === PORTOS_APP_ID) {
    throw new ServerError('PortOS baseline app cannot be archived', { status: 403, code: 'PROTECTED' });
  }

  const app = await appsService.archiveApp(req.params.id);

  if (!app) {
    throw new ServerError('App not found', { status: 404, code: 'NOT_FOUND' });
  }

  console.log(`📦 Archived app: ${app.name}`);
  notifyAppsChanged('archive', app.id);
  res.json(app);
}));

// POST /api/apps/:id/unarchive - Unarchive app (include in COS tasks)
router.post('/:id/unarchive', asyncHandler(async (req, res) => {
  const app = await appsService.unarchiveApp(req.params.id);

  if (!app) {
    throw new ServerError('App not found', { status: 404, code: 'NOT_FOUND' });
  }

  console.log(`📤 Unarchived app: ${app.name}`);
  notifyAppsChanged('unarchive', app.id);
  res.json(app);
}));

export default router;
