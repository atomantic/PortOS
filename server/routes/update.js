import { withoutSoftwareJobLines } from '../lib/softwareJobLog.js';
import { requestHasHostControl } from '../services/authGate.js';
import { emitToOperatorsOn } from '../services/socketIo.js';
import { Router } from '../lib/http/index.js';
import {
  ignoreUpdateSchema,
  blenderInstallSchema,
  nodeUpdateSchema,
  pm2UpdateSchema,
  softwareQuerySchema,
  syncForkSchema,
  executeUpdateSchema,
} from '../lib/updateValidation.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { UPSTREAM_FULL_NAME } from '../lib/gitRemote.js';
import * as updateChecker from '../services/updateChecker.js';
import { getNodeRuntimeStatus, repairPm2BootPrivacy, repairStartup, startNodeUpdate, startPm2Update } from '../services/nodeRuntime.js';
import { runtimeUpdateEvents } from '../services/runtimeUpdateEvents.js';
import { startPortosSelfUpdate } from '../services/portosSelfUpdate.js';
import {
  AUTO_UPDATE_MIN_INTERVAL_HOURS_MAX,
  AUTO_UPDATE_MIN_INTERVAL_HOURS_MIN,
  storableAutoUpdateConfig,
} from '../lib/sharedSchemas.js';
import {
  homebrewHoldSchema,
  homebrewIgnoreSchema,
  homebrewRepairSchema,
  homebrewStatusQuerySchema,
  homebrewUpgradeSchema,
  softwareAutoQuerySchema,
  softwareHistoryQuerySchema,
} from '../lib/softwareValidation.js';
import {
  countActiveCosAgents,
  getPersistentMindImageWorkGuard,
} from '../services/updatePreflight.js';

const router = Router();

// GET /api/update/status — returns update state (also clears stale locks).
// `activeCosAgents` counts live CoS agent processes (direct + runner spawns) so
// the UI can suppress the reconcile/update actions while an agent is in flight —
// updating restarts PortOS and would sever those live processes (issue: don't
// restart out from under a running agent).
router.get('/status', asyncHandler(async (req, res) => {
  await updateChecker.clearStaleUpdateInProgress();
  const [status, persistentMindImages, activeCosAgents] = await Promise.all([
    updateChecker.getUpdateStatus(),
    getPersistentMindImageWorkGuard(),
    countActiveCosAgents(),
  ]);
  res.json({ ...status, activeCosAgents, persistentMindImages });
}));

// GET /api/update/auto — everything the Update tab needs to explain what the
// unattended updater is doing: the effective config, its own runtime record,
// whether the checkout is in a state it may run against, and the running work
// that holds it back (the scheduler's own `updateHoldingActivity` verdict).
//
// Its OWN route rather than a block on /status, and the four imports
// are deferred: activity invalidations of /status must not drag a git status
// walk into the cheaper update status read,
// and a static import of the activity/readiness graph would pull the whole CoS
// + git subtree into every suite that mounts this router (see "Import scoping"
// in server/AGENTS.md). `sharedSchemas` is already in this module's static
// closure through the validation modules it imports, so it stays a plain import.
router.get('/auto', asyncHandler(async (req, res) => {
  const [{ getSettings }, { checkUpdateRepoReadiness }, { getSystemActivity }, { updateHoldingActivity }] = await Promise.all([
    import('../services/settings.js'),
    import('../services/updateRepoReadiness.js'),
    import('../services/activeProcessing.js'),
    import('../lib/systemIdle.js'),
  ]);
  const [settings, runtime] = await Promise.all([
    getSettings().catch(() => null),
    updateChecker.getAutoUpdateRuntime(),
  ]);
  const config = storableAutoUpdateConfig(settings?.autoUpdate);
  // The two expensive halves answer "what is the scheduler waiting for", which
  // is not a question while the scheduler is off (the shipped default).
  // No fetch either way: refreshing origin refs is the scheduler's own tick,
  // not a network hop every viewer of this tab pays for.
  const [repo, processing] = config.enabled
    ? await Promise.all([
      checkUpdateRepoReadiness({ fetch: false }).catch(() => null),
      getSystemActivity().catch(() => null),
    ])
    : [null, null];
  res.json({
    // Storable keys only — the panel hands this straight back on the next save,
    // and the settings schema is strict.
    config,
    // Server-authoritative bounds so the form's clamp can't drift from what the
    // schema enforces (the `parallelLimitBounds` pattern in routes/settings.js).
    bounds: { minIntervalHours: { min: AUTO_UPDATE_MIN_INTERVAL_HOURS_MIN, max: AUTO_UPDATE_MIN_INTERVAL_HOURS_MAX } },
    runtime,
    repo,
    activity: updateHoldingActivity(processing?.activity),
  });
}));

// POST /api/update/check — triggers manual check. `manual: true` bypasses the
// unattended scheduler's gh backoff — a user who explicitly asked for a check
// must get a real attempt, not a silent rejection from a cooldown the
// background poller armed on its own.
router.post('/check', asyncHandler(async (req, res) => {
  const result = await updateChecker.checkForUpdate({ manual: true });
  res.json(result);
}));

// POST /api/update/ignore — adds version to ignored list
router.post('/ignore', asyncHandler(async (req, res) => {
  const { version } = validateRequest(ignoreUpdateSchema, req.body);
  await updateChecker.ignoreVersion(version.replace(/^v/, ''));
  const status = await updateChecker.getUpdateStatus();
  res.json(status);
}));

// DELETE /api/update/ignore — clears all ignored versions
router.delete('/ignore', asyncHandler(async (req, res) => {
  await updateChecker.clearIgnored();
  const status = await updateChecker.getUpdateStatus();
  res.json(status);
}));

// POST /api/update/sync-fork — fast-forward the user's GitHub fork from upstream
// via `gh repo sync`. Non-destructive: gh refuses to overwrite divergent fork
// history without --force, so a 409 FORK_DIVERGED here means the fork's main has
// commits not on upstream (user customizations). Other failures (gh missing,
// network, etc.) bubble as 502 FORK_SYNC_FAILED.
router.post('/sync-fork', asyncHandler(async (req, res) => {
  const { branch } = validateRequest(syncForkSchema, req.body || {});
  // Surface git-binary/spawn failures as a structured 502 instead of an
  // unclassified 500 — the UI banner relies on err.message for guidance.
  const info = await updateChecker.getRemoteInfo().catch(err => {
    throw new ServerError(`Could not inspect git origin remote: ${err.message}`,
      { status: 502, code: 'GIT_UNAVAILABLE' });
  });
  if (!info?.hasOrigin) {
    throw new ServerError('No git origin remote found — fork sync requires a GitHub remote.',
      { status: 400, code: 'NO_ORIGIN' });
  }
  if (!info.isGithub) {
    throw new ServerError('Origin remote is not on GitHub — fork sync is GitHub-only.',
      { status: 400, code: 'NOT_GITHUB' });
  }
  if (info.isUpstream) {
    throw new ServerError(`Origin is already the upstream ${UPSTREAM_FULL_NAME} — nothing to sync.`,
      { status: 400, code: 'ALREADY_UPSTREAM' });
  }
  if (!info.isFork) {
    throw new ServerError(
      `Origin ${info.fullName} is not a fork of ${UPSTREAM_FULL_NAME} (repo name differs). ` +
      `Fork sync requires the origin to be a GitHub fork.`,
      { status: 400, code: 'NOT_A_FORK' }
    );
  }

  // Default mirrors syncFork()'s internal default so error messaging matches
  // the actual branch the gh call targeted.
  const targetBranch = branch || 'main';
  const result = await updateChecker.syncFork({ branch, remoteInfo: info }).catch(err => {
    const msg = err.message || 'Fork sync failed';
    // gh's "would not be a fast forward" / "diverged" error → 409 so client
    // can show the "you have local customizations" guidance
    if (/fast forward|diverge|non-fast/i.test(msg)) {
      throw new ServerError(
        `Fork sync would overwrite commits on ${info.fullName}'s ${targetBranch} branch (GitHub): ${msg}. ` +
        `Move customizations to a feature branch, PR them upstream, or run ` +
        `\`gh repo sync ${info.fullName} --branch ${targetBranch} --force\` from a terminal if you want to discard them.`,
        { status: 409, code: 'FORK_DIVERGED' }
      );
    }
    throw new ServerError(msg, { status: 502, code: 'FORK_SYNC_FAILED' });
  });

  res.json(result);
}));

// POST /api/update/execute — kicks off update
router.post('/execute', asyncHandler(async (req, res) => {
  const { acknowledgeFork, acknowledgePersistentMindImageBackup, acknowledgeInterruption, reconcile } = validateRequest(executeUpdateSchema, req.body || {});

  // Every refusal, the update lock, and the fire-and-forget launch live in
  // `portosSelfUpdate` — shared with App Management's Git tab so both entry
  // points into update.sh behave identically (#5984, and the Git tab hang the
  // shared launcher was extracted to fix).
  const { started, tag } = await startPortosSelfUpdate({
    io: req.app.get('io'),
    acknowledgeFork,
    acknowledgePersistentMindImageBackup,
    acknowledgeInterruption,
    mode: reconcile ? 'reconcile' : 'release',
  });

  res.json({ started, tag });
}));

// GET /api/update/node-runtime — the Node.js PortOS runs on, newer stable and
// security releases, nvm, pm2 (shipped, daemon, terminal CLI) and the boot script.
router.get('/node-runtime', asyncHandler(async (req, res) => {
  const status = await getNodeRuntimeStatus();
  res.json(requestHasHostControl(req) ? status : {
    ...status, job: withoutSoftwareJobLines(status.job), lastJob: withoutSoftwareJobLines(status.lastJob),
  });
}));

// GET /api/update/software — every additional component PortOS manages, for
// Settings › Software. Read-only; actions go to each component's own endpoint.
router.get('/software', asyncHandler(async (req, res) => {
  const { getSoftwareInventory } = await import('../services/softwareInventory.js');
  const { fresh } = validateRequest(softwareQuerySchema, req.query);
  res.json(await getSoftwareInventory({ fresh: fresh === '1', includeJobLogs: requestHasHostControl(req) }));
}));

// GET /api/update/software/history — the last software and Homebrew maintenance runs.
router.get('/software/history', asyncHandler(async (req, res) => {
  validateRequest(softwareHistoryQuerySchema, req.query);
  const { listSoftwareMaintenanceHistory } = await import('../services/softwareHistory.js');
  res.json(await listSoftwareMaintenanceHistory());
}));

// GET /api/update/software/auto — automatic software maintenance config, runtime
// state, platform support, and live activity blockers for Settings › Software.
router.get('/software/auto', asyncHandler(async (req, res) => {
  validateRequest(softwareAutoQuerySchema, req.query);
  const { getSoftwareAutoMaintenanceStatus } = await import('../services/software/softwareAutoMaintenance.js');
  res.json(await getSoftwareAutoMaintenanceStatus());
}));

// GET /api/update/browser — the periodically observed managed Chrome version.
router.get('/browser', asyncHandler(async (req, res) => {
  const { getBrowserUpdateSnapshot } = await import('../services/runtimeUpdateReview.js');
  res.json(getBrowserUpdateSnapshot());
}));

// POST /api/update/node-runtime — install an offered Node with nvm and restart
// PortOS on it. Refuses while anything a restart would kill is running.
// Progress streams on `portos:update:step`.
router.post('/node-runtime', asyncHandler(async (req, res) => {
  const { version, acknowledgeBusy } = validateRequest(nodeUpdateSchema, req.body || {});
  res.status(202).json(await startNodeUpdate({ version, acknowledgeBusy, io: req.app.get('io') }));
}));

// POST /api/update/node-runtime/startup — repoint the macOS pm2 LaunchAgent at
// PortOS's Node. No restart; launchd reads it at the next login.
router.post('/node-runtime/startup', asyncHandler(async (req, res) => {
  const fixed = Boolean(await repairStartup());
  if (!fixed) {
    throw new ServerError('Start-on-boot can\'t be updated from PortOS here. Run the command shown instead.', { status: 409, code: 'STARTUP_NOT_FIXABLE' });
  }
  emitToOperatorsOn(req.app.get('io'), 'portos:node-runtime:changed', { reason: 'startup' });
  runtimeUpdateEvents.emit('changed');
  res.json({ fixed });
}));

// POST /api/update/pm2 — align the terminal's pm2 CLI and the daemon with the
// pm2 PortOS ships, or explicitly apply privacy defaults to the running daemon.
router.post('/pm2', asyncHandler(async (req, res) => {
  const options = validateRequest(pm2UpdateSchema, req.body || {});
  res.status(202).json(await startPm2Update({ ...options, io: req.app.get('io') }));
}));

// Repair the variables in an existing, writable boot service without restarting PM2.
router.post('/pm2/boot-privacy', asyncHandler(async (req, res) => {
  const result = repairPm2BootPrivacy();
  emitToOperatorsOn(req.app.get('io'), 'portos:node-runtime:changed', { reason: 'pm2-boot-privacy' });
  res.json(result);
}));

// POST /api/update/software/blender — download the newest verified Blender of the
// series PortOS is checked against (macOS), select it for Code Animation and re-run
// its execution check. Progress streams on `software:blender`.
router.post('/software/blender', asyncHandler(async (req, res) => {
  const { acknowledgeBusy, expectedVersion } = validateRequest(blenderInstallSchema, req.body || {});
  const { startBlenderInstall } = await import('../services/blenderInstaller.js');
  res.status(202).json(await startBlenderInstall({ acknowledgeBusy, expectedVersion, io: req.app.get('io') }));
}));

// POST /api/update/software/gh — install the GitHub CLI where it can run unattended.
// Progress streams on `software:gh`.
router.post('/software/gh', asyncHandler(async (req, res) => {
  const { startGhCliInstall } = await import('../services/ghCliInstall.js');
  res.status(202).json(startGhCliInstall({ io: req.app.get('io') }));
}));

// POST /api/update/software/docker — install Docker where it can run unattended.
// Progress streams on `software:docker`.
router.post('/software/docker', asyncHandler(async (_req, res) => {
  const { startDockerInstall } = await import('../services/dockerInstall.js');
  res.status(202).json(startDockerInstall());
}));

// POST /api/update/software/ffmpeg — install FFmpeg where scripts/ensure-ffmpeg.js
// can run unattended. Progress streams on `software:ffmpeg`.
router.post('/software/ffmpeg', asyncHandler(async (req, res) => {
  const { startFfmpegInstall } = await import('../services/ffmpegInstall.js');
  res.status(202).json(startFfmpegInstall({ io: req.app.get('io') }));
}));

// POST /api/update/software/supercollider — rebuild the managed SuperCollider image
// for this PortOS and re-prove it. Progress streams on `software:supercollider`.
router.post('/software/supercollider', asyncHandler(async (req, res) => {
  const { startSuperColliderRebuild } = await import('../services/superColliderRebuild.js');
  res.status(202).json(startSuperColliderRebuild({ io: req.app.get('io') }));
}));

// GET /api/update/software/homebrew — outdated Homebrew packages with the risk each
// upgrade carries for PortOS, and problems visible now (macOS). `fresh=1` runs
// `brew update` first.
router.get('/software/homebrew', asyncHandler(async (req, res) => {
  const { fresh } = validateRequest(homebrewStatusQuerySchema, req.query);
  const { getHomebrewStatus } = await import('../services/homebrewUpgrades.js');
  const status = await getHomebrewStatus({ fresh: fresh === '1' });
  res.json(requestHasHostControl(req) ? status : {
    ...status, job: withoutSoftwareJobLines(status.job), lastRun: withoutSoftwareJobLines(status.lastRun),
  });
}));

// POST /api/update/software/homebrew/upgrade — upgrade the named packages, then
// check and repair what PortOS runs on. Progress streams on `software:homebrew`.
router.post('/software/homebrew/upgrade', asyncHandler(async (req, res) => {
  const { names, acknowledgeRisk, acknowledgeBusy } = validateRequest(homebrewUpgradeSchema, req.body || {});
  const { startHomebrewJob } = await import('../services/homebrewUpgrades.js');
  res.status(202).json(await startHomebrewJob({ kind: 'upgrade', names, acknowledgeRisk, acknowledgeBusy, io: req.app.get('io') }));
}));

// POST /api/update/software/homebrew/repair — the post-upgrade check and repair on
// its own, for an upgrade run in a terminal.
router.post('/software/homebrew/repair', asyncHandler(async (req, res) => {
  const { acknowledgeBusy } = validateRequest(homebrewRepairSchema, req.body || {});
  const { startHomebrewJob } = await import('../services/homebrewUpgrades.js');
  res.status(202).json(await startHomebrewJob({ kind: 'repair', acknowledgeBusy, io: req.app.get('io') }));
}));

// POST /api/update/software/homebrew/ignore — PortOS-only upgrade preference.
router.post('/software/homebrew/ignore', asyncHandler(async (req, res) => {
  const preference = validateRequest(homebrewIgnoreSchema, req.body || {});
  const { setHomebrewIgnored } = await import('../services/homebrewUpgrades.js');
  res.json(await setHomebrewIgnored({ ...preference, io: req.app.get('io') }));
}));

// POST /api/update/software/homebrew/hold — `brew pin` / `brew unpin` formulae.
router.post('/software/homebrew/hold', asyncHandler(async (req, res) => {
  const { names, hold } = validateRequest(homebrewHoldSchema, req.body || {});
  const { setHomebrewHold } = await import('../services/homebrewUpgrades.js');
  res.json(await setHomebrewHold({ names, hold, io: req.app.get('io') }));
}));

export default router;
