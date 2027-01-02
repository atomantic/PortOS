/**
 * App runtime lifecycle: PM2 start/stop/restart, update, build, logs,
 * and ecosystem-config refresh.
 *
 *   POST /:id/native-launch  → { success, processName, result }
 *   POST /:id/start          → { success, results }
 *   POST /:id/stop           → { success, results }
 *   POST /:id/restart        → { success, results }  (self-restart for PortOS)
 *   POST /:id/update         → { success, steps, progress }
 *   POST /:id/build          → { success, output }
 *   GET  /:id/logs           → { processName, lines, logs }
 *   POST /:id/refresh-config → { success, updated, app, processes }
 */

import { Router } from '../../lib/http/index.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { join, extname, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { tryReadFile, safeJSONParse } from '../../lib/fileUtils.js';
import { isPathInsideDir } from '../../lib/pathSafety.js';
import * as appsService from '../../services/apps.js';
import { notifyAppsChanged, PORTOS_APP_ID } from '../../services/apps.js';
import * as pm2Service from '../../services/pm2.js';
import { restartPortosSoon } from '../../services/selfRestart.js';
import * as appBuilder from '../../services/appBuilder.js';
import { logAction } from '../../services/history.js';
import { asyncHandler, ServerError } from '../../lib/errorHandler.js';
import { parseEcosystemFromPath } from '../../services/streamingDetect.js';
import { usesAppLifecycle, usesAppPm2, isDesktopType } from '../../services/appProcessTypes.js';
import { detectAppIcon, isUsableSvg, resolveContainedIcon } from '../../services/appIconDetect.js';
import { loadApp, pathExists } from './shared.js';
import { ecosystemAppFields } from '../../lib/ecosystemProcessPorts.js';
import { EIDOVERSE_PROCESS_NAME } from '../../lib/eidoverse/eidoversePort.js';
import { launchEidoverseProcess, restartEidoverseProcess } from '../../services/eidoverse/eidoverseLaunch.js';
import { operateAppLifecycle, runAppLifecycleCommand } from '../../services/appRuntime/lifecycleCommands.js';
import { claimRepoOperation, endRepoOperation } from '../../services/appOperations.js';
import { maintenance } from '../../lib/maintenanceAdmission.js';
import { appLogsQuerySchema, pm2ProcessNameSchema } from '../../lib/sharedSchemas.js';

// PM2 failures are caught into per-process `{ success: false, error }` results so
// every process is attempted; surface them as an HTTP error afterwards so the
// client's request() toasts instead of treating the 200 as finished.
function assertProcessResultsSucceeded(action, results) {
  const failed = Object.entries(results).filter(([, r]) => r.success === false);
  if (failed.length === 0) return;
  const detail = failed.map(([name, r]) => `${name}: ${r.error || 'unknown error'}`).join('; ');
  throw new ServerError(`Failed to ${action} ${detail}`, {
    status: 502,
    code: 'APP_PROCESS_ACTION_FAILED',
    context: { results }
  });
}

const findProcessSpec = (app, name) =>
  Array.isArray(app.processes) ? app.processes.find(proc => proc?.name === name) ?? null : null;

const hasLocalLaunchSpec = (spec) => Boolean(
  spec && (
    spec.command
    || spec.cwd
    || (spec.env && typeof spec.env === 'object' && Object.keys(spec.env).length > 0)
  )
);

function resolveLocalProcessLaunch(app, name, fallbackCommand, singleProcessPort = null) {
  const spec = findProcessSpec(app, name);
  let cwd = app.repoPath;
  if (spec?.cwd) {
    const candidate = resolve(app.repoPath, spec.cwd);
    if (!isPathInsideDir(app.repoPath, candidate)) {
      throw new ServerError(`Process '${name}' cwd escapes the app repository`, {
        status: 400,
        code: 'INVALID_PROCESS_CWD',
      });
    }
    cwd = candidate;
  }
  const command = spec?.command || fallbackCommand;
  const port = spec?.port ?? spec?.ports?.api ?? spec?.ports?.ui ?? spec?.ports?.devUi ?? singleProcessPort ?? null;
  const env = spec?.env && typeof spec.env === 'object' && Object.keys(spec.env).length > 0
    ? spec.env
    : undefined;
  const isLocalSpec = hasLocalLaunchSpec(spec);
  return {
    cwd,
    command,
    isLocalSpec,
    options: {
      pm2Home: app.pm2Home,
      port,
      ...(env ? { env } : {}),
      ...(isLocalSpec ? { recreate: true } : {}),
    },
  };
}

const router = Router();

async function withConfiguredOperation(app, action, callback) {
  const claim = claimRepoOperation(app.repoPath, action);
  if (!claim.ok) throw new ServerError(claim.message, { status: 409, code: 'APP_LIFECYCLE_BUSY' });
  try {
    return await maintenance.run('app-operation', claim.resource, callback);
  } finally {
    endRepoOperation(claim.resource, claim.operation);
  }
}


async function withPrivateLaunchOperation(app, action, callback) {
  return withConfiguredOperation(app, action, async () => {
    const current = await appsService.getAppById(app.id);
    if (!current?.privateLaunchPolicy || current.privateLaunchPolicy.token !== app.privateLaunchPolicy.token
      || current.repoPath !== app.repoPath || current.pm2Home !== app.pm2Home) {
      throw new ServerError('Private launch settings changed. Refresh and retry.', { status: 409 });
    }
    const options = await (await import('../../services/appOnboarding.js')).privateLaunchOptions(current);
    return callback(options);
  });
}

async function handleConfiguredLifecycle(app, action, res) {
  const result = await withConfiguredOperation(app, action, () => operateAppLifecycle(app, action));
  await logAction(action, app.id, app.name, { lifecycle: 'commands' }, true);
  notifyAppsChanged(action, app.id);
  return res.json({ success: true, results: { [app.name]: result } });
}

async function launchDesktopProcess(app, processName, command) {
  const current = await pm2Service.getAppStatus(processName, app.pm2Home).catch(() => null);
  if (['online', 'launching'].includes(current?.status)) {
    return { success: true, alreadyRunning: true };
  }

  // PM2 keeps a stopped process's original interpreter. Recreate only inactive
  // desktop targets so a corrected shell launcher is not still forked by Node.
  if (['stopped', 'errored'].includes(current?.status)) {
    const removal = await pm2Service.deleteApp(processName, app.pm2Home)
      .catch(err => ({ success: false, error: err.message }));
    if (removal.success === false) {
      return { success: false, error: `Could not replace the previous launch: ${removal.error}` };
    }
  }

  return pm2Service.startWithCommand(
    processName,
    app.repoPath,
    command,
    { autorestart: false, pm2Home: app.pm2Home }
  ).catch(err => ({ success: false, error: err.message }));
}

// POST /api/apps/:id/native-launch - Launch an optional native/GUI target
router.post('/:id/native-launch', loadApp, asyncHandler(async (req, res) => {
  const app = req.loadedApp;
  const target = app.nativeLaunch;
  if (usesAppLifecycle(app) || !target) {
    throw new ServerError('No native launch target is configured', { status: 400, code: 'NATIVE_LAUNCH_NOT_CONFIGURED' });
  }
  if (!await pathExists(app.repoPath)) {
    throw new ServerError('App repo path does not exist', { status: 400, code: 'PATH_NOT_FOUND' });
  }

  const result = await launchDesktopProcess(app, target.processName, target.command);
  if (result.alreadyRunning) {
    return res.json({
      success: true,
      processName: target.processName,
      result
    });
  }

  const success = result.success !== false;
  await logAction('native-launch', app.id, app.name, { processName: target.processName, label: target.label }, success);
  notifyAppsChanged('native-launch');

  if (!success) {
    throw new ServerError(`Could not launch ${target.label}: ${result.error}`, {
      status: 500,
      code: 'NATIVE_LAUNCH_FAILED'
    });
  }

  res.json({ success: true, processName: target.processName, result });
}));

// POST /api/apps/:id/start - Start app via PM2
router.post('/:id/start', loadApp, asyncHandler(async (req, res) => {
  const app = req.loadedApp;

  if (app.privateLaunchPolicy && usesAppLifecycle(app)) throw new ServerError('Disable private launch before switching the app lifecycle.', { status: 409 });
  if (usesAppLifecycle(app)) return handleConfiguredLifecycle(app, 'start', res);

  if (!usesAppPm2(app)) {
    throw new ServerError(`${app.type} apps cannot be started via PM2`, { status: 400, code: 'NOT_PM2_APP' });
  }

  const processNames = app.pm2ProcessNames || [app.name.toLowerCase().replace(/\s+/g, '-')];

  // Desktop/GUI apps (a game window) are driven from their own startCommands with
  // autorestart OFF — never wrapped in a web-server ecosystem config. A window
  // closing is a normal exit, and relaunching it would loop forever.
  const desktop = isDesktopType(app.type);

  // Check if ecosystem config exists - prefer using it for proper env var handling.
  // A desktop app is command-launched even if the repo also ships an ecosystem
  // config for its (unrelated) web processes.
  const ecosystemChecks = await Promise.all(
    ['ecosystem.config.cjs', 'ecosystem.config.js'].map(f => pathExists(`${app.repoPath}/${f}`))
  );
  // The Eidoverse sequencer only ever starts through its loopback command.
  const hasEcosystem = !desktop && !processNames.includes(EIDOVERSE_PROCESS_NAME) && ecosystemChecks.some(Boolean);

  if (app.privateLaunchPolicy && !hasEcosystem) throw new ServerError('Private launch requires the verified ecosystem config.', { status: 409 });
  let results = {};

  if (hasEcosystem) {
    // Use ecosystem config for proper env/port configuration, recreating
    // existing entries so a changed launcher in the config takes effect.
    // PortOS cannot delete its own running processes, so it starts in place.
    const start = app.id === PORTOS_APP_ID ? pm2Service.startFromEcosystem : pm2Service.relaunchFromEcosystem;
    const launch = app.privateLaunchPolicy
      ? withPrivateLaunchOperation(app, 'start', options => start(app.repoPath, processNames, app.pm2Home, options))
      : start(app.repoPath, processNames, app.pm2Home);
    const result = await launch
      .catch(err => ({ success: false, error: err.message }));
    // Map result to each process name for consistent response format
    for (const name of processNames) {
      results[name] = result;
    }
  } else {
    // Fallback to command-based start for apps without ecosystem config
    const commands = app.startCommands?.length ? app.startCommands : ['npm run dev'];
    // Pin the app's own port so PortOS's PORT can't leak in through the
    // inherited environment (see startWithCommand). Only a single-process app
    // has an unambiguous port — for a multi-process app the recorded ports
    // can't be mapped to process names here, and handing every process the
    // same PORT would collide them against each other.
    const singleProcessPort = processNames.length === 1
      ? (app.apiPort || app.uiPort || null)
      : null;
    for (let i = 0; i < processNames.length; i++) {
      const name = processNames[i];
      const command = commands[i] || commands[0];
      if (desktop) {
        results[name] = await launchDesktopProcess(app, name, command);
        continue;
      }
      const launchSpec = resolveLocalProcessLaunch(app, name, command, singleProcessPort);
      const launch = name === EIDOVERSE_PROCESS_NAME
        ? launchEidoverseProcess(app)
        : pm2Service.startWithCommand(name, launchSpec.cwd, launchSpec.command, launchSpec.options);
      const result = await launch
        .catch(err => ({ success: false, error: err.message }));
      results[name] = result;
    }
  }

  const allSuccess = Object.values(results).every(r => r.success !== false);
  await logAction('start', app.id, app.name, { processNames }, allSuccess);
  notifyAppsChanged('start');

  assertProcessResultsSucceeded('start', results);
  res.json({ success: true, results });
}));

// POST /api/apps/:id/stop - Stop app
router.post('/:id/stop', loadApp, asyncHandler(async (req, res) => {
  const app = req.loadedApp;

  if (usesAppLifecycle(app)) return handleConfiguredLifecycle(app, 'stop', res);

  if (!usesAppPm2(app)) {
    throw new ServerError(`${app.type} apps cannot be stopped via PM2`, { status: 400, code: 'NOT_PM2_APP' });
  }

  const results = {};

  for (const name of app.pm2ProcessNames || []) {
    const result = await pm2Service.stopApp(name, app.pm2Home)
      .catch(err => ({ success: false, error: err.message }));
    results[name] = result;
  }

  const allSuccess = Object.values(results).every(r => r.success !== false);
  await logAction('stop', app.id, app.name, { processNames: app.pm2ProcessNames }, allSuccess);
  notifyAppsChanged('stop');

  assertProcessResultsSucceeded('stop', results);
  res.json({ success: true, results });
}));

// POST /api/apps/:id/restart - Restart app
router.post('/:id/restart', loadApp, asyncHandler(async (req, res) => {
  const app = req.loadedApp;

  if (app.privateLaunchPolicy && usesAppLifecycle(app)) throw new ServerError('Disable private launch before switching the app lifecycle.', { status: 409 });
  if (usesAppLifecycle(app)) return handleConfiguredLifecycle(app, 'restart', res);

  if (!usesAppPm2(app)) {
    throw new ServerError(`${app.type} apps cannot be restarted via PM2`, { status: 400, code: 'NOT_PM2_APP' });
  }

  // Self-restart: respond first, then restart after a delay so the response reaches the client
  if (app.id === PORTOS_APP_ID) {
    await logAction('restart', app.id, app.name, { processNames: app.pm2ProcessNames }, true);
    notifyAppsChanged('restart');
    res.json({ success: true, selfRestart: true });
    restartPortosSoon(app.pm2ProcessNames || [], { pm2Home: app.pm2Home });
    return;
  }

  const results = {};
  // Desktop apps are command-launched, never from the ecosystem config.
  const desktop = isDesktopType(app.type);
  const processNames = app.pm2ProcessNames || [];
  const hasAnyLocalSpec = !desktop && !app.privateLaunchPolicy
    && processNames.some(name => hasLocalLaunchSpec(findProcessSpec(app, name)));
  const hasEcosystem = hasAnyLocalSpec
    ? (await Promise.all(
      ['ecosystem.config.cjs', 'ecosystem.config.js'].map(f => pathExists(`${app.repoPath}/${f}`))
    )).some(Boolean)
    : false;
  const commands = app.startCommands?.length ? app.startCommands : ['npm run dev'];
  const singleProcessPort = processNames.length === 1
    ? (app.apiPort || app.uiPort || null)
    : null;

  for (let i = 0; i < processNames.length; i++) {
    const name = processNames[i];
    const spec = findProcessSpec(app, name);
    let restart;
    if (app.privateLaunchPolicy) {
      restart = withPrivateLaunchOperation(app, 'restart', options => pm2Service.restartFromEcosystem(name, app.repoPath, app.pm2Home, options));
    } else if (name === EIDOVERSE_PROCESS_NAME) {
      restart = restartEidoverseProcess(app);
    } else if (desktop) {
      restart = pm2Service.restartApp(name, app.pm2Home);
    } else if (!hasEcosystem && hasLocalLaunchSpec(spec)) {
      const launchSpec = resolveLocalProcessLaunch(app, name, commands[i] || commands[0], singleProcessPort);
      restart = pm2Service.startWithCommand(name, launchSpec.cwd, launchSpec.command, launchSpec.options);
    } else {
      restart = pm2Service.restartFromEcosystem(name, app.repoPath, app.pm2Home);
    }
    const result = await restart
      .catch(err => ({ success: false, error: err.message }));
    results[name] = result;
  }

  const allSuccess = Object.values(results).every(r => r.success !== false);
  await logAction('restart', app.id, app.name, { processNames: app.pm2ProcessNames }, allSuccess);
  notifyAppsChanged('restart');

  assertProcessResultsSucceeded('restart', results);
  res.json({ success: true, results });
}));

// POST /api/apps/:id/build - Build production UI
router.post('/:id/build', loadApp, asyncHandler(async (req, res) => {
  const app = req.loadedApp;

  if (!await pathExists(app.repoPath)) {
    throw new ServerError('App repo path does not exist', { status: 400, code: 'PATH_NOT_FOUND' });
  }

  if (usesAppLifecycle(app)) {
    await withConfiguredOperation(app, 'build', () => runAppLifecycleCommand(app, 'build', app.buildCommand));
    await logAction('build', app.id, app.name, { lifecycle: 'commands' }, true);
    return res.json({ success: true, output: 'App build command completed' });
  }

  const result = await appBuilder.buildApp(app);

  if (result.failure === 'validation') {
    throw new ServerError(result.message, { status: 400, code: result.code });
  }

  if (result.failure === 'install') {
    await logAction('build', app.id, app.name, { buildCommand: result.buildCommand, step: `npm install (${result.label})` }, false);
    throw new ServerError(`npm install failed (${result.label}) exit=${result.exitCode}: ${result.output}`, { status: 500, code: 'INSTALL_FAILED' });
  }

  await logAction('build', app.id, app.name, { buildCommand: result.buildCommand }, result.success);

  if (!result.success) {
    const detail = result.signal ? `killed by ${result.signal}` : result.output || `exit code ${result.code}`;
    throw new ServerError(`Build failed: ${detail}`, { status: 500, code: 'BUILD_FAILED' });
  }

  res.json({ success: true, output: result.output });
}));

// GET /api/apps/:id/logs - Get logs
router.get('/:id/logs', loadApp, asyncHandler(async (req, res) => {
  const app = req.loadedApp;
  const { lines, process: requestedProcess } = validateRequest(appLogsQuerySchema, req.query);
  if (usesAppLifecycle(app)) {
    throw new ServerError('View logs in the app’s native service manager', { status: 400, code: 'APP_LIFECYCLE_NATIVE_LOGS' });
  }

  const processName = requestedProcess ?? app.pm2ProcessNames?.[0];

  if (processName === undefined) {
    throw new ServerError('No process name specified', { status: 400, code: 'MISSING_PROCESS' });
  }

  if (!pm2ProcessNameSchema.safeParse(processName).success || !app.pm2ProcessNames?.includes(processName)) {
    throw new ServerError('Invalid process name for this app', { status: 400, code: 'INVALID_PROCESS_NAME' });
  }

  const logs = await pm2Service.getLogs(processName, lines, app.pm2Home);

  res.json({ processName, lines, logs });
}));

// POST /api/apps/:id/refresh-config - Re-parse ecosystem config for PM2 processes
router.post('/:id/refresh-config', loadApp, asyncHandler(async (req, res) => {
  const app = req.loadedApp;

  if (!usesAppPm2(app)) {
    return res.json({ success: true, updated: false, app, processes: [] });
  }

  if (!await pathExists(app.repoPath)) {
    throw new ServerError('App path does not exist', { status: 400, code: 'PATH_NOT_FOUND' });
  }

  const { processes, pm2Home } = await parseEcosystemFromPath(app.repoPath);

  const updates = {};

  if (!app.buildCommand) {
    const pkgPath = join(app.repoPath, 'package.json');
    const pkgContent = await tryReadFile(pkgPath);
    if (pkgContent) {
      const pkg = safeJSONParse(pkgContent);
      if (pkg?.scripts?.build) updates.buildCommand = 'npm run build';
    }
  }

  if (pm2Home && pm2Home !== app.pm2Home) {
    updates.pm2Home = pm2Home;
  }

  if (processes.length > 0) {
    // The config is the source of truth, including ports it no longer declares.
    for (const [key, value] of Object.entries(ecosystemAppFields(processes))) {
      if (!isDeepStrictEqual(value, app[key])) updates[key] = value;
    }
  }

  // Same containment rule as the icon route: a stored path outside the repo
  // is stale and must not be opened just to test whether the SVG is usable.
  const containedIcon = await resolveContainedIcon(app.repoPath, app.appIconPath);
  const iconStale =
    !containedIcon ||
    (extname(containedIcon).toLowerCase() === '.svg' && !await isUsableSvg(containedIcon));
  if (iconStale) {
    const detectedIcon = await detectAppIcon(app.repoPath, app.type);
    if (detectedIcon) updates.appIconPath = detectedIcon;
  }

  // Only update if we have changes
  if (Object.keys(updates).length > 0) {
    const updatedApp = await appsService.updateApp(req.params.id, updates);
    if (updatedApp) notifyAppsChanged('refresh-config', req.params.id);
    console.log(`🔄 Refreshed config for ${app.name}: ${processes.length} processes found`);
    res.json({ success: true, updated: true, app: updatedApp, processes });
  } else {
    console.log(`🔄 No config changes for ${app.name}`);
    res.json({ success: true, updated: false, app, processes: app.processes || [] });
  }
}));

export default router;
